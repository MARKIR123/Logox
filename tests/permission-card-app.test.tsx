import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {APPROVAL_SETTLE_MS} from '../src/tui/interactions/approval-view.js';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {App, type AppProps} from '../src/tui/app.js';
import {NoticeBoard} from '../src/runtime/notices.js';
import type {StageStatus} from '../src/runtime/stage-status.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';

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
  try {await act(async () => {await instance.waitUntilRenderFlush();}); await delay(APPROVAL_SETTLE_MS + 10); await script(key, screen, output); return await Promise.race([ticket.result, delay(500).then(() => undefined)]);}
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
    async close() {await act(async () => {instance.unmount();}); store.interactions.close(); await instance.waitUntilExit(); input.destroy(); output.destroy();},
  };
}

function retroApproval(store: RuntimeStore, ownerId = 'techne', command = 'npm test') {
  return store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a-' + ownerId, ownerId, title: 'Allow shell?', tool: 'shell',
    arguments: {command, description: 'Check ' + ownerId}, reason: 'runs tests', mode: 'auto',
    suggestion: {tool: 'shell', pattern: 'npm test', label: 'npm test *'}});
}

async function withApprovalSheet(theme: 'moonlight' | 'morning', setup: (store: RuntimeStore) => void,
  script: (f: Awaited<ReturnType<typeof mountStage>>, click: (label: string) => Promise<void>) => Promise<void>) {
  const name = activeTheme(), family = activeThemeFamily(), previous = {...palette};
  try {
    applyThemePreset(theme, 'retro-modern');
    const f = await mountStage(setup);
    const click = async (label: string) => {
      const row = f.output.lines.findIndex(line => line.includes(label));
      assert.ok(row >= 0, label + '\n' + f.screen());
      await f.click(f.output.lines[row]!.indexOf(label), row);
    };
    try {await script({...f, screen: () => f.screen().replaceAll('▄', ' ')}, click);} finally {await f.close();}
  } finally {setActiveTheme(name, family); applyTheme(previous);}
}

test('Retro approval: every shortcut starts as draft text; only explicit focus enables decisions', {timeout: 15000}, async () => {
  for (const ch of 'ysan') await withApprovalSheet('moonlight', store => retroApproval(store), async f => {
    assert.match(f.screen(), /Enter confirm/);
    assert.doesNotMatch(f.screen(), /Allow once\s+y|session\s+s\b|project\s+a\b|why…\s+n/);
    await f.key(ch); await f.key('draft');
    assert.ok(f.screen().includes(ch + 'draft'), f.screen());
    assert.match(f.screen(), /Tab answer here/);
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'pending');
    await f.key('\t');
    assert.match(f.screen(), /Allow once\s+y/);
    await delay(APPROVAL_SETTLE_MS + 10);
    await f.key('y');
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'answered');
  });
});

for (const action of ['click', 'Enter'] as const) test('Retro approval: a repeated ' + action + ' cannot answer the next request', {timeout: 10000}, async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  await withApprovalSheet('moonlight', store => {retroApproval(store); retroApproval(store, 'kalon', 'npm test second');}, async f => {
    const y = f.output.lines.findIndex(line => line.includes('Allow once'));
    assert.ok(y >= 0);
    const confirm = () => action === 'click' ? f.click(6, y) : f.key('\r');
    const statuses = () => f.store.getSnapshot().interactions.map(item => item.status);
    t.mock.timers.tick(500);
    await confirm();
    assert.deepEqual(statuses(), ['answered', 'pending']);
    assert.match(f.output.lines[y]!, /Allow once/);
    t.mock.timers.tick(150);
    await confirm();
    assert.deepEqual(statuses(), ['answered', 'pending']);
    t.mock.timers.tick(250);
    await confirm();
    assert.deepEqual(statuses(), ['answered', 'answered']);
  });
});

test('Classic approval: Tab and arrows reset the guard; early shortcuts are consumed, not replayed', {timeout: 10000}, async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const f = await mountStage(store => {retroApproval(store); retroApproval(store, 'kalon', 'npm test second');}, {}, 40);
  try {
    await f.key('\r');
    await f.key('\t'); // Enable shortcuts on the first request.
    t.mock.timers.tick(500);
    for (const key of ['\t', '\x1b[D', '\x1b[C']) {
      await f.key(key);
      t.mock.timers.tick(399);
      for (const letter of 'ysan') await f.key(letter);
      assert.doesNotMatch(f.screen(), /Enter send denial/);
      await f.key('\r');
      t.mock.timers.tick(1);
      assert.ok(f.store.getSnapshot().interactions.every(item => item.status === 'pending'));
    }
    await f.key('s');
    assert.deepEqual(f.store.getSnapshot().interactions.map(item => item.status), ['pending', 'answered']);
    await f.key('\r');
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'pending');
  } finally {await f.close();}
});

test('Retro approval: switching by mouse and arrows directs the click only to the displayed request', {timeout: 10000}, async () => {
  let second!: ReturnType<typeof retroApproval>;
  await withApprovalSheet('morning', store => {retroApproval(store); second = retroApproval(store, 'kalon', 'npm test second');}, async (f, click) => {
    assert.match(f.screen(), /Techne wants to run Shell.*1 of 2/);
    await click('›');
    assert.match(f.screen(), /Kalon wants to run Shell.*2 of 2/);
    await f.key('\x1b[D'); assert.match(f.screen(), /Techne wants to run Shell.*1 of 2/);
    await f.key('\x1b[C'); assert.match(f.screen(), /\$ npm test second/);
    await delay(APPROVAL_SETTLE_MS + 10);
    await click('for this session');
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'pending');
    const result = await second.result;
    assert.ok(result.status === 'answered' && result.response.kind === 'permission' && result.response.decision === 'allow_session');
    assert.doesNotMatch(f.screen(), /Allow once\s+y/);
    await delay(APPROVAL_SETTLE_MS + 10);
    await f.key('\r'); assert.equal(f.store.getSnapshot().interactions[0]!.status, 'answered');
  });
});

test('Retro approval: Esc defers, a card reopens, wheel moves and denial keeps its note until Enter', {timeout: 10000}, async () => {
  let ticket!: ReturnType<typeof retroApproval>;
  await withApprovalSheet('moonlight', store => {ticket = retroApproval(store);}, async (f, click) => {
    await f.key('\x1b');
    assert.doesNotMatch(f.screen(), /Allow once/);
    await click('wants to run');
    assert.match(f.screen(), /Allow once\s+y/);
    const wheel = () => f.key('\x1b[<65;6;' + (f.output.lines.findIndex(line => line.includes('Allow once')) + 1) + 'M');
    await wheel(); assert.match(f.screen(), /❯\s+Allow npm test/);
    await delay(APPROVAL_SETTLE_MS + 10);
    await click('Deny and tell'); await f.key('wait');
    await wheel(); await click('wants to run');
    assert.match(f.screen(), /Enter deny/);
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'pending');
    await f.key('\x1b'); assert.match(f.screen(), /Enter confirm/);
    await f.key('n'); await f.key('\r');
    const result = await ticket.result;
    assert.ok(result.status === 'answered' && result.response.kind === 'permission' && result.response.decision === 'deny');
    assert.equal(result.response.note, 'wait');
  });
});

test('Retro approval: the compact preview limit must not hide the command tail', {timeout: 10000}, async () => {
  const command = 'npm test ' + 'unit '.repeat(138) + 'beyond-preview';
  await withApprovalSheet('moonlight', store => retroApproval(store, 'techne', command), async f => {
    assert.match(f.screen(), /beyond-preview/);
    await act(async () => {f.output.resize(110, 21);}); await f.flush();
    assert.doesNotMatch(f.screen(), /Techne wants to run Shell/);
    assert.match(f.screen(), /beyond-preview/);
    assert.match(f.screen(), /Allow once/);
  });
});

test('Retro approval: too little space restores the full timeline card even after deferral', {timeout: 10000}, async () => {
  await withApprovalSheet('morning', store => retroApproval(store, 'techne', 'npm test ' + 'unit '.repeat(88) + 'last-part'), async (f, click) => {
    assert.match(f.screen(), /last-part/);
    await f.key('\x1b'); assert.doesNotMatch(f.screen(), /Allow once/);
    await act(async () => {f.output.resize(58, 19);}); await f.flush();
    assert.match(f.screen(), /Allow once/);
    assert.match(f.screen(), /Deny/);
    await f.key('\t'); assert.match(f.screen(), /\$ npm test unit/);
    await click('Latest');
    assert.match(f.screen(), /last-part/); assert.match(f.screen(), /Allow once/);
    await act(async () => {f.output.resize(110, 28);}); await f.flush();
    assert.match(f.screen(), /last-part/); assert.match(f.screen(), /Techne wants to run Shell/);
    assert.equal(f.store.getSnapshot().interactions[0]!.status, 'pending');
  });
});

test('approval inside an actor card: clicking an option confirms it, clicking the card never folds it, and the card stays interactive', {timeout: 12000}, async () => {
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
    await delay(APPROVAL_SETTLE_MS + 10);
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
    await delay(APPROVAL_SETTLE_MS + 10);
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
    await delay(APPROVAL_SETTLE_MS + 10);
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
    await delay(APPROVAL_SETTLE_MS + 10);
    await f.key('y');
    const out2 = await Promise.race([second.result, delay(500).then(() => undefined)]);
    assert.ok(out2?.status === 'answered' && out2.response.kind === 'permission' && out2.response.decision === 'allow_once', '→ moved focus to second approval');
    // Remaining approval auto-focuses, with a fresh protection interval.
    await delay(APPROVAL_SETTLE_MS + 10);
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
  // 3. Direct Enter while auto-focused still confirms after the protection interval.
  let ticket3!: ReturnType<RuntimeStore['interactions']['open']>;
  const f3 = await mountStage(store => {ticket3 = openShell(store);});
  try {
    await delay(APPROVAL_SETTLE_MS + 10);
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
    await delay(APPROVAL_SETTLE_MS + 10);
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
    await delay(APPROVAL_SETTLE_MS + 10);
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
    await delay(APPROVAL_SETTLE_MS + 10);
    await f3.key('y');
    const out = await Promise.race([t3.result, delay(500).then(() => undefined)]);
    assert.ok(out?.status === 'answered' && out.response.kind === 'permission' && out.response.decision === 'allow_once');
  } finally {await f3.close();}
});

test('Retro approval: only the asker stands on the sheet; folding it brings the troupe back to the composer', {timeout: 15000}, async () => {
  const name = activeTheme(), family = activeThemeFamily(), previous = {...palette}, settings = uiSettings();
  try {
    applyThemePreset('moonlight', 'retro-modern'); applyUiSettings({theater: 'always', theaterGraphics: 'halfblock', startPage: false});
    const f = await mountStage(store => {retroApproval(store);}, {}, 40);
    // Columns with critter pixels in the two rows of bodies just above `row`.
    const columns = (row: number) => new Set(f.output.lines.slice(row - 3, row - 1).flatMap(line => [...line].flatMap((char, x) => '▀▄█'.includes(char) && x < 106 ? [x] : [])));
    const width = (cells: Set<number>) => Math.max(...cells) - Math.min(...cells) + 1;
    try {
      await delay(250); await f.flush();
      const sheet = f.output.lines.findIndex(line => line.includes('Techne wants to run')) - 1;
      assert.ok(sheet > 6, f.screen());
      const alone = columns(sheet);
      assert.ok(alone.size > 3 && width(alone) <= 13, 'one critter stands on the sheet\n' + f.screen());
      await f.key('\x1b'); await delay(250); await f.flush();
      const composer = f.output.lines.findIndex(line => line.includes('Write a message')) - 1;
      const troupe = columns(composer);
      assert.ok(width(troupe) > 30, 'the whole row is back\n' + f.screen());
      assert.ok([...alone].filter(x => troupe.has(x)).length > alone.size / 2, 'the asker kept its column');
    } finally {await f.close();}
  } finally {applyUiSettings(settings); setActiveTheme(name, family); applyTheme(previous);}
});
