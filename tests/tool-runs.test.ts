import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import type {Message} from '../src/runtime/contracts.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {applyUiSettings, defaultUiSettings} from '../src/config/ui-settings.js';
import {groupTimeline, groupToolMessages, summarizeRun, LIVE_VISIBLE, type TimelineItem, type ToolGroup} from '../src/tui/timeline/tool-groups.js';
import {palette} from '../src/tui/appearance/theme.js';
import {runGroupRow} from '../src/tui/timeline/group-row.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt} from '../src/tui/timeline/scene.js';

afterEach(() => applyUiSettings(defaultUiSettings));

let counter = 0;
function tool(name: string, args: Record<string, unknown>, step: Partial<NonNullable<Message['step']>> = {}): Message {
  const id = `t${++counter}`;
  const argText = JSON.stringify(args);
  return {id, sessionId: 's', ownerId: 'techne', role: 'assistant', kind: 'tool', text: `${name}\n${argText}`,
    step: {title: name, state: 'completed', elapsedMs: 100, call: {id, name, arguments: argText}, ...step}};
}
const edit = (file: string, step?: Partial<NonNullable<Message['step']>>) => tool('Edit', {file_path: file, old_string: 'a', new_string: 'b\nc'}, step);
const read = (file: string) => tool('Read', {file_path: file});
const browse = (name: string) => tool('mcp', {server: 'playwright', action: 'call', tool: name});
const text = (value: string, extra: Partial<Message> = {}): Message => ({id: `m${++counter}`, sessionId: 's', ownerId: 'techne', role: 'assistant', text: value, ...extra});
const edits = (count: number) => Array.from({length: count}, (_, index) => edit(`f${index}.ts`));
const kinds = (items: readonly TimelineItem[]) => items.map(item => item.type === 'group' ? `${item.kind}:${item.messages.length}` : item.type === 'edits' ? `E${item.messages.length}` : 'M');

test('text splits runs: each finished run of three or more rows is one collapsed group, shorter runs stay rows', () => {
  const items = groupTimeline([...edits(4), text('Now the styles'), edit('a.css'), edit('b.css'), text('Checking'), ...edits(3), text('done')]);
  assert.deepEqual(kinds(items), ['run:4', 'M', 'M', 'M', 'M', 'run:3', 'M']);
  const thinking = text('hmm', {kind: 'thinking'});
  assert.deepEqual(kinds(groupTimeline([edit('x.ts'), thinking, edit('y.ts'), edit('z.ts'), text('end')])), ['run:4', 'M'], 'a thinking row does not split a run');
  assert.deepEqual(kinds(groupTimeline([edit('x.ts'), edit('y.ts'), text('peer', {role: 'user', inputKind: 'collaboration'}), edit('z.ts'), edit('w.ts'), edit('v.ts'), text('end')])), ['M', 'M', 'M', 'run:3', 'M'], 'an incoming message splits');
});

test('a finished run summarizes calls, files with summed lines, Browser, screenshots and failures', () => {
  const calls = [edit('src/a.css'), edit('src/a.css'), edit('b.ts'), browse('browser_navigate'), browse('browser_take_screenshot'), read('shot1.png'), browse('browser_click'),
    edit('c.ts', {state: 'failed'}), text('end')];
  const [group] = groupTimeline(calls) as ToolGroup[];
  assert.equal(group!.kind, 'run');
  assert.deepEqual(group!.summary, {calls: 8, files: [{path: 'src/a.css', added: 4, removed: 2}, {path: 'b.ts', added: 2, removed: 1}], browser: 3, shots: 1, failed: 1, denied: 0});
  const row = runGroupRow(group!, {id: group!.id, open: false, width: 200});
  assert.equal(row.titleSegments.map(segment => segment.text).join(''), '8 tool calls · a.css +4 −2, b.ts +2 −1 · Browser 3 · 1 screenshot · 1 failed');
  assert.equal(row.titleSegments.find(part => part.text === ' +4')?.color, palette.diffAdded);
  assert.equal(row.titleSegments.find(part => part.text === ' −2')?.color, palette.diffRemoved);
  let offset = 0;
  for (const part of row.titleSegments) {
    assert.equal(part.selectionOffset, offset);
    offset += part.text.length;
  }
  assert.equal(row.titleSegments.at(-1)!.text, ' · 1 failed');
  assert.notEqual(row.titleSegments.at(-1)!.color, row.titleSegments[0]!.color, 'failed has its own colour');
  const narrow = runGroupRow(group!, {id: group!.id, open: true, width: 40}).titleSegments.map(segment => segment.text).join('');
  assert.match(narrow, /^8 tool calls/); assert.match(narrow, /1 failed$/); assert.ok(narrow.length <= 40);
  assert.equal(summarizeRun([edit('only.ts')]).failed, 0);
});

test('the live run keeps its last five calls visible and folds older ones above them, monotonically', () => {
  const all = edits(12);
  let previous = 0;
  for (let count = 1; count <= 12; count++) {
    const items = groupTimeline(all.slice(0, count), {live: true});
    const group = items[0]?.type === 'group' && items[0].kind === 'run' ? items[0] : undefined;
    const folded = group?.messages.length ?? 0;
    assert.ok(folded >= previous, 'rows only move into the group');
    previous = folded;
    if (count <= LIVE_VISIBLE + 2) assert.equal(group, undefined, `${count} calls: nothing folded yet`);
    else {
      assert.equal(folded, count - LIVE_VISIBLE);
      assert.equal(items.length, 1 + LIVE_VISIBLE, 'the last five stay rows');
      assert.equal(group!.id, all[0]!.id + '-run', 'the id follows the first call of the run');
    }
  }
  const ended = groupTimeline(all, {live: false});
  assert.deepEqual(kinds(ended), ['run:12']);
  assert.equal((ended[0] as ToolGroup).id, all[0]!.id + '-run', 'same fold id live and finished');
  assert.deepEqual(kinds(groupTimeline(all, {live: true, ended: true})), ['run:12'], 'an actor card after the run ends it');
  assert.deepEqual(kinds(groupTimeline([...all, text('now text')], {live: true})), ['run:12', 'M'], 'text after the run finishes it');
});

test('a screenshot Read right after a Browser row folds into it; verbose keeps it apart', () => {
  const calls = [browse('browser_navigate'), browse('browser_take_screenshot'), read('shot1.png')];
  const [group] = groupToolMessages(calls) as ToolGroup[];
  assert.equal(group!.kind, 'browser'); assert.equal(group!.messages.length, 3); assert.deepEqual(group!.shots, ['shot1.png']);
  assert.deepEqual(kinds(groupToolMessages([read('notes.md'), browse('browser_click'), read('a.ts')])), ['M', 'browser:1', 'M'], 'only an image directly after Browser');
  assert.deepEqual(kinds(groupToolMessages([text('x'), read('shot.png'), browse('browser_click')])), ['M', 'M', 'browser:1']);
  assert.deepEqual(kinds(groupTimeline(calls, {verbose: true})), ['browser:2', 'M']);
});

test('verbose shows every row: no run grouping', () => {
  assert.deepEqual(kinds(groupTimeline([...edits(6), text('end')], {verbose: true})), ['M', 'M', 'M', 'M', 'M', 'M', 'M']);
});

function actorWindow(toolCount: number, opts: {report?: boolean; running?: boolean} = {}) {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'actor', title: 'Polish', taskTitle: 'Polish', status: opts.running ? 'running' : 'completed', stage: '', detail: '', inputKind: 'director'});
  store.message('s', 'techne', 'user', 'Brief', {activityId: 'a', inputKind: 'director'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: 'techne'}, () => 100, () => undefined);
  const ids: string[] = [];
  for (let index = 0; index < toolCount; index++) {
    const id = steps.tool({id: `e${index}`, name: 'Edit', arguments: JSON.stringify({file_path: `f${index}.ts`, old_string: 'a', new_string: 'b\nc'})});
    steps.start(id); steps.finish(id, 'completed', 'Edit\nok'); ids.push(id);
  }
  if (opts.report) store.message('s', 'techne', 'assistant', 'All edited.', {activityId: 'a'});
  return {store, ids};
}
const flat = (rows: readonly {text: string}[]) => rows.map(row => row.text);

test('denied, skipped and cancelled calls are not execution failures; a timeout is', () => {
  const denied = edit('a', {state: 'failed', disposition: 'denied'});
  const summary = summarizeRun([denied, edit('b', {state: 'failed', disposition: 'skipped'}),
    edit('c', {state: 'cancelled'}), edit('d', {state: 'failed', disposition: 'timeout'})]);
  assert.deepEqual([summary.calls, summary.denied, summary.failed, summary.files], [4, 1, 1, []]);
  assert.equal(groupToolMessages([edit('a'), denied, edit('a')]).length, 3, 'merged edits never hide the denied call');
});

test('a run distinguishes job exits, denials and errors on narrow, hovered and replayed rows', () => {
  const {store} = actorWindow(0);
  let now = 1_000;
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: 'techne'}, () => now);
  const call = (name: string, result: string, disposition?: 'error' | 'denied') => {
    const args = name === 'ShellJob' ? {id: 'job-1', wait: true} : {command: 'npm run build:long-task'};
    const id = steps.tool({id: String(now), name, arguments: JSON.stringify(args)});
    steps.start(id); now += name === 'ShellJob' ? 205_000 : 1000;
    steps.finish(id, disposition ? 'failed' : 'completed', name + '\n' + result, disposition, undefined,
      disposition === 'denied' ? {source: 'rule', reason: 'Matched an explicit deny rule'} : undefined);
    return id;
  };
  const run = call('Shell', 'Exit code: 0') + '-run';
  const job = call('ShellJob', 'Background job job-1 exited with code 2.\nRun time: 3m25s');
  const denied = call('Shell', 'Operation denied.', 'denied');
  call('Shell', 'Exit code: 0');
  const failed = call('Shell', 'Exit code: 1\nfailed', 'error');
  const snapshot = store.getSnapshot();
  for (const width of [82, 40, 32, 26]) for (const hover of [null, run, denied, failed]) {
    const rows = buildStageRows(hover ? snapshot : structuredClone(snapshot), 's', 'techne', width, {[run]: true}, hover);
    const row = (id: string) => rows.find(r => r.messageId === id)!;
    const icon = (id: string) => row(id).segments!.find(s => s.selectionKey === id + ':icon')?.color;
    assert.match(row(run).text, /1 denied.*1 failed/);
    assert.equal(actionAt(row(run), row(run).gutterCols)?.foldId, run);
    assert.equal(icon(denied), palette.warning);
    if (width === 82) assert.ok(rows.some(r => r.text.includes('Denied · by permission rules · Matched an explicit deny rule')));
    assert.equal(icon(failed), palette.error);
    assert.equal(icon(job), palette.muted, 'the job failed, not the wait');
    assert.match(row(job).text, /exit 2/i);
    if (width === 82) assert.match(row(job).text, /job-1 · Job exit 2 · 3m25s/);
  }
});

test('ShellJob reads only the receipt, never an exit code printed by stdout', async () => {
  const {shellJobStatus} = await import('../src/tools/ShellJobTool/UI.js');
  assert.equal(shellJobStatus('Job job-1 (pid 2) exited with code 19, started 1s ago.')?.color, palette.error);
  assert.equal(shellJobStatus('Background job job-1 exited with code 0.')?.text, 'Job exit 0');
  assert.equal(shellJobStatus('Background job job-1 stopped (killed).')?.text, 'Job stopped');
  assert.equal(shellJobStatus('Background job job-1 is still running (timeout).\nBackground job job-1 exited with code 9.')?.text, 'Job running');
  assert.equal(shellJobStatus('Logs\nBackground job job-1 exited with code 9.'), undefined);
});

test('in the actor window a finished run is one collapsed row that opens in place on a click, restored like live', () => {
  const live = actorWindow(5, {report: true}), restored = actorWindow(5, {report: true});
  const rows = buildStageRows(live.store.getSnapshot(), 's', 'techne', 100, {}, null);
  const header = rows.find(row => /^5 tool calls/.test(row.text))!;
  assert.ok(header, flat(rows).join('\n'));
  assert.match(header.text, /f0\.ts \+2 −1, f1\.ts \+2 −1, \+3 more/);
  assert.ok(!rows.some(row => /Edit[ (]f0\.ts/.test(row.text)), 'collapsed: no inner rows');
  assert.ok(rows.some(row => row.text.includes('All edited.')), 'the text stays visible');
  assert.deepEqual(flat(buildStageRows(restored.store.getSnapshot(), 's', 'techne', 100, {}, null)).filter(row => row.includes('tool calls')), flat(rows).filter(row => row.includes('tool calls')));
  const prose = rows.findIndex(row => row.text === 'All edited.');
  assert.equal(rows[prose - 1]!.tone, 'spacer');
  assert.equal(rows[prose - 2], header, 'one blank row separates the folded run and prose');
  const foldId = live.ids[0]! + '-run';
  assert.equal(actionAt(header, header.gutterCols)?.foldId, foldId, 'a click targets the run fold');
  const opened = buildStageRows(live.store.getSnapshot(), 's', 'techne', 100, {[foldId]: true}, null);
  assert.ok(opened.some(row => /^5 tool calls.* ▾\s*$/.test(row.text)));
  assert.ok(opened.some(row => /Edit[ (]f0\.ts/.test(row.text)) && opened.some(row => /Edit[ (]f4\.ts/.test(row.text)), 'opened: the rows as before');
});

test('the live run in the stage keeps five rows and folds the older ones into one group', () => {
  const f = actorWindow(8, {running: true});
  const rows = flat(buildStageRows(f.store.getSnapshot(), 's', 'techne', 100, {}, null));
  assert.ok(rows.some(row => /^3 tool calls/.test(row)), rows.join('\n'));
  for (let index = 0; index < 3; index++) assert.ok(!rows.some(row => row.includes(`f${index}.ts`) && /Edit/.test(row)), `f${index} is folded`);
  for (let index = 3; index < 8; index++) assert.ok(rows.some(row => /Edit/.test(row) && row.includes(`f${index}.ts`)), `f${index} is visible`);
});

test('inside an open actor card in the Director window the run reads the same', () => {
  const f = actorWindow(5, {report: true});
  const rows = flat(buildStageRows(f.store.getSnapshot(), 's', 'logox', 100, {a: true}, null));
  assert.ok(rows.some(row => /5 tool calls · f0\.ts \+2 −1/.test(row)), rows.join('\n'));
  assert.ok(!rows.some(row => /Edit[ (]f0\.ts/.test(row)));
});

test('Tool output verbose shows every row and toggling re-renders', () => {
  const f = actorWindow(5, {report: true});
  const show = () => flat(buildStageRows(f.store.getSnapshot(), 's', 'techne', 100, {}, null));
  assert.ok(show().some(row => /tool calls/.test(row)));
  applyUiSettings({toolOutput: 'verbose'});
  const verbose = show();
  assert.ok(!verbose.some(row => /tool calls/.test(row)));
  for (let index = 0; index < 5; index++) assert.ok(verbose.some(row => /Edit/.test(row) && row.includes(`f${index}.ts`)));
  applyUiSettings({toolOutput: 'concise'});
  assert.ok(show().some(row => /tool calls/.test(row)));
});
