import test from 'node:test';
import assert from 'node:assert/strict';
import {FenwickTree, MAX_MATERIALIZED_BLOCKS, RowDocument, type TimelineBlock} from '../src/tui/timeline/row-document.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {viewport} from '../src/tui/timeline/viewport.js';
import {foldStickyIndex, stickyIndex, unseenCount} from '../src/tui/timeline/timeline-overlay.js';
import {currentRoundIndex, scrollerIndexFromRows} from '../src/tui/timeline/scroller-geometry.js';
import {restingLayout} from '../src/tui/timeline/scroller-lens.js';
import {contentPoint, selectionRange} from '../src/tui/timeline/selection.js';
import {copySelectedRows} from '../src/tui/timeline/use-reading.js';
import {buildStageDocument} from '../src/tui/timeline/stage.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {ownerColor} from '../src/tui/appearance/actor-style.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {messageFrame} from '../src/runtime/message-frame.js';
import {activeTheme, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';

test('binary lifting inverts every prefix across zero heights, updates, truncate and growth', () => {
  let seed = 83417;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const heights = Array.from({length: 10_000}, () => random(12));
  const tree = new FenwickTree(heights);
  function verify() {
    let y = 0;
    assert.equal(tree.length, heights.length);
    for (const [i, height] of heights.entries()) {
      assert.equal(tree.heightAt(i), height);
      assert.equal(tree.prefixSum(i), y);
      for (let offset = 0; offset < height; offset++) {
        const hit = tree.blockAtRow(y++);
        assert.equal(hit.blockIndex, i);
        assert.equal(hit.offsetInBlock, offset);
      }
    }
    assert.equal(tree.totalHeight(), y);
    assert.deepEqual(tree.blockAtRow(y), {blockIndex: heights.length, offsetInBlock: 0});
  }
  verify();
  for (let k = 0; k < 30_000; k++) {
    const i = random(heights.length);
    tree.setHeight(i, heights[i] = random(15));
  }
  verify();
  tree.truncate(heights.length = 8134);
  tree.grow(10_200, 3);
  while (heights.length < tree.length) heights.push(3);
  verify();
  heights.length = 0;
  tree.reset(heights);
  verify();
  tree.grow(25, 1);
  heights.push(...Array(25).fill(1));
  tree.reset(heights);
  verify();
});

function block(i: number, draw: (i: number, width: number) => number): TimelineBlock {
  return {
    id: String(i), messageId: String(i >> 1), roundIndex: Math.floor(i / 10), turnStart: i % 10 === 0, estimatedHeight: 1,
    materialize: width => Array.from({length: draw(i, width)}, (_, line): SceneRow => ({
      messageId: String(i >> 1), line, text: String(i), tone: 'body', railColor: '', gutterCols: 0, softWrap: false, noSelect: false,
    })),
  };
}

test('20k blocks: scroll, distant pins, unseen and selection match flat rows without touching unrelated blocks', () => {
  const calls: number[] = [];
  const flat = Array.from({length: 20_000}, (_, i): SceneRow => ({
    messageId: i === 0 ? 'q-who' : i === 1 ? 'q' : i === 100 ? 'peer' : i > 100 && i < 12_000 ? 'peer-body-' + i : 'm' + i,
    ...(i === 0 && {turnStart: true}), ...(i === 100 && {foldHead: 'peer-more'}),
    line: 0, text: 'Line ' + i, railColor: '', gutterCols: 0, tone: 'body', softWrap: false, noSelect: false,
  }));
  const doc = new RowDocument(flat.map((row, i) => ({
    id: String(i), messageId: row.messageId, turnStart: !!row.turnStart, foldHead: !!row.foldHead,
    roundIndex: 0, estimatedHeight: 1, materialize() {calls.push(i); return [row];},
  })), 100);
  for (const y of [0, 1, 100, 101, 10_000, 12_000, 19_900]) {
    assert.equal(stickyIndex(doc, y), stickyIndex(flat, y));
    assert.equal(foldStickyIndex(doc, y), foldStickyIndex(flat, y));
    assert.equal(unseenCount(doc, y), unseenCount(flat, y));
  }
  assert.deepEqual(calls, []);
  const anchor = {messageId: flat[10_003]!.messageId, line: 0, screenOffset: 3};
  assert.deepEqual(viewport(doc, 32, anchor), viewport(flat, 32, anchor));
  assert.deepEqual(calls.sort((a, b) => a - b), Array.from({length: 192}, (_, i) => 9920 + i));
  const selection = {anchor: {...contentPoint(flat, 10_006, 4), rowIndex: 17}, focus: {...contentPoint(flat, 10_003, 2), rowIndex: 19_000}};
  assert.deepEqual(selectionRange(doc, selection), selectionRange(flat, selection));
  doc.clearMaterialized();
  calls.length = 0;
  const expected = copySelectedRows(flat, selection, 0, false);
  assert.ok(expected.includes('Line 10004'));
  assert.equal(copySelectedRows(doc, selection, 0, false), expected);
  assert.deepEqual(calls.sort((a, b) => a - b), [10003, 10004, 10005, 10006]);
  doc.replaceTail(10_000, []);
  assert.equal(unseenCount(doc, 9900), 100);
  doc.replaceTail(50, []);
  assert.deepEqual(doc.foldHeadBlocks, []);
});

test('only appearance invalidation preserves nested anchors across a cache miss', () => {
  let child = 'old';
  const doc = new RowDocument([{id: 'card', messageId: 'card', roundIndex: 0, estimatedHeight: 1,
    materialize: () => [{messageId: child, line: 0, text: child, tone: 'body', railColor: '', gutterCols: 0, softWrap: false, noSelect: false}],
  }], 90);
  doc.blockRows(0);
  doc.invalidateBlockAppearance(0);
  assert.equal(doc.blockFor('old'), 0);
  child = 'new';
  doc.invalidate(0);
  assert.equal(doc.blockFor('old'), undefined);
  doc.blockRows(0);
  assert.equal(doc.blockFor('new'), 0);
  doc.replaceTail(0, []);
  assert.equal(doc.blockFor('new'), undefined);
});

test('split message anchors, local fold spans and stale selection hints resolve in their own blocks', () => {
  const flat = Array.from({length: 12}, (_, line): SceneRow => ({
    messageId: line === 3 ? 'gap' : 'part', line, text: 'part ' + line, tone: 'body',
    ...(line === 5 && {foldHead: 'part-more'}), railColor: '', gutterCols: 0, softWrap: false, noSelect: false,
  }));
  const doc = new RowDocument([flat.slice(0, 3), flat.slice(3, 4), flat.slice(4)].map((part, i) => ({
    id: String(i), messageId: part[0]!.messageId, roundIndex: 0, estimatedHeight: part.length, materialize: () => part,
  })), 90);
  for (const line of [1, 4, 7, 99]) {
    const anchor = {messageId: 'part', line, screenOffset: 1};
    assert.deepEqual(viewport(doc, 3, anchor), viewport(flat, 3, anchor));
  }
  assert.equal(foldStickyIndex(doc, 10), foldStickyIndex(flat, 10));
  const selection = {anchor: contentPoint(flat, 1, 1), focus: {...contentPoint(flat, 8, 2), rowIndex: 2}};
  assert.deepEqual(selectionRange(doc, selection), selectionRange(flat, selection));
});

test('dense scroller finds the current round and merged ranges with bounded round reads', () => {
  const flat = Array.from({length: 20_000}, (_, i): SceneRow => ({
    messageId: 'id' + i, line: 0, turnStart: true, tone: 'header', railColor: '', text: '', gutterCols: 0, softWrap: false, noSelect: true,
  }));
  const reference = scrollerIndexFromRows(flat);
  let reads = 0;
  const index = {totalRows: flat.length, rounds: reference.rounds.map(round => ({
    ...round, get startRow() {reads++; return round.startRow;},
  }))};
  for (const y of [0, 65, 10_002, 19_980]) assert.equal(currentRoundIndex(index, y, 32), currentRoundIndex(reference, y, 32));
  assert.ok(reads < 64);
  const layout = restingLayout(index, 32, 10_000);
  assert.ok(reads < 600);
  for (const [y, station] of layout.nodes) {
    assert.equal(layout.roundToRow(station.startIndex), y);
    assert.equal(layout.roundToRow(station.endIndex), y);
  }
});

test('20k blocks draw just the window, reuse overlaps, evict old rows and rescale without layout', t => {
  const calls: number[] = [];
  const doc = new RowDocument(Array.from({length: 20_000}, (_, i) => block(i, (index, width) => {
    calls.push(index);
    return 120 / width;
  })), 120);
  assert.equal(doc.blockByMessageId.get('5000'), 10_000);
  assert.equal(doc.lastBlockByMessageId.get('5000'), 10_001);
  assert.equal(doc.roundStartBlocks[1000], 10_000);
  assert.equal(doc.materializeWindow(10_000, 40), 0);
  assert.deepEqual(calls.sort((a, b) => a - b), Array.from({length: 200}, (_, i) => 9920 + i));
  assert.equal(doc.sliceRows(10_000, 40).at(-1)?.text, '10039');
  assert.equal(doc.rowAt(-1), undefined);
  assert.equal(doc.rowAt(doc.length), undefined);
  doc.materializeWindow(10_001, 40);
  assert.equal(calls.length, 201);
  for (let i = 0; i < 20_000; i += 500) {
    doc.materializeWindow(i, 40);
    assert.ok(doc.materializedCount <= MAX_MATERIALIZED_BLOCKS);
  }
  assert.equal(doc.materializedCount, 400);
  calls.length = 0;
  doc.rowAt(0);
  assert.deepEqual(calls, [0]);
  calls.length = 0;
  const start = performance.now();
  doc.rescaleForWidth(60);
  t.diagnostic('20k width rescale in ms: ' + (performance.now() - start).toFixed(3));
  assert.equal(doc.length, 40_000);
  assert.equal(doc.materializedCount, 0);
  assert.equal(calls.length, 0);
  assert.equal(doc.rowAt(20_001)?.line, 1);
  assert.deepEqual(calls, [10_000]);
});

test('height corrections pin the first visible line, including a shrinking overscan and a growing tail', () => {
  const doc = new RowDocument(Array.from({length: 200}, (_, i) => block(i, () => i === 98 ? 6 : i === 97 ? 0 : 1)), 80);
  const delta = doc.materializeWindow(100, 5, 10);
  assert.equal(delta, 4);
  assert.equal(doc.rowAt(100 + delta)?.text, '100');
  assert.equal(doc.materializeWindow(104, 5), 0);
  const first = doc.rowAt(104);
  doc.replaceTail(199, [block(199, () => 8), block(200, () => 1)]);
  assert.equal(doc.materializeWindow(doc.length, 0, 10), 7);
  assert.equal(doc.rowAt(104), first);
  assert.equal(doc.roundStartBlocks.at(-1), 200);
  assert.equal(doc.lastBlockByMessageId.get('99'), 199);
  doc.replaceTail(199, []);
  assert.equal(doc.roundStartBlocks.at(-1), 190);
  assert.equal(doc.lastBlockByMessageId.get('99'), 198);
  assert.equal(doc.blockByMessageId.has('100'), false);
});

test('FenwickTree.rescale keeps measured zero-row blocks at zero', () => {
  const tree = new FenwickTree([0, 4, 0, 2, 0]);
  tree.rescale(2);
  assert.deepEqual([0, 1, 2, 3, 4].map(i => tree.heightAt(i)), [0, 8, 0, 4, 0]);
  assert.equal(tree.totalHeight(), 12);
  tree.rescale(0.25);
  assert.deepEqual([0, 1, 2, 3, 4].map(i => tree.heightAt(i)), [0, 2, 0, 1, 0]);
  assert.equal(tree.totalHeight(), 3);
  assert.deepEqual(tree.blockAtRow(0), {blockIndex: 1, offsetInBlock: 0});
  assert.deepEqual(tree.blockAtRow(2), {blockIndex: 3, offsetInBlock: 0});
});

test('reused companion-window RowDocument repaints tool group, header and footer ANSI on theme switch', () => {
  const previousPalette = {...palette};
  const previousTheme = activeTheme();
  const store = new RuntimeStore();
  const sessionId = 'theme-reuse';
  const startedAt = 1800000000000;
  store.activities.create({
    sessionId, ownerId: 'techne', activityId: 'act-1', kind: 'actor', inputKind: 'human',
    stage: 'Completed', detail: '', title: 'Inspect files', status: 'completed',
    startedAt, finishedAt: startedAt + 1200,
  });
  store.message(sessionId, 'techne', 'user', 'Check the module', {time: startedAt, activityId: 'act-1', inputKind: 'human'});
  store.message(sessionId, 'techne', 'notice', 'Read', {
    time: startedAt + 100, activityId: 'act-1', kind: 'tool',
    step: {title: 'Read', state: 'completed', elapsedMs: 12, call: {id: 'r1', name: 'Read', arguments: JSON.stringify({file_path: 'a.ts'})}},
  });
  store.message(sessionId, 'techne', 'notice', 'Read', {
    time: startedAt + 200, activityId: 'act-1', kind: 'tool',
    step: {title: 'Read', state: 'completed', elapsedMs: 15, call: {id: 'r2', name: 'Read', arguments: JSON.stringify({file_path: 'b.ts'})}},
  });
  store.message(sessionId, 'techne', 'assistant', 'Reviewed both files.', {time: startedAt + 900, activityId: 'act-1'});
  const snapshot = store.getSnapshot();
  try {
    applyThemePreset('logox-dark');
    const viewColorBefore = ownerColor('techne');
    const doc1 = buildStageDocument(snapshot, sessionId, 'techne', 100, {}, null, {});
    doc1.materializeWindow(0, doc1.length + 20, 0);
    const rowsBefore = doc1.sliceRows(0, doc1.length);
    const ansiBefore = rowsBefore.map((row, i) => encodeRow(row, i, null, 100));
    const toolIdx = rowsBefore.findIndex(row => row.hover?.foldId?.endsWith('-run') || row.hover?.foldId?.endsWith('-group'));
    const userHeaderIdx = rowsBefore.findIndex(row => row.turnStart);
    const headerIdx = rowsBefore.findIndex(row => row.text.includes('Techne'));
    const footerIdx = rowsBefore.findIndex(row => row.messageId.endsWith('-footer'));
    const proseIdx = rowsBefore.findIndex(row => row.text.includes('Reviewed both files.'));
    assert.ok(toolIdx >= 0, 'expected collapsed tool group row');
    assert.ok(userHeaderIdx >= 0, 'expected user turn header row');
    assert.ok(headerIdx >= 0, 'expected Techne speaker header row');
    assert.ok(footerIdx >= 0, 'expected round footer row');
    assert.ok(proseIdx >= 0, 'expected assistant prose row');

    applyThemePreset('tokyo-night');
    assert.equal(ownerColor('techne'), viewColorBefore, 'companion viewColor stays constant across dark themes');
    const doc2 = buildStageDocument(snapshot, sessionId, 'techne', 100, {}, null, {}, undefined, {}, doc1);
    assert.equal(doc2, doc1, 'theme switch should reuse the mounted RowDocument');
    doc2.materializeWindow(0, doc2.length + 20, 0);
    const rowsAfter = doc2.sliceRows(0, doc2.length);
    const ansiAfter = rowsAfter.map((row, i) => encodeRow(row, i, null, 100));

    assert.match(ansiAfter[toolIdx]!, /\x1b\[38;2;/, 'encoded tool group row contains RGB ANSI SGR');
    assert.notEqual(ansiAfter[toolIdx], ansiBefore[toolIdx], 'tool group ANSI should update for the new theme');
    assert.notEqual(ansiAfter[userHeaderIdx], ansiBefore[userHeaderIdx], 'turn header ANSI should update for the new theme');
    assert.notEqual(ansiAfter[footerIdx], ansiBefore[footerIdx], 'round footer ANSI should update for the new theme');
    assert.notEqual(ansiAfter[proseIdx], ansiBefore[proseIdx], 'assistant prose ANSI should update for the new theme');
    assert.equal(rowsAfter[footerIdx]?.color, palette.muted, 'round footer should use the new muted token');
  } finally {
    applyTheme(previousPalette);
    setActiveTheme(previousTheme);
  }
});

test('delivery reportReceipt in buildStageDocument reads MessageFrame without flattening snapshot.messages', () => {
  const store = new RuntimeStore();
  const sessionId = 'receipt-no-flatten';
  const startedAt = 1800000000000;
  store.activities.create({
    sessionId, ownerId: 'techne', activityId: 'child-1', kind: 'actor', inputKind: 'director',
    stage: 'Done', detail: '', title: 'Edit helper', status: 'completed',
    startedAt, finishedAt: startedAt + 500,
  });
  store.message(sessionId, 'techne', 'notice', 'Edit', {
    time: startedAt + 100, activityId: 'child-1', kind: 'tool',
    step: {
      title: 'Edit', state: 'completed', elapsedMs: 20,
      call: {id: 'e1', name: 'Edit', arguments: JSON.stringify({file_path: 'src/helper.ts'})},
      facts: {file: {path: 'src/helper.ts', kind: 'edit', stats: {added: 5, removed: 2}}},
    },
  });
  store.message(sessionId, 'logox', 'user', '[Report from techne · Edit helper]\nUpdated helper cleanly.', {
    time: startedAt + 600, inputKind: 'collaboration', source: 'techne', reportOf: 'child-1',
  });
  const snapshot = store.getSnapshot();
  const doc = buildStageDocument(snapshot, sessionId, 'logox', 100, {}, null, {});
  doc.materializeWindow(0, doc.length + 20, 0);
  const rows = doc.sliceRows(0, doc.length);
  assert.ok(rows.some(row => row.text.includes('Updated helper cleanly.')), 'receipt conclusion rendered');
  assert.ok(rows.some(row => row.text.includes('helper.ts +5 −2')), 'receipt file facts rendered from MessageFrame');
  assert.equal(messageFrame(snapshot).materialized, false, 'receipt rendering must not flatten snapshot.messages');
});
