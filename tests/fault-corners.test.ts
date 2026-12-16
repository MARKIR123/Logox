import {formatRetryNotice, type RetryNotice} from '../src/runtime/retry-notice.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {palette} from '../src/tui/appearance/theme.js';
import {rowText} from './tool-fixture.js';

/** The `⎿` result corner means "the result of the row above": every error, denial and cancellation is drawn there, once. */
const lines = (rows: readonly SceneRow[]) => rows.map(row => rowText(row).replace(/\s+/g, ' ').replace(/^[│ ]+/, '').trim());
const cornerColor = (rows: readonly SceneRow[]) => rows.find(row => rowText(row).includes('⎿'))?.segments?.find(segment => /Error|Denied|Cancelled/.test(segment.text))?.color;

function call(name: string, args: Record<string, unknown>, result: string, state: 'completed' | 'failed' | 'cancelled', disposition?: 'denied' | 'error', exitCode?: number) {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  const id = steps.tool({id: 'c1', name, arguments: JSON.stringify(args)});
  steps.start(id); steps.finish(id, state, name + '\n' + result, disposition, undefined, undefined,
    exitCode === undefined ? undefined : {command: {state: 'exited', exitCode, outputStart: 13}});
  return {id, rows: (folds: Record<string, boolean> = {}) => buildStageRows(store.getSnapshot(), 's', 'logox', 100, folds, null)};
}

test('a failed tool call draws one `⎿ Error · reason` corner under its row, folded and open, with no second copy of the reason', () => {
  const f = call('WebFetch', {url: 'https://example.com/x'}, 'Failed to fetch https://example.com/x: HTTP 404 Not Found', 'failed', 'error');
  for (const open of [false, true]) {
    const text = lines(f.rows({[f.id]: open}));
    const row = text.findIndex(line => line.includes('WebFetch'));
    assert.match(text[row + 1]!, /^⎿ Error · Failed to fetch .*HTTP 404/);
    assert.equal(text.filter(line => line.includes('HTTP 404')).length, 1, 'the reason appears once');
    assert.ok(!text[row]!.includes('HTTP 404'), 'the title row carries no reason');
  }
  assert.equal(cornerColor(f.rows()), palette.error);
});

test('a multi-line failure expands from its corner (fold `<id>-fault`) and shows the reason once', () => {
  const f = call('WebFetch', {url: 'https://example.com/x'}, 'Boom happened\nsecond detail line\nthird detail line', 'failed', 'error');
  const folded = lines(f.rows());
  assert.ok(folded.some(line => /^⎿ Error · Boom happened/.test(line)));
  assert.ok(!folded.some(line => line.includes('second detail line')));
  const open = lines(f.rows({[f.id + '-fault']: true}));
  assert.ok(open.some(line => /^⎿ Error\s+▾$/.test(line)), 'expanded: the corner keeps the label and `▾`');
  for (const part of ['Boom happened', 'second detail line', 'third detail line']) assert.equal(open.filter(line => line.includes(part)).length, 1, part);
  const toggle = f.rows().find(row => rowText(row).includes('⎿'))!;
  assert.ok(toggle.hits?.some(hit => hit.action.kind === 'toggle_fold' && hit.action.foldId === f.id + '-fault'));
});

test('a denied call is `⎿ Denied · reason` and a cancelled one `⎿ Cancelled`, warning and muted respectively', () => {
  const denied = call('Shell', {command: 'rm -rf x'}, 'Operation denied. The user said why: "too risky"', 'failed', 'denied');
  assert.ok(lines(denied.rows()).some(line => line.startsWith('⎿ Denied') && !line.includes('by user')));
  assert.equal(cornerColor(denied.rows()), palette.warning);
  const cancelled = call('WebFetch', {url: 'https://example.com/x'}, 'Cancelled by user', 'cancelled');
  const text = lines(cancelled.rows({[cancelled.id]: true}));
  assert.ok(text.includes('⎿ Cancelled'));
  assert.notEqual(cornerColor(cancelled.rows()), palette.error);
});

test('a non-zero Shell exit keeps its output; the failure is in the corner folded and in the header open', () => {
  const f = call('Shell', {command: 'make'}, 'Exit code: 2\nlinker exploded', 'failed', 'error', 2);
  assert.ok(lines(f.rows({[f.id]: false})).some(line => /^⎿ Error · Exit 2/.test(line)));
  const open = lines(f.rows({[f.id]: true}));
  assert.ok(open.some(line => /Shell\(make\).* · Error · Exit 2/.test(line)) && !open.some(line => line.startsWith('⎿')));
  assert.ok(open.some(line => line.includes('linker exploded')), 'the output is still the body');
});

test('an actor card shows its failure reason exactly once, in the closing corner, open or folded', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'ta', ownerId: 'techne', kind: 'actor', title: 'techne', status: 'running', stage: 'x', detail: '', startedAt: 1000});
  store.message('s', 'techne', 'user', 'Task.', {activityId: 'ta', inputKind: 'director'});
  store.activities.update('s', 'ta', {status: 'failed', detail: 'Failure reason: provider quota exhausted\nmore detail', finishedAt: 5000});
  for (const open of [false, true]) {
    const text = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 110, {ta: open}, null));
    assert.equal(text.filter(line => line.includes('provider quota exhausted')).length, 1, open ? 'open' : 'folded');
    assert.ok(text.some(line => /^⎿ Failed · provider quota exhausted/.test(line)));
  }
  const expanded = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 110, {ta: true, 'ta-result-fault': true}, null));
  assert.equal(expanded.filter(line => line.includes('provider quota exhausted')).length, 1);
  assert.equal(expanded.filter(line => line.includes('more detail')).length, 1);
});

test('a network retry stays a process row and never uses a corner', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const networkNotice: RetryNotice = {kind: 'retry', attempt: 1, max: 5, reason: 'Connection interrupted'};
  store.message('s', 'logox', 'system', formatRetryNotice(networkNotice), {activityId: 'main', networkNotice});
  const text = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null));
  assert.ok(text.some(line => line.includes('Retrying') || line.includes('Reconnecting')));
  assert.ok(!text.some(line => line.includes('⎿')));
});
