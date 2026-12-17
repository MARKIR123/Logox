import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {App, type AppProps} from '../src/tui/app.js';
import {NoticeBoard} from '../src/runtime/notices.js';
import type {StageStatus} from '../src/runtime/stage-status.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

const mockStatus = (ownerId: string): StageStatus => ({ownerId, name: ownerId === 'logox' ? 'Logox' : ownerId, state: 'Running', color: '#7a9ee0',
  model: {provider: 'anthropic', model: 'claude-opus-5-5'}, effort: 'high', permission: 'auto'});

async function run(script: (key: (text: string) => Promise<void>, screen: () => string, output: TerminalScreen) => Promise<void>, extra: Record<string, unknown> = {}, stage = false) {
  const input = new Input(), output = new TerminalScreen(), store = new RuntimeStore();
  output.columns = 100; output.rows = 30;
  const ticket = store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a', ownerId: 'techne', title: 'Allow shell?', tool: 'shell',
    arguments: {command: 'npm ci --ignore-scripts'}, reason: 'installs packages', mode: 'auto', suggestion: {tool: 'shell', pattern: 'npm ci', label: 'npm ci *'}, ...extra});
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App projectRoot={process.cwd()} {...(stage ? {stage: true} : {})} store={store} sessionId="s" onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>, {
      stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const key = async (text: string) => {await act(async () => {input.write(text); await delay(40);}); await act(async () => {await instance.waitUntilRenderFlush();});};
  const screen = () => output.text.split('\x1b[1;1H\x1b[J').at(-1)!.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  try {await act(async () => {await instance.waitUntilRenderFlush();}); await script(key, screen, output); return await Promise.race([ticket.result, delay(500).then(() => undefined)]);}
  finally {store.interactions.close(); await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}
}

test('审批卡渲染：头部、$ 命令、风险行与模式、四个选项和快捷键', {timeout: 8000}, async () => {
  let shown = '';
  await run(async (_key, screen) => {shown = screen();});
  assert.match(shown, /Techne/); assert.match(shown, /wants to run · Shell/); assert.match(shown, /Awaiting approval/);
  assert.match(shown, /\$ npm ci --ignore-scripts/); assert.match(shown, /▲ installs packages\s+·\s+mode auto/);
  assert.match(shown, /Allow once\s+y/); assert.match(shown, /for this session\s+s/); assert.match(shown, /in this project\s+a/); assert.match(shown, /Deny and tell Techne why…\s+n/);
});

test('单键快捷键：显式聚焦后 y 允许一次，s 会话授权，a 项目授权；自动聚焦直接 ↓ + Enter 确认', {timeout: 8000}, async () => {
  for (const [shortcut, decision] of [['y', 'allow_once'], ['s', 'allow_session'], ['a', 'allow_project']] as const) {
    const outcome = await run(async key => {await key('\t'); await key(shortcut);});
    assert.ok(outcome?.status === 'answered' && outcome.response.kind === 'permission' && outcome.response.decision === decision, shortcut);
  }
  const enter = await run(async key => {await key('\x1b[B'); await key('\r');});
  assert.ok(enter?.status === 'answered' && enter.response.kind === 'permission' && enter.response.decision === 'allow_session', '↓ 后 Enter');
});

test('拒绝说明：显式聚焦后 n 打开单行说明，Esc 返回，Enter 发送并带上说明；空说明直接拒绝', {timeout: 8000}, async () => {
  let opened = '';
  const outcome = await run(async (key, screen) => {
    await key('\t'); await key('n'); opened = screen();
    await key('\x1b'); await key('n'); await key('先跑测试'); await key('\r');
  });
  assert.match(opened, /Tell Techne why/);
  assert.ok(outcome?.status === 'answered' && outcome.response.kind === 'permission' && outcome.response.decision === 'deny' && outcome.response.note === '先跑测试');
  const bare = await run(async key => {await key('\t'); await key('n'); await key('\r');});
  assert.ok(bare?.status === 'answered' && bare.response.kind === 'permission' && bare.response.decision === 'deny' && bare.response.note === undefined);
});

test('鼠标：点击审批选项即作答（会话授权），点击 Deny 先打开说明', {timeout: 8000}, async () => {
  const click = async (key: (text: string) => Promise<void>, output: TerminalScreen, label: string) => {
    const row = output.lines.findIndex(line => line.includes(label));
    assert.ok(row >= 0, label);
    const x = output.lines[row]!.indexOf(label) + 1;
    await key(`\x1b[<0;${x + 1};${row + 1}M`); await key(`\x1b[<0;${x + 1};${row + 1}m`);
  };
  const session = await run(async (key, _screen, output) => {await click(key, output, 'for this session');}, {}, true);
  assert.ok(session?.status === 'answered' && session.response.kind === 'permission' && session.response.decision === 'allow_session', 'click answers');
  let opened = '';
  const denied = await run(async (key, screen, output) => {await click(key, output, 'Deny and tell'); opened = screen(); await key('\r');}, {}, true);
  assert.match(opened, /Tell Techne why/, 'Deny opens the note first');
  assert.ok(denied?.status === 'answered' && denied.response.kind === 'permission' && denied.response.decision === 'deny');
});

async function mountStage(setup: (store: RuntimeStore) => void, extra: Partial<AppProps> = {}, rows = 28) {
  const input = new Input(), output = new TerminalScreen(), store = new RuntimeStore(), board = new NoticeBoard('s');
  output.columns = 110; output.rows = rows;
  setup(store);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App projectRoot={process.cwd()} stage store={store} sessionId="s" getStatus={mockStatus} notices={board} onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}} {...extra}/>, {
      stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const key = async (text: string) => {await act(async () => {input.write(text); await delay(40);}); await flush();};
  const click = async (x: number, y: number) => {
    await act(async () => {input.write(`\x1b[<0;${x + 1};${y + 1}M`); await delay(25);}); await flush();
    await act(async () => {input.write(`\x1b[<0;${x + 1};${y + 1}m`); await delay(25);}); await flush();
  };
  await flush();
  return {
    store, output, key, click, flush,
    screen: () => output.lines.join('\n'),
    async close() {store.interactions.close(); await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();},
  };
}

test('approval inside an actor card: clicking an option confirms it, clicking the card never folds it, and ↑/↓/Enter work immediately', {timeout: 12000}, async () => {
  let ticket!: ReturnType<RuntimeStore['interactions']['open']>;
  const f = await mountStage(store => {
    store.activities.create({sessionId: 's', activityId: 'a-techne', ownerId: 'techne', kind: 'actor', title: 'Rig pedals', taskTitle: 'Rig pedals', status: 'waiting_input', stage: 'Awaiting approval', detail: ''});
    store.message('s', 'techne', 'assistant', 'Checking rig layout', {activityId: 'a-techne'});
    ticket = store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-techne', ownerId: 'techne', title: 'Allow edit?', tool: 'edit',
      arguments: {file_path: '.logox/skills/public/a.md'}, reason: 'Modifies runtime state or history records', mode: 'auto',
      suggestion: {tool: 'edit', pattern: '.logox/skills/**', label: 'edits under .logox/skills/', sessionOnly: true}});
  });
  try {
    // 1. Clicking the actor card header does NOT fold it, and keeps the approval visible & focused.
    const headerRow = f.output.lines.findIndex(line => line.includes('Rig pedals'));
    assert.ok(headerRow >= 0, 'actor card header is visible');
    await f.click(f.output.lines[headerRow]!.indexOf('Rig pedals') + 1, headerRow);
    await delay(220);
    await f.flush();
    assert.match(f.screen(), /wants to run · Edit/, 'actor card with pending approval did not fold');
    assert.doesNotMatch(f.screen(), /in this project/, 'sessionOnly hides persistent project option');
    // 2. Clicking the session option row inside the actor card confirms it directly.
    const optRow = f.output.lines.findIndex(line => line.includes('edits under .logox/skills/'));
    assert.ok(optRow >= 0, 'session-scoped option row is visible');
    await f.click(f.output.lines[optRow]!.indexOf('edits under') + 1, optRow);
    const outcome = await Promise.race([ticket.result, delay(500).then(() => undefined)]);
    assert.ok(outcome?.status === 'answered' && outcome.response.kind === 'permission' && outcome.response.decision === 'allow_session', 'clicking option row inside actor card confirms allow_session');
  } finally {await f.close();}
});

test('four live streams preserve the draft and explicit approval focus through settlement', {timeout: 10000}, async () => {
  const ids: string[] = [];
  const f = await mountStage(store => {
    for (const ownerId of ['logox', 'techne', 'kalon', 'aletheia']) {
      const activityId = 'live-' + ownerId;
      store.activities.create({sessionId: 's', activityId, ownerId, kind: ownerId === 'logox' ? 'director' : 'actor',
        title: 'Inspect ' + ownerId, status: 'running', stage: 'Replying', detail: ''});
      ids.push(store.message('s', ownerId, 'assistant', ownerId, {activityId}));
    }
  }, {}, 44);
  try {
    const {store} = f;
    await f.key('draft');
    await act(async () => {
      for (const id of ids) store.appendMessage(id, ' first');
      store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'live-techne', ownerId: 'techne',
        title: 'Allow edit?', tool: 'edit', arguments: {file_path: 'a.md'}, reason: 'Edit a file', mode: 'auto',
        suggestion: {tool: 'edit', pattern: 'a.md', label: 'edits to a.md', sessionOnly: true}});
    });
    await f.flush();
    assert.match(f.screen(), /wants to run · Edit/);
    await f.key('y');
    assert.equal(store.getSnapshot().interactions[0]?.status, 'pending');
    assert.match(f.screen(), /❯ drafty/);
    await f.key('\x10'); // Ctrl+P explicitly selects the pending permission.
    await act(async () => {
      for (const id of ids) store.appendMessage(id, ' second');
      store.flush();
    });
    await f.key('s');
    const answer = store.getSnapshot().interactions[0];
    assert.ok(answer?.status === 'answered' && answer.response?.kind === 'permission' && answer.response.decision === 'allow_session');
    await act(async () => {
      for (const id of ids) store.appendMessage(id, ' last');
      store.batch(() => {
        for (const item of store.getSnapshot().activities) store.activities.update('s', item.activityId, {status: 'completed'});
      });
    });
    await f.flush();
    assert.match(f.screen(), /❯ drafty(?!s)/);
    assert.ok(store.getSnapshot().messages.every(m => m.text === m.ownerId + ' first second last'));
  } finally {await f.close();}
});

test('auto-focus, printable input returning to composer, Esc defer, and pill/notification click focusing', {timeout: 15000}, async () => {
  let ticket!: ReturnType<RuntimeStore['interactions']['open']>;
  const f = await mountStage(store => {
    store.activities.create({sessionId: 's', activityId: 'a-techne', ownerId: 'techne', kind: 'actor', title: 'Build stage', status: 'waiting_input', stage: 'Awaiting approval', detail: ''});
    store.message('s', 'techne', 'assistant', 'Building stage', {activityId: 'a-techne'});
    ticket = store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-techne', ownerId: 'techne', title: 'Allow shell?', tool: 'shell',
      arguments: {command: 'npm test'}, reason: 'runs tests', mode: 'auto',
      suggestion: {tool: 'shell', pattern: 'npm test', label: 'npm test *'}});
  });
  try {
    // The status mark and the longer notification both point to the pending approval.
    const statusLine = f.output.lines[f.output.rows - 2]!;
    const noteLine = f.output.lines[f.output.rows - 1]!;
    assert.match(statusLine, /! techne approval/i, 'status bar marks the actor awaiting approval');
    assert.match(noteLine, /Techne waiting for approval/, 'notification line shows waiting for approval');
    // Typing a printable non-shortcut character returns focus to the composer.
    await f.key('hello');
    assert.match(f.screen(), /❯ hello/, 'printable input returned focus to composer');
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'pending');
    // Clicking the status bar pill focuses the approval immediately so ↓ + Enter answers it.
    const pillX = [...statusLine.slice(0, statusLine.toLowerCase().indexOf('techne approval'))].length + 1;
    await f.click(pillX, f.output.rows - 2);
    await f.key('\x1b'); // Esc defers back to composer without folding the card
    assert.match(f.screen(), /wants to run · Shell/, 'Esc defers without folding');
    // Clicking the notification line focuses it again, then ↓ + Enter confirms allow_session.
    const noteX = [...noteLine.slice(0, noteLine.indexOf('Techne waiting'))].length + 1;
    await f.click(noteX, f.output.rows - 1);
    await f.key('\x1b[B');
    await f.key('\r');
    const outcome = await Promise.race([ticket.result, delay(500).then(() => undefined)]);
    assert.ok(outcome?.status === 'answered' && outcome.response.kind === 'permission' && outcome.response.decision === 'allow_session');
  } finally {await f.close();}
});

test('multiple pending approvals: oldest auto-focuses first, count shows, and ←/→ or Next › switches between them', {timeout: 15000}, async () => {
  let first!: ReturnType<RuntimeStore['interactions']['open']>;
  let second!: ReturnType<RuntimeStore['interactions']['open']>;
  const f = await mountStage(store => {
    store.activities.create({sessionId: 's', activityId: 'a-techne', ownerId: 'techne', kind: 'actor', title: 'Work A', taskTitle: 'Work A', status: 'waiting_input', stage: 'Awaiting approval', detail: ''});
    store.message('s', 'techne', 'assistant', 'Task A', {activityId: 'a-techne'});
    store.activities.create({sessionId: 's', activityId: 'a-kalon', ownerId: 'kalon', kind: 'actor', title: 'Work B', taskTitle: 'Work B', status: 'waiting_input', stage: 'Awaiting approval', detail: ''});
    store.message('s', 'kalon', 'assistant', 'Task B', {activityId: 'a-kalon'});
    first = store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-techne', ownerId: 'techne', title: 'Allow first?', tool: 'write', arguments: {file_path: '.logox/config.toml'}, reason: 'runtime write', mode: 'auto'});
    second = store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-kalon', ownerId: 'kalon', title: 'Allow second?', tool: 'shell', arguments: {command: 'rm dist/x'}, reason: 'deletes files', mode: 'auto'});
  }, {}, 36);
  try {
    assert.match(f.screen(), /Awaiting approval · 1\/2/, 'count shown for first approval');
    assert.match(f.screen(), /Awaiting approval · 2\/2/, 'count shown for second approval');
    // Click `Next ›` on the first approval to switch to the second, then ← back, then → to second and answer it.
    const navRow = f.output.lines.findIndex(line => line.includes('‹ Prev 1/2 Next ›'));
    assert.ok(navRow >= 0, 'navigation row with count is visible');
    const nextX = [...f.output.lines[navRow]!.slice(0, f.output.lines[navRow]!.indexOf('Next ›'))].length + 1;
    await f.click(nextX, navRow);
    assert.match(f.screen(), /Permission \(2\/2\)/, 'clicking Next › switched to second approval');
    await f.key('\x1b[D');
    assert.match(f.screen(), /Permission \(1\/2\)/, '← switched back to first approval');
    await f.key('\x1b[C');
    await f.key('y');
    const out2 = await Promise.race([second.result, delay(500).then(() => undefined)]);
    assert.ok(out2?.status === 'answered' && out2.response.kind === 'permission' && out2.response.decision === 'allow_once', '→ moved focus to second approval');
    // Remaining approval auto-focuses so Enter answers it immediately.
    await f.key('\r');
    const out1 = await Promise.race([first.result, delay(500).then(() => undefined)]);
    assert.ok(out1?.status === 'answered' && out1.response.kind === 'permission' && out1.response.decision === 'allow_once', 'remaining approval auto-focused and answered');
  } finally {await f.close();}
});

test('auto-focused approval keeps y/s/a/n off: typing "yes" or "now" goes to composer and defers, hint omits shortcuts, Enter still confirms', {timeout: 15000}, async () => {
  const openShell = (store: RuntimeStore) => {
    store.activities.create({sessionId: 's', activityId: 'a-techne', ownerId: 'techne', kind: 'actor', title: 'Build', taskTitle: 'Build', status: 'waiting_input', stage: 'Awaiting approval', detail: ''});
    store.message('s', 'techne', 'assistant', 'Running build', {activityId: 'a-techne'});
    return store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-techne', ownerId: 'techne', title: 'Allow shell?', tool: 'shell',
      arguments: {command: 'npm test'}, reason: 'runs tests', mode: 'auto',
      suggestion: {tool: 'shell', pattern: 'npm test', label: 'npm test *'}});
  };
  // 1. Typing "yes" (starting with 'y') goes to the composer instead of approving.
  const f1 = await mountStage(store => {openShell(store);});
  try {
    assert.match(f1.screen(), /↑↓ choose · Enter confirm · Esc later/, 'auto-focused hint omits shortcuts');
    assert.doesNotMatch(f1.screen(), /y s a n shortcuts/, 'shortcuts are not advertised while auto-focused');
    for (const ch of ['y', 'e', 's']) await f1.key(ch);
    assert.match(f1.screen(), /❯ yes/, 'typing "yes" while auto-focused lands in composer');
    assert.equal(f1.store.getSnapshot().interactions[0]!.status, 'pending', 'approval stays pending');
  } finally {await f1.close();}
  // 2. Typing "now" (starting with 'n') goes to the composer instead of opening deny.
  const f2 = await mountStage(store => {openShell(store);});
  try {
    for (const ch of ['n', 'o', 'w']) await f2.key(ch);
    assert.match(f2.screen(), /❯ now/, 'typing "now" while auto-focused lands in composer');
    assert.doesNotMatch(f2.screen(), /Tell Techne why/, 'deny note did not open');
    assert.equal(f2.store.getSnapshot().interactions[0]!.status, 'pending', 'approval stays pending');
  } finally {await f2.close();}
  // 3. Direct Enter while auto-focused still confirms immediately.
  let ticket3!: ReturnType<RuntimeStore['interactions']['open']>;
  const f3 = await mountStage(store => {ticket3 = openShell(store);});
  try {
    await f3.key('\r');
    const out = await Promise.race([ticket3.result, delay(500).then(() => undefined)]);
    assert.ok(out?.status === 'answered' && out.response.kind === 'permission' && out.response.decision === 'allow_once');
  } finally {await f3.close();}
});

test('explicit focus (Tab, ↑/↓, card click, pill/notification click, Ctrl+P) enables y/s/a/n shortcuts and updates the hint line', {timeout: 20000}, async () => {
  const openShell = (store: RuntimeStore) => {
    store.activities.create({sessionId: 's', activityId: 'a-techne', ownerId: 'techne', kind: 'actor', title: 'Build', taskTitle: 'Build', status: 'waiting_input', stage: 'Awaiting approval', detail: ''});
    store.message('s', 'techne', 'assistant', 'Running build', {activityId: 'a-techne'});
    return store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-techne', ownerId: 'techne', title: 'Allow shell?', tool: 'shell',
      arguments: {command: 'npm test'}, reason: 'runs tests', mode: 'auto',
      suggestion: {tool: 'shell', pattern: 'npm test', label: 'npm test *'}});
  };
  // 1. Pressing ↓ on an auto-focused approval enables shortcuts and updates the hint.
  let t1!: ReturnType<RuntimeStore['interactions']['open']>;
  const f1 = await mountStage(store => {t1 = openShell(store);});
  try {
    assert.doesNotMatch(f1.screen(), /y s a n shortcuts/);
    await f1.key('\x1b[B');
    assert.match(f1.screen(), /↑↓ choose · Enter confirm · y s a n shortcuts · Esc later/, '↓ activates shortcuts and updates hint');
    await f1.key('s');
    const out = await Promise.race([t1.result, delay(500).then(() => undefined)]);
    assert.ok(out?.status === 'answered' && out.response.kind === 'permission' && out.response.decision === 'allow_session');
  } finally {await f1.close();}
  // 2. Pressing Tab on an auto-focused approval enables shortcuts without leaving the approval.
  let t2!: ReturnType<RuntimeStore['interactions']['open']>;
  const f2 = await mountStage(store => {t2 = openShell(store);});
  try {
    await f2.key('\t');
    assert.match(f2.screen(), /y s a n shortcuts/, 'Tab activates shortcuts on auto-focused approval');
    await f2.key('a');
    const out = await Promise.race([t2.result, delay(500).then(() => undefined)]);
    assert.ok(out?.status === 'answered' && out.response.kind === 'permission' && out.response.decision === 'allow_project');
  } finally {await f2.close();}
  // 3. Clicking the card (or Ctrl+P) after deferring enables shortcuts.
  let t3!: ReturnType<RuntimeStore['interactions']['open']>;
  const f3 = await mountStage(store => {t3 = openShell(store);});
  try {
    await f3.key('\x1b');
    assert.doesNotMatch(f3.screen(), /y s a n shortcuts/);
    await f3.key('\x10'); // Ctrl+P
    assert.match(f3.screen(), /y s a n shortcuts/, 'Ctrl+P enables shortcuts');
    await f3.key('\x1b');
    const targetRow = f3.output.lines.findIndex(line => line.includes('$ npm test'));
    assert.ok(targetRow >= 0);
    await f3.click(f3.output.lines[targetRow]!.indexOf('$ npm test') + 1, targetRow);
    assert.match(f3.screen(), /y s a n shortcuts/, 'clicking the approval card enables shortcuts');
    await f3.key('y');
    const out = await Promise.race([t3.result, delay(500).then(() => undefined)]);
    assert.ok(out?.status === 'answered' && out.response.kind === 'permission' && out.response.decision === 'allow_once');
  } finally {await f3.close();}
});
