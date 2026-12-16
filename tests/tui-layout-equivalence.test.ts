import {recordEdit} from '../src/tools/WriteTool/record.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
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
