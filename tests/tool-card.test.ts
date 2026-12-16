import test from 'node:test';
import assert from 'node:assert/strict';
import {actionAt, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {failureView, linkSegments} from '../src/tui/timeline/tool-card.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {faintColor} from '../src/tui/appearance/colors.js';
import {palette} from '../src/tui/appearance/theme.js';
import {searchFacts, toolFixture, rowText} from './tool-fixture.js';
import {displayWidth as stringWidth} from '../src/tui/terminal/text.js';

const strip = (text: string) => text.replace(/\x1b\[[\d;]*m/g, '');
const lines = (count: number) => Array.from({length: count}, (_, i) => `line ${i + 1}`);

test('a Git line-ending warning remains in output, not the reason for an unrelated exit', () => {
  const {rows} = toolFixture('Shell', {command: 'git diff --numstat; git grep oldName'},
    'Exit code: 1\n\nStderr:\nwarning: LF will be replaced by CRLF', 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  const texts = rows().map(rowText);
  assert.ok(texts.some(line => line.includes('Exit 1') && !line.includes('warning:')));
  assert.equal(texts.filter(line => line.includes('warning:')).length, 1);
});

test('denial origin is never inferred from a generic refusal or a quoted note', () => {
  const reason = 'Redirect writes to runtime state or history records';
  const text = 'Operation denied. ' + reason + ' Leave this action stopped. Use an approved alternative.';
  const unknown = failureView(text, {disposition: 'denied'});
  assert.deepEqual(unknown.fault?.lines, [reason]);
  assert.equal(unknown.markColor, palette.warning);
  const rule = failureView(text, {disposition: 'denied', denial: {source: 'rule', reason}});
  assert.deepEqual(rule.fault?.lines, ['by permission rules · ' + reason]);
  assert.equal(rule.fault?.tone, 'warning');
  for (const source of ['model', 'failure'] as const) {
    assert.deepEqual(failureView(text, {disposition: 'denied', denial: {source, reason: 'Review unavailable'}}).fault?.lines, ['Review unavailable']);
  }
  assert.deepEqual(failureView(text, {disposition: 'denied', denial: {source: 'user', reason}}).fault?.lines, ['by user']);
});

test('a long body shows 12 lines and one italic faint expander that hovers, clicks and expands in place', () => {
  const {id, rows} = toolFixture('Glob', {pattern: '**/*'}, Array.from({length: 30}, (_, i) => `src/file-${i + 1}.ts`).join('\n'));
  const closed = rows();
  const body = closed.filter(row => /file-\d+\.ts$/.test(row.text));
  assert.equal(body.length, 12);
  const more = closed.find(row => row.messageId === id + '-more')!;
  assert.equal(more.text, '… 18 more lines');
  const part = more.segments!.find(segment => segment.text.includes('more lines'))!;
  assert.equal(part.italic, true); assert.equal(part.color, faintColor()); assert.ok(!part.underline);
  // its own fold, reachable by mouse and keyboard (Ctrl+N / Ctrl+O walk row actions)
  assert.deepEqual(more.action, {kind: 'toggle_fold', foldId: id + '-more'});
  assert.equal(actionAt(more, more.gutterCols)?.foldId, id + '-more');
  assert.equal(hoveredCardAt(more, more.gutterCols + 2), id + '-more');
  assert.equal(actionAt(body[0]!, body[0]!.gutterCols)?.foldId, id, 'body rows close the card, not its expander');
  // hover: the one hover look (window colour, bold), no underline
  const hovered = rows({}, id + '-more').find(row => row.messageId === id + '-more')!;
  const bright = hovered.segments!.find(segment => segment.text.includes('more lines'))!;
  assert.equal(bright.color, hovered.hoverColor); assert.equal(bright.bold, true); assert.ok(!bright.underline); assert.equal(bright.italic, true);
  // click: the expander fold opens the whole body in place and becomes `… show less` at the end of the body
  const expanded = rows({[id + '-more']: true});
  assert.equal(expanded.filter(row => /file-\d+\.ts$/.test(row.text)).length, 30);
  const less = expanded.filter(row => row.messageId === id + '-more');
  assert.equal(less.length, 1); assert.equal(less[0]!.text, '… show less');
  assert.equal(expanded.at(-1), less[0], 'show less closes the body');
  const lessPart = less[0]!.segments!.find(segment => segment.text.includes('show less'))!;
  assert.equal(lessPart.italic, true); assert.equal(lessPart.color, faintColor());
  assert.equal(hoveredCardAt(less[0], less[0]!.gutterCols + 2), id + '-more');
  assert.equal(actionAt(less[0], less[0]!.gutterCols)?.foldId, id + '-more');
  assert.equal(actionAt(less[0], less[0]!.gutterCols + 40)?.foldId, id, 'blank tint beside the toggle closes the card');
  assert.equal(rows({[id + '-more']: false}).filter(row => /file-\d+\.ts$/.test(row.text)).length, 12, 'toggling again returns to the 12-line cap');
});

test('a body of exactly 12 lines has no expander', () => {
  const {rows} = toolFixture('Glob', {pattern: '*'}, Array.from({length: 12}, (_, i) => `f${i}.ts`).join('\n'));
  assert.ok(!rows().some(row => /more lines?$/.test(row.text)));
});

test('empty results render one italic faint line, never nothing, and the header does not repeat it', () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    ['Shell', {command: 'true'}, 'Exit code: 0\n', 'No output'],
    ['Glob', {pattern: '*.zzz'}, '', 'No files matched'],
    ['Grep', {pattern: 'zzz'}, 'No matches found.', 'No matches'],
    ['Read', {file_path: 'empty.txt'}, '1: ', 'Empty file'],
  ];
  for (const [name, args, result, expected] of cases) {
    const {id, rows} = toolFixture(name, args, result, 'completed', 0, name === 'Shell' ? {command: {state: 'exited', exitCode: 0, outputStart: result.length}} :
      name === 'Read' ? {read: {kind: 'text', offset: 1, lines: 0}} : searchFacts(name === 'Glob' ? 'glob' : 'files_with_matches', 0));
    const all = rows();
    const empty = all.find(row => row.text === expected);
    assert.ok(empty, name + ' shows ' + expected);
    const part = empty!.segments!.find(segment => segment.text === expected)!;
    assert.equal(part.italic, true); assert.equal(part.color, faintColor());
    const header = all.find(row => row.messageId === id)!;
    assert.ok(!rowText(header).includes(expected), 'no duplicate in the header: ' + rowText(header));
  }
});

test('header anatomy: `▮` status icon, open ends in ▾ with the title in fg, folded shows ▸ only on hover (cells reserved), elapsed time faint and inline elapsed time faint and inline (>=1s; <1s omitted)', () => {
  const {id, rows} = toolFixture('Glob', {pattern: 'src/*.ts'}, 'src/a.ts\nsrc/b.ts', 'completed', 0, searchFacts('glob', 2));
  const open = rows().find(row => row.messageId === id)!;
  assert.match(open.text, /^▮ Glob\(src\/\*\.ts\) · 2 files ▾\s*$/);
  const folded = rows({[id]: false}).find(row => row.messageId === id)!;
  assert.match(folded.text, /^▮ Glob\(src\/\*\.ts\) · 2 files\s*$/);
  assert.equal(folded.segments!.find(segment => segment.selectionKey === id + ':title')!.color, palette.muted);
  assert.ok(!folded.text.includes('▸'), 'folded and not hovered: no mark');
  const lit = rows({[id]: false}, id).find(row => row.messageId === id)!;
  assert.match(lit.text, /^▮ Glob\(src\/\*\.ts\) · 2 files ▸\s*$/);
  assert.equal(stringWidth(lit.text), stringWidth(folded.text), 'the mark cells are reserved, nothing moves');
  assert.ok(lit.segments!.every(segment => segment.bg === undefined), 'hover never sets a background');
  assert.equal(open.segments!.find(segment => segment.selectionKey === id + ':title')!.color, palette.fg);
  const slow = toolFixture('Glob', {pattern: 'src/*.ts'}, 'src/a.ts\nsrc/b.ts', 'completed', 2300, searchFacts('glob', 2));
  const slowFolded = slow.rows({[slow.id]: false}).find(row => row.messageId === slow.id)!;
  assert.match(slowFolded.text, /^▮ Glob\(src\/\*\.ts\) · 2 files · 2s\s*$/);
  const time = slowFolded.segments!.find(segment => segment.selectionKey === slow.id + ':status')!;
  assert.equal(time.color, faintColor());
});

test('a failed call shows its reason folded, and the fault word + full text once when expanded', () => {
  const {id, rows} = toolFixture('Read', {file_path: 'missing.ts'}, 'File not found: missing.ts\nCheck the path.', 'failed');
  const folded = rows({[id]: false});
  assert.match(rowText(folded.find(row => row.messageId === id)!), /Read\(missing\.ts\)\s*$/);
  assert.match(rowText(folded.find(row => row.messageId === id + '-fault')!), /⎿ Error · File not found: missing\.ts/);
  const expanded = rows({[id + '-fault']: true});
  assert.match(rowText(expanded.find(row => row.messageId === id + '-fault')!), /⎿ Error\s+▾\s*$/, 'expanded: the label and `▾`');
  assert.doesNotMatch(rowText(folded.find(row => row.messageId === id + '-fault')!), /[▸▾]/, 'folded: the mark shows only on hover');
  assert.match(rowText(rows({[id]: false}, id + '-fault').find(row => row.messageId === id + '-fault')!), /▸\s*$/, 'hovered: an expandable corner ends in `▸`');
  assert.equal(expanded.filter(row => row.text.includes('File not found: missing.ts')).length, 1, 'reason shown once in the corner block');
  assert.ok(expanded.some(row => row.text.trim() === 'Check the path.' && row.color === palette.error));
});

test('links, URLs and domains are underlined in the link color; the terminal encodes the underline', () => {
  const parts = linkSegments('see https://example.com/a/b, docs.anthropic.com/en and localhost:5173/index.html or README.md.');
  const links = parts.filter(part => part.underline);
  assert.deepEqual(links.map(part => part.text), ['https://example.com/a/b', 'docs.anthropic.com/en', 'localhost:5173/index.html']);
  assert.ok(links.every(part => part.color === palette.link));
  assert.ok(parts.filter(part => !part.underline).every(part => !part.color));
  const row = {messageId: 'x', line: 0, text: 'docs.anthropic.com', railColor: '', gutterCols: 0, softWrap: false, noSelect: true, tone: 'body',
    segments: [{text: 'docs.anthropic.com', underline: true, color: palette.link}]} as unknown as SceneRow;
  assert.ok(encodeRow(row, 0, null).includes('\x1b[4m'));
  assert.ok(!strip(encodeRow(row, 0, null)).includes('\x1b'));
});

test('shell shows the command, then the output tail with the expander above it; expanding reveals the earlier lines', () => {
  const {id, rows} = toolFixture('Shell', {command: 'npm test'}, 'Exit code: 1\n' + lines(20).join('\n') + '\nStderr:\nboom', 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  const closed = rows();
  const at = (text: string) => closed.findIndex(row => row.text === text);
  assert.ok(at('$ npm test') > 0);
  const more = closed.findIndex(row => row.messageId === id + '-more');
  assert.ok(more > at('$ npm test') && more < at('line 10'), 'expander between the command and the tail');
  assert.equal(closed[more]!.text, '… 9 more lines');
  assert.ok(at('line 9') < 0 && at('line 10') > 0 && at('boom') > at('line 20'));
  assert.equal(closed.find(row => row.text === 'boom')!.color, palette.error, 'stderr in the error color');
  assert.match(rowText(closed.find(row => row.messageId === id)!), /Shell\(npm test\) · Error · Exit 1/, 'open: the result is in the header');
  assert.equal(closed.some(row => row.messageId === id + '-fault'), false, 'open: no corner');
  const folded = rows({[id]: false});
  assert.match(rowText(folded.find(row => row.messageId === id + '-fault')!), /⎿ Error · Exit 1/, 'folded: the result hangs in the corner');
  const expanded = rows({[id + '-more']: true});
  assert.ok(expanded.findIndex(row => row.text === 'line 1') < expanded.findIndex(row => row.text === 'line 20'));
  assert.equal(expanded.filter(row => row.messageId === id + '-more').length, 1, 'tail mode keeps the toggle above the tail');
  assert.equal(expanded.find(row => row.messageId === id + '-more')!.text, '… show less');
});

test('an expanded tool group lists each member as its own folded row with its summary, each expandable with the same anatomy', async () => {
  const {RuntimeStore} = await import('../src/runtime/store.js');
  const {Steps} = await import('../src/runtime/steps.js');
  const {buildStageRows} = await import('../src/tui/timeline/stage.js');
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  const call = (name: string, args: Record<string, unknown>, result: string) => {
    const id = steps.tool({id: name + Math.random(), name, arguments: JSON.stringify(args)}); steps.start(id); steps.finish(id, 'completed', name + '\n' + result, undefined, undefined, undefined,
      name === 'Read' ? {read: {kind: 'text', offset: 1, lines: 2}} : searchFacts('content', 1)); return id;
  };
  const read = call('Read', {file_path: 'src/a.ts'}, '1: x\n2: y');
  call('Grep', {pattern: 'x', output_mode: 'content'}, 'src/a.ts:1: x');
  const snapshot = store.getSnapshot();
  const group = snapshot.messages.find(message => message.kind === 'tool')!.id + '-run';
  const rows = (folds: Record<string, boolean>) => buildStageRows(snapshot, 's', 'logox', 90, folds, null).map(rowText);
  const folded = rows({[group]: true});
  assert.ok(folded.some(text => /^ {2}▮ Read\(src\/a\.ts\) · 2 lines\s*$/.test(text)));
  assert.ok(folded.some(text => /^ {2}▮ Grep\("x"\) · 1 match in 1 file\s*$/.test(text)));
  const one = rows({[group]: true, [read]: true});
  assert.ok(one.some(text => /^ {2}▮ Read\(src\/a\.ts\).* ▾\s*$/.test(text)) && one.some(text => /^ {4}1 {2}x/.test(text)));
  assert.ok(one.some(text => /^ {2}▮ Grep/.test(text)), 'siblings stay folded');
});
