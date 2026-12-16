import test from 'node:test';
import assert from 'node:assert/strict';
import {immutable, type RuntimeSnapshot} from '../src/runtime/contracts.js';
import {Steps} from '../src/runtime/steps.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {toolRunFoldId} from '../src/tui/timeline/fold-id.js';
import {layoutMarkdown} from '../src/tui/timeline/markdown.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {buildStageRows, stageFoldIds, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {overlayView} from '../src/tui/timeline/timeline-overlay.js';

const sessionId = 'four-streams';
const owners = ['logox', 'techne', 'kalon', 'aletheia'] as const;
const now = 1_800_000_000_000;

// A fresh session key bypasses both the previous projection and the checkpoint for this window.
// Cloning also gives every activity, step and message a new identity for the row-level WeakMaps.
function coldSnapshot(snapshot: RuntimeSnapshot, key: string): RuntimeSnapshot {
  const copy = structuredClone(snapshot);
  return immutable({...copy,
    messages: copy.messages.map(message => ({...message, sessionId: key})),
    activities: copy.activities.map(activity => ({...activity, sessionId: key})),
  });
}

function frame(rows: readonly SceneRow[], width: number, hovered: string | null) {
  const ordered = [...new Set(rows.flatMap(row => row.action?.foldId ? [row.action.foldId] : []))];
  assert.deepEqual(stageFoldIds(rows), ordered);
  const encode = (row: SceneRow, i: number) =>
    encodeRow(decorateRow(row, now), i, null, width, row.hover?.foldId === hovered);
  const slice = (anchor: SceneRow | null) => {
    const view = overlayView({rows, width, height: 7, anchor, baseline: 3});
    return {...view, rows: view.rows.map(encode)};
  };
  return {
    scroller: stageScrollerIndex(rows),
    tail: slice(null),
    reading: slice(rows[2] ?? null),
    // Selection and Markdown source positions are prototype getters, invisible to object spread.
    rows: rows.map((row, i) => ({
      ...row, selectionCells: row.selectionCells, sourceCells: row.sourceCells,
      glow: row.glow && {id: row.glow.id, segments: row.glow.paint(1)}, encoded: encode(row, i),
    })),
  };
}

test('four interleaved streams match cold stage rows through tool changes, window switches and history removal', t => {
  t.mock.timers.enable({apis: ['Date'], now});
  const store = new RuntimeStore();
  const checks: Array<() => void> = [];
  const capture = (label: string, view = 'logox', width = 96, folds: Record<string, boolean> = {}, hovered: string | null = null) => {
    store.flush();
    const snapshot = store.getSnapshot();
    const streamed = buildStageRows(snapshot, sessionId, view, width, folds, hovered);
    const rows = buildStageRows(snapshot, sessionId, view, width, folds, hovered, {}, undefined, {}, streamed);
    assert.equal(rows, streamed, label + ' should reuse the exact delivered frame');
    const actual = frame(rows, width, hovered);
    const key = 'cold-' + checks.length;
    // Replay only after the warm sequence so the reference builds cannot evict the caches under test.
    checks.push(() => {
      const cold = coldSnapshot(snapshot, key);
      // Evict the 12 string-keyed Markdown prefixes too, using unrelated sources and widths.
      for (let i = 0; i < 12; i++) layoutMarkdown(key + '/' + i, 220 + i);
      const fresh = buildStageRows(cold, key, view, width, folds, hovered);
      const expected = frame(fresh, width, hovered);
      const where = `${key}: ${label}, ${view} at ${width}`;
      assert.equal(actual.rows.length, expected.rows.length, where);
      actual.rows.forEach((row, i) => assert.deepEqual(row, expected.rows[i], where + ' row ' + i));
      assert.deepEqual(actual.scroller, expected.scroller, where + ' scroller');
      assert.deepEqual(actual.tail, expected.tail, where + ' tail');
      assert.deepEqual(actual.reading, expected.reading, where + ' reading');
    });
    return rows;
  };

  for (const activityId of ['oldest', 'previous']) {
    store.activities.create({sessionId, activityId, ownerId: 'logox', kind: 'director',
      title: activityId, status: 'completed', stage: 'Completed', detail: '', startedAt: now - 9000, finishedAt: now - 8000});
    store.message(sessionId, 'logox', 'user', 'Check ' + activityId, {activityId, inputKind: 'human'});
    store.message(sessionId, 'logox', 'assistant', 'Done.\n\n<synopsis>Checked ' + activityId + '</synopsis>', {activityId});
  }
  for (const ownerId of owners) {
    const activityId = ownerId + '-live';
    const director = ownerId === 'logox';
    store.activities.create({sessionId, activityId, ownerId, title: 'Inspect ' + ownerId,
      status: 'running', stage: 'Replying', detail: '', startedAt: now - 3000,
      ...(director ? {kind: 'director', inputKind: 'human'} as const : {
        kind: 'actor', inputKind: 'director', parentActivityId: 'logox-live', rootActivityId: 'logox-live',
        taskTitle: 'Inspect ' + ownerId, batchId: 'batch',
      } as const)});
    store.message(sessionId, ownerId, 'user', 'Inspect ' + ownerId, {activityId,
      inputKind: director ? 'human' : 'director', ...(!director ? {source: 'logox'} : {})});
  }
  const steps = new Steps(store, {sessionId, activityId: 'techne-live', ownerId: 'techne'});
  const tools = Array.from({length: 8}, (_, i) => {
    const id = steps.tool({id: 'edit-' + i, name: 'Edit',
      arguments: JSON.stringify({file_path: 'file-' + i + '.ts', old_string: 'a', new_string: 'b\nc'})});
    steps.start(id);
    if (i < 7) steps.finish(id, 'completed', 'Edit\nok');
    return id;
  });
  const run = toolRunFoldId(tools[0]!);
  const open = {'techne-live': true, [run]: true};
  const live = capture('running tool', 'techne');
  assert.ok(live.some(row => row.messageId === run && row.text.includes('8 edits')));
  assert.ok(live.some(row => row.text.includes('file-7.ts')), 'the current group shows the running edit');
  capture('nested live run', 'logox', 96, open);
  steps.finish(tools[7]!, 'completed', 'Edit\nok');
  capture('tool settled', 'techne');

  const streams = owners.map(owner => store.message(sessionId, owner, 'assistant', owner + ' reply: ', {activityId: owner + '-live'}));
  assert.ok(capture('finished group', 'techne').some(row => row.messageId === run && row.text.includes('8 edits')));
  capture('expanded group', 'techne', 96, open, run);
  capture('all streams', 'logox', 96, open);
  for (const id of streams) store.appendMessage(id, 'Ready. ');
  capture('one publish for four owners', 'logox', 96, open);
  // The renderer can miss a publication while another window owns the screen.
  // The last append alone must not hide earlier changes in the expanded actor.
  store.appendMessage(streams[1]!, ' First update.');
  store.flush();
  store.appendMessage(streams[0]!, ' Second update.');
  capture('skipped actor publication', 'logox', 96, open);
  store.appendMessage(streams[2]!, ' Third update.');
  capture('preserve another actor transcript', 'logox', 96, open);
  let seed = 0x51a7;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (const [index, part] of ['**bold', '** 中文🙂', '\n\n- item ', 'one\n- two', '\n\nFinal answer.'].entries()) {
    const remaining = [...streams];
    while (remaining.length) {
      const [id] = remaining.splice(Math.floor(random() * remaining.length), 1);
      store.appendMessage(id!, part);
      if (remaining.length && random() < 0.45) capture('partial batch ' + index, 'logox', 96, open);
    }
    capture('batch ' + index, 'logox', 96, open);
    capture('switch ' + index, owners[1 + index % 3]!, 48, open);
  }
  capture('actor before background update', 'techne', 48, open);
  store.appendMessage(streams[2]!, ' Background progress.');
  capture('actor after background update', 'techne', 48, open);
  capture('fold actor');
  capture('narrow open actor', 'logox', 42, open, 'techne-live');
  capture('restore width', 'logox', 96, open);
  for (const owner of ['kalon', 'techne', 'aletheia', 'logox']) {
    store.activities.update(sessionId, owner + '-live', {status: 'completed', stage: 'Completed'});
    capture('finished ' + owner, 'logox', 96, open);
  }
  for (const activityId of ['next', 'last']) {
    store.activities.create({sessionId, activityId, ownerId: 'logox', kind: 'director',
      title: activityId, status: 'completed', stage: 'Completed', detail: '', startedAt: now - 500, finishedAt: now});
    store.message(sessionId, 'logox', 'user', 'Check ' + activityId, {activityId, inputKind: 'human'});
    store.message(sessionId, 'logox', 'assistant', 'Reviewed.', {activityId});
    capture('extend settled prefix ' + activityId, 'logox', 96, open);
  }
  store.purgeActivity(sessionId, 'oldest');
  assert.ok(!capture('trim prefix', 'logox', 96, open).some(row => row.text.includes('oldest')));
  capture('return after trim', 'techne', 48, open);
  store.clearTimeline(sessionId);
  capture('cleared');
  for (const check of checks) check();
});
