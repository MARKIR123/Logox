import test from 'node:test';
import assert from 'node:assert/strict';
import {cast} from '../src/actors/ensemble.js';
import {pastedImageTag, validAttachments, type ImageAttachment} from '../src/context/images.js';
import {messageFrame} from '../src/runtime/message-frame.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {emptyDraft, graphemes, insert, layoutInput, type Draft} from '../src/tui/input/editor.js';
import {appendQuote, formatQuote, selectionQuote} from '../src/tui/input/quote.js';
import type {ShellContext} from '../src/tui/input/shell-context.js';
import type {RowSource} from '../src/tui/timeline/row-document.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {scrollerIndexFromRows} from '../src/tui/timeline/scroller-geometry.js';
import {contentPoint, type ContentSelection} from '../src/tui/timeline/selection.js';
import {buildStageDocument, buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {copySelectedRows} from '../src/tui/timeline/use-reading.js';
import {displayWidth} from '../src/tui/terminal/text.js';

function quoteContext(opts: {
  store: RuntimeStore;
  sessionId?: string;
  currentView: string;
  rows: RowSource;
  selection: ContentSelection | null;
  copy?: () => string;
  scroller?: (rows: RowSource) => ReturnType<typeof scrollerIndexFromRows>;
}): ShellContext {
  const {store, currentView, rows, selection} = opts;
  const sessionId = opts.sessionId ?? 's';
  const copySelection = opts.copy ?? (() => copySelectedRows(rows, selection, 0, false));
  const scrollerIndex = opts.scroller ?? ((source: RowSource) =>
    stageScrollerIndex(source as readonly SceneRow[]) ?? scrollerIndexFromRows(Array.isArray(source) ? source : []));
  return {
    sessionId,
    currentView,
    snapshot: store.getSnapshot(),
    roles: cast,
    messageRows: rows,
    contentSelection: {current: selection},
    copySelection,
    scrollerIndex,
  } as unknown as ShellContext;
}

function rowIndexContaining(rows: readonly SceneRow[], needle: string): number {
  const index = rows.findIndex(row => row.text.includes(needle));
  assert.notEqual(index, -1, `Expected a row containing ${JSON.stringify(needle)}`);
  return index;
}

function selectRows(rows: RowSource, startIndex: number, startOffset: number, endIndex: number, endOffset: number): ContentSelection {
  return {
    anchor: contentPoint(rows, startIndex, startOffset),
    focus: contentPoint(rows, endIndex, endOffset),
  };
}

test('appendQuote formats into an empty draft and leaves a blank line for typing outside the blockquote', () => {
  const next = appendQuote(emptyDraft, {source: '#1 · Logox', text: 'Keep the rail quiet.'});
  assert.equal(next.text, '> [#1 · Logox]\n> Keep the rail quiet.\n\n');
  assert.equal(next.cursor, graphemes(next.text).length);
  assert.equal(next.anchor, undefined);
  assert.equal(next.preferredColumn, undefined);

  const typed = insert(next, 'Follow up here');
  assert.equal(typed.text, '> [#1 · Logox]\n> Keep the rail quiet.\n\nFollow up here');
});

test('appendQuote preserves existing text, mid-draft cursor, active selection, and [Image #N] attachments', () => {
  const tag1 = pastedImageTag(1);
  const tag2 = pastedImageTag(2);
  const text = `Check ${tag1} and compare ${tag2}`;
  const attachments: ImageAttachment[] = [
    {start: text.indexOf(tag1), number: 1},
    {start: text.indexOf(tag2), number: 2},
  ];
  const draft: Draft = {
    text,
    attachments,
    cursor: graphemes('Check ').length,
    anchor: graphemes(`Check ${tag1} and`).length,
    preferredColumn: 4,
  };

  const next = appendQuote(draft, {source: 'Techne · Round 3', text: 'First line\n\nSecond line'});
  assert.equal(next.text, `${text}\n\n> [Techne · Round 3]\n> First line\n>\n> Second line\n\n`);
  assert.equal(next.cursor, graphemes(next.text).length);
  assert.equal(next.anchor, undefined);
  assert.equal(next.preferredColumn, undefined);
  assert.deepEqual(next.attachments, attachments);
  assert.deepEqual(validAttachments(next.text, next.attachments), attachments);

  const layout = layoutInput(next, 80);
  const firstLineLinks = layout.lines[0]?.links ?? [];
  assert.deepEqual(firstLineLinks, attachments);
});

test('appendQuote avoids triple blank lines when chaining quotes or when draft ends with newlines', () => {
  const first = appendQuote(emptyDraft, {source: '#1 · Logox', text: 'Alpha'});
  const second = appendQuote(first, {source: 'Techne · Round 2', text: 'Beta'});
  assert.equal(second.text, '> [#1 · Logox]\n> Alpha\n\n> [Techne · Round 2]\n> Beta\n\n');
  assert.ok(!second.text.includes('\n\n\n'));

  const singleTrailingNewline: Draft = {text: 'Note:\n', cursor: 3};
  const afterSingle = appendQuote(singleTrailingNewline, {source: '#1 · Logox', text: 'Gamma'});
  assert.equal(afterSingle.text, 'Note:\n\n> [#1 · Logox]\n> Gamma\n\n');
});

test('formatQuote and appendQuote handle multiline Markdown, CJK, sanitization, missing source, and empty text', () => {
  const raw = {
    source: '  > [Techne\n  \x1b[31m· Round 4]  ',
    text: '\r\n\x1b[32m> nested\x1b[0m\r\n\t```ts\r\nconst 标签 = "🚀";\r\n```\r\n\n',
  };
  assert.equal(
    formatQuote(raw),
    '> [Techne · Round 4]\n> > nested\n>   ```ts\n> const 标签 = "🚀";\n> ```',
  );

  assert.equal(formatQuote({source: '   ', text: 'No source header'}), '> No source header');
  assert.equal(formatQuote({source: '#1 · Logox', text: '\n  return 42;\n'}), '> [#1 · Logox]\n>   return 42;');

  const draft: Draft = {text: 'Existing draft', cursor: 4, anchor: 8};
  assert.equal(appendQuote(draft, {source: '#1 · Logox', text: '  \n\t  '}), draft);
});

test('selectionQuote extracts only visible timeline text, attributes #1 · Logox, and never leaks folded synopsis', () => {
  const store = new RuntimeStore();
  store.message('s', 'logox', 'user', 'Check the parser', {inputKind: 'human'});
  store.message(
    's',
    'logox',
    'assistant',
    'Visible line one.\nVisible line two.\n<synopsis>SECRET_FOLDED_SYNOPSIS_DO_NOT_LEAK</synopsis>',
  );
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  const lineOneIndex = rowIndexContaining(rows, 'Visible line one.');
  const lineOne = rows[lineOneIndex]!;
  const startX = lineOne.gutterCols;
  const endX = startX + displayWidth('Visible line one.') - 1;

  const selection = selectRows(rows, lineOneIndex, startX, lineOneIndex, endX);
  const quote = selectionQuote(quoteContext({store, currentView: 'logox', rows, selection}));
  assert.deepEqual(quote, {
    source: '#1 · Logox',
    text: 'Visible line one.',
  });
  assert.ok(!quote.text.includes('SECRET_FOLDED_SYNOPSIS_DO_NOT_LEAK'));
  assert.ok(!quote.text.includes('Visible line two.'));
});

test('selectionQuote attributes companion actor cards and reports in Director view and human/director turns in actor windows', () => {
  const store = new RuntimeStore();
  store.message('s', 'logox', 'user', 'Ship the renderer', {inputKind: 'human'});
  store.activities.create({
    sessionId: 's',
    activityId: 'act-engine',
    ownerId: 'techne',
    kind: 'actor',
    title: 'Build renderer',
    taskTitle: 'Build renderer',
    status: 'completed',
    stage: '',
    detail: '',
    inputKind: 'director',
  });
  const dispatchId = store.message('s', 'techne', 'user', 'Director brief for renderer.', {activityId: 'act-engine', inputKind: 'director'});
  store.message('s', 'techne', 'assistant', 'Renderer loop is verified.', {activityId: 'act-engine'});
  store.message('s', 'logox', 'user', '[Report from techne · Build renderer]\nEngine benchmark passed.', {
    inputKind: 'collaboration',
    source: 'techne',
    reportOf: 'act-engine',
  });
  store.message('s', 'techne', 'user', 'Can we also check DPI scaling?', {inputKind: 'human'});
  store.message('s', 'techne', 'assistant', 'DPI scaling looks crisp.');

  // 1) Selecting Techne's expanded reply inside the Director timeline attributes to Techne · Round 1
  const directorRows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'act-engine': true}, null);
  const cardReplyIndex = rowIndexContaining(directorRows, 'Renderer loop is verified.');
  const cardRow = directorRows[cardReplyIndex]!;
  const cardSelection = selectRows(
    directorRows,
    cardReplyIndex,
    cardRow.gutterCols,
    cardReplyIndex,
    cardRow.gutterCols + displayWidth('Renderer loop is verified.') - 1,
  );
  const cardQuote = selectionQuote(quoteContext({store, currentView: 'logox', rows: directorRows, selection: cardSelection}));
  assert.deepEqual(cardQuote, {
    source: '#1 · Techne',
    text: 'Renderer loop is verified.',
  });

  // 2) Selecting human input inside Techne's own window includes `Techne timeline`
  const techneRows = buildStageRows(store.getSnapshot(), 's', 'techne', 100, {}, null);
  const humanIndex = rowIndexContaining(techneRows, 'Can we also check DPI scaling?');
  const humanRow = techneRows[humanIndex]!;
  const humanSelection = selectRows(
    techneRows,
    humanIndex,
    humanRow.gutterCols,
    humanIndex,
    humanRow.gutterCols + displayWidth('Can we also check DPI scaling?') - 1,
  );
  const humanQuote = selectionQuote(quoteContext({store, currentView: 'techne', rows: techneRows, selection: humanSelection}));
  assert.deepEqual(humanQuote, {
    source: '#2 · You · Techne timeline',
    text: 'Can we also check DPI scaling?',
  });

  // 3) Selecting Techne's own reply inside Techne's own window avoids redundant `Techne · Techne timeline`
  const techneReplyIndex = rowIndexContaining(techneRows, 'DPI scaling looks crisp.');
  const techneReplyRow = techneRows[techneReplyIndex]!;
  const techneReplySelection = selectRows(
    techneRows,
    techneReplyIndex,
    techneReplyRow.gutterCols,
    techneReplyIndex,
    techneReplyRow.gutterCols + displayWidth('DPI scaling looks crisp.') - 1,
  );
  const techneReplyQuote = selectionQuote(quoteContext({
    store,
    currentView: 'techne',
    rows: techneRows,
    selection: techneReplySelection,
  }));
  assert.deepEqual(techneReplyQuote, {
    source: '#2 · Techne',
    text: 'DPI scaling looks crisp.',
  });

  // 4) Unmapped suffixes (such as a folded `-lead` row) are never guessed: degrade cleanly to `Techne timeline · Round 1`
  const foldedDispatchIndex = rowIndexContaining(techneRows, 'Director brief for renderer.');
  const foldedDispatchRow = techneRows[foldedDispatchIndex]!;
  const foldedDispatchSelection = selectRows(
    techneRows,
    foldedDispatchIndex,
    foldedDispatchRow.gutterCols,
    foldedDispatchIndex,
    foldedDispatchRow.gutterCols + displayWidth('Director brief for renderer.') - 1,
  );
  const foldedDispatchQuote = selectionQuote(quoteContext({
    store,
    currentView: 'techne',
    rows: techneRows,
    selection: foldedDispatchSelection,
  }));
  assert.deepEqual(foldedDispatchQuote, {
    source: '#1 · Techne timeline',
    text: 'Director brief for renderer.',
  });

  // 5) Expanded brief body (`<id>-body`, mapped by `unseenMessageId`) resolves cleanly to `Logox · Techne timeline · Round 1`
  const expandedTechneRows = buildStageRows(store.getSnapshot(), 's', 'techne', 100, {[dispatchId + '-more']: true}, null);
  const expandedDispatchIndex = rowIndexContaining(expandedTechneRows, 'Director brief for renderer.');
  const expandedDispatchRow = expandedTechneRows[expandedDispatchIndex]!;
  const expandedDispatchSelection = selectRows(
    expandedTechneRows,
    expandedDispatchIndex,
    expandedDispatchRow.gutterCols,
    expandedDispatchIndex,
    expandedDispatchRow.gutterCols + displayWidth('Director brief for renderer.') - 1,
  );
  const expandedDispatchQuote = selectionQuote(quoteContext({
    store,
    currentView: 'techne',
    rows: expandedTechneRows,
    selection: expandedDispatchSelection,
  }));
  assert.deepEqual(expandedDispatchQuote, {
    source: '#1 · Logox · Techne timeline',
    text: 'Director brief for renderer.',
  });
});

test('selectionQuote spans multiple speakers and rounds accurately and ignores untouched edge/margin rows', () => {
  const store = new RuntimeStore();
  store.message('s', 'logox', 'user', 'First round question', {inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'First round answer');
  store.message('s', 'logox', 'user', 'Second round question', {inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'Second round answer');
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);

  // Spanning from Round 1 human prompt through Round 2 assistant reply
  const r1PromptIdx = rowIndexContaining(rows, 'First round question');
  const r2ReplyIdx = rowIndexContaining(rows, 'Second round answer');
  const r1PromptRow = rows[r1PromptIdx]!;
  const r2ReplyRow = rows[r2ReplyIdx]!;
  const multiSelection = selectRows(
    rows,
    r1PromptIdx,
    r1PromptRow.gutterCols,
    r2ReplyIdx,
    r2ReplyRow.gutterCols + displayWidth('Second round answer') - 1,
  );
  const multiQuote = selectionQuote(quoteContext({store, currentView: 'logox', rows, selection: multiSelection}));
  assert.equal(multiQuote?.source, '#1–2 · You & Logox');
  assert.ok(multiQuote?.text.includes('First round question'));
  assert.ok(multiQuote?.text.includes('Second round answer'));

  // Trailing blank/spacer rows after Round 1 (before Round 2 starts) must NOT pull Round 2 or You into the quote
  const r1ReplyIdx = rowIndexContaining(rows, 'First round answer');
  const r2HeaderIdx = rows.findIndex((row, index) => index > r1ReplyIdx && row.turnStart);
  assert.ok(r2HeaderIdx > r1ReplyIdx + 1, 'Expected at least one spacer/footer row between Round 1 reply and Round 2 header');
  const r1ReplyRow = rows[r1ReplyIdx]!;
  const trailingSpacerSelection = selectRows(
    rows,
    r1ReplyIdx,
    r1ReplyRow.gutterCols,
    r2HeaderIdx - 1,
    0,
  );
  const trailingSpacerQuote = selectionQuote(quoteContext({
    store,
    currentView: 'logox',
    rows,
    selection: trailingSpacerSelection,
  }));
  assert.deepEqual(trailingSpacerQuote, {
    source: '#1 · Logox',
    text: 'First round answer',
  });

  // A selection whose end point lands inside an untouched left gutter (contentOffset > end) of Round 2's nested row
  // must NOT pull Round 2 or another speaker into Round 1's attribution
  const nestedStore = new RuntimeStore();
  const m1 = nestedStore.message('s', 'logox', 'assistant', 'Alpha from Logox');
  const m2 = nestedStore.message('s', 'techne', 'assistant', 'Beta from Techne');
  const m3 = nestedStore.message('s', 'kalon', 'assistant', 'Gamma from Kalon');
  const boundRows: SceneRow[] = [
    {messageId: m1, line: 0, text: 'Alpha from Logox', gutterCols: 2, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
    {messageId: m2, line: 0, text: 'Beta from Techne', gutterCols: 6, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
    {messageId: m3, line: 0, text: 'Gamma from Kalon', gutterCols: 2, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
  ];
  const gutterEdgeSelection: ContentSelection = {
    anchor: contentPoint(boundRows, 0, 2),
    focus: {key: `${m2}:empty:0`, offset: 0, messageId: m2, line: 0, x: 3, rowIndex: 1},
  };
  const gutterEdgeQuote = selectionQuote(quoteContext({
    store: nestedStore,
    currentView: 'logox',
    rows: boundRows,
    selection: gutterEdgeSelection,
    scroller: () => ({
      totalRows: 3,
      rounds: [
        {index: 0, startRow: 0, endRow: 0, headerMessageId: m1, prompt: '', durationMs: 0},
        {index: 1, startRow: 1, endRow: 2, headerMessageId: m2, prompt: '', durationMs: 0},
      ],
    }),
  }));
  assert.deepEqual(gutterEdgeQuote, {
    source: '#1 · Logox',
    text: 'Alpha from Logox',
  });

  // Spanning 3+ distinct speakers degrades cleanly to `<View> timeline · Rounds ...` instead of an unwieldy speaker list
  const threeSpeakerSelection = selectRows(boundRows, 0, 2, 2, 2 + displayWidth('Gamma from Kalon') - 1);
  const threeSpeakerQuote = selectionQuote(quoteContext({
    store: nestedStore,
    currentView: 'logox',
    rows: boundRows,
    selection: threeSpeakerSelection,
    scroller: () => ({
      totalRows: 3,
      rounds: [
        {index: 0, startRow: 0, endRow: 0, headerMessageId: m1, prompt: '', durationMs: 0},
        {index: 1, startRow: 1, endRow: 2, headerMessageId: m2, prompt: '', durationMs: 0},
      ],
    }),
  }));
  assert.equal(threeSpeakerQuote?.source, '#1–2 · Logox timeline');
});

test('selectionQuote works on windowed RowDocument built by buildStageDocument', () => {
  const store = new RuntimeStore();
  store.message('s', 'logox', 'user', 'Windowed question', {inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'Windowed answer line.');
  const doc = buildStageDocument(store.getSnapshot(), 's', 'logox', 100, {}, null);

  let answerIndex = -1;
  let answerRow: SceneRow | undefined;
  for (let i = 0; i < doc.length; i++) {
    const row = doc.rowAt(i) as SceneRow | undefined;
    if (row?.text.includes('Windowed answer line.')) {
      answerIndex = i;
      answerRow = row;
      break;
    }
  }
  assert.notEqual(answerIndex, -1);
  const selection = selectRows(
    doc,
    answerIndex,
    answerRow!.gutterCols,
    answerIndex,
    answerRow!.gutterCols + displayWidth('Windowed answer line.') - 1,
  );
  const quote = selectionQuote(quoteContext({store, currentView: 'logox', rows: doc, selection}));
  assert.deepEqual(quote, {
    source: '#1 · Logox',
    text: 'Windowed answer line.',
  });
});

test('selectionQuote degrades cleanly on empty selection, whitespace copy, or unknown provenance', () => {
  const store = new RuntimeStore();
  const rows: SceneRow[] = [
    {messageId: 'orphan-1', line: 0, text: 'Unattributed line', gutterCols: 2, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
  ];
  const sel = selectRows(rows, 0, 2, 0, 18);

  assert.equal(selectionQuote(quoteContext({store, currentView: 'logox', rows, selection: null})), undefined);
  assert.equal(
    selectionQuote(quoteContext({store, currentView: 'logox', rows, selection: sel, copy: () => '   \n  '})),
    undefined,
  );

  // Unknown view + unknown messageId + no rounds -> clean `Timeline` fallback, never fabricated
  const fallback = selectionQuote(quoteContext({
    store,
    currentView: 'unknown-actor',
    rows,
    selection: sel,
    scroller: () => ({totalRows: rows.length, rounds: []}),
  }));
  assert.deepEqual(fallback, {source: 'Timeline', text: 'Unattributed line'});

  // Known view (`techne`) + unattributed row + no rounds -> `Techne timeline`
  const viewFallback = selectionQuote(quoteContext({
    store,
    currentView: 'techne',
    rows,
    selection: sel,
    scroller: () => ({totalRows: rows.length, rounds: []}),
  }));
  assert.deepEqual(viewFallback, {source: 'Techne timeline', text: 'Unattributed line'});
});

test('selectionQuote uses messageFrame().byId without materializing snapshot.messages and enforces session boundaries', () => {
  const store = new RuntimeStore();
  const foreignId = store.message('other-session', 'techne', 'assistant', 'Foreign session line');
  const localId = store.message('s', 'logox', 'assistant', 'Local session line');
  const snapshot = store.getSnapshot();
  const frame = messageFrame(snapshot);
  assert.equal(frame.materialized, false);

  const rows: SceneRow[] = [
    {messageId: localId, line: 0, text: 'Local session line', gutterCols: 2, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
    {messageId: foreignId, line: 0, text: 'Foreign session line', gutterCols: 2, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
    {messageId: `${localId}-guessed`, line: 0, text: 'Unmapped suffix line', gutterCols: 2, softWrap: false, railColor: '', noSelect: false, tone: 'body'},
  ];
  const makeCtx = (selection: ContentSelection): ShellContext => ({
    sessionId: 's',
    currentView: 'logox',
    snapshot,
    roles: cast,
    messageRows: rows,
    contentSelection: {current: selection},
    copySelection: () => copySelectedRows(rows, selection, 0, false),
    scrollerIndex: () => ({
      totalRows: 3,
      rounds: [{index: 0, startRow: 0, endRow: 2, headerMessageId: localId, prompt: '', durationMs: 0}],
    }),
  } as unknown as ShellContext);

  assert.deepEqual(selectionQuote(makeCtx(selectRows(rows, 0, 2, 0, 19))), {
    source: '#1 · Logox',
    text: 'Local session line',
  });
  // Foreign session ID is ignored even though it exists in messageFrame().byId
  assert.deepEqual(selectionQuote(makeCtx(selectRows(rows, 1, 2, 1, 21))), {
    source: '#1 · Logox timeline',
    text: 'Foreign session line',
  });
  // Arbitrary unmapped suffix is never guessed
  assert.deepEqual(selectionQuote(makeCtx(selectRows(rows, 2, 2, 2, 21))), {
    source: '#1 · Logox timeline',
    text: 'Unmapped suffix line',
  });
  assert.equal(frame.materialized, false, 'selectionQuote must never materialize snapshot.messages');
});
