/**
 * PeopleCounter — on-device people detector for the live map.
 *
 * For every sensing frame it answers two questions the map needs: *how many
 * people are in the room*, and *which blob is which* across frames.
 *
 * Detection sources, in order:
 *   1. The sensing server's own `persons` detections, when the frame carries
 *      them (measured by the server's pipeline).
 *   2. Otherwise a local pass over `signal_field`: cells above a threshold are
 *      sorted by strength and thinned with a minimum-separation rule, so one
 *      body yields one peak instead of a cluster of hot cells.
 *
 * Track association then gives each detection a stable `T#` id — by the
 * server's own person id when the frame carries one, else by nearest neighbour
 * within a gate — and tracks expire after `trackTtlMs`. The displayed count is
 * a short exponential average of the *current frame's* detections, not of the
 * live track count: a track that outlives its detection must not inflate the
 * number of people in the room.
 *
 * Honest scope: this is heuristic inference over the signal field, not a
 * trained model, and its counts are estimates. The map labels it that way.
 */

import { gridToWorld } from './map4d.js';

export const DETECTOR_METHOD = 'field-peak clustering v1 (heuristic, on-device)';

const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

export class PeopleCounter {
  /**
   * @param {object} [options]
   * @param {number} [options.minPeak] - field value below which a cell is noise
   * @param {number} [options.minSeparationM] - minimum distance between peaks
   * @param {number} [options.maxPersons] - cap on inferred peaks per frame
   * @param {number} [options.associateM] - track association gate
   * @param {number} [options.trackTtlMs] - a track unseen this long is dropped
   * @param {number} [options.smoothing] - EMA weight for the displayed count
   */
  constructor({
    minPeak = 0.22,
    minSeparationM = 0.8,
    maxPersons = 8,
    associateM = 1.2,
    trackTtlMs = 4000,
    smoothing = 0.3,
  } = {}) {
    this._minPeak = minPeak;
    this._minSeparationM = minSeparationM;
    this._maxPersons = maxPersons;
    this._associateM = associateM;
    this._trackTtlMs = trackTtlMs;
    this._smoothing = smoothing;

    this._tracks = new Map();
    this._nextId = 1;
    this._frameSeq = 0;
    this._ema = null;
    this._state = {
      count: 0,
      rawCount: 0,
      confidence: 0,
      source: 'none',
      method: DETECTOR_METHOD,
      tracks: [],
    };
  }

  /** Last computed state (same shape as `update`'s return value). */
  get state() {
    return this._state;
  }

  reset() {
    this._tracks.clear();
    this._nextId = 1;
    this._frameSeq = 0;
    this._ema = null;
    this._state = {
      count: 0,
      rawCount: 0,
      confidence: 0,
      source: 'none',
      method: DETECTOR_METHOD,
      tracks: [],
    };
  }

  /**
   * Ingest one sensing frame.
   * @param {object} frame
   * @param {number} [nowMs]
   */
  update(frame, nowMs = Date.now()) {
    const { source, list } = this._candidates(frame || {});
    const frameSeq = ++this._frameSeq;
    this._associate(list, nowMs, frameSeq);

    const target = list.length;
    this._ema = this._ema == null
      ? target
      : this._ema + this._smoothing * (target - this._ema);
    const count = Math.max(0, Math.round(this._ema));

    const presenceConfidence = clamp01(frame?.classification?.confidence);
    const presence = Boolean(frame?.classification?.presence);
    const meanDetection = list.length
      ? list.reduce((sum, c) => sum + clamp01(c.confidence), 0) / list.length
      : 0;
    const confidence = presence
      ? clamp01(meanDetection * (0.5 + 0.5 * presenceConfidence))
      : 0;

    // Only this frame's detections are people in the room right now; tracks
    // kept alive for trails must not show up as extra bodies on the map.
    const tracks = [...this._tracks.values()]
      .filter((t) => t.lastFrame === frameSeq)
      .sort((a, b) => a.id - b.id)
      .map((t) => ({
        id: t.id,
        x: t.x,
        z: t.z,
        confidence: t.confidence,
        motion: t.motion,
        ageMs: nowMs - t.firstSeen,
      }));

    this._state = {
      count,
      rawCount: target,
      confidence,
      source: list.length ? source : (presence ? 'unlocated' : 'none'),
      method: DETECTOR_METHOD,
      tracks,
    };
    return this._state;
  }

  // ---- Detection ---------------------------------------------------------

  _candidates(frame) {
    const persons = Array.isArray(frame.persons) ? frame.persons : [];
    const usable = persons.filter((p) => Array.isArray(p.position)
      && Number.isFinite(p.position[0])
      && Number.isFinite(p.position[2]));

    if (usable.length) {
      return {
        source: 'server',
        list: usable.map((p) => ({
          x: p.position[0],
          z: p.position[2],
          confidence: Number.isFinite(p.confidence) ? p.confidence : 0.5,
          motion: Number.isFinite(p.motion_score) ? p.motion_score : 0,
          serverId: p.id ?? null,
        })),
      };
    }

    return { source: 'inferred', list: this._fieldPeaks(frame) };
  }

  /** Local body peaks from the signal field, one per separated hot region. */
  _fieldPeaks(frame) {
    const values = frame?.signal_field?.values;
    const size = frame?.signal_field?.grid_size;
    if (!Array.isArray(values) || !Array.isArray(size)) return [];

    const nx = Number(size[0]) || 0;
    const nz = Number(size[2]) || 0;
    if (!nx || !nz || values.length < nx * nz) return [];

    const cells = [];
    for (let iz = 0; iz < nz; iz++) {
      for (let ix = 0; ix < nx; ix++) {
        const v = values[iz * nx + ix];
        if (Number.isFinite(v) && v >= this._minPeak) cells.push({ ix, iz, v });
      }
    }
    cells.sort((a, b) => b.v - a.v);

    const peaks = [];
    for (const cell of cells) {
      const world = gridToWorld(cell.ix, cell.iz, nx, nz);
      const tooClose = peaks.some((p) => Math.hypot(p.x - world.x, p.z - world.z) < this._minSeparationM);
      if (tooClose) continue;
      peaks.push({ x: world.x, z: world.z, confidence: clamp01(cell.v), motion: 0 });
      if (peaks.length >= this._maxPersons) break;
    }
    return peaks;
  }

  // ---- Tracking ----------------------------------------------------------

  _associate(list, nowMs, frameSeq) {
    const claimed = new Set();
    const byServerId = new Map();
    for (const [id, track] of this._tracks) {
      if (track.serverId != null) byServerId.set(track.serverId, id);
    }

    for (const candidate of list) {
      // The server's person id is the strongest identity signal when present;
      // fall back to proximity so field-inferred peaks (no id) still track.
      let matchId = candidate.serverId != null ? byServerId.get(candidate.serverId) : null;
      if (matchId != null && claimed.has(matchId)) matchId = null;

      if (matchId == null) {
        let matchDist = this._associateM;
        for (const [id, track] of this._tracks) {
          if (claimed.has(id)) continue;
          const d = Math.hypot(track.x - candidate.x, track.z - candidate.z);
          if (d <= matchDist) {
            matchDist = d;
            matchId = id;
          }
        }
      }

      if (matchId == null) {
        const id = this._nextId++;
        this._tracks.set(id, {
          id,
          serverId: candidate.serverId ?? null,
          x: candidate.x,
          z: candidate.z,
          confidence: clamp01(candidate.confidence),
          motion: candidate.motion,
          firstSeen: nowMs,
          lastSeen: nowMs,
          lastFrame: frameSeq,
        });
        claimed.add(id);
        continue;
      }

      const track = this._tracks.get(matchId);
      track.serverId = candidate.serverId ?? track.serverId ?? null;
      track.x = candidate.x;
      track.z = candidate.z;
      track.confidence = clamp01(candidate.confidence);
      track.motion = candidate.motion;
      track.lastSeen = nowMs;
      track.lastFrame = frameSeq;
      claimed.add(matchId);
    }

    for (const [id, track] of this._tracks) {
      if (nowMs - track.lastSeen > this._trackTtlMs) this._tracks.delete(id);
    }
  }
}
