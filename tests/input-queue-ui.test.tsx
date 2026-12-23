import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {RuntimeStore} from '../src/runtime/store.js';
import {App, type AppProps} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {TerminalScreen} from './terminal-screen.js';
import {activeTheme, activeThemeFamily, setActiveTheme} from '../src/config/theme-palette.js';
import type {SubmitDelivery} from '../src/application.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
function addDirector(store: RuntimeStore, id: string) {
  store.activities.create({sessionId: 's', activityId: id, ownerId: 'logox', kind: 'director', title: id,
    status: 'running', stage: 'Working', detail: ''});
  store.message('s', 'logox', 'user', id + ' goal', {activityId: id, inputKind: 'human'});
  return store.message('s', 'logox', 'assistant', 'Working on ' + id, {activityId: id, kind: 'thinking',
    step: {title: 'Thinking', state: 'running', elapsedMs: 0}});
}
async function fixture(options: Partial<AppProps> = {}) {
  const input = new TerminalInput(), output = new TerminalScreen(), store = options.store ?? new RuntimeStore();
  output.columns = 120; output.rows = 24;
  let instance!: ReturnType<typeof renderTerminal>;
  const props: AppProps = {projectRoot: process.cwd(), store, sessionId: 's', stage: true, getStatus: () => ({ownerId: 'logox', name: 'Logox', state: 'running'}),
    onSubmit: async () => {}, onCancel() {}, onClose: async () => {}, ...options};
  await act(async () => {instance = renderTerminal(<App {...props}/>, {stdin: input, stdout: output, stderr: output,
    interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = () => act(async () => {await instance.waitUntilRenderFlush();});
  await flush();
  return {store, input, output, flush, async key(text: string) {await act(async () => {input.write(text);}); await flush();},
    async select(foldId: string) {
      const rows = buildStageRows(store.getSnapshot(), 's', 'logox', output.columns - 1, {}, null);
      const ids = [...new Set(rows.flatMap(row => row.action?.foldId ? [row.action.foldId] : []))];
      const target = ids.indexOf(foldId); assert.ok(target >= 0, 'The selected task must have a visible fold');
      const count = (target - 4 % ids.length + ids.length) % ids.length || ids.length;
      for (let index = 0; index < count; index++) {await act(async () => {input.write('\x0e');}); await flush();}
    },
    async close() {await act(async () => {instance.unmount();}); await instance.waitUntilExit();}
  };
}

test('production footer omits noisy Queue text while maintaining queue and steer semantics', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); const thinking = addDirector(store, 'director-a'); addDirector(store, 'director-b');
  const submissions: {text: string; source?: string | undefined; delivery?: SubmitDelivery | undefined}[] = [], cancelled: string[] = [];
  const f = await fixture({store, getQueuedCount: () => 2, onSubmit: async (text, source, delivery) => {submissions.push({text, source, delivery});}, onCancel: id => {cancelled.push(id);}});
  try {
    assert.equal(f.output.lines.join('\n').includes('Enter Queue'), false, 'Footer must not render Enter Queue hint');
    assert.equal(f.output.lines.join('\n').includes('Queued 2'), false, 'Footer must not render Queued hint');
    await f.key('later work'); await f.key('\r');
    assert.deepEqual(submissions[0], {text: 'later work', source: 'logox', delivery: {mode: 'queue'}});
    await f.select(thinking); await f.key('current correction'); await f.key('\x14');
    assert.deepEqual(submissions[1], {text: 'current correction', source: 'logox', delivery: {mode: 'steer', activityId: 'director-a'}});
    assert.deepEqual(cancelled, []);
  } finally {await f.close();}
});

test('stale selected tasks retain the draft and never steer another live task', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); const thinking = addDirector(store, 'director-a'); addDirector(store, 'director-b');
  const submissions: {text: string; delivery?: SubmitDelivery | undefined}[] = [];
  const f = await fixture({store, onSubmit: async (text, _source, delivery) => {submissions.push({text, delivery});}});
  try {
    await f.select(thinking); await f.key('keep this draft');
    await act(async () => {store.activities.update('s', 'director-a', {status: 'completed'});}); await f.flush();
    await f.key('\x14');
    assert.equal(submissions.length, 0);
    assert.match(f.output.lines.join('\n'), /keep this draft/);
    assert.match(f.output.lines.join('\n'), /no longer active|Select an active/i);
    await f.key('\r'); assert.deepEqual(submissions[0], {text: 'keep this draft', delivery: {mode: 'queue'}});
  } finally {await f.close();}
});

test('a read-only command remains usable while a long submission is pending in the same window', async () => {
  const store = new RuntimeStore(), submissions: string[] = [];
  addDirector(store, 'active');
  let release!: () => void;
  const accepted = new Promise<void>(resolve => {release = resolve;});
  const f = await fixture({store, onSubmit: async text => {submissions.push(text); if (text === '/compact') await accepted;}});
  try {
    await f.key('/compact'); await f.key('\r');
    for (let i = 0; i < 8; i++) await f.key('\x7f');
    await f.key('/usage'); await f.key('\r');
    await f.key('/jobs'); await f.key('\r');
    await f.key('/resume'); await f.key('\r');
    await f.key('/sidebar usage show'); await f.key('\r');
    assert.deepEqual(submissions, ['/compact', '/usage', '/jobs', '/resume', '/sidebar usage show']);
    await f.key('next draft');
    await act(async () => {release(); await accepted;}); await f.flush();
    assert.match(f.output.lines.join('\n'), /next draft/);
  } finally {release(); await f.close();}
});

test('steering rejects command drafts and a pending acceptance cannot duplicate submissions or erase edits', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); const thinking = addDirector(store, 'director-a');
  const submissions: string[] = []; let release!: () => void;
  const accepted = new Promise<void>(resolve => {release = resolve;});
  const f = await fixture({store, onSubmit: async text => {submissions.push(text); await accepted;}});
  try {
    await f.select(thinking); await f.key('/status'); await f.key('\x14');
    assert.deepEqual(submissions, []); assert.match(f.output.lines.join('\n'), /command|routing/i);
    for (let index = 0; index < 7; index++) await f.key('\x7f');
    await f.key('first correction'); await f.key('\x14'); await f.key('\x14');
    assert.deepEqual(submissions, ['first correction']);
    await f.key(' extra'); await act(async () => {release(); await accepted;}); await f.flush();
    assert.match(f.output.lines.join('\n'), /first correction extra/);
  } finally {release(); await f.close();}
});

test('selected Actor steering uses its explicit owner instead of the main-window default', {timeout: 10000}, async () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'actor-a', ownerId: 'techne', kind: 'actor', title: 'Build module', status: 'running', stage: 'Building', detail: ''});
  store.message('s', 'techne', 'user', 'Build module', {activityId: 'actor-a', inputKind: 'director'});
  const submissions: {text: string; source?: string | undefined; delivery?: SubmitDelivery | undefined}[] = [];
  const f = await fixture({store, onSubmit: async (text, source, delivery) => {submissions.push({text, source, delivery});}});
  try {
    await f.select('actor-a'); await f.key('keep the existing interface'); await f.key('\x14');
    assert.deepEqual(submissions[0], {text: 'keep the existing interface', source: 'techne', delivery: {mode: 'steer', activityId: 'actor-a'}});
  } finally {await f.close();}
});

test('later human task rows carry a Queued label until execution actually starts', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'later', ownerId: 'logox', kind: 'director', title: 'Later', status: 'queued', stage: 'Queued', detail: ''});
  store.message('s', 'logox', 'user', 'Later independent work', {activityId: 'later', inputKind: 'human'});
  const text = () => buildStageRows(store.getSnapshot(), 's', 'logox', 80, {}, null).map(row => row.text).join('\n');
  assert.match(text(), /Queued/);
  store.activities.update('s', 'later', {status: 'running'});
  assert.doesNotMatch(text(), /Queued/);
});

test('a steered message is a faint "steered" row inside the running round, not a queue badge or a new round', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'Run', status: 'running', stage: 'Working', detail: ''});
  store.message('s', 'logox', 'user', 'Original goal', {activityId: 'run', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'First thought', {activityId: 'run', kind: 'thinking', step: {title: 'Thinking', state: 'completed', elapsedMs: 1}});
  store.message('s', 'logox', 'user', 'Take the other route', {activityId: 'run', inputKind: 'human', source: 'steered'});
  store.message('s', 'logox', 'assistant', 'Second thought', {activityId: 'run', kind: 'thinking', step: {title: 'Thinking', state: 'running', elapsedMs: 0}});
  const lines = buildStageRows(store.getSnapshot(), 's', 'logox', 80, {}, null).map(row => row.text);
  const text = lines.join('\n');
  assert.match(text, /· steered/);
  assert.match(text, /Take the other route/);
  assert.doesNotMatch(text, /Queued/);
  assert.equal(lines.filter(line => /^\s*\S*\s*(user|You)\b/i.test(line) && !/steered/.test(line)).length <= 1, true);
});

test('footer remains clean without noisy queue counters across menu navigation and narrow widths', {timeout: 10000}, async () => {
  let queued = 2;
  const f = await fixture({getQueuedCount: () => queued});
  try {
    await f.key('/');
    assert.doesNotMatch(f.output.lines.join('\n'), /Queued 2/);
    assert.doesNotMatch(f.output.lines.join('\n'), /Enter Queue/);
    await act(async () => {f.output.resize(26, 12);}); await f.flush();
    assert.doesNotMatch(f.output.lines.join('\n'), /Queued 2/);
    queued = 1; await act(async () => {f.store.message('s', 'logox', 'notice', 'Queue changed.');}); await f.flush();
    assert.doesNotMatch(f.output.lines.join('\n'), /Queued 1/);
    queued = 0; await act(async () => {f.store.message('s', 'logox', 'notice', 'Queue empty.');}); await f.flush();
    assert.doesNotMatch(f.output.lines.join('\n'), /Queued 0/);
  } finally {await f.close();}
});

function addPending(store: RuntimeStore, text: string, ownerId = 'logox', windowId = 'logox') {
  return store.addPending({sessionId: 's', ownerId, windowId, text});
}
const rowOf = (f: Awaited<ReturnType<typeof fixture>>, needle: string) => f.output.lines.findIndex(line => line.includes(needle));
const click = async (f: Awaited<ReturnType<typeof fixture>>, x: number, y: number) => {
  await f.key('\x1b[<0;' + (x + 1) + ';' + (y + 1) + 'M'); await f.key('\x1b[<0;' + (x + 1) + ';' + (y + 1) + 'm');
};

test('the floating menu covers queued actions up to the composer and releases them on Escape', async () => {
  const family = activeThemeFamily(), name = activeTheme(), store = new RuntimeStore(), sent: string[] = [];
  addDirector(store, 'run');
  const id = addPending(store, 'Waiting here');
  setActiveTheme('morning', 'retro-modern');
  const f = await fixture({store, onSendPending: key => {sent.push(key);}});
  try {
    const y = rowOf(f, 'Waiting here'), line = f.output.lines[y]!;
    const x = line.indexOf('Send now');
    assert.ok(x >= 0);
    await f.key('/');
    const choice = f.output.lines[y]!.match(/\/\w+/)?.[0];
    assert.ok(choice, 'last choice touches the composer edge');
    await click(f, x, y);
    assert.deepEqual(sent, []);
    const selected = () => f.output.lines.find(row => /^❯.\/\w/.test(row))?.match(/\/\w+/)?.[0];
    assert.equal(selected(), choice);
    await f.key(`\x1b[<64;${x + 1};${y + 1}M`);
    assert.ok(selected() && selected() !== choice, 'wheel moves the menu selection');
    await act(async () => {f.input.write('\x1b'); await new Promise(resolve => setTimeout(resolve, 40));});
    await f.flush();
    assert.equal(f.output.lines[y], line);
    await click(f, x, y);
    assert.deepEqual(sent, [id]);
  } finally {await f.close(); setActiveTheme(name, family);}
});

test('pending messages sit directly above the composer with Queued · Send now controls and stay out of the timeline', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); addDirector(store, 'run');
  addPending(store, 'first queued'); addPending(store, 'second queued');
  const sent: string[] = [];
  const f = await fixture({store, onSendPending: id => {sent.push(id);}});
  try {
    const a = rowOf(f, 'first queued'), b = rowOf(f, 'second queued');
    assert.ok(a >= 0 && b === a + 1, 'one row per message, oldest first');
    assert.match(f.output.lines[b]!, /Queued · Send now\s+Edit\s*$/);
    const compose = f.output.lines.findLastIndex(line => line.startsWith('❯'));
    assert.equal(compose - b, 2, 'Only the composer hairline separates the list from the composer');
    const timeline = buildStageRows(store.getSnapshot(), 's', 'logox', 119, {}, null).map(row => row.text).join('\n');
    assert.doesNotMatch(timeline, /first queued|second queued/);
    const x = f.output.lines[b]!.indexOf('Send now');
    await click(f, x + 2, b);
    assert.deepEqual(sent, [store.getSnapshot().pending[1]!.id]);
    await click(f, 3, b);
    assert.equal(sent.length, 1, 'Clicking the message text opens it and never sends');
  } finally {await f.close();}
});

test('Ctrl+T with an empty composer sends the newest pending message now; a typed draft keeps the exact steer', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); const thinking = addDirector(store, 'director-a');
  addPending(store, 'older'); const newest = addPending(store, 'newest');
  const sent: string[] = [], submissions: SubmitDelivery[] = [];
  const f = await fixture({store, onSendPending: id => {sent.push(id);}, onSubmit: async (_text, _source, delivery) => {if (delivery) submissions.push(delivery);}});
  try {
    await f.key('\x14');
    assert.deepEqual(sent, [newest]);
    await f.select(thinking); await f.key('typed'); await f.key('\x14');
    assert.deepEqual(sent, [newest], 'A typed draft is steered, not the pending message');
    assert.deepEqual(submissions[0], {mode: 'steer', activityId: 'director-a'});
    await f.key('\x11');
    assert.equal(submissions.length, 1, 'Ctrl+Q is no longer bound');
  } finally {await f.close();}
});

test('Edit withdraws only the chosen queued message, preserves its recipient and waits for Enter', async () => {
  const store = new RuntimeStore(); addDirector(store, 'run');
  const first = addPending(store, 'stay here'); addPending(store, 'edit me', 'techne');
  const sent: string[] = [];
  const f = await fixture({store, onDiscardPending: id => store.takePending(id)?.text,
    onSendPending: id => {sent.push(id);}, onSubmit: async text => {sent.push(text);}});
  try {
    const row = rowOf(f, 'edit me');
    const x = f.output.lines[row]!.indexOf('Edit'); assert.ok(x > 0);
    await click(f, x + 3, row);
    assert.deepEqual(store.getSnapshot().pending.map(item => item.id), [first]);
    assert.ok(rowOf(f, '@techne edit me') >= 0);
    await f.key(' again'); assert.deepEqual(sent, []);
    await f.key('\r'); assert.deepEqual(sent, ['@techne edit me again']);
  } finally {await f.close();}
});

test('Edit never combines a draft with a queued message and a complete row never expands twice', async () => {
  const store = new RuntimeStore(); addDirector(store, 'run'); addPending(store, 'short text');
  const f = await fixture({store, onDiscardPending: id => store.takePending(id)?.text});
  try {
    const row = rowOf(f, 'short text'); await click(f, 3, row);
    assert.equal(f.output.lines.filter(line => line.includes('short text')).length, 1);
    await f.key('my draft');
    const x = f.output.lines[row]!.indexOf('Edit'); assert.ok(x > 0);
    await click(f, x, row);
    assert.equal(store.getSnapshot().pending[0]?.text, 'short text');
    assert.ok(rowOf(f, 'my draft') >= 0); assert.ok(rowOf(f, 'Clear the draft') >= 0);
  } finally {await f.close();}
});

test('pending rows shrink the timeline by their height, clip on narrow terminals and follow the window', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); addDirector(store, 'run');
  addPending(store, 'for techne', 'techne', 'logox'); addPending(store, 'own thread');
  const f = await fixture({store, getActors: () => [{id: 'techne', name: 'Techne', title: 'Craft', role: 'worker', symbol: '◈', color: '#88aaff'} as never]});
  try {
    assert.match(f.output.lines[rowOf(f, 'for techne')]!, /^❯ → techne · for techne/i);
    await act(async () => {f.output.resize(27, 12);}); await f.flush();
    const row = f.output.lines[rowOf(f, 'own')]!;
    assert.ok(row.length <= 27 && /Send now  Edit/.test(row), row);
    await act(async () => {f.output.resize(12, 12);}); await f.flush();
    assert.ok(f.output.lines.every(line => line.length <= 12));
    assert.ok(rowOf(f, 'own') >= 0);
  } finally {await f.close();}
});

test('queued rows are capped at three and the commands menu leaves room for them', {timeout: 10000}, async () => {
  const store = new RuntimeStore(); addDirector(store, 'run');
  for (const n of ['p1', 'p2', 'p3', 'p4', 'p5']) addPending(store, 'pending ' + n);
  const f = await fixture({store});
  try {
    assert.equal(rowOf(f, 'pending p2'), -1, 'Older rows beyond the cap are hidden');
    assert.ok(rowOf(f, 'pending p3') >= 0 && rowOf(f, 'pending p5') >= 0);
    await f.key('/');
    assert.ok(rowOf(f, 'pending p5') >= 0, 'The list stays visible with the command menu open');
    assert.ok(f.output.lines.some(line => line.startsWith('❯ /')));
  } finally {await f.close();}
});
