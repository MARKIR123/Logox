import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {applyTheme, palette} from '../src/config/theme-palette.js';
import {blockBand, cardSheet, linkId, pushExchangeBlock, type ExchangeBlock} from '../src/tui/retro/block.js';
import {taskLedger, type LedgerFacts, type LedgerRow, type Round} from '../src/tui/retro/ledger.js';
import type {RecordedExchange} from '../src/tui/timeline/exchanges.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {presentedSegments} from '../src/tui/timeline/row-presentation.js';
import {actionAt, createBuilder, hoveredCardAt, patchRow, type FrameWrap, type SceneRow} from '../src/tui/timeline/scene.js';

const themes = fileURLToPath(new URL('../../src/config/themes/retro-modern/', import.meta.url));
const use = (name: string) => applyTheme(JSON.parse(readFileSync(themes + name + '.json', 'utf8')).colors);
afterEach(() => {applyTheme();});

const T = new Date(2026, 5, 1, 10, 0).getTime(), at = (min: number) => T + min * 60_000;
const say = (id: string, from: string, kind: RecordedExchange['kind'], text: string, min: number, more: Partial<RecordedExchange> = {}): RecordedExchange => ({id, from, kind, text, time: at(min), ...more});
const round = (activityId: string, from: number, to?: number, more: Partial<Round> = {}): Round => ({activityId, status: to ? 'completed' : 'running', startedAt: at(from), ...(to ? {finishedAt: at(to)} : {}), ...more});
const report = say('r1', 'techne', 'report', 'Detection works here. Over SSH the terminal never answers.', 18, {task: 'job', title: 'Works here, silent over SSH'});
const rework = say('w1', 'logox', 'rework', 'Give up after one second and stay dark.', 19, {task: 'job2'});
const task = (facts: Partial<LedgerFacts>) => taskLedger({with: 'techne', title: 'Detect light or dark', rounds: [round('job', 3, 18)], exchanges: [report], ...facts});
const twice = {rounds: [round('job', 3, 18), round('job2', 19)], exchanges: [report, rework]}, working = {label: 'Working since 10:19', gist: 'npm test'};
const base: ExchangeBlock = {id: 'job', with: 'techne', from: 'logox', title: 'Detect light or dark', brief: 'Ask the terminal itself.', briefClock: '10:03', ledger: task({...twice, now: working}), open: false};
const draw = (block: ExchangeBlock, width = 100, hovered: string | null = null) => {const builder = createBuilder(width, hovered); pushExchangeBlock(builder, block); return builder.rows;};
const shown = (rows: readonly SceneRow[]) => rows.map(row => presentedSegments(row, 0, null).map(piece => piece.text).join('').trimEnd());

const fills = (rows: readonly SceneRow[]) => rows.map(row => row.band?.color);

const labels = (rows: readonly LedgerRow[]) => rows.filter(row => row.turn).map(row => row.label);

test('the ledger holds every round in order: worked, sent back, worked again', () => {
  const again = say('r2', 'techne', 'report', 'Fixed.', 22, {task: 'job2', title: 'Detect light or dark'}), rounds = [round('job', 3, 18), round('job2', 19, 22)];
  const rows = task({rounds, exchanges: [report, rework, again]});
  assert.deepEqual(labels(rows), ['Worked for 15m 00s · 10:18', '10:19', 'Worked for 3m 00s · 10:22']);
  assert.deepEqual(rows.map(row => [row.id, row.gist]), [['r1', 'Works here, silent over SSH'], ['w1', 'Give up after one second and stay dark.'], ['r2', 'Fixed.']], 'a report that only repeats the task is called by what it says');
  // A first report that is delivered late still stands with the round it reports on.
  assert.deepEqual(task({rounds, exchanges: [rework, report, again]}).map(row => row.id), ['r1', 'w1', 'r2']);
});

test('the ledger says only what is recorded', () => {
  assert.deepEqual(task({exchanges: []}).map(row => [row.label, row.gist, row.body]), [['Worked for 15m 00s · 10:18', undefined, undefined]], 'no report, no link');
  assert.deepEqual(labels(task({rounds: [{activityId: 'job', status: 'completed'}], exchanges: []})), ['Done'], 'no times, no duration');
  const failed = task({rounds: [round('job', 3, 5, {status: 'failed', detail: 'Failure reason: connection lost'}), round('job2', 19)], exchanges: [rework], now: working});
  assert.deepEqual(labels(failed), ['Failed after 2m 00s · 10:05', '10:19', 'Working since 10:19']);
  assert.deepEqual([failed[0]!.gist, failed[0]!.tone], ['connection lost', 'error']);
  assert.deepEqual(labels(task({rounds: [round('job', 3, 5, {status: 'cancelled'})], exchanges: []})), ['Stopped after 2m 00s · 10:05']);
});

test('closed, a card is its title and one row a turn, without a background and without the talk in between', () => {
  const news = say('i', 'techne', 'inform', 'Half way.', 10), ask = say('a', 'techne', 'ask', 'Which one?', 20, {open: true});
  const rows = draw({...base, ledger: task({...twice, exchanges: [news, report, rework, ask], now: working})}), text = shown(rows);
  assert.deepEqual(text.map(row => row.trim().replace(/\s{3,}/g, ' | ')), ['⬡ Techne | Detect light or dark | 10:03', '⎿ Worked for 15m 00s · 10:18 · Works here, silent over SSH',
    '⎿ Logox · 10:19 · Give up after one second and stay dark.', '⎿ Question · 10:20 · Which one?', '⎿ Working since 10:19 · npm test']);
  const name = text[0]!.indexOf('Techne'); for (const row of text.slice(1)) assert.equal(row.indexOf('⎿'), name, 'the corner stands under the first letter of the name');
  assert.ok(fills(rows).every(fill => !fill)); assert.ok(draw(base, 100, 'job').every(row => row.band?.from === 0 && row.band.rail), 'the whole card answers the pointer');
  assert.equal(draw({...base, ledger: task({})}).length, 2, 'a finished task is two rows');
});

test('a long history keeps its newest turns and counts the rest', () => {
  const ledger: LedgerRow[] = Array.from({length: 11}, (_, n) => ({id: 'x' + n, who: 'techne', turn: true, label: 'Turn ' + n}));
  const text = shown(draw({...base, ledger}));
  assert.equal(text.length, 7); assert.match(text[1]!, /⎿ 6 earlier$/); assert.match(text.at(-1)!, /Turn 10$/);
});

test('a link leads to its message inside the open card; the rest of the row opens the card', () => {
  const row = draw(base)[1]!, {startCol, endCol, foldId} = row.hover!, hit = actionAt(row, startCol);
  assert.deepEqual([hit?.kind, hit?.value, hit?.openFold], ['jump_message', 'r1', 'job']); assert.equal(endCol - startCol, 'Works here, silent over SSH'.length);
  assert.equal(shown([row])[0]!.slice(startCol - row.gutterCols, endCol - row.gutterCols), 'Works here, silent over SSH');
  const long = '界面主题跟随终端的明暗变化'.repeat(9), again = say('r2', 'techne', 'report', 'x', 22, {task: 'job2', title: '返工报告' + long});
  const both = draw({...base, ledger: task({rounds: [round('job', 3, 18), round('job2', 19, 22)], exchanges: [{...report, title: '首次报告' + long}, rework, again]})}, 60);
  for (const [index, id] of [[1, 'r1'], [3, 'r2']] as const) {
    const clipped = both[index]!, span = clipped.hover!; assert.match(shown([clipped])[0]!, /…$/); assert.ok(span.endCol <= 60);
    for (const x of [span.startCol, span.endCol - 1]) assert.equal(actionAt(clipped, x)?.value, id); assert.equal(actionAt(clipped, span.endCol)?.kind, 'actor_summary');
  }
  assert.equal(foldId, linkId({id: 'r1'})); assert.equal(hoveredCardAt(row, startCol), foldId); assert.equal(hoveredCardAt(row, startCol - 6), 'job');
  assert.equal(actionAt(row, startCol - 6)?.kind, 'actor_summary');
  assert.ok(fills(draw(base, 100, foldId)).every(Boolean), 'the card stays lit under its link');
  assert.ok(draw({...base, open: true}).some(line => line.messageId === 'r1'), 'the link has a row to land on');
});

test('open, the same rows stand in the same place in the same words, with the text below', () => {
  const closed = shown(draw(base)), opened = shown(draw({...base, open: true}));
  for (const label of ['⎿ Worked for 15m 00s · 10:18 · Works here, silent over SSH', '⎿ Logox · 10:19', '⎿ Working since 10:19 · npm test']) {
    const a = closed.find(row => row.includes(label))!, b = opened.find(row => row.includes(label))!;
    assert.equal(a.indexOf(label), b.indexOf(label), label);
  }
  const name = opened.findIndex(row => /⎿ Worked for/.test(row));
  assert.match(opened[name + 1]!, /^ {4}Detection works/); assert.ok(opened.some(row => /^ {4}Logox · Brief · 10:03$/.test(row)));
  assert.ok(opened.every(row => !row.includes('│')), 'no rails');
});

test('open, the card lies on one sheet, only what was handed over has a colour of its own on it, and everything inside hangs under the title', () => {
  const news = say('i1', 'techne', 'inform', 'The probe is ready.', 10);
  const rows = draw({...base, open: true, ledger: task({rounds: [round('job', 3, 18), round('job2', 19)], exchanges: [news, report, rework], now: {label: 'Working since 10:19'}})}), text = shown(rows);
  const sheet = cardSheet('techne'), on = (match: RegExp) => presentedSegments(rows[text.findIndex(row => match.test(row))]!, 0, null);
  for (const plain of [/Brief/, /Ask the terminal/, /The probe is ready/, /Worked for/, /Give up/, /Working since/]) assert.ok(on(plain).every(piece => piece.bg === sheet), String(plain));
  // The rail's two columns belong to the sheet, so the left margin is counted with them.
  const cells = on(/Detection/).flatMap(piece => Array.from({length: displayWidth(piece.text)}, () => piece.bg)), left = cells.indexOf(blockBand('techne')) + 2;
  assert.deepEqual([left, cells.length - 1 - cells.lastIndexOf(blockBand('techne'))], [5, 5], 'a report stands in the middle of the card');
  assert.ok(cells.every(bg => bg === sheet || bg === blockBand('techne'))); assert.equal(text.at(-1), '', 'the sheet has an edge below');
  assert.ok(rows.every(row => row.band?.rail), 'the sheet has no hole, the empty rows and the rail included');
  assert.ok(rows.every(row => row.band!.color === sheet)); assert.match(text[0]!, / ▾ /);
  for (const row of rows) assert.equal(actionAt(row, 1)?.foldId, 'job', 'any empty place of the sheet folds it');
  assert.ok(text.slice(1).every(row => /^( {4}| {2}⎿ |$)/.test(row)), 'only the title stands at the margin');
  assert.ok(text.includes('    Techne · 10:10'), 'a message says whose it is');
});

test('open, the work stands before the row it led to, and closed it does not show', () => {
  const seen: string[] = [];
  const block = (open: boolean) => {
    const builder = createBuilder(100, null);
    pushExchangeBlock(builder, {...base, open, work: new Map(['r1', ''].map(id => [id, (frame: FrameWrap) => {
      seen.push(id); builder.pushFramedLine('tool-' + id, palette.accent, [{text: '▪ work ' + (id || 'last')}], frame);
      builder.rows[builder.rows.length - 1] = patchRow(builder.rows.at(-1)!, {action: {kind: 'toggle_fold', foldId: 'tool-' + id}});
    }]))});
    return builder.rows;
  };
  block(false); assert.deepEqual(seen, []);
  const rows = block(true), text = shown(rows), at = text.indexOf('    ▪ work r1');
  assert.ok(at > 0 && at < text.findIndex(row => /Worked for/.test(row))); assert.deepEqual(text.slice(-2), ['    ▪ work last', '']);
  assert.equal(actionAt(rows[at], rows[at]!.gutterCols + 2)?.foldId, 'tool-r1', 'its own fold answers first');
});

test('code in a report stands in the same column as the words around it', () => {
  const rows = shown(draw({...base, open: true, ledger: [{id: 'c', who: 'techne', turn: true, label: 'Done', body: 'Before.\n\n```ts\nconst sea = 1;\n```'}]}));
  const column = (text: string) => rows.find(row => row.includes(text))!.indexOf(text);
  assert.equal(column('const sea'), column('Before.'));
});

test('a long brief folds in place and its control does not close the block', () => {
  const long = {...base, open: true, brief: 'One line of the brief.\n\nSecond.\n\nThird.\n\nFourth.'};
  const closed = draw(long), opened = draw({...long, briefOpen: true});
  assert.ok(opened.length > closed.length);
  const at = shown(closed).findIndex(row => row.endsWith('Show all')), row = closed[at]!;
  assert.equal(actionAt(row, row.hover!.startCol)?.foldId, 'job-more');
  assert.equal(actionAt(row, 0)?.foldId, 'job');
  assert.ok(shown(opened).some(line => line.endsWith('Show less')));
});

test('somebody outside gets no window: the block only folds', () => {
  const rows = draw({...base, with: 'Orca', outside: true, title: 'Does it say when it turns dark?',
    ledger: taskLedger({with: 'Orca', outside: true, rounds: [], exchanges: [say('x', 'Codex', 'reply', 'Yes.', 5), say('y', 'Gemini', 'reply', 'No.', 7)]})});
  assert.equal(actionAt(rows[0], 10)?.kind, 'toggle_fold'); assert.equal(actionAt(draw(base)[0], 10)?.kind, 'actor_summary');
  assert.match(shown(rows)[1]!, /⎿ Codex · 10:05 · Yes\.$/); assert.equal(rows.length, 3);
});

test('every row fills its width, at any width', () => {
  for (const width of [12, 24, 40, 57, 80, 120, 183]) for (const open of [false, true]) for (const row of draw({...base, open, title: '界面主题跟随终端的明暗变化', facts: ['Waits for something long', 'owns src/settings/theme-row.ts']}, width)) {
    assert.equal(presentedSegments(row, 0, null).reduce((cols, piece) => cols + displayWidth(piece.text), 0), width - 2, `${width} ${open}`);
  }
});

test('all words read on the block in both themes', () => {
  for (const theme of ['moonlight', 'morning']) {
    use(theme);
    for (const who of ['techne', 'kalon', 'aletheia', 'logox', 'Orca']) for (const hovered of [null, 'job']) for (const tone of [undefined, 'attention', 'warning'] as const) for (const open of [false, true]) {
      const rows = draw({...base, with: who, ...(who === 'Orca' ? {outside: true} : {}), open, brief: '`code` and **bold**\n\n- a point\n\n> quoted',
        ledger: task({rounds: [round('job', 3, 5, {status: 'failed', detail: 'It broke.'}), round('job2', 19)], exchanges: [report, rework], now: {label: 'Now', ...(tone ? {tone} : {})}})}, 100, hovered);
      for (const piece of rows.flatMap(row => presentedSegments(row, 0, null))) {
        if (!piece.text.trim()) continue;
        const ratio = contrastRatio(piece.color!, piece.bg ?? palette.bg); assert.ok(ratio >= 4.5, [theme, who, tone, piece.text, ratio.toFixed(2)].join(' '));
      }
    }
  }
});
