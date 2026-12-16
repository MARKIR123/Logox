import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {palette} from '../src/tui/appearance/theme.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import {actionAt} from '../src/tui/timeline/scene.js';
import {expandedTint} from '../src/tui/appearance/colors.js';
import {cast} from '../src/actors/ensemble.js';
import {contentPoint, selectionRange} from '../src/tui/timeline/selection.js';
import {extractSelection} from '../src/tui/timeline/viewport.js';
import type {ActorContext} from '../src/actors/ensemble.js';

test('historical system envelopes and wake events stay on the speaker rail in windows and open cards', () => {
  for (const ownerId of ['logox', 'techne']) {
    const store = new RuntimeStore();
    const task = {activityId: 'run'};
    store.activities.create({...task, sessionId: 's', ownerId, kind: ownerId === 'logox' ? 'director' : 'actor',
      title: 'Build', status: 'running', stage: '', detail: ''});
    store.message('s', ownerId, 'assistant', 'Working', task);
    store.message('s', ownerId, 'user', '[Message from automa · Automa results L1]\nFirst result', {...task, inputKind: 'collaboration'});
    store.message('s', ownerId, 'user', '[Message from runtime · Shell · job exited 0]\nExit details', {...task, inputKind: 'collaboration'});
    const batch = store.message('s', ownerId, 'user', [
      '[Event one; collaboration; source runtime]', '[Context] Compacted',
      '[Event two; collaboration; source automa]', '[Message from automa · Automa failed L2]', 'Failure details',
    ].join('\n'), {...task, inputKind: 'actor', source: 'coordination'});
    store.message('s', ownerId, 'assistant', 'Continuing', task);
    for (const view of new Set([ownerId, 'logox'])) {
      const rows = buildStageRows(store.getSnapshot(), 's', view, 100, {run: true}, null);
      const notices = rows.filter(row => row.text.includes('◌'));
      assert.deepEqual(notices.map(row => row.text.slice(row.text.indexOf('◌')).trim()), [
        '◌ Automa · results L1', '◌ Shell · job exited 0', '◌ Context · Compacted', '◌ Automa · failed L2',
      ]);
      assert.ok(notices[3]!.segments!.some(segment => segment.color === palette.error));
      assert.ok(!rows.some(row => row.messageId.endsWith('-speaker') || /→|\[Event|Failure details/.test(row.text)));
      const opened = buildStageRows(store.getSnapshot(), 's', view, 100, {run: true, [batch + ':1']: true}, null);
      assert.equal(opened.filter(row => row.text.includes('Failure details')).length, 1);
    }
  }
});

test('a Techne report and a Kalon message in a mixed wake each interrupt Logox exactly once', () => {
  const store = new RuntimeStore();
  const task = {activityId: 'run'};
  store.activities.create({...task, sessionId: 's', ownerId: 'logox', kind: 'director', title: 'Build', status: 'running', stage: '', detail: ''});
  store.activities.create({activityId: 'build', sessionId: 's', ownerId: 'techne', kind: 'actor', title: 'Engine', status: 'completed', stage: '', detail: ''});
  store.message('s', 'logox', 'assistant', 'Working', task);
  store.message('s', 'logox', 'user', '[Report from techne · Engine]\nBuild complete.', {...task, inputKind: 'collaboration', source: 'techne', reportOf: 'build'});
  const first = store.message('s', 'logox', 'assistant', 'Checking the engine.', task);
  store.message('s', 'logox', 'user', [
    '[Event one; collaboration; source kalon]', '[Message from kalon · Art]', 'Ready.',
    '[Event two; collaboration; source runtime]', '[Context] Saved',
  ].join('\n'), {...task, inputKind: 'collaboration', source: 'coordination'});
  const second = store.message('s', 'logox', 'assistant', 'Checking the art.', task);
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  assert.ok(rows.some(row => row.text.includes('Techne · Report · Engine') && row.railGlyph === cast.techne!.symbol));
  assert.ok(rows.some(row => row.text.includes('Kalon → Logox') && row.railGlyph === cast.kalon!.symbol));
  assert.ok(rows.some(row => row.text.includes('◌ Context · Saved')));
  assert.deepEqual(rows.filter(row => row.messageId.endsWith('-speaker') && row.railGlyph === '◈').map(row => row.messageId),
    [first + '-speaker', second + '-speaker']);
});

test('one card per dispatch, in dispatch order: two tasks of one actor in one batch are two cards, each with its own assignment and status', () => {
  const store = new RuntimeStore();
  const task = (activityId: string, ownerId: string, taskTitle: string, status: 'running' | 'queued', after: string[] = [], batchId = 'pipeline') => {
    store.activities.create({sessionId: 's', activityId, ownerId, kind: 'actor', title: taskTitle, taskTitle, status, stage: '', detail: '', inputKind: 'director', batchId, after});
    return store.message('s', ownerId, 'user', `Brief for ${taskTitle}`, {activityId, inputKind: 'director'});
  };
  task('engine', 'techne', 'Build engine', 'running');
  task('review', 'kalon', 'Review visuals', 'running');
  const polish = task('polish', 'techne', 'Polish animation', 'queued', ['review', 'engine']);
  task('separate', 'techne', 'Separate dispatch', 'queued', [], 'another batch');
  const rows = (folds = {}) => buildStageRows(store.getSnapshot(), 's', 'logox', 120, folds, null);
  const headers = () => rows().filter(row => row.action?.kind === 'actor_summary' && row.action.owner === 'techne');
  assert.deepEqual(headers().map(row => row.action!.foldId), ['engine', 'polish', 'separate']);
  assert.match(headers()[0]!.text, /Build engine.*Running/);
  assert.match(headers()[1]!.text, /Polish animation/);
  assert.ok(!rows().some(row => row.messageId.endsWith('-task-detail')), 'no task is nested inside another task\'s card');
  const open = rows({polish: true, [polish + '-more']: true});
  assert.ok(open.some(row => row.text.includes('Brief for Polish animation')));
  assert.ok(!open.some(row => row.text.includes('Brief for Build engine')), 'each card shows only its own brief');
  store.activities.update('s', 'engine', {status: 'completed'});
  store.activities.update('s', 'polish', {status: 'running'});
  const [engine, polishing] = headers();
  assert.doesNotMatch(engine!.text, /Polish animation/, 'a finished card keeps its own task');
  assert.equal(polishing!.controls?.[0]?.action.foldId, 'polish', 'Stop belongs to the running card');
});

// CJK fixtures exercise wrapping, selection and historical stage snapshots.
const skeleton = {id: 'skeleton', title: '铺好可运行骨架', purpose: '形成打开即运行的动画', activeForm: '正在铺好动画骨架'};
const riding = {id: 'riding', title: '理顺骑行动作', purpose: '核对车轮与地面的节奏', activeForm: '正在核对骑行动作'};
function fixture() {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'actor', title: '完成鹈鹕骑车动画',
    status: 'running', stage: '处理中', detail: ''});
  store.message('s', 'techne', 'user', '制作动画', {activityId: 'a', inputKind: 'director'});
  let current = skeleton, now = 100;
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: 'techne'}, () => now, () => current);
  const first = steps.thinking(); store.appendMessage(first, '明确SVG场景'); now += 1000; steps.finish(first, 'completed');
  const tool = steps.tool({id: 'write', name: 'write', arguments: '{"file_path":"pelican.html"}'});
  steps.start(tool); now += 200; steps.finish(tool, 'completed', 'write\n文件已创建', undefined, undefined, undefined,
    {file: {path: 'pelican.html', kind: 'create', stats: {added: 0, removed: 0}}});
  current = riding;
  const second = steps.thinking(); store.appendMessage(second, '核对传动比例');
  return {store, steps, first, second, tool, now: () => now};
}

test('the card shows live state without repeating step titles', () => {
  const f = fixture();
  for (const view of ['logox', 'techne']) {
    const rows = buildStageRows(f.store.getSnapshot(), 's', view, 99, {a: true}, null);
    assert.doesNotMatch((rows.find(row => row.messageId === 'a')?.text ?? ''), /Thinking/, 'an open card (and an actor\'s own window) never repeats the live state');
    if (view === 'logox') assert.match(buildStageRows(f.store.getSnapshot(), 's', view, 99, {}, null).find(row => row.messageId === 'a')!.text, /完成鹈鹕骑车动画 · Thinking/, 'folded: a request is generating, the thinking state');
    assert.ok(!rows.some(row => /\d\/\d/.test(row.text)));
    assert.equal(rows.filter(row => /^(?:[·▸▾] )?Thinking|^Thought/.test(row.text) && row.messageId === f.first).length, 1, 'one live thinking row, no per-request rows');
    assert.ok(rows.some(row => row.messageId === f.first && /^· Thinking/.test(row.text)));
    assert.match(rows.find(row => row.messageId === f.tool)!.text, /write[\s(]pelican\.html/i);
    assert.ok(!rows.some(row => row.text.includes('核对传动比例')));
    assert.equal(f.steps.get(f.first).stage?.id, skeleton.id, 'Historical step snapshots remain unchanged');
  }
});

test('expanding one Thinking preserves sibling actions and selection', () => {
  const f = fixture();
  const rows = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: true, [f.first]: true}, null);
  assert.ok(rows.some(row => row.text.includes('明确SVG场景')));
  assert.ok(rows.some(row => row.text.includes('核对传动比例')), 'every thought of the round is in the one body');
  const body = rows.find(row => row.text.includes('明确SVG场景'))!;
  assert.equal(body.bg, expandedTint(cast.techne!.color, 2), 'thinking inside an open actor card is depth 2');
  assert.equal(actionAt(body, body.gutterCols)?.foldId, f.first, 'thinking text closes the inner card');
  assert.equal(actionAt(body, 95)?.foldId, f.first, 'its blank tint closes the innermost open card');
  const tool = rows.find(row => row.messageId === f.tool)!;
  assert.equal(actionAt(tool, tool.gutterCols)?.foldId, f.tool, 'the tool row text belongs to the tool');
  assert.equal(actionAt(tool, 95)?.foldId, 'a', 'blank tint beside a folded row closes the open card around it');
  const index = rows.findIndex(row => row.messageId === f.first), heading = rows[index]!;
  const selection = {anchor: contentPoint(rows, index, heading.gutterCols), focus: contentPoint(rows, index, heading.gutterCols + 16)};
  const copied = extractSelection(rows, selectionRange(rows, selection));
  const narrow = buildStageRows(f.store.getSnapshot(), 's', 'logox', 26, {a: true, [f.first]: true}, null);
  assert.equal(extractSelection(narrow, selectionRange(narrow, selection)), copied);
});

test('runtime dispositions control Denied and Error styling without marking successful tools', () => {
  const f = fixture();
  for (const disposition of ['denied', 'error'] as const) {
    const id = f.steps.tool({id: disposition, name: 'read', arguments: '{"file_path":"README.md"}'});
    f.steps.finish(id, 'failed', 'read\n原始错误可展开查看', disposition);
    const all = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: true}, null);
    const row = all.find(row => row.messageId === id)!, corner = all.find(row => row.messageId === id + '-fault')!;
    assert.match(corner.text, disposition === 'denied' ? /⎿ Denied · 原始错误可展开查看\s*$/ : /⎿ Error · 原始错误可展开查看\s*$/);
    assert.match(row.text, /Read\(README\.md\)\s*$/, 'the title row carries no reason and no fault label');
    assert.equal(row.segments!.find(part => part.selectionKey === id + ':icon')!.color, disposition === 'denied' ? palette.warning : palette.error);
    const word = corner.segments!.find(part => part.text === (disposition === 'denied' ? 'Denied' : 'Error'))!;
    assert.equal(word.color, disposition === 'denied' ? palette.warning : palette.error);
    assert.ok(!row.text.includes('失败') && !row.text.includes('许可已拒绝'));
  }
  const row = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: true}, null).find(row => row.messageId === f.tool)!;
  assert.ok(!row.text.includes('Error') && !row.text.includes('Denied'));
  const running = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: true}, null).find(row => row.messageId === f.first)!;
  assert.match(decorateRow(running, f.now()).text, /Thinking/);
  assert.notDeepEqual(decorateRow(running, f.now()).segments, decorateRow(running, f.now() + 320).segments);
});

test('recovery uses runtime status and terminal titles use reports without extra headings', () => {
  const f = fixture();
  for (const stage of ['Resuming', 'Adjusting']) {
    f.store.activities.update('s', 'a', {stage});
    const rows = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {}, null);
    assert.ok((rows.find(row => row.messageId === 'a')?.text ?? '').includes(stage));
    assert.ok(!rows.some(row => /\d\/\d/.test(row.text)));
  }
  f.steps.close('completed');
  f.store.activities.update('s', 'a', {status: 'completed', summary: {title: '骑行动画已完成', report: '已落盘并核对骑行节奏', source: 'model'}});
  assert.match(buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {}, null).find(row => row.messageId === 'a')!.text, /骑行动画已完成/);
  const store = new RuntimeStore();
  store.message('s', 'logox', 'assistant', '旧思考', {kind: 'thinking'});
  store.message('s', 'logox', 'notice', 'read\n文件内容', {kind: 'tool'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 99, {}, null);
  assert.ok(rows.some(row => /▮\s*read/i.test(row.text)));
});

test('the live state disappears on every terminal outcome', async () => {
  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    const store = new RuntimeStore();
    store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'actor', title: 'Animation task', status: 'running', stage: 'Working', detail: ''});
    store.message('s', 'techne', 'user', 'Create an animation', {activityId: 'a', inputKind: 'director'});
    const context: ActorContext = {sessionId: 's', activityId: 'a', ownerId: 'techne', signal: new AbortController().signal, history: [],
      say() {}, report() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'test'};}, async permission() {return true;}};
    const steps = new Steps(store, context, () => 100);
    const initial = steps.thinking(); steps.finish(initial, 'completed');
    steps.thinking();
    for (const view of ['logox', 'techne']) {
      const rows = buildStageRows(store.getSnapshot(), 's', view, 99, {a: true}, null);
      assert.doesNotMatch((rows.find(row => row.messageId === 'a')?.text ?? ''), /Thinking/, 'an open card shows no live state');
      if (view === 'logox') assert.match(buildStageRows(store.getSnapshot(), 's', view, 99, {}, null).find(row => row.messageId === 'a')!.text, /Animation task · Thinking/);
      assert.ok(!rows.some(row => row.messageId === initial));
      assert.equal(steps.get(initial).stage, undefined);
    }
    steps.close(status);
    store.activities.update('s', 'a', {status, summary: {title: 'Report delivered', report: 'Verification remains separate.', source: 'model'}});
    const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 99, {}, null);
    assert.ok(!rows.some(row => row.text.includes('Comparing screenshots') || row.text.includes('Thinking ·')));
  }
});

test('empty completed Thinking never leaves a heading before a Director reply', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'logox', kind: 'director', title: 'Logox', status: 'completed', stage: 'Done', detail: ''});
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: 'logox'}, () => 100, () => riding);
  const empty = steps.thinking(); steps.finish(empty, 'completed');
  store.message('s', 'logox', 'assistant', 'A normal conversational reply.', {activityId: 'a'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 99, {}, null);
  assert.ok(rows.some(row => row.text.includes('A normal conversational reply.')));
  assert.ok(!rows.some(row => row.text.includes(riding.title)));
  assert.equal(steps.get(empty).stage?.id, riding.id);
});

test('a failed round keeps one thinking row; only the activity failure owns the error text', () => {
  const f = fixture(); f.steps.finish(f.first, 'failed');
  f.store.activities.update('s', 'a', {detail: '第 4 次往返'});
  let rows = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: true, [f.first]: true}, null);
  assert.ok(!rows.some(row => row.messageId.endsWith('-error')));
  f.steps.finish(f.second, 'failed');
  f.store.activities.update('s', 'a', {status: 'failed', detail: '最终请求连接中断'});
  const folded = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: false}, null);
  const foldedHeader = folded.find(row => row.messageId === 'a')!.text;
  assert.ok(foldedHeader.includes('Failed') && !foldedHeader.includes('最终请求连接中断'), 'folded failed card header keeps title + status only; reason belongs inside the card');
  rows = buildStageRows(f.store.getSnapshot(), 's', 'logox', 99, {a: true, [f.first]: true}, null);
  assert.equal(rows.filter(row => row.messageId === f.first).length, 1);
  assert.ok(!(rows.find(row => row.messageId === 'a')?.text ?? '').includes('最终请求连接中断'), 'expanded header keeps task title and does not repeat failure');
  assert.ok(!rows.some(row => row.messageId === 'a-error'), 'no red failure body in the card');
  const errRow = rows.find(row => row.messageId === 'a-result-fault');
  assert.ok(errRow && errRow.text.includes('最终请求连接中断') && errRow.segments!.some(part => part.color === palette.error), 'the closing corner shows the failure once in error color');
  assert.equal(rows.filter(row => row.text.includes('最终请求连接中断')).length, 1);
});

test('each resume shows its own instruction and leaves the original goal intact', () => {
  const store = new RuntimeStore(), goal = '创建独立的鹈鹕骑车 SVG 动画。\n' + '保持车轮、踏板与地面运动同步，并保留细节。'.repeat(12);
  store.activities.create({sessionId: 's', activityId: 'original', ownerId: 'techne', kind: 'actor', title: '构建匠人', status: 'failed', stage: '失败', detail: '输出耗尽'});
  const first = store.message('s', 'techne', 'user', goal, {activityId: 'original', inputKind: 'director'});
  let last = '';
  for (const [activityId, resumeTaskId] of [['resume', 'original'], ['resume-again', 'resume']] as const) {
    store.activities.create({sessionId: 's', activityId, resumeTaskId, ownerId: 'techne', kind: 'actor', title: '构建匠人', status: 'running', stage: '调整中', detail: ''});
    last = store.message('s', 'techne', 'user', '[Resuming interrupted Actor task]\nOriginal goal: old text\nContinuation request: Continue ' + activityId +
      '\nFirst check your own history summary.', {activityId, inputKind: 'director'});
  }
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 40, {'resume-again': true, [last + '-more']: true}, null);
  assert.match(rows.find(row => row.messageId === last)!.displayText!, /^│ » Assignment · from Logox/);
  assert.deepEqual(rows.filter(row => row.messageId?.endsWith('-body')).map(row => row.text), ['Continue resume-again']);
  const original = buildStageRows(store.getSnapshot(), 's', 'logox', 40, {original: true, [first + '-more']: true}, null);
  const goalRows = original.filter(row => row.messageId === first + '-body');
  assert.equal(goalRows.map((row, index) => row.text + (index < goalRows.length - 1 && !row.softWrap ? '\n' : '')).join(''), goal);
  assert.ok(goalRows.length > 2, 'The full goal wraps without truncation');
});

test('actor goal lookup safely handles foreign owners, broken links, missing input and cycles', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'foreign', ownerId: 'kalon', kind: 'actor', title: 'Kalon职能', status: 'failed', stage: '失败', detail: ''});
  store.message('s', 'kalon', 'user', '其它角色的目标', {activityId: 'foreign'});
  for (const [activityId, resumeTaskId] of [['foreign-link', 'foreign'], ['broken-link', 'missing'], ['cycle-a', 'cycle-b'], ['cycle-b', 'cycle-a']] as const) {
    store.activities.create({sessionId: 's', activityId, resumeTaskId, ownerId: 'techne', kind: 'actor', title: '目标信息缺失', status: 'running', stage: '处理中', detail: ''});
    store.message('s', 'techne', 'assistant', '已有回复', {activityId});
  }
  const own = store.message('s', 'techne', 'user', '自己的正式目标', {activityId: 'foreign-link'});
  const broken = store.message('s', 'techne', 'user', '断链后的正式目标', {activityId: 'broken-link'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 99, {
    'foreign-link': true, 'broken-link': true, [own + '-more']: true, [broken + '-more']: true, 'cycle-a': true,
  }, null);
  assert.equal(rows.find(row => row.messageId === own + '-body')!.text, '自己的正式目标');
  assert.equal(rows.find(row => row.messageId === broken + '-body')!.text, '断链后的正式目标');
  assert.equal(rows.filter(row => row.displayText?.startsWith('│ » Assignment · ')).length, 2, 'missing input never invents a brief');
});
