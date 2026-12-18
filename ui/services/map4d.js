/**
 * Map4D — space + time store for the live room map.
 *
 * The live map draws a single instant of the sensed room. This module keeps a
 * rolling window of those instants so the same map can be scrubbed backwards:
 * each sample holds the signal field, the tracked people, the nodes and the
 * derived occupancy at one moment. That (x, z, field, t) record is what the
 * 4D timeline renders and what "Export 4D" writes out.
 *
 * Frame shape (see the sensing server's `SensingUpdate`):
 *   { type, timestamp, tick, nodes[], features, classification, signal_field }
 *
 * Grid→world transform matches `field_localize.rs` and the Observatory:
 *   world_x = (ix - nx/2) * 0.6, world_z = (iz - nz/2) * 0.5
 */

export const MAP4D_X_SCALE = 0.6;
export const MAP4D_Z_SCALE = 0.5;

/** Grid cell index → room-world position (metres). */
export function gridToWorld(ix, iz, nx, nz) {
  return {
    x: (ix - nx / 2) * MAP4D_X_SCALE,
    z: (iz - nz / 2) * MAP4D_Z_SCALE,
  };
}

const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0);

export class Map4D {
  /**
   * @param {object} [options]
   * @param {number} [options.maxFrames] - ring-buffer length (samples kept)
   * @param {number} [options.sampleIntervalMs] - minimum spacing between samples
   */
  constructor({ maxFrames = 600, sampleIntervalMs = 250 } = {}) {
    this._maxFrames = maxFrames;
    this._sampleIntervalMs = sampleIntervalMs;
    this._frames = [];
    this._lastPush = null;
  }

  // ---- Recording ---------------------------------------------------------

  /**
   * Record one instant. Frames arriving faster than `sampleIntervalMs` are
   * skipped, so the window's duration is stable regardless of stream rate.
   *
   * @param {object} frame - raw sensing frame
   * @param {object} [detection] - PeopleCounter snapshot for this frame
   * @param {number} [nowMs]
   * @returns {boolean} whether a sample was stored
   */
  push(frame, detection = null, nowMs = Date.now()) {
    if (this._lastPush != null && nowMs - this._lastPush < this._sampleIntervalMs) return false;
    if (!frame) return false;

    const field = frame.signal_field || {};
    const size = Array.isArray(field.grid_size) ? field.grid_size : [];
    const values = Array.isArray(field.values) ? field.values : [];

    const tracks = Array.isArray(detection?.tracks) ? detection.tracks : [];
    const persons = tracks.length
      ? tracks.map((t) => ({
        id: t.id,
        x: t.x,
        z: t.z,
        confidence: t.confidence,
        motion: t.motion || 0,
      }))
      : (Array.isArray(frame.persons) ? frame.persons : []).map((p) => ({
        id: p.id,
        x: p.position?.[0] ?? 0,
        z: p.position?.[2] ?? 0,
        confidence: p.confidence ?? 0,
        motion: p.motion_score ?? 0,
      }));

    this._frames.push({
      t: nowMs,
      tick: Number(frame.tick) || 0,
      nx: Number(size[0]) || 0,
      nz: Number(size[2]) || 0,
      field: Float32Array.from(values),
      persons,
      nodes: (Array.isArray(frame.nodes) ? frame.nodes : []).map((n) => ({
        node_id: n.node_id,
        rssi_dbm: n.rssi_dbm,
        position: Array.isArray(n.position) ? n.position : [0, 0, 0],
      })),
      count: Number.isFinite(detection?.count) ? detection.count : persons.length,
      confidence: Number(detection?.confidence) || 0,
      presence: Boolean(frame.classification?.presence),
      rssi: Number(frame.features?.mean_rssi),
    });

    if (this._frames.length > this._maxFrames) this._frames.shift();
    this._lastPush = nowMs;
    return true;
  }

  // ---- Reading -----------------------------------------------------------

  get size() {
    return this._frames.length;
  }

  /** Minimum spacing between recorded samples, in milliseconds. */
  get sampleIntervalMs() {
    return this._sampleIntervalMs;
  }

  get oldestT() {
    return this._frames.length ? this._frames[0].t : null;
  }

  get latestT() {
    return this._frames.length ? this._frames[this._frames.length - 1].t : null;
  }

  /** Recorded span in milliseconds. */
  get windowMs() {
    if (this._frames.length < 2) return 0;
    return this.latestT - this.oldestT;
  }

  /** Highest people count seen in the recorded window. */
  get peakCount() {
    let peak = 0;
    for (const f of this._frames) if (f.count > peak) peak = f.count;
    return peak;
  }

  /** Sample nearest to `t` (clamped to the recorded range). */
  at(t) {
    if (!this._frames.length) return null;
    if (t <= this._frames[0].t) return this._frames[0];
    const last = this._frames[this._frames.length - 1];
    if (t >= last.t) return last;

    let lo = 0;
    let hi = this._frames.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this._frames[mid].t <= t) lo = mid;
      else hi = mid;
    }
    return (t - this._frames[lo].t) <= (this._frames[hi].t - t)
      ? this._frames[lo]
      : this._frames[hi];
  }

  /** Occupancy over time: `buckets` slots of {t0, t1, count, confidence}. */
  timeline(buckets = 60) {
    if (!this._frames.length) return [];
    const t0 = this.oldestT;
    const span = Math.max(1, this.latestT - t0);
    const slots = Array.from({ length: buckets }, (_, i) => ({
      t0: t0 + (span * i) / buckets,
      t1: t0 + (span * (i + 1)) / buckets,
      count: 0,
      confidence: 0,
      n: 0,
    }));

    for (const f of this._frames) {
      const idx = Math.min(buckets - 1, Math.floor(((f.t - t0) / span) * buckets));
      const slot = slots[idx];
      if (f.count > slot.count) slot.count = f.count;
      slot.confidence += f.confidence;
      slot.n++;
    }

    return slots.map((s) => ({
      t0: s.t0,
      t1: s.t1,
      count: s.count,
      confidence: s.n ? s.confidence / s.n : 0,
    }));
  }

  // ---- Serialisation -----------------------------------------------------

  /** Portable 4D dataset: dimensions + one record per recorded instant. */
  toJSON() {
    return {
      schema: 'ruview.map4d/1',
      generated_at: new Date().toISOString(),
      sample_interval_ms: this._sampleIntervalMs,
      window_ms: this.windowMs,
      dimensions: {
        x_scale: MAP4D_X_SCALE,
        z_scale: MAP4D_Z_SCALE,
        field_is_floor_plane: true,
      },
      frames: this._frames.map((f) => ({
        t: f.t,
        tick: f.tick,
        count: f.count,
        confidence: round4(f.confidence),
        presence: f.presence,
        mean_rssi: Number.isFinite(f.rssi) ? round4(f.rssi) : null,
        grid: [f.nx, 1, f.nz],
        field: Array.from(f.field, round4),
        persons: f.persons.map((p) => ({
          id: p.id,
          x: round4(p.x),
          z: round4(p.z),
          confidence: round4(p.confidence),
          motion: round4(p.motion),
        })),
        nodes: f.nodes.map((n) => ({
          node_id: n.node_id,
          rssi_dbm: Number.isFinite(n.rssi_dbm) ? round4(n.rssi_dbm) : null,
          position: n.position.map(round4),
        })),
      })),
    };
  }

  clear() {
    this._frames = [];
    this._lastPush = null;
  }
}
