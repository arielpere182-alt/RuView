// Executed tests for the 4D (space + time) map store.
//
// Run: node --test ui/services/map4d.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Map4D, gridToWorld, MAP4D_X_SCALE, MAP4D_Z_SCALE } from './map4d.js';

function frame(tick = 1) {
  return {
    tick,
    classification: { presence: true, confidence: 0.8 },
    features: { mean_rssi: -45.123456 },
    signal_field: { grid_size: [2, 1, 2], values: [0, 0.5, 0.25, 1] },
    nodes: [{ node_id: 1, rssi_dbm: -44.123456, position: [1, 0, 2] }],
    persons: [],
  };
}

test('grid→world matches the server field_localize convention', () => {
  assert.deepEqual(gridToWorld(10, 10, 20, 20), { x: 0, z: 0 });
  assert.deepEqual(gridToWorld(12, 8, 20, 20), { x: 2 * MAP4D_X_SCALE, z: -2 * MAP4D_Z_SCALE });
});

test('records at the sampling cadence and caps the ring buffer', () => {
  const map = new Map4D({ maxFrames: 3, sampleIntervalMs: 250 });

  assert.equal(map.push(frame(), null, 1000), true);
  assert.equal(map.push(frame(), null, 1100), false); // too soon
  assert.equal(map.push(frame(), null, 1300), true);

  for (let i = 0; i < 4; i++) map.push(frame(), null, 2000 + i * 300);

  assert.equal(map.size, 3);
  assert.equal(map.oldestT, 2300);
  assert.equal(map.latestT, 2900);
  assert.equal(map.windowMs, 600);
});

test('at() returns the nearest recorded instant', () => {
  const map = new Map4D();
  map.push(frame(), null, 1000);
  map.push(frame(), null, 2000);
  map.push(frame(), null, 3000);

  assert.equal(map.at(0).t, 1000);
  assert.equal(map.at(2100).t, 2000);
  assert.equal(map.at(2600).t, 3000);
  assert.equal(map.at(9999).t, 3000);
  assert.equal(new Map4D().at(1000), null);
});

test('timeline buckets the recorded counts and keeps the peak', () => {
  const map = new Map4D();
  map.push(frame(), { count: 1, confidence: 0.5 }, 1000);
  map.push(frame(), { count: 3, confidence: 0.9 }, 2000);
  map.push(frame(), { count: 2, confidence: 0.7 }, 3000);

  const slots = map.timeline(3);
  assert.deepEqual(slots.map((s) => s.count), [1, 3, 2]);
  assert.equal(map.peakCount, 3);
});

test('toJSON is a portable 4D dataset', () => {
  const map = new Map4D();
  map.push(frame(7), { count: 1, confidence: 0.5, tracks: [{ id: 2, x: 1.23456, z: -0.5, confidence: 0.8, motion: 3 }] }, 1000);

  const json = map.toJSON();
  assert.equal(json.schema, 'ruview.map4d/1');
  assert.equal(json.frames.length, 1);

  const [record] = json.frames;
  assert.deepEqual(record.grid, [2, 1, 2]);
  assert.deepEqual(record.field, [0, 0.5, 0.25, 1]);
  assert.equal(record.count, 1);
  assert.equal(record.persons[0].x, 1.2346);
  assert.equal(record.mean_rssi, -45.1235);
  assert.equal(record.nodes[0].rssi_dbm, -44.1235);
});

test('clear empties the window', () => {
  const map = new Map4D();
  map.push(frame(), null, 1000);
  map.clear();

  assert.equal(map.size, 0);
  assert.equal(map.latestT, null);
  assert.equal(map.windowMs, 0);
});
