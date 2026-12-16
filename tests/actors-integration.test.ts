import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {builtinActors} from '../src/actors/builtins.js';
import {serializeActor} from '../src/actors/definitions.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import {ProviderError} from '../src/providers/http.js';
import {waitForSnapshot} from './runtime-fixture.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';

test('Actor compaction notices (forced or watermark) retain activity ownership, folding and restart identity', async () => {
  let calls = 0;
  const f = await fixture(async () => {calls++; return complete('已完成调查');});
  try {
    await direct(f.app, '整理资料');
    const activity = f.app.store.getSnapshot().activities.find(item => item.ownerId === 'scout')!;
    const compacted = () => f.app.store.getSnapshot().messages.filter(message => message.ownerId === 'scout' && message.role === 'system' && message.text.startsWith('[Context] Compacted'));
    assert.equal(compacted().length, 0, 'a routine fold at a task boundary publishes no Compacted notice');
    await f.app.contexts.prepare({sessionId: 'actors', ownerId: 'scout', activityId: activity.activityId}, {system: '检查索引', tools: []}, new AbortController().signal, true);
    const notices = compacted();
    assert.ok(notices.length > 0, 'a forced compaction publishes its outcome');
    assert.ok(notices.every(message => message.activityId === activity.activityId));
    // The person started this round in the actor's window: the Director timeline draws no card for it, the actor's own window shows the notice.
    const rows = (app: typeof f.app, view: string) => buildStageRows(app.store.getSnapshot(), 'actors', view, 119, {[activity.activityId]: true}, null);
    assert.ok(!rows(f.app, 'logox').some(row => row.messageId === notices[0]!.id));
    assert.ok(rows(f.app, 'scout').some(row => row.messageId === notices[0]!.id));
    await f.app.close();
    const restored = await createApplication(f.options);
    try {
      assert.equal(calls, 1, 'Restore replays neither work nor compaction');
      assert.ok(!rows(restored, 'logox').some(row => row.messageId === notices[0]!.id));
      assert.ok(rows(restored, 'scout').some(row => row.messageId === notices[0]!.id));
    } finally {await restored.close();}
  } finally {await f.cleanup();}
});

// Chinese fixtures retain compatibility coverage for legacy summaries and custom role text.
const complete = (title: string, report = '验证通过'): ModelTurn => ({stop: 'complete',
  message: {role: 'assistant', text: '原始工作细节' + '过程记录'.repeat(3000) + '\n【轮次摘要】\n标题：' + title + '\n报告：' + report}});
const call = (name: string, args: unknown): ModelTurn => ({stop: 'tools', message: {role: 'assistant', text: '',
  toolCalls: [{id: name, name, arguments: JSON.stringify(args)}]}});
async function fixture(respond: Provider['respond'], defaultModel = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-actors-integration-'));
  await mkdir(join(cwd, '.logox', 'actors'), {recursive: true});
  const role = {...builtinActors[1]!, id: 'scout', name: '自定义侦察者', prompt: '你是自定义侦察者。', skills: [],
    ...(defaultModel ? {defaultModel: {provider: 'local', model: 'special'}} : {})};
  await writeFile(join(cwd, '.logox', 'actors', 'scout.md'), serializeActor(role));
  await mkdir(join(cwd, '.logox', 'skills', 'paint'), {recursive: true});
  await writeFile(join(cwd, '.logox', 'skills', 'paint', 'SKILL.md'), '---\nname: paint\ndescription: 配色技能\n---\n检查配色。');
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'local', model: 'main'},
    providers: {local: {base_url: 'http://127.0.0.1:7777/v1'}},
    models: {'local/main': {context_window: 131072}, 'local/special': {context_window: 131072}},
    context: {reserve_tokens: 20000}}, {}, cwd, cwd);
  const options = {cwd, sessionId: 'actors', config, env: {}, authPath: join(cwd, 'auth.json'),
    resourceOptions: {home: cwd, boundary: cwd}, provider: {respond}};
  const app = await createApplication(options);
  return {app, options, cwd, cleanup: async () => {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}
async function direct(app: Awaited<ReturnType<typeof createApplication>>, text: string) {
  const count = app.store.getSnapshot().activities.length;
  await app.submit('@scout ' + text);
  await waitForSnapshot(app.store, snapshot => snapshot.activities.length > count && snapshot.activities.at(-1)?.status === 'completed');
}
test('dynamic actors compact expired rounds while preserving ledgers, anchors and rewind behavior', async t => {
  const requests: ModelRequest[] = [];
  const f = await fixture(async request => {requests.push(request); return complete('找到边界', '证据位于 sample.ts:2');});
  try {
    await f.app.submit('/ensemble');
    const page = f.app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'ensemble');
    const scout = page.data.actors.find(actor => actor.id === 'scout');
    assert.ok(scout?.name.includes('自定义侦察者'), 'Custom actors get a tab after the roster');
    assert.match(scout?.context ?? '', /compacts at [0-9]+%/, 'Context policy reads as a sentence');
    f.app.surfaces.cancel();
    await direct(f.app, '第一次调查');
    const first = f.app.store.getSnapshot().activities.at(-1)!;
    assert.equal(first.summary?.title, '找到边界');
    assert.equal(f.app.ensemble.isBusy(), false, 'Finish cleanup before publishing the terminal status');
    const entries = await f.app.journal.load('actors', 'scout');
    assert.ok(entries.some(entry => entry.text.includes('原始工作细节')));
    const state = await f.app.journal.loadContext('actors', 'scout', entries);
    assert.deepEqual(state?.folded ?? [], [], 'a companion folds when its next task starts, not when a task ends');
    assert.equal((await f.app.journal.load('actors', 'logox')).length, 0, 'Direct actor inputs do not rewrite Director history');
    const main = await f.app.contexts.prepare({sessionId: 'actors', ownerId: 'logox'}, {system: '检查索引', tools: []}, new AbortController().signal);
    assert.ok(main.request.messages.some(entry => entry.text.includes(first.activityId)));
    assert.ok(main.request.messages.every(entry => !entry.text.includes('sample.ts:2') && !entry.text.includes('原始工作细节')));
    const clock = f.app.contexts.cacheClock, who = {sessionId: 'actors', ownerId: 'scout'};
    assert.equal(clock.expired(who), false);
    const expiredAt = Date.now() + clock.lifetime(who).ms;
    t.mock.method(clock, 'now', () => expiredAt);
    assert.equal(clock.expired(who), true);
    await direct(f.app, '第二次调查');
    const second = await f.app.journal.load('actors', 'scout');
    assert.deepEqual((await f.app.journal.loadContext('actors', 'scout', second))?.folded, [0], 'the unrelated second task folded the first round at the tail');
    assert.ok(requests[1]!.messages.some(message => message.text.includes('找到边界')));
    assert.ok(requests[1]!.messages.every(message => !message.text.includes('原始工作细节')));
    assert.ok(!requests[0]!.system.includes('配色技能'), 'Unassigned skills do not enter the actor index');
    await f.app.close();
    await rm(join(f.cwd, '.logox', 'actors', 'scout.md'));
    const restored = await createApplication(f.options);
    try {
      assert.equal(requests.length, 2, 'Restore does not replay model calls');
      assert.equal(restored.store.activities.get('actors', first.activityId)?.summary?.title, '找到边界');
      await restored.submit('/rewind');
      const picker = restored.surfaces.getSnapshot(); assert.ok(picker?.kind === 'picker');
      await restored.surfaces.choose(picker.id, first.activityId);
      assert.equal((await restored.journal.load('actors', 'scout')).length, 0);
      assert.equal(requests.length, 2);
    } finally {await restored.close();}
  } finally {await f.cleanup();}
});
test('unavailable task models require confirmation and preserve the actual replacement identity', async () => {
  let calls = 0;
  const f = await fixture(async () => {
    if (++calls === 1) throw new ProviderError('模型不存在', false, 'model_missing');
    return complete('任务接续完成');
  }, true);
  try {
    await f.app.submit('@scout 调查');
    await waitForSnapshot(f.app.store, state => state.interactions.some(item => item.status === 'pending'));
    const question = f.app.store.interactions.list().find(item => item.status === 'pending')!;
    assert.equal(calls, 1, 'No replacement request before confirmation');
    assert.equal(f.app.store.activities.get('actors', question.activityId)?.taskModel?.phase, 'confirming');
    f.app.store.interactions.respond(answerEnvelope(question, {kind: 'question', answers: {task_model: {type: 'option', optionId: 'switch'}}}));
    await waitForSnapshot(f.app.store, state => state.activities.at(-1)?.status === 'completed');
    const model = f.app.store.getSnapshot().activities.at(-1)!.taskModel;
    assert.equal(model?.actual.model, 'main'); assert.equal(model.initial.model, 'special'); assert.equal(model.switched, true);
    assert.equal(calls, 2);
    assert.equal(f.app.contexts.status({sessionId: 'actors', ownerId: 'scout'})?.window, 131072);
  } finally {await f.cleanup();}
});
test('actor creation asks on the tool confirm page and Cancel writes nothing', async () => {
  const content = serializeActor({...builtinActors[2]!, id: 'builder'});
  let calls = 0;
  const f = await fixture(async request => ++calls === 1 ? call('craft_actor', {content}) : (() => {
    const result = request.messages.findLast(message => message.role === 'tool'); assert.ok(result?.role === 'tool' && result.isError);
    return complete('保留角色方案');
  })());
  try {
    await f.app.submit('塑造角色');
    await waitForSnapshot(f.app.store, state => state.interactions.some(item => item.status === 'pending'));
    const confirm = f.app.store.interactions.list().find(item => item.status === 'pending')!;
    assert.ok(confirm.kind === 'question'); assert.equal(confirm.questions[0]?.id, 'confirm');
    assert.match(confirm.questions[0]?.detail ?? '', /builder\.md/);
    f.app.store.interactions.respond(answerEnvelope(confirm, {kind: 'question', answers: {confirm: {type: 'option', optionId: 'cancel'}}}));
    await waitForSnapshot(f.app.store, state => state.activities.at(-1)?.status === 'completed');
    assert.equal(f.app.actors.find('builder'), undefined);
    await assert.rejects(readFile(join(f.cwd, '.logox', 'actors', 'builder.md')), {code: 'ENOENT'});
  } finally {await f.cleanup();}
});
