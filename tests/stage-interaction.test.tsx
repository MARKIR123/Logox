import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Profiler} from 'react';
import stringWidth from 'string-width';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt} from '../src/tui/timeline/scene.js';
import {extractSelection} from '../src/tui/timeline/viewport.js';
import {contentPoint, selectionRange, type ContentSelection} from '../src/tui/timeline/selection.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import {stepIcon} from '../src/tui/appearance/animation.js';
import {expandedTint} from '../src/tui/appearance/colors.js';
import {cast} from '../src/actors/ensemble.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {StatusbarPreferences} from '../src/config/statusbar-preferences.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
function clipboard(output: TerminalScreen): string {const all = [...output.text.matchAll(/\x1b\]52;c;([^\x07]*)\x07/g)]; return Buffer.from(all.at(-1)?.[1] ?? '', 'base64').toString('utf8');}
function strip(text: string): string {return text.replace(/\x1b\[[\d;]*m/g, '');}
function mount(store: RuntimeStore, extra: Partial<React.ComponentProps<typeof App>> = {}, height = 24) {
  const input = new Input(), output = new TerminalScreen(), stopped: string[] = [];
  output.columns = 80; output.rows = height; let commits = 0;
  const instance = renderTerminal(<Profiler id="app" onRender={() => {commits++;}}><App projectRoot={process.cwd()} stage sessionId="s" store={store} onSubmit={async () => {}} onCancel={id => stopped.push(id)} onClose={async () => {}} {...extra}/></Profiler>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false});
  const settle = async (ms = 60) => {await delay(ms); await instance.waitUntilRenderFlush();};
  // Resolve once a full observation window passes with no terminal output, so late frames from earlier transitions drain first.
  const quiet = async (windowMs = 220) => {await waitFor(async () => {output.text = ''; await settle(windowMs); return output.text;}, text => text === '', {timeoutMs: 10000, label: 'terminal output goes quiet'});};
  const key = async (text: string) => {input.write(text); await settle();};
  const mouse = async (kind: number, x: number, y: number, release = false) => key(`\x1b[<${kind};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  return {input, output, instance, stopped, settle, quiet, key, mouse, commits: () => commits,
    async close() {instance.unmount(); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}
function actor(store: RuntimeStore) {
  store.activities.create({sessionId: 's', ownerId: 'techne', activityId: 'actor', kind: 'actor', title: '整理布局', status: 'running', stage: '执行', detail: ''});
  store.message('s', 'techne', 'user', '整理布局', {activityId: 'actor', inputKind: 'director', source: 'logox'});
}

test('卡片在内容上响应：折叠时只有标题到折叠标记，展开后正文和空白底色都能收起，标题与框线均可复制', () => {
  const store = new RuntimeStore(); actor(store);
  const id = store.message('s', 'techne', 'notice', 'read\n完整结果', {activityId: 'actor', kind: 'tool', step: {title: 'read README.md', state: 'completed', elapsedMs: 1200}});
  const folded = buildStageRows(store.getSnapshot(), 's', 'logox', 79, {actor: true}, null);
  const row = folded.find(row => row.messageId === id)!;
  assert.equal(actionAt(row, row.gutterCols)?.foldId, id);
  assert.equal(actionAt(row, row.gutterCols - 1)?.foldId, 'actor', 'beside the row is the open actor card\'s background, which closes that card');
  assert.equal(actionAt(row, row.gutterCols + stringWidth('▮ read README.md'))?.foldId, id, 'the elapsed time is part of the hover region');
  assert.equal(actionAt(row, row.gutterCols + stringWidth(row.text.trimEnd()) - 1)?.foldId, id, 'the right-aligned elapsed time ends the region');
  const open = buildStageRows(store.getSnapshot(), 's', 'logox', 79, {actor: true, [id]: true}, null);
  const body = open.find(row => row.text === '完整结果')!;
  assert.equal(body.bg, expandedTint(cast.techne!.color, 2), 'a tool card inside an open actor card is depth 2'); assert.equal(actionAt(body, 76)?.foldId, id, 'blank tint closes the innermost open card');
  assert.equal(actionAt(body, body.gutterCols)?.foldId, id, 'body text closes the innermost card');
  const header = open.findIndex(row => row.messageId === 'actor');
  assert.match(extractSelection(open, {anchor: {x: 2, y: header}, focus: {x: 78, y: header}}), /Techne.*整理布局.*Stop/);
  assert.ok(!open.some(row => /-(top|bottom)$/.test(row.messageId)), 'expanded cards draw no ▄/▀ cap rows');
  for (const [index, row] of open.entries()) assert.equal(strip(encodeRow(row, index, {anchor: {x: 3, y: index}, focus: {x: 23, y: index}})), strip(encodeRow(row, index, null)), '选中不改变字符、内边距和字距');
});

test('内容端点在滚动、追加和缩放后保持正文与角色标题位置', () => {
  const store = new RuntimeStore(); actor(store);
  const id = store.message('s', 'logox', 'assistant', '正文 ' + 'abcdefgh 中文🙂 '.repeat(30));
  const wide = buildStageRows(store.getSnapshot(), 's', 'logox', 79, {}, null);
  const at = wide.findIndex(row => row.messageId === id), header = wide.findIndex(row => row.messageId === 'actor');
  const selection: ContentSelection = {anchor: contentPoint(wide, at, 8), focus: contentPoint(wide, at + 2, 22)};
  const copied = extractSelection(wide, selectionRange(wide, selection));
  store.appendMessage(id, '\n追加内容'); store.message('s', 'logox', 'assistant', '新的消息');
  const narrow = buildStageRows(store.getSnapshot(), 's', 'logox', 30, {}, null);
  assert.equal(extractSelection(narrow, selectionRange(narrow, selection)), copied);
  const title = wide[header]!;
  const titleColumn = 2 + title.selectionCells!.find(cell => cell.key === 'actor:title')!.column;
  const heading: ContentSelection = {anchor: contentPoint(wide, header, titleColumn), focus: contentPoint(wide, header, titleColumn + 6)};
  assert.equal(extractSelection(narrow, selectionRange(narrow, heading)), '整理布局');
});

test('长历史会话中选区高亮计算保持亚毫秒级性能且结果精确', () => {
  const store = new RuntimeStore();
  for (let i = 0; i < 240; i++) {
    store.message('s', 'logox', 'assistant', `第 ${i} 条消息：` + '测试内容中文🙂 English words. '.repeat(8));
  }
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 80, {}, null);
  assert.ok(rows.length > 1000, '超过1000行');
  const targetIndex = Math.floor(rows.length / 2);
  const anchor = contentPoint(rows, targetIndex, 10);
  const start = performance.now();
  for (let i = 0; i < 200; i++) {
    const focus = contentPoint(rows, targetIndex + 2, 20);
    const range = selectionRange(rows, {anchor, focus});
    assert.ok(range && range.anchor.y === targetIndex && range.focus.y === targetIndex + 2);
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, `200次拖拽选区计算耗时 ${elapsed}ms，应低于 200ms (平均 < 1ms)`);
});

test('真实 Ink 鼠标松开才折叠，拖选标题、停止文字和正文只复制，单击正文和空白均收起，内层和 Actor 各由标题收起', {timeout: 7000}, async () => {
  const store = new RuntimeStore(); actor(store);
  store.message('s', 'techne', 'notice', 'read\n可选择的工具结果', {activityId: 'actor', kind: 'tool'});
  const ui = mount(store);
  try {
    await ui.settle();
    const heading = ui.output.lines.findIndex(line => /Techne.*整理布局/.test(line));
    await ui.mouse(0, 8, heading); await ui.mouse(0, 8, heading, true); await ui.settle(200);
    let line = ui.output.lines.findIndex(line => line.includes('read'));
    assert.ok(line >= 0);
    const titleX = ui.output.lines[line]!.indexOf('read');
    await ui.mouse(0, titleX, line);
    assert.ok(!ui.output.lines.some(line => line.includes('可选择的工具结果')), '按下不展开');
    await ui.mouse(32, titleX + 3, line); await ui.mouse(0, titleX + 3, line, true);
    assert.equal(clipboard(ui.output), 'read'); assert.deepEqual(ui.stopped, []);
    assert.ok(!ui.output.lines.some(line => line.includes('可选择的工具结果')));
    const stopLine = ui.output.lines.findIndex(line => line.includes('■ Stop')), stopX = stringWidth(ui.output.lines[stopLine]!.split('■')[0]!);
    await ui.mouse(0, stopX, stopLine); await ui.mouse(32, stopX + 5, stopLine); await ui.mouse(0, stopX + 5, stopLine, true);
    assert.equal(clipboard(ui.output), '■ Stop'); assert.deepEqual(ui.stopped, []);
    await ui.mouse(0, titleX, line); await ui.mouse(0, titleX, line, true);
    const resultLine = ui.output.lines.findIndex(line => line.includes('可选择的工具结果')); assert.ok(resultLine >= 0);
    const textX = stringWidth(ui.output.lines[resultLine]!.split('可选择')[0]!) + 1;
    const visible = () => ui.output.lines.some(line => line.includes('可选择的工具结果'));
    await ui.mouse(0, textX - 1, resultLine);
    await ui.mouse(32, textX + 4, resultLine); await ui.mouse(0, textX + 4, resultLine, true);
    assert.equal(clipboard(ui.output), '可选择');
    assert.ok(visible(), '拖选只复制');
    await ui.mouse(0, textX, resultLine); await ui.mouse(32, textX + 4, resultLine); await ui.mouse(0, textX, resultLine, true);
    assert.ok(visible(), '拖回原处也不是单击');
    await ui.mouse(0, textX, resultLine);
    assert.ok(visible(), '按下不收起');
    await ui.mouse(0, textX, resultLine, true);
    assert.ok(!visible(), '正文单击收起内层');
    await ui.mouse(0, titleX, line); await ui.mouse(0, titleX, line, true);
    assert.ok(visible());
    await ui.mouse(0, 70, resultLine); await ui.mouse(0, 70, resultLine, true);
    assert.ok(!ui.output.lines.some(line => line.includes('可选择的工具结果')), '空白底色收起内层');
    line = ui.output.lines.findIndex(line => line.includes('read'));
    await ui.mouse(0, titleX, line); await ui.mouse(0, titleX, line, true);
    assert.ok(ui.output.lines.some(line => line.includes('可选择的工具结果')), '标题再展开');
    await ui.mouse(0, titleX, line); await ui.mouse(0, titleX, line, true);
    assert.ok(!ui.output.lines.some(line => line.includes('可选择的工具结果')));
    assert.ok(ui.output.lines.some(line => line.includes('read')), '关闭内层保留 Actor');
    const head = ui.output.lines.findIndex(line => /Techne.*整理布局/.test(line));
    await ui.mouse(0, 8, head); await ui.mouse(0, 8, head, true); await ui.settle(200);
    assert.ok(!ui.output.lines.some(line => line.includes('read')), 'Actor 标题收起 Actor');
    assert.ok(ui.output.lines.some(line => line.includes('Techne')));
  } finally {await ui.close();}
});

test('真实 Ink 选区跨滚动和追加保持内容，拖到边缘自动滚动，缩放后仍复制同一段', {timeout: 7000}, async () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', Array.from({length: 60}, (_, i) => 'LINE-' + String(i).padStart(2, '0') + ' abcdefghijklmnopqrstuvwxyz').join('\n'));
  const ui = mount(store, {}, 18);
  try {
    await ui.settle();
    await ui.mouse(0, 2, 4); await ui.mouse(32, 20, 5); await ui.mouse(0, 20, 5, true);
    const before = clipboard(ui.output); assert.match(before, /LINE-/);
    await ui.key('\x1b[<64;5;5M'); store.appendMessage(id, '\n追加'); await ui.settle(); await ui.key('\x03');
    assert.equal(clipboard(ui.output), before);
    ui.output.resize(25, 18); await ui.settle(); await ui.key('\x03'); assert.equal(clipboard(ui.output), before);
    ui.output.resize(80, 18); await ui.settle();
    const top = ui.output.lines[0];
    await ui.mouse(0, 2, 4); await ui.mouse(32, 15, 0); await ui.settle(220);
    assert.notEqual(ui.output.lines[0], top, '边缘拖动自动向历史滚动');
    await ui.mouse(0, 15, 0, true); const extended = clipboard(ui.output);
    assert.ok(extended.split('\n').length >= 7, '选区覆盖越过视口边缘的历史');
  } finally {await ui.close();}
});

test('运行点阵、Thinking 流光和 Actor 呼吸只刷新画布，等待/终态静止，关闭动效仍更新耗时', {timeout: 30000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-motion-')), prefs = new StatusbarPreferences(join(dir, 'ui.json'));
  const store = new RuntimeStore(); actor(store);
  const steps = new Steps(store, {sessionId: 's', ownerId: 'techne', activityId: 'actor'}), thinking = steps.thinking();
  const ui = mount(store, {statusbar: prefs});
  try {
    await ui.settle();
    const before = ui.commits(), revision = store.getSnapshot().revision; ui.output.text = '';
    await ui.settle(1000);
    assert.equal(ui.commits(), before); assert.equal(store.getSnapshot().revision, revision);
    // Open the actor and expose its active Thinking, then compare fixed geometry.
    const heading = ui.output.lines.findIndex(line => /Techne.*整理布局/.test(line));
    await ui.mouse(0, 8, heading); await ui.mouse(0, 8, heading, true); await ui.settle(200);
    assert.ok(ui.output.lines.some(line => line.includes('Thinking')));
    const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 79, {actor: true}, null);
    const original = rows.find(row => row.messageId === thinking)!;
    const early = decorateRow(original, Date.now()), later = decorateRow(original, Date.now() + 320);
    assert.equal(stringWidth(early.displayText!), stringWidth(later.displayText!)); assert.notDeepEqual(early.segments, later.segments);
    assert.ok(early.segments!.length < 25, '相邻同色文字合并，局部动画不逐字发送 ANSI');
    const actorRow = rows.find(row => row.messageId === 'actor')!;
    const earlyBg = decorateRow(actorRow, 625).bg!;
    const laterBg = decorateRow(actorRow, 1875).bg!;
    assert.equal(earlyBg, actorRow.bg, 'Actor 背景保持纯净稳定');
    assert.equal(laterBg, actorRow.bg, '不同时间点背景绝对不发生全卡片重绘');
    const resume = steps.wait(thinking, '等待回答'); await ui.settle(); await ui.quiet();
    assert.equal(ui.output.text, '', '等待时可见活动动画全部停止');
    resume(); await ui.settle(); await prefs.saveMotion(false); await ui.settle();
    const disabled = buildStageRows(store.getSnapshot(), 's', 'logox', 79, {actor: true}, null).find(row => row.messageId === thinking)!;
    const first = decorateRow(disabled, Date.now(), false), second = decorateRow(disabled, Date.now() + 1100, false);
    assert.equal(first.bg, second.bg);
    assert.deepEqual(first.segments?.map(segment => [segment.color, segment.bg]), second.segments?.map(segment => [segment.color, segment.bg]));
    assert.notEqual(first.displayText, second.displayText, '关闭动效仍更新实际耗时');
    assert.equal(stepIcon(steps.get(thinking), Date.now(), false), '·');
    steps.finish(thinking, 'completed'); store.activities.update('s', 'actor', {status: 'completed'}); await ui.settle(); await ui.quiet();
    assert.equal(ui.output.text, '', '终态停止计时与背景刷新');
    const restored = new StatusbarPreferences(join(dir, 'ui.json')); await restored.load(); assert.equal(restored.getSnapshot().motion, false);
    await writeFile(join(dir, 'ui.json'), '{bad'); await assert.rejects(prefs.saveMotion(true)); assert.equal(prefs.getSnapshot().motion, false);
  } finally {await ui.close(); await rm(dir, {recursive: true, force: true});}
});
