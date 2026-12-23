import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/store/journal.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {SystemHistory} from '../src/store/system-history.js';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {waitForSnapshot} from './runtime-fixture.js';
import type {ModelRequest} from '../src/runtime/messages.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {randomUUID} from 'node:crypto';

test('reopening a failed continuation keeps the failure on its own activity, never at the next submission', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-round-replay-'));
  const config = await loadConfig(cwd, {provider: {model: 'fixture'}, models: {'openai/fixture': {context_window: 131072}}}, {}, cwd, cwd);
  const options = {cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {async respond() {return {message: {role: 'assistant' as const, text: 'Latest reply'}, stop: 'complete' as const};}}};
  let app = await createApplication(options);
  try {
    const id = app.sessionId, journal = app.journal;
    const ownerId = 'logox', first = randomUUID(), second = randomUUID(), orphan = randomUUID();
    let time = Date.now() - 10000;
    for (const activityId of [first, second, orphan]) {
      const text = activityId === first ? 'Original work' : activityId === second ? 'Continuation' : 'Standalone';
      await journal.append({version: 1, sessionId: id, ownerId, activityId, role: 'user', text, inputKind: 'human', time: time++,
        ...(activityId === second ? {roundId: first} : {}), message: {role: 'user', text}});
      if (activityId !== orphan) await journal.checkpoint(id, {activityId, ownerId, prompt: text, source: 'direct', time: time++,
        ...(activityId === first ? {status: 'completed'} : {status: 'failed', error: 'Connection interrupted'})});
      if (activityId !== first) await journal.finishRecord(id, ownerId, activityId, 'failed');
    }
    // Already persisted by a previous broken replay. Must not anchor a fresh card in a later round.
    await journal.appendSystem({version: 1, id: randomUUID(), sessionId: id, ownerId, time: time++, kind: 'model_error',
      activityId: first, presentation: 'timeline', text: 'Execution failed: Goal: Original work'});
    await app.close();
    app = await createApplication({...options, sessionId: id});
    const events = () => app.store.getSnapshot().messages.filter(m => m.systemEventKind === 'model_error');
    const before = events().length;
    await app.submit('Fresh request');
    await waitForSnapshot(app.store, s => s.activities.length >= 4 && ['completed','failed'].includes(s.activities.at(-1)!.status));
    const snap = app.store.getSnapshot();
    assert.equal(snap.activities.at(-1)?.status, 'completed', snap.activities.at(-1)?.detail);
    const rows = buildStageRows(snap, id, 'logox', 160, {}, null).map(r => r.text).join('\n');
    assert.equal(events().length, before, 'no fresh announcement of replayed failures');
    assert.equal(snap.activities.find(a => a.activityId === first)?.status, 'completed');
    assert.equal(snap.activities.find(a => a.activityId === orphan)?.status, 'failed');
    assert.doesNotMatch(rows, /Execution failed: Goal: Original work/);
    assert.match(rows, /Connection interrupted/);
    assert.ok(rows.indexOf('Connection interrupted') < rows.indexOf('Fresh request'));
    assert.doesNotMatch(rows.slice(rows.indexOf('Fresh request')), /Request failed|Failed; needs further handling/);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('系统历史缓冲空白、首次正式任务保存；事件重启去重且不进入模型账本', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-system-history-'));
  try {
    const journal = new Journal(directory), store = new RuntimeStore();
    let persistent = false;
    const history = new SystemHistory('s', store, journal, () => persistent);
    history.emit('当前模型：fixture', 'command_result');
    history.emit('合成命令错误', 'command_error');
    await history.flush();
    assert.deepEqual(await journal.systemEvents('s'), []);
    assert.ok(store.getSnapshot().messages.every(message => message.role === 'system'));
    persistent = true; await history.flush();
    const events = await journal.systemEvents('s');
    assert.equal(events.length, 2);
    assert.deepEqual(await journal.load('s', 'logox'), []);
    const restored = new RuntimeStore();
    await new SystemHistory('s', restored, journal, () => true).restore();
    await new SystemHistory('s', restored, journal, () => true).restore();
    assert.deepEqual(restored.getSnapshot().messages.map(message => message.id), events.map(event => event.id));
    await journal.appendSystem(events[0]!);
    assert.equal((await journal.systemEvents('s')).length, 2);
    history.emit('任务失败', 'model_error', 'logox', 'removed');
    await history.flush();
    await journal.fork('s', ['logox'], ['removed']);
    assert.equal((await journal.systemEvents('s')).length, 2);
    assert.match(await readFile(journal.path('s', '$system') + '.events.json', 'utf8'), /任务失败/, '回退保留原始系统记录');
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('命令和模型错误保存为系统历史，环境变化合并为下一次请求的真实状态', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-environment-history-'));
  const seen: ModelRequest[] = [];
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'first'},
    models: Object.fromEntries(['first', 'second', 'final', 'next', 'latest'].map(model => ['openai/' + model, {context_window: 131072}]))}, {}, cwd, cwd);
  const options = {cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {async respond(request: ModelRequest) {
      seen.push(request);
      if (request.messages.findLast(message => message.role === 'user')?.text === '合成失败') throw new Error('合成请求错误');
      return {message: {role: 'assistant' as const, text: '已确认'}, stop: 'complete' as const};
    }}};
  let app = await createApplication(options);
  try {
    await assert.rejects(app.submit('/unknown'), /未知命令|Unknown command/);
    await app.submit('/model second'); await app.submit('/model final');
    assert.equal(seen.length, 0, '操作不会额外启动模型');
    assert.equal(app.isSessionPersistent(), false);
    await app.submit('第一轮');
    await waitForSnapshot(app.store, snapshot => ['completed', 'failed', 'waiting_input'].includes(snapshot.activities.at(-1)?.status ?? ''));
    assert.equal(app.store.getSnapshot().activities.at(-1)?.status, 'completed', JSON.stringify(app.store.getSnapshot().activities));
    await new Promise<void>(resolve => setImmediate(resolve));
    const baseline = seen[0]!.messages.find(message => message.role === 'context' && message.kind === 'environment-baseline');
    assert.match(baseline?.text ?? '', /Task model: .+\/final/);
    assert.ok(seen[0]!.messages.every(message => !/未知命令|当前模型：|Unknown command|Current model:/.test(message.text)));
    await app.submit('/model next'); await app.submit('/model latest');
    await app.submit('/permissions mode creative');
    await app.submit('/permissions add session deny write private.txt');
    await app.submit('合成失败');
    await waitForSnapshot(app.store, snapshot => snapshot.activities.at(-1)?.status === 'failed');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(seen[1]!.system, seen[0]!.system, 'Live changes preserve the baseline prefix.');
    const update = seen[1]!.messages.findLast(message => message.role === 'context' && message.kind === 'environment-change');
    assert.match(update?.text ?? '', /Task model: .+\/latest/);
    assert.match(update?.text ?? '', /Permission and action boundary: creative/);
    assert.match(update?.text ?? '', /deny write private.txt/);
    assert.deepEqual(seen[1]!.messages.slice(0, seen[0]!.messages.length), seen[0]!.messages, 'Earlier history is unchanged.');
    const changes = (await app.journal.systemEvents(app.sessionId)).filter(event => event.kind === 'environment_change');
    assert.equal(changes.length, 1);
    assert.match(changes[0]!.text, /latest/); assert.ok(!changes[0]!.text.includes('/next'));
    const id = app.sessionId, before = await app.journal.systemEvents(id);
    assert.ok(before.some(event => event.kind === 'model_error' && event.text.includes('合成请求错误')));
    assert.ok(before.some(event => event.kind === 'command_error'));
    await app.close(); app = await createApplication({...options, resume: true});
    assert.equal(app.sessionId, id);
    const history = await app.journal.systemEvents(id);
    assert.deepEqual(history.map(event => event.id), before.map(event => event.id), '重启不追加旧错误');
    await app.submit('继续');
    await waitForSnapshot(app.store, snapshot => snapshot.activities.at(-1)?.status === 'completed');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(seen.at(-1)!.messages.every(message => !/合成请求错误|未知命令/.test(message.text)));
    assert.equal(app.store.getSnapshot().messages.filter(message => message.role === 'system' && message.text.includes('合成请求错误')).length, 1);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});
