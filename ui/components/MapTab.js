/**
 * MapTab — Real-time room map
 *
 * Draws a live top-down map of the sensed room from the sensing WebSocket
 * frames (`sensingService`):
 *
 *   1. The `signal_field` floor grid (20×20) as a heatmap.
 *   2. Sensor nodes at their reported `position`, with live RSSI.
 *   3. Tracked people at their field-peak `position`, with motion trails.
 *
 * The grid→world transform matches the server's `field_localize.rs` (and the
 * Observatory): `world_x = (ix - nx/2) * 0.6`, `world_z = (iz - nz/2) * 0.5`.
 * Positions are "strongest field peak in the room model", not calibrated
 * triangulation — the panel says so instead of implying a survey-grade fix.
 */

import { sensingService } from '../services/sensing.service.js';

const X_SCALE = 0.6;
const Z_SCALE = 0.5;
const TRAIL_MAX = 48;
const TRAIL_TTL_MS = 8000;
const STALE_MS = 5000;

const COLORS = {
  background: '#0a0a12',
  room: '#10101c',
  grid: 'rgba(255, 255, 255, 0.06)',
  border: 'rgba(33, 128, 141, 0.55)',
  node: '#22d3ee',
  nodeLabel: '#a5f3fc',
  person: '#ffb03a',
  personRing: 'rgba(255, 176, 58, 0.45)',
  trail: '255, 176, 58',
  text: '#e5e7eb',
  muted: '#8b93a7',
};

export class MapTab {
  /** @param {HTMLElement} container - the #map section element */
  constructor(container) {
    this.container = container;
    this._frame = null;
    this._lastFrameAt = 0;
    this._trails = new Map();
    this._zoom = 1;
    this._showHeatmap = true;
    this._showTrails = true;
    this._fps = 0;
    this._fpsFrames = 0;
    this._fpsSince = performance.now();
    this._canvas = null;
    this._ctx = null;
    this._raf = null;
    this._unsubData = null;
    this._unsubState = null;
    this._resizeObserver = null;
  }

  // ---- Lifecycle ---------------------------------------------------------

  async init() {
    this._buildDOM();
    this._canvas = this.container.querySelector('#mapCanvas');
    this._ctx = this._canvas.getContext('2d');

    this._resizeObserver = new ResizeObserver(() => this._resizeCanvas());
    this._resizeObserver.observe(this._canvas.parentElement);

    if (sensingService.state === 'disconnected') sensingService.start();
    this._unsubData = sensingService.onData((data) => this._onFrame(data));
    this._unsubState = sensingService.onStateChange((state) => this._onStateChange(state));

    this._loop();
  }

  dispose() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
    if (this._resizeObserver) this._resizeObserver.disconnect();
    if (this._unsubData) this._unsubData();
    if (this._unsubState) this._unsubState();
    this._unsubData = null;
    this._unsubState = null;
  }

  // ---- DOM ---------------------------------------------------------------

  _buildDOM() {
    this.container.innerHTML = `
      <div class="map-header">
        <div>
          <h2>Real-time Room Map</h2>
          <p class="map-subtitle">Live top-down view of the sensed room — signal field, sensor nodes and tracked people.</p>
        </div>
        <div id="mapSourceBadge" class="map-source-badge map-source-badge--reconnecting" role="status" aria-live="polite">
          CONNECTING…
        </div>
      </div>

      <div class="map-layout">
        <div class="map-viewport">
          <canvas id="mapCanvas" role="img"
                  aria-label="Top-down map of the room with the live signal field, sensor nodes and tracked people"></canvas>
          <div id="mapOverlay" class="map-overlay is-visible">
            <div class="map-overlay-title">WAITING FOR LIVE FRAMES</div>
            <div class="map-overlay-detail">The map draws as soon as the sensing stream delivers a frame.</div>
          </div>
          <div class="map-legend" aria-hidden="true">
            <span class="map-legend-item"><i class="map-swatch map-swatch--field"></i>Signal field</span>
            <span class="map-legend-item"><i class="map-swatch map-swatch--node"></i>Node</span>
            <span class="map-legend-item"><i class="map-swatch map-swatch--person"></i>Person</span>
          </div>
          <div id="mapLiveRegion" class="map-live-region" aria-live="polite"></div>
        </div>

        <div class="map-panel">
          <div class="sensing-card">
            <div class="sensing-card-title">Occupancy</div>
            <div class="map-occupancy">
              <div>
                <div class="map-big-value" id="mapPresence">—</div>
                <div class="map-value-label">Presence</div>
              </div>
              <div>
                <div class="map-big-value" id="mapPersons">—</div>
                <div class="map-value-label" id="mapPersonsLabel">Estimated people</div>
              </div>
            </div>
            <div class="map-stat"><span>Field peaks drawn</span><b id="mapPeaks">—</b></div>
            <div class="map-meter-row">
              <span>Motion</span>
              <span id="mapMotionLevel">—</span>
            </div>
            <div class="sensing-bar"><div class="sensing-bar-fill motion" id="mapConfidenceBar"></div></div>
            <div class="map-meter-row map-meter-row--muted">
              <span>Confidence</span>
              <span id="mapConfidence">—</span>
            </div>
          </div>

          <div class="sensing-card">
            <div class="sensing-card-title">Signal</div>
            <div class="map-stat"><span>Mean RSSI</span><b id="mapRssi">—</b></div>
            <div class="map-stat"><span>Variance</span><b id="mapVariance">—</b></div>
            <div class="map-stat"><span>Motion band</span><b id="mapMotionBand">—</b></div>
            <div class="map-stat"><span>Breathing band</span><b id="mapBreathBand">—</b></div>
            <div class="map-stat"><span>Nodes</span><b id="mapNodeCount">—</b></div>
          </div>

          <div class="sensing-card">
            <div class="sensing-card-title">Map controls</div>
            <label class="map-toggle">
              <input type="checkbox" id="mapToggleHeatmap" checked>
              <span>Signal field heatmap</span>
            </label>
            <label class="map-toggle">
              <input type="checkbox" id="mapToggleTrails" checked>
              <span>Motion trails</span>
            </label>
            <div class="map-zoom">
              <button type="button" id="mapZoomOut" aria-label="Zoom out">−</button>
              <button type="button" id="mapZoomReset">Reset</button>
              <button type="button" id="mapZoomIn" aria-label="Zoom in">+</button>
            </div>
          </div>

          <div class="sensing-card">
            <div class="sensing-card-title">Stream</div>
            <div class="map-stat"><span>Source</span><b id="mapSource">—</b></div>
            <div class="map-stat"><span>Frames</span><b id="mapFps">—</b></div>
            <div class="map-stat"><span>Tick</span><b id="mapTick">—</b></div>
            <div class="map-note">
              Positions are the strongest field peak in the room model, not
              calibrated triangulation.
            </div>
          </div>
        </div>
      </div>
    `;

    this.container.querySelector('#mapToggleHeatmap').addEventListener('change', (e) => {
      this._showHeatmap = e.target.checked;
    });
    this.container.querySelector('#mapToggleTrails').addEventListener('change', (e) => {
      this._showTrails = e.target.checked;
    });
    this.container.querySelector('#mapZoomIn').addEventListener('click', () => {
      this._zoom = Math.min(2.5, this._zoom + 0.25);
    });
    this.container.querySelector('#mapZoomOut').addEventListener('click', () => {
      this._zoom = Math.max(0.5, this._zoom - 0.25);
    });
    this.container.querySelector('#mapZoomReset').addEventListener('click', () => {
      this._zoom = 1;
    });
  }

  _setText(id, value) {
    const el = this.container.querySelector(`#${id}`);
    if (el) el.textContent = value;
  }

  // ---- Data --------------------------------------------------------------

  _onFrame(data) {
    if (!data || data.type !== 'sensing_update') return;

    this._frame = data;
    this._lastFrameAt = performance.now();

    const now = Date.now();
    const seen = new Set();
    for (const person of data.persons || []) {
      const pos = person.position;
      if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[2])) continue;
      seen.add(person.id);
      const trail = this._trails.get(person.id) || [];
      trail.push({ x: pos[0], z: pos[2], t: now });
      while (trail.length > TRAIL_MAX) trail.shift();
      this._trails.set(person.id, trail);
    }
    // Prune trails for people no longer reported, once they are old enough.
    for (const [id, trail] of this._trails) {
      const last = trail[trail.length - 1];
      if (!seen.has(id) && (!last || now - last.t > TRAIL_TTL_MS)) this._trails.delete(id);
    }

    this._fpsFrames++;
    const elapsed = performance.now() - this._fpsSince;
    if (elapsed >= 1000) {
      this._fps = Math.round((this._fpsFrames * 1000) / elapsed);
      this._fpsFrames = 0;
      this._fpsSince = performance.now();
    }

    this._updatePanel(data);
    this._updateOverlay();
  }

  _onStateChange() {
    this._updateBadge();
    this._updateOverlay();
  }

  _updateBadge() {
    const badge = this.container.querySelector('#mapSourceBadge');
    if (!badge) return;

    const dataSource = sensingService.dataSource;
    const config = {
      live: { text: `LIVE — ${sensingService.liveSourceLabel || 'sensor'}`, cls: 'live' },
      'server-simulated': { text: 'SIMULATED — NO HARDWARE', cls: 'sim' },
      reconnecting: { text: 'RECONNECTING…', cls: 'reconnecting' },
      unreachable: { text: 'NO DATA — SERVER UNREACHABLE', cls: 'error' },
      simulated: { text: 'INVENTED DATA — NOT MEASURED', cls: 'error' },
      'auth-required': { text: 'API TOKEN REQUIRED', cls: 'error' },
    };
    const cfg = config[dataSource] || config.reconnecting;
    badge.textContent = cfg.text;
    badge.className = `map-source-badge map-source-badge--${cfg.cls}`;
  }

  _updatePanel(data) {
    const features = data.features || {};
    const classification = data.classification || {};
    const persons = Array.isArray(data.persons) ? data.persons.length : 0;
    const count = Number.isFinite(data.estimated_persons) ? data.estimated_persons : persons;
    const confidence = Number(classification.confidence) || 0;

    const presenceEl = this.container.querySelector('#mapPresence');
    if (presenceEl) {
      presenceEl.textContent = classification.presence ? 'PRESENT' : 'ABSENT';
      presenceEl.classList.toggle('is-present', Boolean(classification.presence));
    }

    this._setText('mapPersons', String(count));
    this._setText('mapPersonsLabel', count === 1 ? 'Estimated person' : 'Estimated people');
    this._setText('mapPeaks', String(persons));
    this._setText('mapMotionLevel', classification.motion_level || '—');
    this._setText('mapConfidence', `${Math.round(confidence * 100)}%`);
    const bar = this.container.querySelector('#mapConfidenceBar');
    if (bar) bar.style.width = `${Math.min(100, confidence * 100)}%`;

    this._setText('mapRssi', Number.isFinite(features.mean_rssi) ? `${features.mean_rssi.toFixed(1)} dBm` : '—');
    this._setText('mapVariance', Number.isFinite(features.variance) ? features.variance.toFixed(2) : '—');
    this._setText('mapMotionBand', Number.isFinite(features.motion_band_power) ? features.motion_band_power.toFixed(2) : '—');
    this._setText('mapBreathBand', Number.isFinite(features.breathing_band_power) ? features.breathing_band_power.toFixed(2) : '—');
    this._setText('mapNodeCount', String((data.nodes || []).length));
    this._setText('mapSource', data.source || '—');
    this._setText('mapFps', `${this._fps} fps`);
    this._setText('mapTick', String(data.tick ?? '—'));

    const live = this.container.querySelector('#mapLiveRegion');
    if (live) {
      live.textContent = `${classification.presence ? 'Presence detected' : 'No presence'}, ` +
        `${count} ${count === 1 ? 'person' : 'people'}, motion ${classification.motion_level || 'unknown'}.`;
    }
  }

  _updateOverlay() {
    const overlay = this.container.querySelector('#mapOverlay');
    if (!overlay) return;

    const hasFrame = Boolean(this._frame);
    const stale = hasFrame && performance.now() - this._lastFrameAt > STALE_MS;

    if (!hasFrame) {
      overlay.querySelector('.map-overlay-title').textContent = 'WAITING FOR LIVE FRAMES';
      overlay.querySelector('.map-overlay-detail').textContent =
        'The map draws as soon as the sensing stream delivers a frame.';
      overlay.classList.add('is-visible');
    } else if (stale) {
      overlay.querySelector('.map-overlay-title').textContent = 'NO LIVE DATA';
      overlay.querySelector('.map-overlay-detail').textContent =
        `No frames in the last ${STALE_MS / 1000} s — showing the last reading, not a guess.`;
      overlay.classList.add('is-visible');
    } else {
      overlay.classList.remove('is-visible');
    }
  }

  // ---- Rendering ---------------------------------------------------------

  _resizeCanvas() {
    const canvas = this._canvas;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  _loop() {
    this._raf = requestAnimationFrame(() => this._loop());
    if (document.hidden) return;
    this._updateOverlay();
    this._draw();
  }

  /** Grid dimensions of the current field (defaults to the server's 20×20). */
  _grid() {
    const size = this._frame?.signal_field?.grid_size;
    const nx = Array.isArray(size) && size[0] ? size[0] : 20;
    const nz = Array.isArray(size) && size[2] ? size[2] : 20;
    return { nx, nz };
  }

  _transform(cssW, cssH) {
    const { nx, nz } = this._grid();
    // Cell edges in world space, from the server's cell-centre convention.
    const xMin = (-nx / 2) * X_SCALE - X_SCALE / 2;
    const xMax = (nx - 1 - nx / 2) * X_SCALE + X_SCALE / 2;
    const zMin = (-nz / 2) * Z_SCALE - Z_SCALE / 2;
    const zMax = (nz - 1 - nz / 2) * Z_SCALE + Z_SCALE / 2;

    const pad = 34;
    const scale = Math.min(
      (cssW - pad * 2) / (xMax - xMin),
      (cssH - pad * 2) / (zMax - zMin)
    ) * this._zoom;

    return {
      nx, nz, xMin, xMax, zMin, zMax, scale,
      worldCx: (xMin + xMax) / 2,
      worldCz: (zMin + zMax) / 2,
      cx: cssW / 2,
      cy: cssH / 2,
    };
  }

  _draw() {
    const canvas = this._canvas;
    const ctx = this._ctx;
    if (!canvas || !ctx) return;

    this._resizeCanvas();
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.width / dpr;
    const cssH = canvas.height / dpr;
    if (!cssW || !cssH) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, cssW, cssH);

    const t = this._transform(cssW, cssH);
    const toX = (x) => t.cx + (x - t.worldCx) * t.scale;
    const toY = (z) => t.cy + (z - t.worldCz) * t.scale;

    // Room floor
    const left = toX(t.xMin);
    const top = toY(t.zMin);
    const width = (t.xMax - t.xMin) * t.scale;
    const height = (t.zMax - t.zMin) * t.scale;

    ctx.fillStyle = COLORS.room;
    ctx.fillRect(left, top, width, height);

    // Metric grid
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = Math.ceil(t.xMin); x <= t.xMax; x += 1) {
      ctx.moveTo(toX(x), top);
      ctx.lineTo(toX(x), top + height);
    }
    for (let z = Math.ceil(t.zMin); z <= t.zMax; z += 1) {
      ctx.moveTo(left, toY(z));
      ctx.lineTo(left + width, toY(z));
    }
    ctx.stroke();

    // Signal field heatmap
    if (this._showHeatmap && this._frame?.signal_field) {
      this._drawField(ctx, t, toX, toY);
    }

    // Room border
    ctx.strokeStyle = COLORS.border;
    ctx.lineWidth = 2;
    ctx.strokeRect(left + 0.5, top + 0.5, width - 1, height - 1);

    // Motion trails
    if (this._showTrails) this._drawTrails(ctx, toX, toY);

    // Nodes
    for (const node of this._frame?.nodes || []) {
      const pos = node.position;
      if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[2])) continue;
      this._drawNode(ctx, toX(pos[0]), toY(pos[2]), node);
    }

    // People
    const persons = this._frame?.persons || [];
    persons.forEach((person, index) => {
      const pos = person.position;
      if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[2])) return;
      this._drawPerson(ctx, toX(pos[0]), toY(pos[2]), person, index);
    });

    this._drawScaleBar(ctx, cssW, cssH, t.scale);
  }

  _drawField(ctx, t, toX, toY) {
    const values = this._frame.signal_field.values || [];
    const { nx, nz } = t;
    if (values.length < nx * nz) return;

    const cellW = X_SCALE * t.scale;
    const cellH = Z_SCALE * t.scale;

    for (let iz = 0; iz < nz; iz++) {
      for (let ix = 0; ix < nx; ix++) {
        const v = values[iz * nx + ix];
        if (!Number.isFinite(v) || v <= 0.05) continue;
        const wx = (ix - nx / 2) * X_SCALE;
        const wz = (iz - nz / 2) * Z_SCALE;
        ctx.fillStyle = this._heatColor(v, 0.1 + v * 0.6);
        ctx.fillRect(toX(wx) - cellW / 2, toY(wz) - cellH / 2, cellW + 0.5, cellH + 0.5);
      }
    }
  }

  /** Teal → amber → warm red ramp for a normalized field value. */
  _heatColor(v, alpha) {
    const clamped = Math.max(0, Math.min(1, v));
    let rgb;
    if (clamped < 0.5) {
      const k = clamped / 0.5;
      rgb = [
        Math.round(33 + (255 - 33) * k),
        Math.round(128 + (176 - 128) * k),
        Math.round(141 + (58 - 141) * k),
      ];
    } else {
      const k = (clamped - 0.5) / 0.5;
      rgb = [
        Math.round(255 + (255 - 255) * k),
        Math.round(176 + (92 - 176) * k),
        Math.round(58 + (92 - 58) * k),
      ];
    }
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(3)})`;
  }

  _drawTrails(ctx, toX, toY) {
    for (const trail of this._trails.values()) {
      if (trail.length < 2) continue;
      for (let i = 1; i < trail.length; i++) {
        const a = trail[i - 1];
        const b = trail[i];
        const fade = i / trail.length;
        ctx.strokeStyle = `rgba(${COLORS.trail}, ${(fade * 0.55).toFixed(3)})`;
        ctx.lineWidth = 1 + fade * 2;
        ctx.beginPath();
        ctx.moveTo(toX(a.x), toY(a.z));
        ctx.lineTo(toX(b.x), toY(b.z));
        ctx.stroke();
      }
    }
  }

  _drawNode(ctx, x, y, node) {
    const rssi = Number(node.rssi_dbm);
    const size = Number.isFinite(rssi)
      ? 6 + Math.max(0, Math.min(1, (rssi + 90) / 60)) * 6
      : 8;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = COLORS.node;
    ctx.fillRect(-size / 2, -size / 2, size, size);
    ctx.strokeStyle = '#0a0a12';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(-size / 2, -size / 2, size, size);
    ctx.restore();

    ctx.fillStyle = COLORS.nodeLabel;
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    const label = Number.isFinite(rssi)
      ? `N${node.node_id} · ${rssi.toFixed(0)} dBm`
      : `N${node.node_id}`;
    ctx.fillText(label, x + 10, y - 8);
  }

  _drawPerson(ctx, x, y, person, index) {
    const motion = Number(person.motion_score) || 0;
    const pulse = 1 + Math.sin(performance.now() / 320) * 0.12;
    const ringR = (10 + Math.min(1, motion / 100) * 8) * pulse;

    ctx.beginPath();
    ctx.arc(x, y, ringR, 0, Math.PI * 2);
    ctx.strokeStyle = COLORS.personRing;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = COLORS.person;
    ctx.fill();
    ctx.strokeStyle = '#0a0a12';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = COLORS.text;
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`P${index + 1}`, x + 12, y + 4);
  }

  _drawScaleBar(ctx, cssW, cssH, scale) {
    const barWorld = 1; // metre
    const barPx = barWorld * scale;
    if (!Number.isFinite(barPx) || barPx < 8) return;
    const x = 16;
    const y = cssH - 18;

    ctx.strokeStyle = COLORS.muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + barPx, y);
    ctx.moveTo(x, y - 4);
    ctx.lineTo(x, y + 4);
    ctx.moveTo(x + barPx, y - 4);
    ctx.lineTo(x + barPx, y + 4);
    ctx.stroke();

    ctx.fillStyle = COLORS.muted;
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('1 m', x, y - 8);
  }
}
