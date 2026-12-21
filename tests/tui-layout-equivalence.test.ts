import {recordEdit} from '../src/tools/WriteTool/record.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {viewport} from '../src/tui/timeline/viewport.js';
import {overlayView} from '../src/tui/timeline/timeline-overlay.js';
import {RowDocument, type TimelineBlock} from '../src/tui/timeline/row-document.js';
import {buildStageDocument, buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {presentedSegments} from '../src/tui/timeline/row-presentation.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {applyThemePreset, loadThemePresets} from '../src/config/theme-presets.js';
import {extractSelection} from '../src/tui/timeline/viewport.js';
import {contentPoint, selectionRange, type ContentSelection} from '../src/tui/timeline/selection.js';
import {layoutMarkdown} from '../src/tui/timeline/markdown.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';

loadThemePresets();

function buildFixtureStore(sessionId = 'golden-s') {
  const store = new RuntimeStore();
  let clock = 1_700_000_000_000;

  // Round 1: user prompt + thinking + Read/Grep group + Edit + Shell + companion card + rich markdown + synopsis
  const r1 = 'dir-1';
  store.activities.create({
    sessionId, activityId: r1, ownerId: 'logox', kind: 'director',
    title: 'Inspect timeline layout', status: 'completed', stage: 'Completed', detail: 'Done',
    inputKind: 'human', startedAt: clock, finishedAt: clock + 9000,
  });
  store.message(sessionId, 'logox', 'user', 'Check 中文🙂 wrapping and Edit diffs across widths.', {
    activityId: r1, inputKind: 'human', time: clock += 100,
  });
  store.message(sessionId, 'logox', 'assistant', 'Thinking through layout invariants and width clipping.\nSecond line of thought.', {
    activityId: r1, kind: 'thinking', time: clock += 200,
    step: {title: 'Thinking', state: 'completed', elapsedMs: 1200, groupId: 'think-1'},
  });
  const readCall = {id: 'c-read', name: 'Read', arguments: JSON.stringify({file_path: 'src/a.ts'})};
  store.message(sessionId, 'logox', 'notice', 'Read\n1: export const a = 1;\n2: export const b = 2;\n', {
    activityId: r1, kind: 'tool', time: clock += 100,
    step: {title: 'Read', state: 'completed', elapsedMs: 40, callId: readCall.id, call: readCall},
  });
  const grepCall = {id: 'c-grep', name: 'Grep', arguments: JSON.stringify({pattern: 'export', path: 'src'})};
  store.message(sessionId, 'logox', 'notice', 'Grep\nsrc/a.ts:1:export const a = 1;\n', {
    activityId: r1, kind: 'tool', time: clock += 100,
    step: {title: 'Grep', state: 'completed', elapsedMs: 55, callId: grepCall.id, call: grepCall},
  });
  const editCall = {
    id: 'c-edit', name: 'Edit',
    arguments: JSON.stringify({
      file_path: 'nonexistent-fixture-file.ts',
      old_string: 'const x = 1;\nconst y = 2;\nconst z = 3;',
      new_string: 'const x = 1;\nconst y = 20;\nconst w = 4;\nconst z = 3;',
    }),
  };
  const {file_path, old_string, new_string} = JSON.parse(editCall.arguments);
  const editMsgId = store.message(sessionId, 'logox', 'notice', 'Edit\nUpdated nonexistent-fixture-file.ts', {
    activityId: r1, kind: 'tool', time: clock += 100,
    step: {title: 'Edit', state: 'completed', elapsedMs: 85, callId: editCall.id, call: editCall,
      facts: {file: recordEdit(file_path, old_string, [{start: 0, end: old_string.length}], new_string)}},
  });

  // Companion activity in round 1
  const compId = 'techne-1';
  store.activities.create({
    sessionId, activityId: compId, ownerId: 'techne', kind: 'actor',
    title: 'Verify rendering', taskTitle: 'Verify rendering', status: 'completed', stage: 'Completed',
    detail: 'All checks pass.', parentActivityId: r1, rootActivityId: r1, batchId: 'b1', inputKind: 'director',
    startedAt: clock += 100, finishedAt: clock + 3200,
    summary: {title: 'Verified rendering', report: 'All checks pass.', source: 'model'},
  });
  store.message(sessionId, 'techne', 'user', 'Verify rendering', {activityId: compId, inputKind: 'director', source: 'logox', time: clock += 50});
  store.message(sessionId, 'techne', 'assistant', 'Verified **all** widths cleanly.', {activityId: compId, time: clock += 100});

  const md = [
    'Summarizing layout checks',
    '# Heading 标题',
    '',
    'Paragraph with **bold**, *italic*, `inline code`, [link](https://example.com), and 中文宽字符🙂 wrapping.',
    '',
    '| Col A | Col B |',
    '| --- | ---: |',
    '| alpha | 123 |',
    '| 中文 | 456 |',
    '',
    '```ts',
    'export function add(a: number, b: number) { return a + b; }',
    '```',
    '',
    '- bullet one',
    '- bullet two',
    '',
    '<synopsis>',
    'title: Layout verified',
    'summary: Checked headings, tables, code blocks, CJK, and tool cards.',
    '</synopsis>',
  ].join('\n');
  store.message(sessionId, 'logox', 'assistant', md, {activityId: r1, time: clock += 300});

  // Round 2: live streaming round
  const r2 = 'dir-2';
  store.activities.create({
    sessionId, activityId: r2, ownerId: 'logox', kind: 'director',
    title: 'Second round', status: 'running', stage: 'Replying', detail: '', inputKind: 'human', startedAt: clock += 500,
  });
  store.message(sessionId, 'logox', 'user', 'Now stream a reply.', {activityId: r2, inputKind: 'human', time: clock += 100});
  const liveMsgId = store.message(sessionId, 'logox', 'assistant', 'Streaming start: ', {activityId: r2, time: clock += 100});

  return {store, sessionId, editMsgId, compId, liveMsgId};
}

function renderEncoded(store: RuntimeStore, sessionId: string, width: number, folds: Record<string, boolean>, hovered: string | null) {
  const rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', width, folds, hovered);
  return {
    rows,
    encoded: rows.map((row, index) => encodeRow(row, index, null, width, hovered !== null && (row as SceneRow).hover?.foldId === hovered)),
  };
}

test('windowed layouts match eager cells, folds, selection, round geometry, streaming and theme changes', () => {
  const {store, sessionId, editMsgId, compId} = buildFixtureStore('document-equivalence');
  const tool = (name: string, args: object, text: string) => {
    const call = {id: name, name, arguments: JSON.stringify(args)};
    return store.message(sessionId, 'logox', 'notice', text, {activityId: 'dir-2', kind: 'tool',
      step: {title: name, call, callId: name, state: 'completed', elapsedMs: 40}});
  };
  const planId = tool('Plan', {op: 'create', title: 'Review'}, 'Plan p1 "Review" [active] 0/1 accepted\n  1 Review [ready] techne');
  const sendId = tool('SendMessage', {type: 'ask', to: 'techne', message: 'Review the changes'}, 'Sent');
  store.message(sessionId, 'logox', 'notice', 'Saved changes', {activityId: 'dir-2'});
  const last = store.message(sessionId, 'logox', 'assistant', 'Reviewing the changes', {activityId: 'dir-2'});
  let doc: RowDocument | undefined;
  function compare(width: number, expanded: boolean) {
    const folds = {[editMsgId]: expanded, [compId]: expanded, [planId]: expanded, [sendId]: expanded};
    const snapshot = store.getSnapshot();
    const full = buildStageRows(snapshot, sessionId, 'logox', width, folds, null);
    doc = buildStageDocument(snapshot, sessionId, 'logox', width, folds, null, undefined, undefined, undefined, doc);
    const encode = (rows: readonly SceneRow[]) => rows.map((row, i) => encodeRow(row, i, null, width, false));
    const bottom = viewport(doc, 9, null);
    assert.deepEqual(encode(bottom.rows), encode(full.slice(-9)));
    for (const start of [0, Math.floor(full.length / 2), full.length - 9]) {
      const anchor = {messageId: '__top__', line: start};
      const actual = overlayView({rows: doc, height: 9, width, anchor});
      const expected = overlayView({rows: full, height: 9, width, anchor});
      assert.deepEqual(encode(actual.rows), encode(expected.rows));
      assert.deepEqual(encode(doc.sliceRows(start, 9)), encode(full.slice(start, start + 9)));
    }
    const measured = doc.sliceRows(0, Infinity);
    assert.deepEqual(measured.map(row => row.messageId), full.map(row => row.messageId));
    assert.deepEqual(encode(measured), encode(full));
    const selection = {anchor: contentPoint(full, 1, 5), focus: contentPoint(full, full.length - 1, 10)};
    assert.deepEqual(selectionRange(doc, selection), selectionRange(full, selection));
    assert.equal(stageScrollerIndex(doc)?.totalRows, full.length);
    assert.deepEqual(JSON.parse(JSON.stringify(stageScrollerIndex(doc)?.rounds)), JSON.parse(JSON.stringify(stageScrollerIndex(full)?.rounds)));
    return doc;
  }
  try {
    applyThemePreset('logox-dark');
    compare(140, false);
    compare(80, true);
    compare(40, true);
    applyThemePreset('tokyo-night');
    const before = compare(40, true);
    const first = before.rowAt(0);
    store.appendMessage(last, ' **finished**');
    store.flush();
    const after = compare(40, true);
    assert.equal(before, after);
    assert.equal(after.rowAt(0), first);
  } finally {
    applyThemePreset('logox-dark');
  }
});

test('a distant anchored window keeps the same text through resize without laying out intervening history', () => {
  const store = new RuntimeStore(), session = 'windowed-history';
  const ids: string[] = [];
  store.batch(() => {
    for (let i = 0; i < 2500; i++) {
      store.message(session, 'logox', 'user', 'Review ' + i, {inputKind: 'human'});
      ids.push(store.message(session, 'logox', 'assistant', 'Result ' + i + '\n\n' + 'Wrapped 中文 text '.repeat(9)));
    }
  });
  const snapshot = store.getSnapshot();
  const doc = buildStageDocument(snapshot, session, 'logox', 100, {}, null);
  assert.equal(doc.materializedCount, 0);
  const bottom = viewport(doc, 25, null);
  assert.equal(bottom.rows.at(-1)?.messageId, ids.at(-1));
  assert.ok(doc.materializedCount <= 108);
  const anchor = {messageId: ids[1200]!, line: 0, sourceOffset: 0};
  for (const width of [100, 48, 140]) {
    const resized = buildStageDocument(snapshot, session, 'logox', width, {}, null, undefined, undefined, undefined, doc);
    assert.equal(resized, doc);
    const view = viewport(doc, 25, anchor);
    assert.equal(view.rows[0]?.text, 'Result 1200');
    assert.equal(view.rows.length, 25);
    assert.equal(viewport(doc, 25, anchor).start, view.start);
    assert.ok(doc.materializedCount <= 300);
    assert.equal(doc.blocks[doc.blockByMessageId.get(ids[300]!)!]!.measuredHeight, undefined);
  }
  const heights = doc.blocks.map((_, i) => doc.bit.prefixSum(i + 1));
  const blocks = doc.blocks;
  try {
    applyThemePreset('tokyo-night');
    const recolored = buildStageDocument(snapshot, session, 'logox', 140, {}, null, undefined, undefined, undefined, doc);
    assert.equal(recolored, doc);
    assert.equal(recolored.blocks, blocks);
    assert.equal(doc.materializedCount, 0);
    assert.deepEqual(doc.blocks.map((_, i) => doc.bit.prefixSum(i + 1)), heights);
    const view = viewport(doc, 25, anchor);
    assert.equal(view.rows[0]?.text, 'Result 1200');
    assert.equal(view.rows.length, 25);
    assert.ok(doc.materializedCount <= 25, 'palette changes paint just the visible window');
  } finally {
    applyThemePreset('logox-dark');
  }
});

test('multi-width golden equivalence: cold, warm, theme-switch, and streamed renders produce byte-identical frames', () => {
  applyThemePreset('logox-dark');
  for (const width of [40, 80, 140]) {
    const a = buildFixtureStore('s-a-' + width);
    const folds = {[a.editMsgId]: false, [a.compId]: false};

    const coldA = renderEncoded(a.store, a.sessionId, width, folds, null);
    const warmA = renderEncoded(a.store, a.sessionId, width, folds, null);
    assert.deepEqual(warmA.encoded, coldA.encoded, `warm render matches cold at width ${width}`);

    // Theme round-trip must produce byte-identical output
    applyThemePreset('tokyo-night');
    renderEncoded(a.store, a.sessionId, width, folds, null);
    applyThemePreset('logox-dark');
    const afterTheme = renderEncoded(a.store, a.sessionId, width, folds, null);
    assert.deepEqual(afterTheme.encoded, coldA.encoded, `theme round-trip matches original at width ${width}`);

    // Stream incremental deltas into `a`, then force a fresh cold render via theme toggle and compare byte-for-byte
    const chunks = ['part 1 ', '**bold** ', '中文测试\n', '- item A\n', '- item B'];
    for (const chunk of chunks) {
      a.store.appendMessage(a.liveMsgId, chunk);
      a.store.flush();
      renderEncoded(a.store, a.sessionId, width, folds, null);
    }
    const streamedA = renderEncoded(a.store, a.sessionId, width, folds, null);
    applyThemePreset('tokyo-night');
    applyThemePreset('logox-dark');
    const coldFinalA = renderEncoded(a.store, a.sessionId, width, folds, null);
    assert.deepEqual(streamedA.encoded, coldFinalA.encoded, `incrementally streamed frame matches cold frame at width ${width}`);
  }
});

test('folded vs expanded Edit card shows exact summary counts and diff hunks', () => {
  applyThemePreset('logox-dark');
  const {store, sessionId, editMsgId} = buildFixtureStore('s-edit');
  const foldedRows = buildStageRows(store.getSnapshot(), sessionId, 'logox', 100, {[editMsgId]: false}, null);
  const editHeaderFolded = foldedRows.find(row => row.messageId === editMsgId);
  assert.ok(editHeaderFolded, 'folded Edit row exists');
  assert.match(editHeaderFolded.text, /added 2/);
  assert.match(editHeaderFolded.text, /removed 1/);

  const expandedRows = buildStageRows(store.getSnapshot(), sessionId, 'logox', 100, {[editMsgId]: true}, null);
  const expandedEditRows = expandedRows.filter(row => row.messageId === editMsgId || row.messageId.startsWith(editMsgId));
  assert.ok(expandedEditRows.length > 2, 'expanded Edit card renders diff body rows');
  const bodyText = expandedEditRows.map(r => r.text).join('\n');
  assert.ok(bodyText.includes('const y = 20;') && bodyText.includes('const w = 4;'), 'expanded Edit body contains new lines');
});

test('human headers leave a plain gap before the local time and copy only the speaker text', () => {
  const store = new RuntimeStore();
  const session = 'turn-separator';
  store.message(session, 'logox', 'user', '请检查输出', {inputKind: 'human', time: new Date(2026, 5, 5, 9, 4).getTime()});
  store.message(session, 'logox', 'user', 'One more detail', {inputKind: 'human', source: 'steered'});
  for (const width of [12, 24, 80, 160]) {
    const rows = buildStageRows(store.getSnapshot(), session, 'logox', width, {}, null);
    const y = rows.findIndex(row => row.turnStart);
    const header = rows[y]!;
    const display = presentedSegments(header, y, null).map(part => part.text).join('');
    assert.equal(header.displayText?.trimEnd(), header.text);
    const selected = presentedSegments(header, y, {anchor: {x: 0, y}, focus: {x: width, y}});
    assert.ok(selected.filter(part => part.text.includes('─') || part.text.includes('09:04')).every(part => !part.bg));
    assert.equal(display.length + header.gutterCols, width);
    assert.doesNotMatch(display, /─/);
    if (width >= 24) assert.match(display, /You +09:04$/);
    assert.equal(extractSelection(rows, {anchor: {x: 0, y}, focus: {x: width, y}}), header.text);
    assert.equal(header.selectionCells?.length, header.text.length);
    const steering = rows.filter(row => row.turnStart)[1];
    assert.ok(steering);
    const lines = rows.filter(row => row.messageId === steering.messageId);
    assert.match(lines.map(row => row.text).join(''), /steered/);
    assert.ok(lines.every(row => !row.turnMargin));
  }
});

test('selectionCells and markdown sourceCells stay accurate for drag selection across framed, ASCII, CJK, emoji, and table rows', () => {
  applyThemePreset('logox-dark');
  const {store, sessionId} = buildFixtureStore('s-sel');
  const rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', 80, {}, null);

  // Framed turn header exposes lazy selectionCells with speaker name key
  const headerIdx = rows.findIndex(r => (r as SceneRow).turnStart);
  assert.ok(headerIdx >= 0);
  const header = rows[headerIdx] as SceneRow;
  assert.ok(header.selectionCells && header.selectionCells.length > 0, 'framed header exposes selectionCells on demand');
  assert.ok(header.selectionCells.some(c => c.key.endsWith(':name')), 'header selectionCells keep :name key');

  // Markdown row with bold, code, link, CJK, emoji exposes sourceCells on demand and extracts cleanly
  const mdIdx = rows.findIndex(r => r.text.includes('Paragraph with bold'));
  assert.ok(mdIdx >= 0);
  const mdRow = rows[mdIdx] as SceneRow;
  assert.ok(mdRow.sourceCells && mdRow.sourceCells.length > 0, 'markdown row exposes sourceCells on demand');

  const mdEndIdx = rows.findIndex((r, i) => i >= mdIdx && r.text.includes('wrapping.'));
  assert.ok(mdEndIdx >= mdIdx);
  const sel: ContentSelection = {
    anchor: contentPoint(rows, mdIdx, mdRow.gutterCols),
    focus: contentPoint(rows, mdEndIdx, 75),
  };
  const range = selectionRange(rows, sel);
  assert.ok(range, 'selectionRange resolves markdown selection');
  const extracted = extractSelection(rows, range);
  assert.ok(extracted.includes('Paragraph with') && extracted.includes('中文宽字符🙂'), `extracted selection includes CJK/emoji: ${extracted}`);

  // layoutMarkdown JSON serialization retains cells for equality checks
  const lines = layoutMarkdown('Hello **中文** `x`', 40);
  const serialized = JSON.parse(JSON.stringify(lines));
  assert.ok(Array.isArray(serialized[0].cells) && serialized[0].cells.length > 0, 'JSON serialization preserves cells');
});

test('__top__ anchor resolves identically before and after measuring underestimated deferred tail blocks', () => {
  const store = new RuntimeStore();
  const sessionId = 'top-anchor-deferred-approval';
  for (let i = 0; i < 45; i++) store.message(sessionId, 'logox', 'assistant', 'history row ' + i);
  const ticket = store.interactions.open({
    kind: 'permission', sessionId, ownerId: 'techne', activityId: 'a',
    title: 'Write file', tool: 'Write', arguments: {}, reason: 'Approval needed',
  });
  const snap = store.getSnapshot();
  const full = buildStageRows(snap, sessionId, 'logox', 78, {}, null, {}, undefined, {activeShortcutsId: ticket.requestId});
  const approvalIndex = full.findIndex(r => r.messageId === ticket.requestId);
  assert.ok(approvalIndex > 0);
  const anchor = {messageId: '__top__', line: approvalIndex - 1};
  const expected = viewport(full, 20, anchor);

  // Cold unmeasured RowDocument: deferred interaction block starts with estimatedHeight < actualHeight.
  const doc = buildStageDocument(snap, sessionId, 'logox', 78, {}, null, {}, undefined, {activeShortcutsId: ticket.requestId});
  assert.ok(doc.length < full.length, 'unmeasured document underestimates deferred interaction block');
  const first = viewport(doc, 20, anchor);
  const second = viewport(doc, 20, anchor);
  assert.equal(first.start, expected.start, 'first viewport call must not prematurely clamp against underestimated doc.length');
  assert.equal(second.start, first.start, 'repeated viewport calls must be idempotent');
  assert.deepEqual(first.rows.map(r => r.text), expected.rows.map(r => r.text));
  assert.deepEqual(second.rows.map(r => r.text), expected.rows.map(r => r.text));

  // Synthetic case: __top__ anchor past initial estimatedLength when tail grows past anchor.line, and past trueLength.
  const flat: SceneRow[] = [
    ...Array.from({length: 90}, (_, i): SceneRow => ({
      messageId: 'm' + i, line: 0, text: 'row ' + i, tone: 'body', railColor: '', gutterCols: 0, softWrap: false, noSelect: false,
    })),
    ...Array.from({length: 40}, (_, line): SceneRow => ({
      messageId: 'tail', line, text: 'tail ' + line, tone: 'body', railColor: '', gutterCols: 0, softWrap: false, noSelect: false,
    })),
  ];
  const makeDoc = () => new RowDocument([
    ...flat.slice(0, 90).map((row, i): TimelineBlock => ({
      id: 'b' + i, messageId: row.messageId, roundIndex: 0, estimatedHeight: 1, materialize: () => [row],
    })),
    {id: 'tail', messageId: 'tail', roundIndex: 0, estimatedHeight: 6, materialize: () => flat.slice(90)},
  ], 80);
  for (const line of [80, 98, 120, 9999]) {
    const a = {messageId: '__top__', line};
    const d = makeDoc();
    const v1 = viewport(d, 20, a);
    const v2 = viewport(d, 20, a);
    const ref = viewport(flat, 20, a);
    assert.equal(v1.start, ref.start, `unmeasured __top__ line=${line} matches flat start`);
    assert.equal(v2.start, v1.start, `unmeasured __top__ line=${line} is idempotent`);
    assert.deepEqual(v1.rows.map(r => r.text), ref.rows.map(r => r.text));
  }
});
