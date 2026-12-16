import test from 'node:test';
import {applyUiSettings, defaultUiSettings} from '../src/config/ui-settings.js';
import assert from 'node:assert/strict';
import stringWidth from 'string-width';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import {palette} from '../src/tui/appearance/theme.js';
import {visibleRunningCalls, ROW_MIN_MS, toolGroupRow} from '../src/tui/timeline/group-row.js';
import {builtinActors} from '../src/actors/builtins.js';
import type {ActorStyles} from '../src/tui/appearance/actor-style.js';
import type {ToolGroup} from '../src/tui/timeline/tool-groups.js';

function fixture(owner = 'logox') {
  const store = new RuntimeStore();
  let now = Date.now() - 20_000;
  const actor = owner !== 'logox';
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: owner, kind: actor ? 'actor' : 'director', title: 'Pelican', taskTitle: 'Pelican animation', status: 'running', stage: 'x', detail: ''});
  store.message('s', actor ? owner : 'user', 'user', 'Check the pelican files.', {activityId: 'a', inputKind: actor ? 'director' : 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: owner}, () => now);
  const call = (name: string, args: Record<string, unknown>, opts: {fail?: boolean; run?: boolean} = {}) => {
    if (opts.run) now = Date.now() - 3200;
    const id = steps.tool({id: name + now, name, arguments: JSON.stringify(args)});
    steps.start(id); now += 300;
    if (!opts.run) steps.finish(id, opts.fail ? 'failed' : 'completed', name + '\nok', opts.fail ? 'error' : undefined);
    return id;
  };
  const think = (text: string) => {const id = steps.thinking(); store.appendMessage(id, text); now += 800; steps.finish(id, 'completed'); return id;};
  const groupId = () => store.getSnapshot().messages.find(m => m.kind === 'tool')!.id + '-run';
  const rows = (width: number, folds: Record<string, boolean> = {}, hovered: string | null = null, roles?: ActorStyles) => buildStageRows(store.getSnapshot(), 's', 'logox', width, {[groupId()]: false, ...folds}, hovered, {}, roles);
  return {store, call, think, rows, groupId};
}
const text = (row: SceneRow) => row.displayText ?? row.text;
const GROUP = /\b\d+ (?:search(?:es)?|reads?|listings?|edits?|commands?|calls?)\b/;
const header = (rows: readonly SceneRow[]) => rows.find(row => GROUP.test(text(row)))!;

function standard(f: ReturnType<typeof fixture>) {
  f.call('Grep', {pattern: 'pedal'}); f.call('Read', {file_path: 'G:/p/pelican.html'}); f.call('Read', {file_path: 'G:/p/pelican.html'});
  f.call('Shell', {command: 'ls src'});
}

test('group header has no tool icon and keeps the single-tool icon elsewhere', () => {
  const f = fixture(); standard(f);
  f.call('Edit', {file_path: 'G:/p/a.ts', old_string: 'a', new_string: 'b'});
  const rows = f.rows(100);
  assert.match(text(header(rows)), /1 search · 2 reads · 1 listing/);
  assert.ok(!text(header(rows)).includes('▮'));
  assert.ok(!text(header(f.rows(100, {[f.groupId()]: true}))).includes('▮'));
  assert.ok(rows.some(row => /▮ Edit/i.test(text(row))), 'non-collapsible tools keep their icon');
});

test('a running actor does not split the Director tool run; only its card does', () => {
  const f = fixture();
  f.call('Glob', {pattern: 'before-1'}); f.call('Glob', {pattern: 'before-2'});
  f.store.activities.create({sessionId: 's', activityId: 'b', ownerId: 'techne', kind: 'actor', title: 'Rig', taskTitle: 'Rig', status: 'running', stage: 'x', detail: ''});
  f.store.message('s', 'techne', 'user', 'Build the rig.', {activityId: 'b', inputKind: 'director'});
  const actor = new Steps(f.store, {sessionId: 's', activityId: 'b', ownerId: 'techne'});
  for (const pattern of ['after-1', 'after-2', 'after-3']) {
    const id = actor.tool({id: 'actor-' + pattern, name: 'Read', arguments: JSON.stringify({file_path: 'G:/p/' + pattern})});
    actor.start(id); actor.finish(id, 'completed', 'ok');
    f.call('Glob', {pattern});
  }
  const rows = f.rows(120).map(text);
  assert.equal(rows.filter(row => /2 searches/.test(row)).length, 1);
  assert.equal(rows.filter(row => /3 searches/.test(row)).length, 1);
  assert.equal(rows.filter(row => /▮ Glob/.test(row)).length, 3, 'only the live group defaults open');
  const card = rows.findIndex(row => !/^Logox/.test(row) && /Techne · Rig/.test(row));
  assert.ok(card > rows.findIndex(row => /2 searches/.test(row)) && card < rows.findIndex(row => /3 searches/.test(row)), 'the card sits between the two groups');
});

test('single collapsible tool call stays a normal tool card', () => {
  const f = fixture(); f.call('Read', {file_path: 'G:/p/a.ts'});
  const rows = f.rows(100);
  assert.ok(rows.some(row => /▮ Read/i.test(text(row))));
  assert.ok(!rows.some(row => GROUP.test(text(row))));
});

test('whole group title row hovers and toggles, trailing blanks and other rows do not', () => {
  const f = fixture(); standard(f);
  const id = f.groupId(), row = header(f.rows(100));
  const titleEnd = row.gutterCols + stringWidth(row.text.trimEnd());
  for (const x of [row.gutterCols, row.gutterCols + 3, Math.floor((row.gutterCols + titleEnd) / 2), titleEnd - 1]) {
    assert.equal(actionAt(row, x)?.kind, 'toggle_fold', 'click at ' + x);
    assert.equal(hoveredCardAt(row, x), id, 'hover at ' + x);
  }
  assert.equal(actionAt(row, titleEnd + 2), undefined, 'trailing blank is not hit');
  assert.equal(hoveredCardAt(row, titleEnd + 2), null);
  const hovered = header(f.rows(100, {}, id));
  const colors = new Set(hovered.segments!.filter(s => s.selectionKey?.startsWith(id + ':title') && s.text.trim() && s.text !== ' · ').map(s => s.color));
  assert.equal(colors.size, 1, 'hovering lights the entire title in one role color');
});

test('an in-card dispatch uses the sender glyph and peer fold hit', () => {
  const f = fixture('kalon'); standard(f);
  const rows = f.rows(100, {a: true});
  const row = rows.find(r => /Assignment · from Logox/.test(text(r)))!;
  assert.ok(!text(row).includes('▮'));
  assert.match(text(row), /^│ » Assignment · from Logox/);
  const end = row.gutterCols + stringWidth(row.text.trimEnd());
  assert.equal(hoveredCardAt(row, end - 1), row.messageId + '-more');
  assert.equal(actionAt(row, end - 1)?.kind, 'toggle_fold');
});

test('narrow widths keep counts on a single row', () => {
  const f = fixture(); standard(f);
  for (const width of [40, 60, 100]) {
    const rows = f.rows(width), row = header(rows);
    assert.ok(stringWidth(text(row)) <= width, `fits ${width}`);
    assert.match(text(row), /4 calls|1 search/);
    assert.equal(rows.filter(r => r.messageId === row.messageId).length, 1, 'single row');
    assert.ok(!row.segments?.some(s => s.italic));
  }
  assert.ok(!/pelican|pedal/.test(text(header(f.rows(100)))), 'file names are not part of the header');
});

test('expanded group shows its tool children; thinking is folded into the one row under the header', () => {
  const f = fixture(); f.call('Grep', {pattern: 'pedal'}); f.think('Check pelican.html next.'); f.call('Read', {file_path: 'G:/p/pelican.html'});
  const lines = f.rows(100, {[f.groupId()]: true}).map(text);
  const at = (re: RegExp) => lines.findIndex(l => re.test(l));
  assert.ok(at(/Thought for/) < at(GROUP), 'thinking sits above the tool group, directly under the speaker header');
  assert.equal(lines.filter(l => /Thought/.test(l)).length, 1);
  assert.ok(at(GROUP) < at(/▮ Grep/) && at(/▮ Grep/) < at(/▮ Read/));
});

test('collapsed running group lists each running tool as a └ row; expanded shows none', () => {
  const f = fixture(); f.call('Read', {file_path: 'G:/p/a.ts'});
  f.call('Shell', {command: 'npm test'}, {run: true}); f.call('Shell', {command: 'npm run build'}, {run: true});
  const rows = f.rows(100), index = rows.findIndex(r => GROUP.test(text(r)));
  assert.match(text(rows[index + 1]!), /^\s*└ ▮ Shell\(npm test\)/);
  assert.match(text(rows[index + 2]!), /^\s*└ ▮ Shell\(npm run build\)/);
  assert.equal(hoveredCardAt(rows[index + 1], rows[index + 1]!.gutterCols + 6), f.groupId(), 'running rows belong to the group');
  assert.equal(actionAt(rows[index + 1], rows[index + 1]!.gutterCols + 6)?.kind, 'toggle_fold');
  assert.ok(!f.rows(100, {[f.groupId()]: true}).some(r => /└/.test(text(r))), 'expanded groups show no └ rows');
  const idle = fixture(); standard(idle);
  assert.ok(!idle.rows(100).some(r => /└/.test(text(r))));
});

test('failed call remains visible as a counter and opens to the actual fault', () => {
  const f = fixture(); f.call('Grep', {pattern: 'a'}); f.call('Read', {file_path: 'G:/p/a.ts'});
  f.call('Read', {file_path: 'G:/p/missing.css'}, {fail: true});
  f.call('Read', {file_path: 'G:/p/b.ts'}); f.call('Read', {file_path: 'G:/p/c.ts'});
  assert.match(text(header(f.rows(100))), /1 failed/);
  const lines = f.rows(100, {[f.groupId()]: true}).map(text);
  const failed = lines.findIndex(l => /▮ Read.*missing/.test(l));
  assert.ok(failed > lines.findIndex(l => l.includes('a.ts')) && failed < lines.findIndex(l => l.includes('b.ts')));
  assert.ok(!/Error/.test(lines[failed]!), 'the failed row carries its reason once and no trailing Error label');
});

test('folded running groups keep denial and failure colours even without room for a clock', () => {
  const f = fixture();
  const thought = f.think('**Check the completed output files**');
  f.store.updateMessage(thought, {reasoningSource: 'summary'});
  const denied = f.call('Shell', {command: 'ls'}, {fail: true});
  const step = f.store.getSnapshot().messages.find(m => m.id === denied)!.step!;
  f.store.updateMessage(denied, {step: {...step, disposition: 'denied'}});
  f.call('Read', {file_path: 'missing.ts'}, {fail: true});
  f.call('Shell', {command: 'npm test'}, {run: true});
  for (const width of [24, 26, 40, 84]) {
    const row = f.rows(width, {}, f.groupId()).find(r => r.messageId === f.groupId())!;
    assert.match(row.text, /denied.*failed.* ▸$/);
    assert.equal(row.segments!.find(s => s.text.includes('failed'))?.color, palette.error);
    assert.equal(row.segments!.find(s => s.text.includes('denied'))?.color, palette.warning);
  }
});

test('marked prose stays visible and never enters the group title', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'assistant', '⏵ Reading the sources\nLooking now.', {activityId: 'a'});
  standard(f);
  const rows = f.rows(100), lines = rows.filter(row => !row.railGlyph).map(text); // the speaker header may still name the latest line
  const title = rows.find(r => GROUP.test(text(r)))!;
  assert.ok(lines.some(l => l.includes('⏵ Reading the sources')), lines.join(' | '));
  assert.ok(!GROUP.test(text(title)) || !text(title).includes('Reading the sources'), 'never inside the group title');
  assert.ok(title, 'the group keeps its counts');
  assert.ok(lines.some(l => l.includes('Looking now.')), 'the remaining prose still shows');
  assert.ok(!title.segments!.some(s => s.italic));
});

test('an expanded heading wraps without duplication, every line toggles, children own their own hits', () => {
  const f = fixture(), heading = '确认索引与文件一致，然后重新运行修改后的终端显示测试';
  const thought = f.think('**' + heading + '**'); f.store.updateMessage(thought, {reasoningSource: 'summary'});
  const child = f.call('Read', {file_path: 'src/main.ts'}), id = f.groupId();
  const folded = f.rows(28, {}, id).find(r => r.messageId === id)!;
  assert.match(folded.text, /….*▸$/);
  assert.equal(actionAt(folded, folded.gutterCols)?.expanded, false);
  const open = f.rows(28, {[id]: true});
  const lines = open.filter(r => r.messageId === id);
  assert.ok(lines.length >= 2);
  assert.ok(lines.map(r => r.text).join('').startsWith(heading));
  assert.match(lines.at(-1)!.text, /▾$/);
  for (const line of lines) {
    assert.equal(hoveredCardAt(line, line.gutterCols), id);
    assert.equal(actionAt(line, line.gutterCols)?.expanded, true);
    assert.ok(stringWidth(line.displayText!) <= 28);
  }
  const read = open.find(r => r.messageId === child)!;
  assert.equal(read.gutterCols, lines[0]!.gutterCols + 2);
  assert.equal(actionAt(read, read.gutterCols)?.foldId, child);
  assert.equal(read.bg, lines[0]!.bg);
});

test('a single call after text keeps its normal row', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'assistant', '⏵ Looking at the palette', {activityId: 'a'});
  f.call('Read', {file_path: 'G:/p/colors.css'});
  const lines = f.rows(100).filter(row => !row.railGlyph).map(text);
  const prose = lines.findIndex(l => l.trim() === '⏵ Looking at the palette');
  assert.ok(prose >= 0 && lines.findIndex(l => /▮ Read/.test(l)) > prose, lines.join(' | '));
  assert.ok(!lines.some(l => GROUP.test(l)));
});

test('text between calls ends the preceding group', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'assistant', '⏵ First look', {activityId: 'a'});
  f.call('Read', {file_path: 'G:/p/a.ts'}); f.call('Read', {file_path: 'G:/p/b.ts'});
  f.store.message('s', 'logox', 'assistant', '⏵ Then another file', {activityId: 'a'});
  f.call('Read', {file_path: 'G:/p/c.ts'});
  const lines = f.rows(100).filter(row => !row.railGlyph).map(text);
  assert.equal(lines.filter(l => GROUP.test(l)).length, 1, 'Read a+b fold, the lone Read c stays a row: ' + lines.join(' | '));
  assert.ok(lines.some(l => /2 reads/.test(l)), lines.join(' | '));
  const at = (p: string) => lines.findIndex(l => l.trim() === '⏵ ' + p);
  assert.ok(at('First look') >= 0 && at('Then another file') > at('First look'), 'both replies drawn in order: ' + lines.join(' | '));
  assert.ok(lines.findIndex(l => /▮ Read.*c\.ts/.test(l)) > at('Then another file'), 'the lone call sits under the reply');
});

test('actor windows and open cards keep ordinary prose and counted groups', () => {
  const f = fixture('kalon');
  f.store.message('s', 'kalon', 'assistant', '⏵ Checking the gradients', {activityId: 'a'});
  standard(f);
  const lines = buildStageRows(f.store.getSnapshot(), 's', 'kalon', 100, {}, null).filter(row => !row.railGlyph).map(text);
  assert.ok(lines.some(l => l.includes('⏵ Checking the gradients')), lines.join(' | '));
  assert.ok(lines.some(l => GROUP.test(l)));
  const g = fixture('kalon');
  g.store.message('s', 'kalon', 'assistant', '⏵ Reading the sources', {activityId: 'a'});
  standard(g);
  const card = g.rows(100, {a: true}).filter(row => !row.railGlyph).map(text);
  assert.ok(card.some(l => l.includes('⏵ Reading the sources')), card.join(' | '));
  assert.ok(card.some(l => GROUP.test(l)));
});

test('shell command names are not group targets', () => {
  const f = fixture(); f.call('Read', {file_path: 'G:/p/a.ts'}); f.call('Shell', {command: 'npm test'}); f.call('Shell', {command: 'git status'});
  const row = text(header(f.rows(100)));
  assert.match(row, /1 read · 2 commands/);
  assert.ok(!/ npm|git/.test(row));
});

test('actor cards use the same counts regardless of profile', () => {
  const f = fixture('kalon'); standard(f);
  const shipped: ActorStyles = Object.fromEntries(builtinActors.map(actor => [actor.id, actor]));
  assert.match(text(header(f.rows(100, {a: true}, null, shipped))), /1 search · 2 reads/);
});

test('built-in actor cards share the default verbs in verbose mode', t => {
  applyUiSettings({toolOutput: 'verbose'});
  t.after(() => applyUiSettings(defaultUiSettings));
  const f = fixture('kalon'); standard(f);
  const shipped: ActorStyles = Object.fromEntries(builtinActors.map(actor => [actor.id, actor]));
  assert.match(f.rows(110, {a: true}, null, shipped).map(text).join('\n'), /Searched 1 pattern · Read 2 files · Listed 1 directory/);
});

test('running tool rows linger at least 700ms and finish out cleanly', () => {
  const call = (id: string, state: string) => ({id, kind: 'tool', step: {state, elapsedMs: 0}}) as unknown as ToolGroup['messages'][number];
  const group = (running: boolean, ...messages: ToolGroup['messages'][number][]) => ({id: 'hold-test', running, messages}) as unknown as ToolGroup;
  assert.deepEqual(visibleRunningCalls(group(true, call('a', 'running')), 1000).map(m => m.id), ['a']);
  assert.deepEqual(visibleRunningCalls(group(true, call('a', 'completed'), call('b', 'running')), 1000 + ROW_MIN_MS - 1).map(m => m.id), ['a', 'b']);
  assert.deepEqual(visibleRunningCalls(group(true, call('a', 'completed'), call('b', 'running')), 1000 + ROW_MIN_MS).map(m => m.id), ['b']);
  assert.deepEqual(visibleRunningCalls(group(false, call('a', 'completed'), call('b', 'completed')), 9e9), []);
});

test('counts replace random verbs and collapse to a truthful total when room is scarce', () => {
  const group = {id: 'x', running: false, elapsedMs: 2400, messages: [], counts: {search: 2, read: 3, command: 1}, summary: {calls: 6, files: []}} as unknown as ToolGroup;
  const at = (width: number) => toolGroupRow(group, {id: group.id, open: false, width});
  assert.equal(at(80).titleSegments[0]!.text, '2 searches · 3 reads · 1 command');
  assert.equal(at(80).status, '2s');
  assert.equal(at(24).titleSegments[0]!.text, '6 calls');
});

function iconAt(row: SceneRow, now: number) {
  const out = decorateRow(row, now, true);
  const cell = out.selectionCells!.find(c => c.key.endsWith(':icon') && c.offset === 0)!;
  let column = 0;
  for (const segment of out.segments!) {
    const width = stringWidth(segment.text);
    if (cell.column >= column && cell.column < column + width) return {text: segment.text[cell.column - column]!, color: segment.color};
    column += width;
  }
  throw new Error('icon not found');
}

test('running tool icon breathes on the 200 ms frame rhythm; finished tools stay still', () => {
  const running = fixture(); running.call('Shell', {command: 'npm test'}, {run: true});
  const done = fixture(); done.call('Shell', {command: 'npm test'});
  const failed = fixture(); failed.call('Shell', {command: 'npm test'}, {fail: true});
  const pick = (f: ReturnType<typeof fixture>) => f.rows(100).find(r => /▮ Shell/.test(text(r)))!;
  const T = 2_000_000;
  const colors = new Set(Array.from({length: 10}, (_, i) => iconAt(pick(running), T + i * 200).color));
  assert.ok(colors.size >= 5, 'color changes frame by frame');
  assert.equal(iconAt(pick(running), T).text, '▮', 'shape never changes');
  assert.equal(iconAt(pick(running), T).color, iconAt(pick(running), T + 50).color, 'no change inside one frame');
  for (const now of [T, T + 800, T + 1600]) {
    assert.deepEqual(iconAt(pick(done), now), {text: '▮', color: palette.muted});
    assert.deepEqual(iconAt(pick(failed), now), {text: '▮', color: palette.error});
  }
});

test('running tool and group titles are white; finished ones are muted', () => {
  const running = fixture(); running.call('Shell', {command: 'npm test'}, {run: true});
  const done = fixture(); done.call('Shell', {command: 'npm test'});
  const toolRow = (f: ReturnType<typeof fixture>) => f.rows(100).find(r => /▮ Shell/.test(text(r)))!;
  const T = 2_000_000;
  // The shimmer only touches the tool word; the arguments behind it hold the base color.
  const tail = (row: SceneRow, now: number) => decorateRow(row, now, true).segments!.filter(s => /npm test/.test(s.text)).at(-1)!.color;
  assert.equal(tail(toolRow(running), T), palette.fg);
  assert.equal(tail(toolRow(done), T), palette.muted);
  const g = fixture(); g.call('Read', {file_path: 'G:/p/a.ts'}); g.call('Shell', {command: 'npm test'}, {run: true});
  const done2 = fixture(); standard(done2);
  const titles = (row: SceneRow) => row.segments!.filter(s => s.selectionKey?.includes(':title') && !s.selectionKey.includes('hint') && s.text.trim() && s.text !== ' · ');
  assert.ok(titles(header(g.rows(100))).every(s => s.color === palette.fg && !s.italic));
  assert.ok(titles(header(done2.rows(100))).every(s => s.color === palette.muted && !s.italic));
  assert.ok(!toolRow(done).segments!.some(s => s.italic), 'single tool cards stay upright');
});

test('running thinking title is white and finished thinking is muted', () => {
  const store = new RuntimeStore();
  let now = Date.now() - 5000;
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'logox', kind: 'director', title: 't', status: 'running', stage: 'x', detail: ''});
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: 'logox'}, () => now);
  const id = steps.thinking(); store.appendMessage(id, 'pondering');
  const find = () => buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null).find(r => r.messageId === id)!;
  const last = (row: SceneRow) => decorateRow(row, 2_000_000, true).segments!.filter(s => s.selectionKey?.endsWith(':title')).at(-1)!.color;
  // The running title shimmers (it is never the muted finished color).
  assert.notEqual(last(find()), palette.muted);
  now += 1000; steps.finish(id, 'completed');
  assert.equal(last(find()), palette.muted);
});
