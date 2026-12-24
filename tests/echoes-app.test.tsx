import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {act} from 'react';
import {join} from 'node:path';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {loadConfig} from '../src/config/config.js';
import type {Provider} from '../src/runtime/messages.js';
import {createTestApplication, waitForSnapshot} from './runtime-fixture.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

class TerminalInput extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(value: boolean): this {
    this.isRaw = value;
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

const CTRL_F = '\x06';
const ALT_F = '\x1bf';
const ALT_Q = '\x1bq';
const ESC = '\x1b';
const ENTER = '\r';
const PAGE_UP = '\x1b[5~';

const EARLY_QUERY = '灯塔夜航日志';
const EARLY_ANSWER = '潮汐表需要校准到凌晨两点';
const MIDDLE_ANCHOR = '第十二轮锚点记录';
const LATEST_MARKER = '第二十轮收尾完成';

function screenText(output: TerminalScreen): string {
  return output.lines.join('\n');
}

function seedLongDirectorHistory(
  store: Awaited<ReturnType<typeof createTestApplication>>['store'],
  sessionId: string,
  totalRounds = 20,
): void {
  const activityId = 'director-main';
  store.activities.create({
    sessionId,
    activityId,
    ownerId: 'logox',
    kind: 'director',
    title: 'Long session history',
    status: 'completed',
    stage: 'done',
    detail: '',
  });
  for (let round = 1; round <= totalRounds; round++) {
    const prompt = round === 2
      ? `请帮我整理${EARLY_QUERY}里的关键观测项。`
      : round === 12
        ? `${MIDDLE_ANCHOR}：检查中段状态与依赖顺序。`
        : round === totalRounds
          ? `${LATEST_MARKER}：确认没有遗漏改动。`
          : `第 ${round} 轮常规排查：检查模块 ${round} 的输出与边界条件。`;
    const answer = round === 2
      ? `已记录结论：${EARLY_ANSWER}，并在下一次巡检前复核。`
      : `第 ${round} 轮已完成核对，结果稳定。\n\n继续处理后续步骤，当前没有阻塞问题。`;
    store.message(sessionId, 'logox', 'user', prompt, {activityId, inputKind: 'human'});
    store.message(sessionId, 'logox', 'assistant', answer, {activityId});
  }
}

async function mountApp(options: {
  cwd: string;
  app: Awaited<ReturnType<typeof createTestApplication>>;
  onSubmit: (text: string) => Promise<void>;
  columns?: number;
  rows?: number;
}) {
  const input = new TerminalInput();
  const output = new TerminalScreen();
  output.columns = options.columns ?? 100;
  output.rows = options.rows ?? 26;
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(
      <App
        projectRoot={options.cwd}
        stage
        sessionId={options.app.sessionId}
        store={options.app.store}
        surfaces={options.app.surfaces}
        onSubmit={options.onSubmit}
        onCancel={() => {}}
        onClose={async () => {}}
      />,
      {
        stdout: output,
        stdin: input,
        stderr: output,
        interactive: true,
        alternateScreen: true,
        patchConsole: false,
        exitOnCtrlC: false,
      },
    );
  });
  const shows = (label: string, timeoutMs = 5000) =>
    waitFor(() => screenText(output), text => text.includes(label), {label: `shows ${label}`, timeoutMs});
  const hides = (label: string, timeoutMs = 5000) =>
    waitFor(() => screenText(output), text => !text.includes(label), {label: `hides ${label}`, timeoutMs});
  const send = async (raw: string) => {
    await act(async () => {
      input.write(raw);
      if (raw === ESC) await new Promise(resolve => setTimeout(resolve, 70));
      await instance.waitUntilRenderFlush();
    });
  };
  const unmount = async () => {
    await act(async () => {
      instance.unmount();
      await instance.waitUntilExit();
    });
    input.destroy();
    output.destroy();
  };
  return {input, output, instance, shows, hides, send, unmount};
}

/**
 * Press Esc one step at a time until Echoes closes and the caller's post-close predicate holds.
 * Tolerates multi-level Esc (for example: clear search first, then close Echoes).
 */
async function closeEchoesWithEsc(
  ui: Awaited<ReturnType<typeof mountApp>>,
  isClosed: (text: string) => boolean,
  label = 'echoes closed after Esc',
): Promise<void> {
  const maxPresses = 4;
  for (let attempt = 1; attempt <= maxPresses; attempt++) {
    await ui.send(ESC);
    try {
      await waitFor(() => screenText(ui.output), isClosed, {label: `${label} (Esc #${attempt})`, timeoutMs: 1200});
      return;
    } catch {
      if (attempt === maxPresses) {
        throw new Error(`Expected Esc to close Echoes within ${maxPresses} presses; last screen:\n${screenText(ui.output).slice(-800)}`);
      }
    }
  }
}

/**
 * Open Echoes with the requested shortcut and wait until it leaves the scrolled timeline
 * to reveal the Echoes overlay (early turns become searchable/visible).
 */
async function openEchoesAndSearch(
  ui: Awaited<ReturnType<typeof mountApp>>,
  shortcut: string,
  query: string,
  expectedMatchText: string,
): Promise<void> {
  await ui.send(shortcut);
  await waitFor(
    () => screenText(ui.output),
    text => text.includes('Search rounds:'),
    {label: 'Echoes opened', timeoutMs: 5000},
  );
  await ui.send(query);
  await waitFor(
    () => screenText(ui.output),
    text => text.includes(expectedMatchText),
    {label: `Echoes search reveals ${expectedMatchText}`, timeoutMs: 5000},
  );
}

test('Ctrl+F opens Echoes with an existing draft, searches early Chinese text, and Esc restores draft and scroll position', {timeout: 15000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-echoes-app-')));

  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const app = await createTestApplication({
    cwd,
    config,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });


  seedLongDirectorHistory(app.store, app.sessionId, 20);
  const submissions: string[] = [];
  const draft = '未发送的草稿内容';

  const ui = await mountApp({
    cwd,
    app,
    onSubmit: async text => {
      submissions.push(text);
    },
  });
  t.after(async () => {await ui.unmount(); await app.close(); await rm(cwd, {recursive: true, force: true});});

  // 1. Start at bottom, then scroll up so an intermediate round is anchored in view and the early round is off-screen.
  await ui.shows(LATEST_MARKER);
  await ui.send(draft);
  await ui.shows(draft);
  for (let i = 0; i < 4; i++) {
    await ui.send(PAGE_UP);
    if (screenText(ui.output).includes(MIDDLE_ANCHOR)) break;
  }
  await ui.shows(MIDDLE_ANCHOR);
  assert.equal(screenText(ui.output).includes(EARLY_QUERY), false, '早期轮次应先在视口之外，避免误判滚动保持');

  const beforeLines = [...ui.output.lines];
  const anchorLine = beforeLines.find(line => line.includes(MIDDLE_ANCHOR));
  assert.ok(anchorLine, '记录打开 Echoes 前的滚动锚点行');

  // 2. Open Echoes via Ctrl+F and search for the early Chinese phrase.
  await openEchoesAndSearch(ui, CTRL_F, EARLY_QUERY, EARLY_ANSWER);

  // 3. Close Echoes with Esc (handles multi-level Esc if search clears first).
  await closeEchoesWithEsc(
    ui,
    text => text.includes(MIDDLE_ANCHOR) && text.includes(draft) && !text.includes(EARLY_ANSWER),
    'Esc closes Echoes and returns to prior scrolled timeline',
  );

  // 4. Draft, scroll anchor and submission state must all be intact.
  const afterText = screenText(ui.output);
  assert.equal(submissions.length, 0, '打开/搜索/退出 Echoes 不得提交草稿');
  assert.ok(afterText.includes(draft), '退出 Echoes 后草稿完整保留');
  assert.equal(ui.output.lines.findIndex(line => line.includes(MIDDLE_ANCHOR)), beforeLines.indexOf(anchorLine), '退出 Echoes 后原滚动位置不变');
  assert.equal(afterText.includes(EARLY_QUERY), false, '仅搜索并 Esc 退出不应跳走主时间线');
});

test('Alt+F search then Enter jumps to early turn; Alt+Q quotes it into existing draft without auto-sending', {timeout: 15000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-echoes-app-')));

  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const app = await createTestApplication({
    cwd,
    config,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });


  seedLongDirectorHistory(app.store, app.sessionId, 20);
  const submissions: string[] = [];
  const draft = '准备追问：';

  const ui = await mountApp({
    cwd,
    app,
    onSubmit: async text => {
      submissions.push(text);
    },
  });
  t.after(async () => {await ui.unmount(); await app.close(); await rm(cwd, {recursive: true, force: true});});

  await ui.shows(LATEST_MARKER);
  await ui.send(draft);
  await ui.shows(draft);
  assert.equal(screenText(ui.output).includes(EARLY_QUERY), false, '初始位置看不到早期轮次');

  // 1. Open Echoes via Alt+F, search early Chinese text, press Enter to locate that early turn in the timeline.
  await openEchoesAndSearch(ui, ALT_F, EARLY_QUERY, EARLY_ANSWER);
  await ui.send(ENTER);
  await waitFor(
    () => screenText(ui.output),
    text => text.includes(EARLY_QUERY) && text.includes(draft) && !text.includes(LATEST_MARKER),
    {label: 'Enter jumps main timeline to early turn while preserving draft', timeoutMs: 5000},
  );
  assert.equal(submissions.length, 0, 'Enter 定位早期轮次不得自动发送草稿');

  // 2. Open Echoes again, search the early turn, and quote with Alt+Q into the existing draft.
  await openEchoesAndSearch(ui, CTRL_F, EARLY_QUERY, EARLY_ANSWER);
  await ui.send(ALT_Q);

  // A multiline quote can scroll the old prefix out of the five-line composer.
  await ui.shows('> 请帮我整理' + EARLY_QUERY);
  assert.equal(submissions.length, 0, '引用本身不发送');
  await ui.send('请只说明原因');
  await ui.send(ENTER);
  await waitFor(() => submissions, items => items.length === 1, {label: 'explicit submit'});
  const sent = submissions[0]!;
  assert.ok(sent.startsWith(draft + '\n\n> [#2 · You'));
  assert.ok(sent.includes('\n> 请帮我整理' + EARLY_QUERY));
  assert.ok(sent.endsWith('请只说明原因'));
});

test('lower rule opens Echoes and quotes only the dragged text in the original draft', {timeout: 15000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-echoes-pointer-')));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
  const sent: string[] = [];
  app.store.message(app.sessionId, 'logox', 'user', 'Where did we land?', {inputKind: 'human'});
  app.store.message(app.sessionId, 'logox', 'assistant', 'Here is the lighthouse sample for review.');
  const ui = await mountApp({cwd, app, onSubmit: async text => {sent.push(text);}});
  t.after(async () => {await ui.unmount(); await app.close(); await rm(cwd, {recursive: true, force: true});});
  const point = (text: string) => {
    const y = ui.output.lines.findIndex(l => l.includes(text));
    assert.notEqual(y, -1, text + '\n' + screenText(ui.output));
    return {x: ui.output.lines[y]!.indexOf(text), y};
  };
  const mouse = (x: number, y: number, code = 0, end = 'M') => ui.send('\x1b[<' + code + ';' + (x+1) + ';' + (y+1) + end);
  const click = async (text: string) => {
    const {x, y} = point(text);
    await mouse(x, y); await mouse(x, y, 0, 'm');
  };
  await ui.shows('lighthouse');
  await ui.send('keep this');
  const anchor = point('Echoes');
  await mouse(anchor.x, anchor.y, 35);
  await ui.shows('Search conversation');
  assert.deepEqual(point('Echoes'), anchor);
  await click('Echoes');
  await ui.shows('Search rounds:');
  await ui.send(ESC);
  await ui.shows('keep this');
  const {x, y} = point('lighthouse');
  await mouse(x, y); await mouse(x + 9, y, 32); await mouse(x + 9, y, 0, 'm');
  await ui.shows('Alt+Q');
  await click('Quote');
  await ui.shows('> lighthouse');
  assert.equal(sent.length, 0);
  await ui.send('keep going');
  await ui.send(ENTER);
  assert.match(sent[0]!, /^keep this\n\n> \[.+\]\n> lighthouse\n\nkeep going$/);
});

test('real session reopen keeps persisted long history searchable in Echoes across a fresh App instance', {timeout: 20000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-echoes-reopen-')));

  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const persistedQuery = '北极星导航方案';
  const persistedAnswer = '先校验本地索引再执行重放';

  let turnIndex = 0;
  const provider: Provider = {
    async respond() {
      turnIndex++;
      if (turnIndex === 1) {
        return {message: {role: 'assistant', text: `记录结果：${persistedAnswer}。`}, stop: 'complete'};
      }
      return {message: {role: 'assistant', text: `第 ${turnIndex} 轮已持久化完成。`}, stop: 'complete'};
    },
  };

  // First session: persist real turns to the isolated temp project journal.
  const first = await createTestApplication({
    cwd,
    config,
    provider,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });
  const sessionId = first.sessionId;
  const submitAndWait = async (text: string, expectedTurns: number) => {
    await first.submit(text);
    await waitForSnapshot(
      first.store,
      snapshot => snapshot.activities.filter(a => a.status === 'completed').length >= expectedTurns,
    );
  };
  await submitAndWait(`请记住${persistedQuery}的边界约束。`, 1);
  for (let i = 2; i <= 10; i++) {
    await submitAndWait(`后续常规第 ${i} 轮：检查日志和状态落盘。`, i);
  }
  await first.close();

  // Second instance: genuinely reopen the same sessionId from disk in a fresh App.
  const reopened = await createTestApplication({
    cwd,
    config,
    provider,
    sessionId,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });


  const submissions: string[] = [];
  const draft = '重开后待发草稿';
  const ui = await mountApp({
    cwd,
    app: reopened,
    rows: 22,
    onSubmit: async text => {
      submissions.push(text);
    },
  });
  t.after(async () => {await ui.unmount(); await reopened.close(); await rm(cwd, {recursive: true, force: true});});

  await ui.shows('第 10 轮已持久化完成');
  await ui.send(draft);
  await ui.shows(draft);

  await openEchoesAndSearch(ui, CTRL_F, persistedQuery, persistedAnswer);
  await closeEchoesWithEsc(
    ui,
    text => text.includes(draft) && text.includes('第 10 轮已持久化完成'),
    'Esc closes Echoes after reopen search',
  );
  assert.equal(submissions.length, 0, '重开会话后使用 Echoes 不得自动发送草稿');
  assert.ok(screenText(ui.output).includes(draft), '重开会话后草稿保持不变');
});
