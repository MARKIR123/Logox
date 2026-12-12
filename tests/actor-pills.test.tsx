import test from 'node:test';
import assert from 'node:assert/strict';
import {computeActivePills} from '../src/tui/status/actor-pills.js';
import {mixHex} from '../src/tui/appearance/colors.js';
import {palette} from '../src/tui/appearance/theme.js';

const roles = {kalon: {name: 'Kalon', color: '#e8a8dc'}, techne: {name: 'Techne', color: '#e5b567'}};

test('marks keep activation order, docking the newest on the right', () => {
  const activities = [
    {activityId: 'a1', ownerId: 'kalon', status: 'waiting_input', sessionId: 's'},
    {activityId: 'a2', ownerId: 'techne', status: 'waiting_input', sessionId: 's'},
  ];
  const pills = computeActivePills(activities as any, 's', roles as any, 0, 100, ['kalon', 'techne']);
  assert.deepEqual(pills.map(pill => pill.ownerId), ['kalon', 'techne']);
  assert.equal(pills[1]!.endX, 100);
  assert.ok(pills[0]!.startX < pills[1]!.startX);
});

test('running and queued actors have no mark; only what the person can act on shows', () => {
  const activities = [
    {activityId: 'a1', ownerId: 'kalon', status: 'running', sessionId: 's'},
    {activityId: 'a2', ownerId: 'techne', status: 'queued', sessionId: 's'},
  ];
  assert.deepEqual(computeActivePills(activities as any, 's', roles as any, 0, 100, ['kalon', 'techne']), []);
});

test('marks are plain text in the semantic tone, tinted only under the pointer', () => {
  const [question] = computeActivePills([{activityId: 'a1', ownerId: 'kalon', status: 'waiting_input', sessionId: 's'}] as any, 's', roles as any, 0, 100, ['kalon']);
  assert.equal(question!.fg, palette.warning);
  assert.equal(question!.hoverBg, mixHex(palette.warning, palette.bg, 0.2));
  const [jobs] = computeActivePills([], 's', roles as any, 0, 100, [], {jobs: {count: 2, oldestMs: 660_000}});
  assert.equal(jobs!.fg, palette.muted);
  assert.equal(jobs!.name, '2 jobs 11m');
});
