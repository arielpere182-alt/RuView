// Executed tests for the live map's people detector.
//
// Run: node --test ui/services/people-counter.test.mjs
//
// Pure module: builds sensing frames by hand, no browser or server needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PeopleCounter, DETECTOR_METHOD } from './people-counter.js';

const NX = 20;
const NZ = 20;

/** A sensing frame whose signal field has the given [ix, iz, value] cells. */
function fieldFrame(cells, { presence = true, confidence = 0.8 } = {}) {
  const values = new Array(NX * NZ).fill(0);
  for (const [ix, iz, v] of cells) values[iz * NX + ix] = v;
  return {
    classification: { presence, confidence, motion_level: presence ? 'present_still' : 'absent' },
    signal_field: { grid_size: [NX, 1, NZ], values },
    persons: [],
  };
}

function personsFrame(persons) {
  return {
    classification: { presence: true, confidence: 0.6, motion_level: 'active' },
    signal_field: { grid_size: [NX, 1, NZ], values: new Array(NX * NZ).fill(0) },
    persons,
  };
}

test('infers one body from a cluster of hot cells', () => {
  const counter = new PeopleCounter();
  const state = counter.update(fieldFrame([[6, 6, 0.9], [7, 6, 0.7], [6, 7, 0.6]]), 1000);

  assert.equal(state.source, 'inferred');
  assert.equal(state.count, 1);
  assert.equal(state.tracks.length, 1);
  assert.equal(state.method, DETECTOR_METHOD);
});

test('counts two separated bodies and ignores empty field', () => {
  const counter = new PeopleCounter();
  const two = counter.update(fieldFrame([[6, 6, 0.9], [14, 14, 0.8]]), 1000);
  assert.equal(two.count, 2);
  assert.equal(two.tracks.length, 2);

  const empty = new PeopleCounter();
  const none = empty.update(fieldFrame([], { presence: false }), 1000);
  assert.equal(none.count, 0);
  assert.equal(none.source, 'none');
  assert.equal(none.confidence, 0);
});

test('keeps a stable track id while a body moves within the gate', () => {
  const counter = new PeopleCounter();
  const first = counter.update(fieldFrame([[6, 6, 0.9]]), 1000);
  const second = counter.update(fieldFrame([[7, 6, 0.85]]), 1300);

  assert.equal(first.tracks[0].id, second.tracks[0].id);
  assert.equal(second.tracks.length, 1);
});

test('prefers the server detections when the frame carries them', () => {
  const counter = new PeopleCounter();
  const persons = [
    { id: 41, confidence: 0.9, position: [-1.2, 0, 1.5], motion_score: 7 },
    { id: 42, confidence: 0.8, position: [1.8, 0, -0.5], motion_score: 4 },
  ];

  let state;
  for (let i = 0; i < 5; i++) {
    state = counter.update(personsFrame(persons), 1000 + i * 100);
  }

  assert.equal(state.source, 'server');
  assert.equal(state.count, 2);
  assert.equal(state.tracks.length, 2);
  assert.ok(state.confidence > 0.5 && state.confidence <= 1);
});

test('drops tracks that stop being reported and settles the count down', () => {
  const counter = new PeopleCounter();
  counter.update(fieldFrame([[6, 6, 0.9]]), 1000);

  // The track expires after trackTtlMs (4 s) unseen; the smoothed count
  // needs two frames after that to settle at zero.
  const gone = fieldFrame([], { presence: false });
  counter.update(gone, 5500);
  const after = counter.update(gone, 6000);

  assert.equal(after.tracks.length, 0);
  assert.equal(after.count, 0);
  assert.equal(after.source, 'none');
});

test('count follows the current frame, not the accumulated tracks', () => {
  const counter = new PeopleCounter();
  const spots = [[-2, 0, -2], [2, 0, 2], [-2, 0, 2], [2, 0, -2]];

  let state;
  spots.forEach((position, i) => {
    state = counter.update(personsFrame([
      { id: 100 + i, confidence: 0.9, position, motion_score: 2 },
    ]), 1000 + i * 100);
  });

  // Four teleporting identities exist, but one person is in the room.
  assert.equal(state.count, 1);
  assert.equal(state.rawCount, 1);
  assert.equal(state.tracks.length, 1);
});

test('keeps one track when the server id is stable across a position jump', () => {
  const counter = new PeopleCounter();
  const first = counter.update(personsFrame([
    { id: 7, confidence: 0.9, position: [-2, 0, -2], motion_score: 2 },
  ]), 1000);
  const second = counter.update(personsFrame([
    { id: 7, confidence: 0.9, position: [2, 0, 2], motion_score: 2 },
  ]), 1300);

  assert.equal(second.count, 1);
  assert.equal(second.tracks.length, 1);
  assert.equal(first.tracks[0].id, second.tracks[0].id);
});

test('reports presence without a located body separately', () => {
  const counter = new PeopleCounter();
  const state = counter.update(fieldFrame([], { presence: true, confidence: 0.7 }), 1000);

  assert.equal(state.source, 'unlocated');
  assert.equal(state.count, 0);
});

test('reset clears tracks and the smoothed count', () => {
  const counter = new PeopleCounter();
  counter.update(fieldFrame([[6, 6, 0.9]]), 1000);
  counter.reset();

  assert.equal(counter.state.count, 0);
  assert.equal(counter.state.tracks.length, 0);
});
