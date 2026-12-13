import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {act} from 'react';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {cast} from '../src/actors/ensemble.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

function task() {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'actor',
    title: '原始任务', status: 'running', stage: '处理中', detail: ''});
  store.message('s', 'techne', 'user', '检查原始任务', {activityId: 'a'});
  store.message('s', 'techne', 'assistant', '工作流程原文', {activityId: 'a'});
  return store;
}

test('Actor 完成卡片复用运行时摘要，收起显示标题、展开保留报告和原始流程', () => {
  const store = task();
  const summary = {title: '已修复会话切换', report: '模型和用量恢复正确，回归通过。', source: 'model' as const};
  store.activities.update('s', 'a', {status: 'completed', stage: '已完成', summary});
  const closed = buildStageRows(store.getSnapshot(), 's', 'logox', 90, {a: false}, null).map(row => row.text).join('\n');
  assert.ok(closed.includes(summary.title));
  assert.ok(!closed.includes('检查原始任务'));
  assert.ok(!closed.includes(summary.report));
  const opened = buildStageRows(store.getSnapshot(), 's', 'logox', 90, {a: true}, null).map(row => row.text).join('\n');
  assert.ok(opened.includes(summary.report));
  assert.ok(opened.includes('工作流程原文'));
  assert.ok(opened.indexOf(summary.report) > opened.indexOf('工作流程原文'), 'the report closes the card, after the transcript');
  const techneView = buildStageRows(store.getSnapshot(), 's', 'techne', 90, {a: false}, null).map(row => row.text).join('\n');
  assert.ok(!techneView.includes(summary.title), 'Actor 独立视口不渲染自引用的完成状态卡片');
  assert.ok(techneView.includes('检查原始任务'), 'Actor 独立视口直接展示派工原任务');
  assert.ok(techneView.includes('工作流程原文'), 'Actor 独立视口直接展示工作流正文');
  assert.throws(() => store.activities.update('s', 'a', {summary: {...summary, title: '不能改终态'}}), /finished activity/);
});

test('Actor 失败：Director 的任务卡只显示标题与状态，原因与报告折叠在卡内；自己的窗口没有任务卡，原因直接显示一次', () => {
  const store = task();
  const reason = '模型流连接中断：连接被关闭（UND_ERR_SOCKET）';
  store.activities.update('s', 'a', {status: 'failed', stage: '执行失败', detail: '失败原因：' + reason + '\n完整故障详情',
    summary: {title: '执行失败，需继续处理', report: 'Goal: 原始目标\nStatus: Failed; needs further handling\nReply: 已经完成的工作报告', source: 'local'}});
  const director = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {a: false}, null);
  assert.ok(director.some(row => row.messageId === 'a' && row.text.includes('执行失败，需继续处理') && row.text.includes('Failed')));
  assert.ok(!director.some(row => row.messageId === 'a' && row.text.includes(reason)), 'folded header keeps title + status only');
  assert.ok(!director.some(row => /完整故障详情|已经完成的工作报告/.test(row.text)));
  const opened = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {a: true}, null).map(row => row.text).join('\n');
  assert.ok(opened.includes(reason));
  assert.doesNotMatch(opened, /完整故障详情/, 'the rest of the reason waits behind the closing corner');
  const expanded = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {a: true, 'a-result-fault': true}, null).map(row => row.text).join('\n');
  assert.equal(expanded.split(reason).length, 2, 'the reason shows once');
  assert.match(expanded, /完整故障详情/);
  assert.match(opened, /已经完成的工作报告/);
  assert.doesNotMatch(opened, /Goal: 原始目标/, 'a runtime report adds only its reply');
  const own = buildStageRows(store.getSnapshot(), 's', 'techne', 100, {}, null);
  assert.ok(!own.some(row => row.action?.kind === 'actor_summary'), 'the own window has no task card');
  assert.equal(own.filter(row => row.text.includes(reason)).length, 1, 'the reason shows once');
  assert.ok(!own.some(row => /已经完成的工作报告/.test(row.text)));
});

test('动态角色真实 Ink：自定义身份与卡片、独立草稿、切换和发送来源', async () => {
  const store = new RuntimeStore(), input = new TerminalInput(), output = new TerminalScreen();
  output.rows = 40;
  const roles = [...Object.entries(cast).map(([id, role]) => ({id, ...role})),
    {id: 'scout', name: '侦察助手', title: '调查', symbol: '◇', color: '#a8f0d4'}];
  const submissions: Array<{text: string; source: string | undefined}> = [];
  store.activities.create({sessionId: 's', activityId: 'custom', ownerId: 'scout', kind: 'actor', title: '调查', status: 'completed',
    stage: '完成', detail: '', summary: {title: '已查清调用链', report: '证据位于 src/a.ts:2', source: 'model'}});
  store.message('s', 'scout', 'user', '查调用链', {activityId: 'custom'});
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {instance = renderTerminal(<App store={store} sessionId="s" stage getActors={() => roles}
    onSubmit={async (text, source) => {submissions.push({text, source});}} onCancel={() => {}} onClose={async () => {}}/>,
  {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
  const key = async (text: string) => {await act(async () => {input.write(text); if (text === '\x1b') await delay(45);}); await instance.waitUntilRenderFlush();};
  try {
    assert.match(output.lines.join('\n'), /侦察助手/);
    assert.match(output.lines.join('\n'), /已查清调用链/);
    for (let i = 0; i < 4; i++) await key('\x07');
    await key('独立草稿');
    assert.match(output.lines.join('\n'), /侦察助手 · Own thread/);
    await key('\x1b');
    assert.doesNotMatch(output.lines.join('\n'), /独立草稿/);
    for (let i = 0; i < 4; i++) await key('\x07');
    assert.match(output.lines.join('\n'), /独立草稿/);
    await key('\r');
    assert.deepEqual(submissions, [{text: '独立草稿', source: 'scout'}]);
  } finally {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}
});

class TerminalInput extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref(): this {return this;}
  unref(): this {return this;}
}

test('真实 Ink：新请求重新展开已折叠 Actor 卡片，同一请求刷新尊重手工折叠', {timeout: 8000}, async () => {
  const store = task(), input = new TerminalInput(), output = new TerminalScreen();
  output.rows = 40;
  const ask = (body: string) => store.interactions.open({sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'question',
    title: '确认转用', questions: [{id: 'model', header: '模型', question: body,
      options: [{id: 'yes', label: '转用', description: '仅本次任务'}, {id: 'no', label: '不转用', description: '保留当前结果'}]}]});
  const first = ask('第一个模型候选');
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {instance = renderTerminal(<App store={store} sessionId="s" stage onSubmit={async () => {}}
    onCancel={() => {}} onClose={async () => {store.interactions.close();}}/>, {
      stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true,
      patchConsole: false, exitOnCtrlC: false, maxFps: 60,
    });});
  const key = async (text: string) => {
    await act(async () => {input.write(text); if (text === '\x1b') await delay(45);});
    await instance.waitUntilRenderFlush();
  };
  const screen = () => output.lines.join('\n');
  try {
    assert.ok(screen().includes('第一个模型候选'));
    await key('\t'); await key('\x1b');
    assert.ok(!screen().includes('第一个模型候选'));
    await act(async () => {store.message('s', 'logox', 'notice', '无关快照刷新');});
    await instance.waitUntilRenderFlush();
    assert.ok(!screen().includes('第一个模型候选'));
    await act(async () => {store.interactions.cancel(first.requestId); ask('第二个模型候选');});
    await instance.waitUntilRenderFlush();
    assert.ok(screen().includes('第二个模型候选'));
    await key('\t'); await key('\x1b');
    await act(async () => {store.activities.update('s', 'a', {detail: '仍在等待本次确认'});});
    await instance.waitUntilRenderFlush();
    assert.ok(!screen().includes('第二个模型候选'));
    assert.equal(store.interactions.list().filter(item => item.status === 'pending').length, 1);
  } finally {await act(async () => {store.interactions.close(); instance.unmount();});}
});

test('Actor 卡片主副标题联动：运行中渲染 Main Title · SubTitle，完成后恢复为 Main Title', () => {
  const store = new RuntimeStore();
  store.activities.create({
    sessionId: 's',
    activityId: 'a-title',
    ownerId: 'techne',
    kind: 'actor',
    title: 'Techne · 构建匠人',
    taskTitle: 'Refactor collaboration roster',
    status: 'running',
    stage: '处理中',
    detail: 'Wire activeEnsembleRoster into ActorServices.facts',
  });
  store.message('s', 'techne', 'user', 'Wire activeEnsembleRoster into ActorServices.facts', {activityId: 'a-title'});
  // The current reply (it began after the latest request opened) wrote a status line: that is the subtitle. Progress labels are not.
  store.message('s', 'techne', 'assistant', '', {activityId: 'a-title', kind: 'thinking', step: {title: 'Thinking', state: 'completed', elapsedMs: 10, groupId: 'g1'}});
  store.message('s', 'techne', 'assistant', '⏵ Wiring active peer snapshot\nWorking.', {activityId: 'a-title'});

  const runningClosed = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'a-title': false}, null).map(row => row.text).join('\n');
  assert.match(runningClosed, /Refactor collaboration roster · Wiring active peer snapshot/);

  // Incoming queue SendMessage (inputKind: 'collaboration') renders inside the expanded recipient card as a chat message (sender glyph, `Sender · summary` header; the Markdown body shows once the block is open), like in the actor's own window.
  const msgId = store.message('s', 'techne', 'user', '[Message from kalon · Shell ready]\n`index.html` and `styles.css` are on disk.', {
    activityId: 'a-title', source: 'kalon', inputKind: 'collaboration',
  });
  const runningOpen = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'a-title': true}, null).map(row => row.text).join('\n');
  assert.match(runningOpen, /Kalon · Shell ready/);
  assert.doesNotMatch(runningOpen, /Message from|\[Message from kalon/);
  assert.doesNotMatch(runningOpen, /index\.html and styles\.css are on disk\./, 'a peer block folds to its header row');
  const peerOpen = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'a-title': true, [msgId + '-more']: true}, null).map(row => row.text).join('\n');
  assert.match(peerOpen, /index\.html and styles\.css are on disk\./);
  assert.ok(buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'a-title': true}, null).some(row => row.messageId === msgId), 'the header row carries the message id');

  // The person typing to the actor while it works speaks in the card as the user.
  store.message('s', 'techne', 'user', 'Please also cover the roster tests.', {activityId: 'a-title', source: 'steered', inputKind: 'human'});
  const withHuman = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'a-title': true}, null);
  assert.ok(withHuman.some(row => row.railGlyph !== '❯' && (row.segments ?? []).some(segment => segment.text.startsWith('❯'))), 'the user glyph sits inside the card frame, not in the timeline gutter');
  assert.match(withHuman.map(row => row.text).join('\n'), /Please also cover the roster tests\./);

  store.activities.update('s', 'a-title', {
    status: 'completed',
    stage: '已完成',
    summary: {title: 'Completed roster wiring', report: 'All tests green.', source: 'model'},
  });
  const completedClosed = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {'a-title': false}, null).map(row => row.text).join('\n');
  assert.match(completedClosed, /Refactor collaboration roster/);
  assert.doesNotMatch(completedClosed, /Wiring active peer snapshot/);
});
