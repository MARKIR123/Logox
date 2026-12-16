import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import type {Message} from '../src/runtime/contracts.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {applyUiSettings, defaultUiSettings} from '../src/config/ui-settings.js';
import {groupTimeline, groupToolMessages, summarizeRun, type TimelineItem, type ToolGroup} from '../src/tui/timeline/tool-groups.js';
import {palette} from '../src/tui/appearance/theme.js';
import {toolGroupRow} from '../src/tui/timeline/group-row.js';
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
const edit = (file: string, step?: Partial<NonNullable<Message['step']>>) => tool('Edit', {file_path: file, old_string: 'a', new_string: 'b\nc'}, step ?? {facts: {file: {kind: 'edit', path: file, stats: {added: 2, removed: 1}}}});
const read = (file: string) => tool('Read', {file_path: file});
const browse = (name: string) => tool('mcp', {server: 'playwright', action: 'call', tool: name});
const text = (value: string, extra: Partial<Message> = {}): Message => ({id: `m${++counter}`, sessionId: 's', ownerId: 'techne', role: 'assistant', text: value, ...extra});
const edits = (count: number) => Array.from({length: count}, (_, index) => edit(`f${index}.ts`));
const kinds = (items: readonly TimelineItem[]) => items.map(item => item.type === 'group' ? `${item.kind}:${item.messages.length}` : item.type === 'edits' ? `E${item.messages.length}` : 'M');

test('plain text splits completed work and ordinary thinking stays in chronological order', () => {
  const items = groupTimeline([...edits(4), text('Now the styles'), edit('a.css'), edit('b.css'), text('Checking'), ...edits(3), text('done')]);
  assert.deepEqual(kinds(items), ['run:4', 'M', 'run:2', 'M', 'run:3', 'M']);
  const thinking = text('hmm', {kind: 'thinking'});
  assert.deepEqual(kinds(groupTimeline([edit('x.ts'), thinking, edit('y.ts'), edit('z.ts'), text('end')])), ['run:4', 'M'], 'a thinking row does not split a run');
  assert.deepEqual(kinds(groupTimeline([edit('x.ts'), edit('y.ts'), text('peer', {role: 'user', inputKind: 'collaboration'}), edit('z.ts'), edit('w.ts'), edit('v.ts'), text('end')])), ['run:2', 'M', 'run:3', 'M'], 'an incoming message splits');
});

test('a native heading owns even one tool but never crosses prose, recovery or another speaker', () => {
  const heading = text('**Checking output**\n\nBody', {kind: 'thinking', reasoningSource: 'summary'});
  const call = read('a');
  const items = groupTimeline([heading, call]);
  assert.deepEqual(kinds(items), ['run:1']);
  const group = items[0] as ToolGroup;
  assert.equal(group.heading, 'Checking output');
  assert.equal(group.headingMessage, heading);
  assert.deepEqual(group.items, [{type: 'message', message: call}]);
  assert.deepEqual(kinds(groupTimeline([heading, text('prose'), call])), ['M', 'M', 'M']);
  assert.deepEqual(kinds(groupTimeline([heading, {...call, ownerId: 'other'}])), ['M', 'M']);
  assert.deepEqual(kinds(groupTimeline([heading, {...call, activityId: 'other'}])), ['M', 'M']);
  const unknown = tool('mcp', {action: 'call', server: 'calendar'}, {state: 'running'});
  const [active] = groupTimeline([heading, unknown]) as ToolGroup[];
  assert.equal(active!.running, true);
  assert.equal(active!.elapsedMs, 100);
  const recovered = {...heading, step: {...call.step!, recovered: {what: 'empty', retries: 1, episode: 1}}};
  assert.deepEqual(kinds(groupTimeline([recovered, call])), ['M', 'M']);
});

test('intent headings split runs, reads and same-file edits, but raw reasoning never does', () => {
  const heading = text('**Checking output**', {kind: 'thinking', reasoningSource: 'summary'});
  assert.deepEqual(kinds(groupTimeline([...edits(3), heading, ...edits(4)])), ['run:3', 'run:4']);
  for (const verbose of [false, true]) {
    const split = (middle: Message) => groupTimeline([read('a'), read('b'), middle, read('c'), read('d')], {verbose});
    assert.deepEqual(kinds(split(heading)), verbose ? ['explore:2', 'M', 'explore:2'] : ['run:2', 'run:2']);
    assert.deepEqual(kinds(split({...heading, reasoningSource: 'reasoning'})), verbose ? ['explore:5'] : ['run:5']);
    assert.deepEqual(kinds(groupTimeline([edit('a'), heading, edit('a')], {verbose})), verbose ? ['M', 'M', 'M'] : ['M', 'run:1']);
  }
});

test('a finished run summarizes calls, files with summed lines, Browser, screenshots and failures', () => {
  const calls = [edit('src/a.css'), edit('src/a.css'), edit('b.ts'), browse('browser_navigate'), browse('browser_take_screenshot'), read('shot1.png'), browse('browser_click'),
    edit('c.ts', {state: 'failed'}), text('end')];
  const heading = text('**Verify styles**', {kind: 'thinking', reasoningSource: 'summary'});
  const [group] = groupTimeline([heading, ...calls]) as ToolGroup[];
  assert.deepEqual(group!.items?.map(i => i.type === 'message' && i.message), calls.slice(0, -1));
  assert.equal(group!.kind, 'run');
  assert.deepEqual(group!.summary, {calls: 8, files: [{path: 'src/a.css', added: 4, removed: 2}, {path: 'b.ts', added: 2, removed: 1}], browser: 3, shots: 1, failed: 1, denied: 0});
  const row = toolGroupRow(group!, {id: group!.id, open: false, width: 200});
  assert.equal(row.titleSegments.map(part => part.text).join(''), 'Verify styles');
  assert.match(row.summarySegments.map(part => part.text).join(''), /8 calls.*2 saved.*1 failed/);
  assert.equal(summarizeRun([edit('only.ts')]).failed, 0);
});

test('the live work group keeps the first call id through completion, text and actor boundaries', () => {
  const all = edits(12);
  for (let count = 2; count <= 12; count++) {
    const items = groupTimeline(all.slice(0, count), {live: true});
    assert.deepEqual(kinds(items), ['run:' + count]);
    const group = items[0] as ToolGroup;
    assert.equal(group.live, true);
    assert.equal(group.id, all[0]!.id + '-run');
  }
  for (const [group] of [groupTimeline(all), groupTimeline(all, {live: true, ended: true}), groupTimeline([...all, text('end')], {live: true})]) {
    assert.ok(group?.type === 'group');
    assert.equal(group.live, false);
    assert.equal(group.id, all[0]!.id + '-run');
  }
});

test('automatic groups follow sustained changes of work, not every switch of tool', () => {
  const command = () => tool('Shell', {command: 'npm test'});
  const calls = [read('a'), tool('Shell', {command: 'ls'}), ...edits(2), command(), command()];
  const groups = groupTimeline(calls, {live: true}) as ToolGroup[];
  assert.deepEqual(kinds(groups), ['run:2', 'run:2', 'run:2']);
  assert.deepEqual(groups.map(g => g.counts), [{read: 1, list: 1}, {edit: 2}, {command: 2}]);
  assert.deepEqual(groups.map(g => g.live), [false, false, true]);
  assert.deepEqual(groups.flatMap(g => g.messages), calls);
  assert.deepEqual(kinds(groupTimeline([edit('a'), read('b'), edit('c'), command()])), ['run:4']);
});

test('approval, coordination and caught Script failures stay visible outside groups', () => {
  const script = tool('Script', {}, {script: [{call: {name: 'Read', id: 'err', arguments: '{}'}, state: 'failed', elapsedMs: 1, text: 'error'}]});
  const title = text('**Verify layout**', {kind: 'thinking', reasoningSource: 'summary'});
  assert.deepEqual(kinds(groupTimeline([title, script])), ['M', 'M']);
  assert.deepEqual(kinds(groupTimeline([title, tool('Shell', {}), tool('Script', {}), read('a')])), ['run:3']);
  for (const call of [script, tool('SendMessage', {}), tool('Automa', {}), tool('Read', {}, {state: 'waiting'})]) {
    const items = groupTimeline([...edits(2), call, ...edits(2)]);
    assert.deepEqual(kinds(items), ['run:2', 'M', 'run:2']);
    assert.deepEqual(items[1], {type: 'message', message: call});
  }
});

test('a screenshot Read right after a Browser row folds into it; verbose keeps it apart', () => {
  const calls = [browse('browser_navigate'), browse('browser_take_screenshot'), read('shot1.png')];
  const [group] = groupToolMessages(calls) as ToolGroup[];
  assert.equal(group!.kind, 'browser'); assert.equal(group!.messages.length, 3); assert.deepEqual(group!.shots, ['shot1.png']);
  assert.deepEqual(kinds(groupToolMessages([read('notes.md'), browse('browser_click'), read('a.ts')])), ['M', 'browser:1', 'M'], 'only an image directly after Browser');
  assert.deepEqual(kinds(groupToolMessages([text('x'), read('shot.png'), browse('browser_click')])), ['M', 'M', 'browser:1']);
  assert.deepEqual(kinds(groupTimeline(calls, {verbose: true})), ['browser:2', 'M']);
  const active = groupTimeline(calls, {live: true}) as ToolGroup[];
  assert.deepEqual(kinds(active), ['browser:3']);
  assert.deepEqual(active[0]?.shots, ['shot1.png']);
  assert.ok(!active[0]?.live, 'browser retains its own collapsed default');
  const failed = {...calls[0]!, step: {...calls[0]!.step!, state: 'failed' as const}};
  assert.deepEqual(kinds(groupTimeline([...calls, failed])), ['browser:3', 'M']);
});

test('silent tools neither inflate summaries nor hide failures inside unrelated groups', () => {
  const silent = tool('Read', {}, {terminalVisibility: 'silent'});
  const failed = tool('_GitStatus', {}, {terminalVisibility: 'silent', state: 'failed'});
  const items = groupTimeline([read('a'), silent, edit('x'), failed, read('b')]);
  assert.deepEqual(kinds(items), ['run:3', 'M', 'M']);
  assert.deepEqual(items[1], {type: 'message', message: failed});
  const group = items[0] as ToolGroup;
  assert.equal(group.summary?.calls, 2);
  assert.equal(summarizeRun([tool('_GitStatus', {}), silent]).calls, 0);
  assert.deepEqual(kinds(groupTimeline([read('a'), tool('LoadTools', {}, {state: 'failed'}), read('b')])), ['M', 'M', 'M']);
  assert.deepEqual(group.counts, {read: 1, edit: 1});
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
    steps.start(id); steps.finish(id, 'completed', 'Edit\nok', undefined, undefined, undefined, {file: {kind: 'edit', path: `f${index}.ts`, stats: {added: 2, removed: 1}}}); ids.push(id);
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
      disposition === 'denied' ? {source: 'rule', reason: 'Matched an explicit deny rule'} : undefined,
      name === 'ShellJob' ? {command: {state: 'exited', exitCode: 2}} : undefined);
    return id;
  };
  const run = call('Shell', 'Exit code: 0') + '-run';
  const job = call('ShellJob', 'Background job job-1 exited with code 99.\nRun time: 3m25s');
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

test('ShellJob status depends only on its observation, not the receipt', async () => {
  const {shellJobStatus} = await import('../src/tools/ShellJobTool/UI.js');
  assert.equal(shellJobStatus({state: 'exited', exitCode: 19}).color, palette.error);
  assert.equal(shellJobStatus({state: 'exited', exitCode: 0}).text, 'Job exit 0');
  assert.equal(shellJobStatus({state: 'stopped'}).text, 'Job stopped');
  assert.equal(shellJobStatus({state: 'running'}).text, 'Job running');
  assert.equal(shellJobStatus().text, 'Job unknown');
});

test('in the actor window a finished run is one collapsed row that opens in place on a click, restored like live', () => {
  const live = actorWindow(5, {report: true}), restored = actorWindow(5, {report: true});
  const rows = buildStageRows(live.store.getSnapshot(), 's', 'techne', 100, {}, null);
  const header = rows.find(row => row.messageId === live.ids[0]! + '-run')!;
  assert.ok(header, flat(rows).join('\n'));
  assert.match(header.text, /5 edits/);
  assert.ok(!rows.some(row => /Edit[ (]f0\.ts/.test(row.text)), 'collapsed: no inner rows');
  assert.ok(rows.some(row => row.text.includes('All edited.')), 'the text stays visible');
  const replay = buildStageRows(restored.store.getSnapshot(), 's', 'techne', 100, {}, null);
  assert.equal(replay.find(row => row.messageId === restored.ids[0]! + '-run')?.text, header.text);
  const prose = rows.findIndex(row => row.text === 'All edited.');
  assert.equal(rows[prose - 1]!.tone, 'spacer');
  assert.equal(rows[prose - 2], header, 'one blank row separates the folded run and prose');
  const foldId = live.ids[0]! + '-run';
  assert.equal(actionAt(header, header.gutterCols)?.foldId, foldId, 'a click targets the run fold');
  const opened = buildStageRows(live.store.getSnapshot(), 's', 'techne', 100, {[foldId]: true}, null);
  assert.ok(opened.some(row => row.messageId === foldId && /5 edits/.test(row.text)));
  assert.ok(opened.some(row => /Edit[ (]f0\.ts/.test(row.text)) && opened.some(row => /Edit[ (]f4\.ts/.test(row.text)), 'opened: the rows as before');
});

test('the live group opens every tool by default and can be closed explicitly', () => {
  const f = actorWindow(8, {running: true});
  const rows = flat(buildStageRows(f.store.getSnapshot(), 's', 'techne', 100, {}, null));
  assert.ok(rows.some(row => /8 edits/.test(row)), rows.join('\n'));
  for (let index = 0; index < 8; index++) assert.ok(rows.some(row => /Edit/.test(row) && row.includes('f' + index + '.ts')), 'visible edit ' + index);
  const closed = flat(buildStageRows(f.store.getSnapshot(), 's', 'techne', 100, {[f.ids[0]! + '-run']: false}, null));
  assert.ok(!closed.some(row => row.includes('f0.ts')));
});

test('inside an open actor card in the Director window the run reads the same', () => {
  const f = actorWindow(5, {report: true});
  const rows = flat(buildStageRows(f.store.getSnapshot(), 's', 'logox', 100, {a: true}, null));
  assert.ok(rows.some(row => /5 edits/.test(row)), rows.join('\n'));
  assert.ok(!rows.some(row => /Edit[ (]f0\.ts/.test(row)));
});

test('Tool output verbose shows every row and toggling re-renders', () => {
  const f = actorWindow(5, {report: true});
  const show = () => flat(buildStageRows(f.store.getSnapshot(), 's', 'techne', 100, {}, null));
  assert.ok(show().some(row => /5 edits/.test(row)));
  applyUiSettings({toolOutput: 'verbose'});
  const verbose = show();
  assert.ok(!verbose.some(row => /5 edits/.test(row)));
  for (let index = 0; index < 5; index++) assert.ok(verbose.some(row => /Edit/.test(row) && row.includes(`f${index}.ts`)));
  applyUiSettings({toolOutput: 'concise'});
  assert.ok(show().some(row => /5 edits/.test(row)));
});

test('summary retains saves from failed checks and script children without manufacturing line totals', () => {
  const save = {kind: 'edit' as const, path: '/a/x.ts'};
  const failed = tool('Edit', {run: 'false'}, {state: 'failed', facts: {file: save, command: {state: 'exited', exitCode: 1}}});
  const script = tool('Script', {}, {script: [{call: {name: 'Write', id: 'nested', arguments: '{}'}, elapsedMs: 0, text: '', state: 'completed',
    facts: {file: {...save, path: '/b/x.ts', stats: {added: 6, removed: 1}}}}]});
  const result = summarizeRun([failed, edit('/a/x.ts'), script]);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.files, [{path: '/a/x.ts'}, {path: '/b/x.ts', added: 6, removed: 1}]);
});
