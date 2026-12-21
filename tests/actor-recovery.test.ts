import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DynamicEnsemble, type ActorContext, type ActorExecutor} from '../src/actors/ensemble.js';
import {ActorServices} from '../src/actors/services.js';
import {ExecutionRecoveryError} from '../src/kernel/execution-recovery.js';
import {ActorRecovery} from '../src/actors/recovery.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {createProvider, ProviderError, providerTimeout} from '../src/providers/http.js';
import {Resources} from '../src/resources/manager.js';
import {loadConfig} from '../src/config/config.js';
import {Journal} from '../src/store/journal.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';
import type {ModelRequest, ModelTurn} from '../src/runtime/messages.js';

// Chinese task and provider-error fixtures retain legacy diagnostics and continuation routing coverage.
const call = (tasks: {ownerId: string; prompt: string}[]) => ({id: 'dispatch', name: 'dispatch_role', arguments: JSON.stringify({tasks})});
async function fixture(execute: (prompt: string, context: ActorContext, services: ActorServices) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'logox-actor-recovery-'));
  const config = await loadConfig(directory, {}, {}, directory, directory);
  const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
  const journal = new Journal(join(directory, 'journal')), store = new RuntimeStore();
  const deliveries = new DeliveryQueue('s', journal);
  let services!: ActorServices;
  const run: ActorExecutor<string> = async (prompt, context) => {
    services.definition(context);
    const incoming = await context.drainInbox?.() ?? [];
    await execute(context.coordinationWake && incoming.length ? incoming.map(message => message.text).join('\n') : prompt, context, services);
  };
  outageWaiting = () => services.outageWaiting;
  const ensemble = new DynamicEnsemble('s', store, journal, run, {deliveries, member: owner => catalog.find(owner),
    handoff: result => services.handoff(result), settled: (activity, status) => services.settled(activity, status)});
  services = new ActorServices({projectDir: directory, sessionId: 's', catalog, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
    resources: new Resources(directory, {home: directory, boundary: directory}), requireIdle() {}, outageDelaysMs: [5],
    getSnapshot: () => store.getSnapshot(), getActiveTask: owner => ensemble.getActiveTask(owner), canReceiveMessage: owner => ensemble.canReceiveMessage(owner),
    enqueue: (owner, prompt, source, origin) => ensemble.dispatch(owner, prompt, source, origin),
    pauseBatch: id => ensemble.pauseBatch(id), resumeBatch: id => ensemble.resumeBatch(id), resumePaused: (id, prompt) => ensemble.resumePaused(id, prompt),
    cancelActor: (...args) => ensemble.cancelActor(...args), coordinationPath: join(directory, 'coordination.json')});
  await services.recover();
  return {directory, ensemble, services, store, journal,
    async close() {await ensemble.close(); await services.flush(); await rm(directory, {recursive: true, force: true});}};
}
function barrier() {let resolve!: () => void; const promise = new Promise<void>(finish => {resolve = finish;}); return {promise, resolve};}
let outageWaiting = () => false;
async function idle(ensemble: DynamicEnsemble): Promise<void> {
  const deadline = Date.now() + 3000;
  while (ensemble.isBusy() || outageWaiting()) {if (Date.now() > deadline) throw new Error('调度未收敛'); await new Promise(resolve => setTimeout(resolve, 5));}
}

test('technical failures pause batch dependencies while explicit human work precedes recovery', {timeout: 5000}, async () => {
  const order: string[] = [];
  let enqueueIndependent!: () => void;
  const f = await fixture(async (prompt, context, services) => {
    order.push(prompt === '开始' ? '派工' : context.ownerId);
    if (prompt === '开始') {assert.equal((await services.execute(call([{ownerId: 'aletheia', prompt: '故障'}, {ownerId: 'techne', prompt: '依赖'}]), context)).isError, false);}
    else if (context.ownerId === 'aletheia') {enqueueIndependent(); throw new Error('工具传输超时');}
    else context.say('完成');
  });
  try {
    enqueueIndependent = () => {f.ensemble.dispatch('kalon', '独立', 'direct');};
    const first = f.ensemble.dispatch('logox', '开始', 'direct');
    await first.done; await idle(f.ensemble);
    assert.deepEqual(order, ['派工', 'aletheia', 'kalon', 'logox']);
    const tasks = f.store.getSnapshot().activities;
    const failed = tasks.find(task => task.ownerId === 'aletheia')!, paused = tasks.find(task => task.ownerId === 'techne')!;
    assert.equal(paused.status, 'paused'); assert.equal(paused.batchId, failed.batchId);
    assert.equal(tasks.find(task => task.ownerId === 'logox' && task.activityId !== first.activityId)?.rootActivityId, first.activityId);
    assert.equal((await f.journal.tasks('s')).find(task => task.activityId === paused.activityId)?.status, 'paused');
  } finally {await f.close();}
});

test('stopping Director preserves child work and defers late results until new human input', {timeout: 5000}, async () => {
  const dispatched = barrier(), release = barrier(); let actorRuns = 0;
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === '开始') {
      await services.execute(call([{ownerId: 'techne', prompt: '子任务'}]), context);
      dispatched.resolve();
      await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), {once: true}));
    } else {actorRuns++; await release.promise; context.say('子任务完成');}
  });
  try {
    const parent = f.ensemble.dispatch('logox', '开始', 'direct');
    await dispatched.promise;
    f.services.stopDirector(parent.activityId); f.ensemble.cancel(parent.activityId);
    await parent.done; release.resolve(); await idle(f.ensemble);
    assert.equal(actorRuns, 1); assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'logox').length, 1);
    assert.equal(f.store.getSnapshot().activities.find(task => task.ownerId === 'techne')?.status, 'completed');
    assert.ok(f.services.deliveries.pending('logox').some(item => item.text.includes('子任务完成')));
    f.services.resumeDirector('next-user-input');
    await f.services.deliveries.drain('logox', 'next-user-input');
    await f.services.settled('next-user-input', 'completed');
    assert.equal(f.services.resumeDirector(), '');
  } finally {release.resolve(); await f.close();}
});

test('Actor stop cancels its work and pauses dependencies without cancelling independent Actors', {timeout: 5000}, async () => {
  const started = barrier(); let sideEffects = 0;
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === '开始') await services.execute(call([{ownerId: 'techne', prompt: '等待工具'}, {ownerId: 'aletheia', prompt: '依赖'}]), context);
    else if (prompt.startsWith('等待工具')) {
      started.resolve(); await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), {once: true}));
      context.signal.throwIfAborted(); sideEffects++;
    } else context.say('独立完成');
  });
  try {
    await f.ensemble.dispatch('logox', '开始', 'direct').done;
    await started.promise;
    const actor = f.store.getSnapshot().activities.find(task => task.ownerId === 'techne')!;
    f.ensemble.dispatch('kalon', '独立', 'direct');
    f.services.stopActor(actor.activityId); f.ensemble.cancel(actor.activityId, 'user');
    await idle(f.ensemble);
    assert.equal(sideEffects, 0);
    assert.equal(f.store.activities.get('s', actor.activityId)?.stopReason, 'cancelled_by_user');
    assert.equal(f.store.getSnapshot().activities.find(task => task.ownerId === 'aletheia')?.status, 'paused');
    assert.equal(f.store.getSnapshot().activities.find(task => task.ownerId === 'kalon')?.status, 'completed');
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'logox').length, 1);
    assert.ok(f.services.deliveries.pending('logox').some(item => item.deferredUntilHuman && item.text.includes('Do not automatically retry')));
  } finally {await f.close();}
});

test('direct Actor failures and model selection stay local without automatic Director takeover', {timeout: 5000}, async () => {
  const f = await fixture(async (_prompt, context) => {
    if (context.ownerId === 'techne') throw new Error('工具异常');
    if (context.ownerId === 'kalon') throw new ProviderError('模型不存在', false, 'model_missing');
    context.say('核对并收束');
  });
  try {
    await f.ensemble.dispatch('techne', '直接任务', 'direct').done; await idle(f.ensemble);
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'logox').length, 0);
    await f.ensemble.dispatch('kalon', '配置问题', 'direct').done; await idle(f.ensemble);
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'logox').length, 0);
    assert.equal(f.services.deliveries.pending('logox').length, 0);
  } finally {await f.close();}
});

test('recovery budgets and stop gates survive executor changes and restart while rewind removes invalid roots', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-recovery-budget-')), path = join(directory, 'state.json');
  try {
    const recovery = new ActorRecovery('s', path); await recovery.recover();
    const first = await recovery.next('root', new ProviderError('工具超时', true, 'temporary'));
    const second = await recovery.next('root', new ProviderError('不同执行者包装的超时', true, 'temporary'), first);
    assert.equal(second.attempt, 2); assert.equal(second.exhausted, undefined);
    recovery.stop(); recovery.defer('root', '待处理结果'); await recovery.flush();
    const restored = new ActorRecovery('s', path); await restored.recover(new Set(['root']));
    assert.equal(restored.stopped(), true);
    assert.equal((await restored.next('root', new ProviderError('第三次失败', true, 'temporary'), second)).exhausted, true);
    assert.equal((await restored.next('root', new Error('另一个独立故障'), second)).attempt, 1);
    assert.match(restored.resume('next'), /待处理结果/); await restored.settled('next', 'completed'); await restored.flush();
    const rewound = new ActorRecovery('s', path); await rewound.recover(new Set());
    assert.equal((await rewound.next('root', new ProviderError('工具超时', true, 'temporary'))).attempt, 1);
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('Actor reassignment and Director takeover share recovery limits and reject exhausted dispatch', {timeout: 5000}, async () => {
  let actorRuns = 0, directorRuns = 0;
  const attempts: number[] = [];
  const f = await fixture(async (_prompt, context, services) => {
    if (context.ownerId !== 'logox') {actorRuns++; throw new Error('相同工具故障');}
    directorRuns++; attempts.push(context.recovery?.attempt ?? 0);
    if (context.recovery?.exhausted) {
      assert.equal((await services.execute(call([{ownerId: 'aletheia', prompt: '不能第三次派工'}]), context)).isError, true);
      context.say('补救上限已到，需要用户决定');
    } else if (directorRuns === 1) await services.execute(call([{ownerId: 'kalon', prompt: '换执行者补救'}]), context);
    else throw new Error('相同工具故障');
  });
  try {
    await f.ensemble.dispatch('techne', 'formal recovery task', 'logox', {inputKind: 'director'}).done; await idle(f.ensemble);
    assert.equal(actorRuns, 2); assert.equal(directorRuns, 3); assert.deepEqual(attempts, [1, 2, 2]);
    assert.equal(f.store.getSnapshot().activities.at(-1)?.status, 'completed');
  } finally {await f.close();}
});

test('new human instructions resume paused batches without repeating completed work', {timeout: 5000}, async () => {
  let batchId = '', dependentRuns = 0;
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === '开始') await services.execute(call([{ownerId: 'techne', prompt: '故障'}, {ownerId: 'kalon', prompt: '依赖'}]), context);
    // Both tasks of one dispatch end with the teammates block, so the prompts are compared by their start.
    else if (prompt.startsWith('故障')) throw new Error('暂时工具故障');
    else if (prompt === '用户允许继续') {
      const result = await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({resumeBatch: batchId})}, context);
      assert.equal(result.isError, false);
    } else if (prompt.startsWith('依赖')) {dependentRuns++; context.say('依赖任务完成');}
    else context.say('等待用户新指示');
  });
  try {
    await f.ensemble.dispatch('logox', '开始', 'direct').done; await idle(f.ensemble);
    const dependent = f.store.getSnapshot().activities.find(task => task.ownerId === 'kalon')!;
    batchId = dependent.batchId!; assert.equal(dependent.status, 'paused');
    const user = f.ensemble.dispatch('logox', '用户允许继续', 'direct');
    assert.match(f.services.resumeDirector(user.activityId), /Actor\(\{resumeBatch/);
    await user.done; await idle(f.ensemble);
    assert.equal(dependentRuns, 1);
    assert.equal(f.store.activities.get('s', dependent.activityId)?.status, 'completed');
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'techne').length, 1);
  } finally {await f.close();}
});

for (const resume of ['batch', 'task'] as const) test(`a later Director root can resume paused work by ${resume} after its prerequisite was cancelled`, {timeout: 8000}, async () => {
  const started = barrier();
  const executions: {activityId: string; prompt: string}[] = [];
  let firstRoot = '', blocker = '', polish = '', batch = '', discarded = '', optional = '';
  const tool = (name: string, input: unknown) => ({id: name, name, arguments: JSON.stringify(input)});
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'Dispatch the pipeline') {
      firstRoot = context.activityId;
      assert.equal((await services.execute(tool('Actor', {tasks: [
        {id: 'review', ownerId: 'kalon', title: 'Visual review', prompt: 'Review the art'},
        {ownerId: 'techne', title: 'Polish', prompt: 'Polish the animation', after: ['review']},
        {ownerId: 'techne', title: 'Discarded', prompt: 'Do not run this queued task', after: ['review']},
        {ownerId: 'aletheia', title: 'Optional', prompt: 'Optional audit', after: ['review']},
      ]}), context)).isError, false);
      const tasks = f.store.getSnapshot().activities;
      blocker = tasks.find(task => task.taskTitle === 'Visual review')!.activityId;
      const paused = tasks.find(task => task.taskTitle === 'Polish')!;
      polish = paused.activityId; batch = paused.batchId!;
      discarded = tasks.find(task => task.taskTitle === 'Discarded')!.activityId;
      optional = tasks.find(task => task.taskTitle === 'Optional')!.activityId;
      const cancelled = await services.execute(tool('CancelActor', {actor: 'techne', scope: 'activity', activity_id: discarded, reason: 'Remove the extra pass.'}), context);
      assert.equal(cancelled.isError, false, cancelled.text);
      assert.equal(f.store.activities.get('s', polish)?.status, 'queued');
    } else if (prompt.startsWith('Review the art')) {
      started.resolve();
      await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), {once: true}));
    } else if (prompt === 'Resume after cancellation') {
      assert.notEqual(context.rootActivityId, firstRoot);
      const cancelled = await services.execute(tool('CancelActor', {actor: 'aletheia', scope: 'activity', reason: 'The optional audit is no longer needed.'}), context);
      assert.equal(cancelled.isError, false, cancelled.text);
      const args = resume === 'batch' ? {resumeBatch: batch} : {tasks: [{ownerId: 'techne', resumeTask: polish, prompt: 'Use the existing review notes.'}]};
      const result = await services.execute(tool('Actor', args), context);
      assert.equal(result.isError, false, result.text);
    } else if (context.ownerId !== 'logox') executions.push({activityId: context.activityId, prompt});
    context.say('Done.');
  });
  try {
    await f.ensemble.dispatch('logox', 'Dispatch the pipeline', 'direct').done;
    await started.promise;
    assert.equal(f.ensemble.cancelActor('kalon', 'activity').success, true);
    await idle(f.ensemble);
    assert.equal(f.store.activities.get('s', polish)?.status, 'paused');
    const failure = f.services.deliveries.snapshot().find(item => item.sourceActivityId === blocker && item.kind === 'failure')?.text ?? '';
    assert.ok(failure.includes(`techne · Polish (${polish})`));
    assert.ok(failure.includes(`Actor({"resumeBatch":"${batch}"})`));
    assert.ok(failure.includes(`"resumeTask":"${polish}"`));
    assert.ok(failure.includes(`CancelActor({"actor":"techne","scope":"activity","activity_id":"${polish}"`));
    await f.ensemble.dispatch('logox', 'Resume after cancellation', 'direct').done;
    await idle(f.ensemble);
    assert.deepEqual(executions.map(run => run.activityId), [polish]);
    assert.match(executions[0]!.prompt, /prerequisite ended without completing/);
    if (resume === 'task') assert.match(executions[0]!.prompt, /Use the existing review notes/);
    const saved = await f.journal.activeTasks('s');
    assert.equal(saved.find(task => task.activityId === polish)?.status, 'completed');
    for (const id of [discarded, optional]) assert.equal(saved.find(task => task.activityId === id)?.status, 'cancelled');
  } finally {await f.close();}
});

test('stream resets preserve the original Actor continuation target and shared Director budget', {timeout: 5000}, async () => {
  let original = '', actorRuns = 0, directorRuns = 0;
  const targets: Array<string | undefined> = [], reports: string[] = [];
  const disconnected = () => new ProviderError('模型流连接中断：连接被重置（ECONNRESET）', true, 'temporary',
    {phase: 'stream', status: 200, code: 'ECONNRESET'});
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'kalon') {
      if (++actorRuns === 1) {
        original = context.activityId;
        await context.record({role: 'assistant', text: '', toolCalls: [{id: 'read-before-reset', name: 'read', arguments: '{}'}]});
        await context.record({role: 'tool', callId: 'read-before-reset', name: 'read', text: '已完成读取', isError: false});
        throw disconnected();
      }
      assert.match(prompt, /Original goal: 打磨原文件/);
      assert.ok(context.history.some(entry => entry.message?.role === 'tool' && entry.message.callId === 'read-before-reset'));
      context.say('使用已有读取结果完成打磨'); return;
    }
    if (prompt.includes('Actor results are available')) {context.say('打磨已完成'); return;}
    targets.push(context.recovery?.actorTask?.activityId); reports.push(prompt);
    if (++directorRuns === 1) throw disconnected();
    assert.equal(context.recovery?.attempt, 1, 'A Director wake that meets an outage does not spend recovery budget');
    const result = await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
      {ownerId: 'kalon', resumeTask: original, prompt: '继续剩余打磨'},
    ]})}, context);
    assert.equal(result.isError, false);
    context.say('已安排原角色继续');
  });
  try {
    await f.ensemble.dispatch('kalon', '打磨原文件', 'logox', {inputKind: 'director'}).done; await waitFor(() => directorRuns, runs => runs >= 2, {label: 'Director retry after backoff'}); await idle(f.ensemble);
    assert.deepEqual(targets, [original, original], 'Actor and Director interruptions must retain the original continuation target');
    assert.ok(reports.every(prompt => /- resume: Actor\(/.test(prompt) && /ECONNRESET/.test(prompt)));
    assert.equal(actorRuns, 2); assert.equal(directorRuns, 2);
    assert.equal((await f.journal.load('s', 'kalon')).filter(entry => entry.message?.role === 'tool').length, 1);
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'kalon').at(-1)?.status, 'completed');
  } finally {await f.close();}
});

test('timeouts preserve Actor continuation targets across Director failures', {timeout: 5000}, async () => {
  let directorRuns = 0, actorRuns = 0, original = '';
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'techne') {
      if (++actorRuns === 1) {
        original = context.activityId;
        await context.record({role: 'assistant', text: '', toolCalls: [{id: 'written', name: 'write', arguments: '{"file_path":"result"}'}]});
        await context.record({role: 'tool', callId: 'written', name: 'write', text: '文件已写入', isError: false});
        throw providerTimeout();
      }
      assert.match(prompt, /Original goal: 写文件并报告/);
      assert.ok(context.history.some(entry => entry.message?.role === 'tool' && entry.message.callId === 'written'));
      context.say('根据已有写入结果完成报告'); return;
    }
    if (context.recovery && prompt.includes('- resume: Actor(')) {
      assert.equal(context.recovery.actorTask?.activityId, original);
      assert.match(prompt, /- resume: Actor\(/);
      if (++directorRuns === 1) throw providerTimeout();
      assert.equal(context.recovery.attempt, 1, 'A Director wake that meets an outage does not spend recovery budget');
      const resumeCall = {id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
        {ownerId: 'techne', resumeTask: original, prompt: '完成报告'},
      ]})};
      const result = await services.execute(resumeCall, context);
      assert.equal(result.isError, false);
      assert.equal((await services.execute(resumeCall, context)).isError, true, 'A failed activity cannot be queued for continuation twice');
    }
    context.say('导演完成');
  });
  try {
    await f.ensemble.dispatch('techne', '写文件并报告', 'logox', {inputKind: 'director'}).done; await waitFor(() => directorRuns, runs => runs >= 2, {label: 'Director retry after backoff'}); await idle(f.ensemble);
    assert.equal(actorRuns, 2); assert.equal(directorRuns, 2);
    assert.equal((await f.journal.load('s', 'techne')).filter(entry => entry.message?.role === 'tool').length, 1);
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'techne').at(-1)?.status, 'completed');
  } finally {await f.close();}
});

test('new human work can consume deferred results and resume the original Actor root', {timeout: 5000}, async () => {
  let original = '', actorRuns = 0, childRoot = '';
  const results: Array<{text: string; isError: boolean}> = [];
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'kalon') {
      if (++actorRuns === 1) {original = context.activityId; throw providerTimeout();}
      childRoot = context.rootActivityId ?? ''; context.say('继续完成原任务'); return;
    }
    if (prompt === '继续') results.push(await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
      {ownerId: 'kalon', resumeTask: original, prompt: '完成剩余部分'},
    ]})}, context));
    context.say('处理完成');
  });
  try {
    f.services.stopDirector('stopped');
    await f.ensemble.dispatch('kalon', '原目标', 'logox', {inputKind: 'director'}).done; await idle(f.ensemble);
    const next = f.ensemble.dispatch('logox', '继续', 'direct');
    assert.ok(f.services.deliveries.pending('logox').some(item => item.text.includes('原目标')));
    f.services.resumeDirector(next.activityId);
    await next.done; await idle(f.ensemble);
    assert.equal(results[0]?.isError, false, results[0]?.text);
    assert.equal(actorRuns, 2); assert.equal(childRoot, original, 'Continuation retains the original root goal');
  } finally {await f.close();}
});

test('continuation can reference its finished batch without resuming unrelated batches', {timeout: 5000}, async () => {
  let original = '', actorRuns = 0, batchId = '';
  const results: Array<{text: string; isError: boolean}> = [];
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'kalon') {
      if (++actorRuns === 1) {original = context.activityId; batchId = context.batchId ?? ''; throw providerTimeout();}
      context.say('已完成'); return;
    }
    if (prompt === '开始') await services.execute(call([{ownerId: 'kalon', prompt: '原任务'}]), context);
    else if (context.recovery?.actorTask) {
      const task = {ownerId: 'kalon', resumeTask: original, prompt: '续做'};
      results.push(await services.execute({id: 'bad', name: 'dispatch_role', arguments: JSON.stringify({tasks: [task], resumeBatch: '其它批次'})}, context));
      results.push(await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [task], resumeBatch: batchId})}, context));
    }
    context.say('处理完成');
  });
  try {
    await f.ensemble.dispatch('logox', '开始', 'direct').done; await idle(f.ensemble);
    assert.equal(results[0]?.isError, true);
    assert.equal(results[1]?.isError, false, results[1]?.text);
    assert.equal(actorRuns, 2);
  } finally {await f.close();}
});

test('a failed continuation releases its source for another dispatch', {timeout: 5000}, async () => {
  let original = '', runs = 0;
  const results: boolean[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'kalon') {
      if (++runs === 1) original = context.activityId;
      if (runs < 3) throw providerTimeout();
    } else if (prompt === 'Start') {
      await services.execute(call([{ownerId: 'kalon', prompt: 'Original work'}]), context);
    } else if (context.recovery?.actorTask) {
      const result = await services.execute({id: 'resume', name: 'Actor', arguments: JSON.stringify({tasks: [
        {ownerId: 'kalon', resumeTask: original, prompt: 'Continue the original work'},
      ]})}, context);
      results.push(result.isError);
    }
    context.say('Finished');
  });
  try {
    await f.ensemble.dispatch('logox', 'Start', 'direct').done;
    await idle(f.ensemble);
    assert.deepEqual(results, [false, false]);
    const tasks = (await f.journal.tasks('s')).filter(task => task.ownerId === 'kalon');
    assert.deepEqual(tasks.map(task => task.status), ['failed', 'failed', 'completed']);
    assert.equal(tasks[2]?.resumeTaskId, original);
  } finally {await f.close();}
});

for (const stop of ['user', 'director_cancel'] as const) test(`a continuation stopped by ${stop} requires explicit confirmation for either activity ID`, {timeout: 8000}, async () => {
  const started = barrier();
  let original = '', originalBatch = '', continuation = '', runs = 0;
  const results = new Map<string, Awaited<ReturnType<ActorServices['execute']>>>();
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'kalon') {
      if (++runs === 1) {
        original = context.activityId;
        originalBatch = context.batchId!;
        throw providerTimeout();
      }
      if (runs === 2) {
        continuation = context.activityId;
        started.resolve();
        await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), {once: true}));
        context.signal.throwIfAborted();
      }
    } else {
      const resume = (source: string) => ({ownerId: 'kalon', resumeTask: source, prompt: 'Continue the original work'});
      const dispatch = async (key: string, args: object) => {
        results.set(key, await services.execute({id: key, name: 'Actor', arguments: JSON.stringify(args)}, context));
      };
      if (prompt === 'Start') await services.execute(call([{ownerId: 'kalon', prompt: 'Original work'}]), context);
      else if (prompt === 'Automatic retry') {
        await dispatch('automatic-original', {tasks: [resume(original)]});
        await dispatch('automatic-continuation', {tasks: [resume(continuation)]});
      } else if (prompt === 'Do not resume. What time is it?') {
        await dispatch('unrelated', {tasks: [resume(original)]});
      } else if (prompt === 'Please resume the stopped work') {
        await dispatch('ended-batch', {tasks: [], resumeBatch: originalBatch});
        await dispatch('human', {tasks: [resume(continuation)]});
      } else if (prompt === 'Check the work again') {
        await dispatch('completed', {tasks: [resume(original)]});
      } else if (context.recovery?.actorTask) {
        await dispatch('first', {tasks: [resume(original)]});
        await dispatch('queued', {tasks: [resume(original)]});
      }
    }
    context.say('Finished');
  });
  try {
    await f.ensemble.dispatch('logox', 'Start', 'direct').done;
    await started.promise;
    assert.equal(results.get('first')?.isError, false);
    assert.match(results.get('queued')?.text ?? '', /has a queued continuation .*ReadActor/);
    if (stop === 'user') f.services.stopActor(continuation);
    f.ensemble.cancel(continuation, stop);
    await idle(f.ensemble);
    const stopped = (await f.journal.tasks('s')).find(task => task.activityId === continuation);
    assert.equal(stopped?.stopReason, stop === 'user' ? 'cancelled_by_user' : 'cancelled_by_director');
    assert.ok(stopped?.stoppedAt);
    await f.ensemble.dispatch('logox', 'Automatic retry', 'techne', {inputKind: 'actor'}).done;
    for (const key of ['automatic-original', 'automatic-continuation']) {
      assert.equal(results.get(key)?.isError, true);
      assert.match(results.get(key)?.text ?? '', /stopped by the (?:user|Director).*later human request.*resumeTask/);
    }
    // The gate compares journal timestamps, which have millisecond resolution.
    await waitFor(Date.now, now => now > stopped.stoppedAt!);
    assert.equal(f.store.interactions.list().length, 0, 'automatic attempts cannot prompt');
    const propose = async (prompt: string, key: string, optionId: string) => {
      const human = f.ensemble.dispatch('logox', prompt, 'direct');
      f.services.resumeDirector(human.activityId);
      const dialog = await waitFor(() => f.store.interactions.list().find(i => i.activityId === human.activityId && i.status === 'pending'),
        value => !!value || results.has(key), {label: 'resume decision'});
      assert.ok(dialog?.kind === 'question', 'the model cannot authorize the resume by itself');
      const question = dialog.questions[0]!;
      assert.match(question.question, /kalon/i);
      assert.ok(question.question.includes('Original work'));
      assert.ok(question.detail?.includes(continuation), 'even an older ID identifies the actual stop');
      assert.equal(question.options?.[0]?.id, 'keep');
      assert.equal(runs, 2, 'nothing starts before the decision');
      const reply = answerEnvelope(dialog, {kind: 'question', answers: {[question.id]: {type: 'option', optionId}}});
      assert.ok(f.store.interactions.respond(reply).ok);
      assert.equal(f.store.interactions.respond(reply).ok, false, 'answers are single-use');
      await human.done;
    };
    await propose('Do not resume. What time is it?', 'unrelated', 'keep');
    assert.equal(results.get('unrelated')?.disposition, 'denied');
    assert.equal(runs, 2);
    await propose('Please resume the stopped work', 'human', 'resume');
    await idle(f.ensemble);
    assert.equal(results.get('human')?.isError, false, results.get('human')?.text);
    assert.match(results.get('ended-batch')?.text ?? '', /ended.*kalon.*failed/s);
    assert.ok(results.get('ended-batch')?.text.includes(original));
    await f.ensemble.dispatch('logox', 'Check the work again', 'direct').done;
    assert.match(results.get('completed')?.text ?? '', /has a completed continuation .*ReadActor/);
    assert.equal(runs, 3);
  } finally {await f.close();}
});

test('resume decisions stay with one stopped assignment and a later refusal or Steer prevents the whole dispatch', {timeout: 10000}, async () => {
  const results: string[] = [], ran: string[] = [];
  const f = await fixture(async (_prompt, context, services) => {
    if (context.ownerId !== 'logox') {ran.push(context.ownerId); return;}
    const tasks = ['kalon', 'techne'].map(ownerId => ({ownerId, resumeTask: `stopped-${ownerId}`, prompt: 'Review the change'}));
    const result = await services.execute({id: context.activityId, name: 'Actor', arguments: JSON.stringify({tasks})}, context);
    results.push(result.disposition ?? 'dispatched');
    context.say('Finished');
  });
  try {
    for (const ownerId of ['kalon', 'techne']) await f.journal.checkpoint('s', {activityId: `stopped-${ownerId}`, ownerId,
      source: 'logox', inputKind: 'director', rootActivityId: 'old', status: 'cancelled', stoppedAt: 1, time: 2,
      stopReason: 'cancelled_by_user', prompt: 'Same title'});
    for (const action of ['cancel', 'text', 'steer']) {
      const human = f.ensemble.dispatch('logox', 'Review both', 'direct');
      const pending = async (owner: string) => {
        const card = await waitFor(() => f.store.interactions.list().find(i => i.activityId === human.activityId && i.status === 'pending'), Boolean);
        assert.ok(card?.kind === 'question' && card.questions[0]?.detail?.includes(`stopped-${owner}`));
        return card;
      };
      const first = await pending('kalon');
      assert.ok(f.store.interactions.respond(answerEnvelope(first, {kind: 'question', answers: {resume: {type: 'option', optionId: 'resume'}}})).ok);
      const second = await pending('techne');
      if (action === 'cancel') f.store.interactions.cancel(second.requestId);
      else if (action === 'text') assert.ok(f.store.interactions.respond(answerEnvelope(second, {kind: 'question', answers: {resume: {type: 'text', text: 'Resume'}}})).ok);
      else assert.ok(await f.ensemble.injectTaskMessage('logox', 'Change of direction', 'direct', undefined, 'queue', {inputKind: 'human', activityId: human.activityId}));
      await human.done;
      assert.equal(f.store.interactions.list().some(i => i.status === 'pending'), false);
    }
    assert.deepEqual(results, ['denied', 'denied', 'skipped']);
    assert.deepEqual(ran, []);
    assert.equal((await f.journal.tasks('s')).filter(task => task.ownerId !== 'logox').length, 2);
  } finally {await f.close();}
});

test('continuation rejects unrelated roots and mismatched Actors', {timeout: 5000}, async () => {
  let original = '';
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'techne') {original = context.activityId; throw providerTimeout();}
    if (prompt === '新目标') {
      const result = await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
        {ownerId: 'techne', resumeTask: original, prompt: '不应执行'},
      ]})}, context);
      assert.equal(result.isError, true);
    } else {
      const result = await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
        {ownerId: 'kalon', resumeTask: original, prompt: '不应换角色'},
      ]})}, context);
      assert.equal(result.isError, true);
    }
    context.say('结束');
  });
  try {
    await f.ensemble.dispatch('techne', '原目标', 'direct').done; await idle(f.ensemble);
    await f.ensemble.dispatch('logox', '新目标', 'direct').done; await idle(f.ensemble);
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId !== 'logox').length, 1);
  } finally {await f.close();}
});

test('successful continuation and distinct failures clear stale timeout targets', {timeout: 5000}, async () => {
  for (const nextFault of [undefined, new Error('另一种工具故障'),
    new ProviderError('模型服务暂时不可用', true, 'temporary', {status: 503})]) {
    let actorRuns = 0, directorRuns = 0, firstTarget = '';
    const f = await fixture(async (_prompt, context, services) => {
      if (context.ownerId === 'techne') {
        if (++actorRuns === 1) throw providerTimeout();
        if (nextFault) throw nextFault;
        context.say('已完成'); return;
      }
      if (++directorRuns === 1) {
        const target = context.recovery?.actorTask; assert.ok(target); firstTarget = target.activityId;
        const result = await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
          {ownerId: target.ownerId, resumeTask: target.activityId, prompt: '完成剩余部分'},
        ]})}, context);
        assert.equal(result.isError, false);
      } else if (nextFault instanceof ProviderError) assert.ok(context.recovery?.actorTask && context.recovery.actorTask.activityId !== firstTarget, 'A later outage points at its own activity, not the stale timeout target');
      else assert.equal(context.recovery?.actorTask, undefined, 'Do not reuse the stale timeout target');
      context.say('核对并收束');
    });
    try {
      await f.ensemble.dispatch('techne', '原目标', 'logox', {inputKind: 'director'}).done; await idle(f.ensemble);
      assert.equal(actorRuns, 2); assert.equal(directorRuns, 2, JSON.stringify({fault: nextFault?.message,
        activities: f.store.activities.list().map(item => ({owner: item.ownerId, status: item.status, detail: item.detail})),
        deliveries: f.services.deliveries.snapshot().map(item => ({kind: item.kind, status: item.status, deferred: item.deferredUntilHuman, recipient: item.recipientActivityId}))}));
    } finally {await f.close();}
  }
});

test('application quota failures stop after one request and preserve provider diagnostics', {timeout: 5000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-quota-application-'));
  let requests = 0;
  const provider = createProvider({kind: 'openai_compat', baseUrl: 'https://example.invalid', model: 'fixture', key: '',
    temperature: 0.2, maxTokens: 100, timeoutMs: 1000}, async () => {
    requests++;
    return Response.json({error: {type: 'unknown_error', code: 'invalid_request_error', message: 'Insufficient Balance'}}, {status: 402});
  });
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: 3}}, {}, cwd, cwd);
  const app = await createApplication({cwd, config, provider, sessionId: 'quota', resourceOptions: {home: cwd, boundary: cwd},
    env: {}, authPath: join(cwd, 'auth.json')});
  try {
    await app.submit('@techne 继续剩余报告'); await idle(app.ensemble);
    const tasks = app.store.getSnapshot().activities;
    assert.equal(requests, 1); assert.equal(tasks.length, 1); assert.equal(tasks[0]?.ownerId, 'techne');
    assert.equal(tasks[0]?.status, 'failed'); assert.match(tasks[0]?.detail ?? '', /Insufficient Balance.*Top up/);
    assert.ok(!tasks[0]?.detail.includes('格式无效'));
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('handoff reports the actual model termination cause separately from recoverable tool failures', {timeout: 5000}, async () => {
  const f = await fixture(async (prompt, context) => {
    if (context.ownerId === 'techne') {
      await context.record({role: 'tool', callId: 'wc', name: 'shell', text: 'wc 命令不存在', isError: true});
      await context.record({role: 'tool', callId: 'read', name: 'read', text: '之后读取成功', isError: false});
      throw new ProviderError('模型流连接中断', true);
    }
    assert.match(prompt, /Runtime termination cause: 模型流连接中断/);
    assert.match(prompt, /Earlier tool failures are separate observations/);
    context.say('按模型连接故障处理');
  });
  try {
    await f.ensemble.dispatch('techne', '原任务', 'logox', {inputKind: 'director'}).done; await idle(f.ensemble);
    assert.equal(f.store.getSnapshot().activities.at(-1)?.status, 'completed');
    assert.equal(f.store.getSnapshot().activities.length, 2);
  } finally {await f.close();}
});

test('application timeout continuation preserves real writes and interrupted output without changing tool availability', {timeout: 10000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-timeout-application-'));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072},
    kernel: {max_retries: 0}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const complete = (text: string): ModelTurn => ({message: {role: 'assistant', text}, stop: 'complete'});
  let writes = 0, resumes = 0, repeatFailure = false, limited = false;
  const app = await createApplication({cwd, config, outageDelaysMs: [5], sessionId: 's', resourceOptions: {home: cwd, boundary: cwd},
    env: {}, authPath: join(cwd, 'auth.json'), provider: {async respond(request, delta) {
      seen.push(request);
      const messages = request.messages.filter(message => !message.text.startsWith('[Direct conversation]'));
      const input = messages.findLast(message => message.role === 'user')?.text ?? '';
      const last = messages.at(-1);
      if (/This task has been remedied twice/.test(request.messages.findLast(message => message.role === 'context' && message.kind === 'task-state' && message.data?.slot === 'restriction')?.text ?? '')) {
        assert.ok(request.tools.length > 1, 'the restricted turn keeps the full tool list; the note alone asks for no tools');
        assert.ok(!request.system.includes('当前可用工具：无'));
        limited = true; return complete('本任务补救已达上限');
      }
      if (last?.role === 'tool' && last.name === 'dispatch_role') return complete('等待原角色');
      if (input.includes('- resume: Actor(')) {
        const match = /Actor\((\{[^\n]+\})\)/.exec(input); assert.ok(match);
        return {message: {role: 'assistant', text: '', toolCalls: [{id: 'resume', name: 'dispatch_role', arguments: match[1]!}]}, stop: 'tools'};
      }
      if (input.includes('[Resuming interrupted Actor task]')) {
        resumes++;
        if (repeatFailure) {delta({kind: 'reasoning', text: '续做仍停滞'}); throw providerTimeout();}
        assert.match(JSON.stringify(request.messages), /result\.txt/);
        assert.match(JSON.stringify(request.messages), /中断的报告/);
        assert.equal(await readFile(join(cwd, 'result.txt'), 'utf8'), 'done');
        return complete('【轮次摘要】\n标题：写入与报告完成\n报告：沿用已写文件，完成剩余报告。');
      }
      if (input.includes('仅子角色：写文件后报告')) {
        if (last?.role === 'tool') {delta({kind: 'text', text: '中断的报告'}); throw providerTimeout();}
        writes++;
        return {message: {role: 'assistant', text: '', toolCalls: [{id: 'write-once', name: 'write',
          arguments: JSON.stringify({file_path: 'result.txt', content: 'done'})}]}, stop: 'tools'};
      }
      if (input.includes('仅子角色：重复超时')) {delta({kind: 'reasoning', text: '故障前思考'}); throw providerTimeout();}
      return complete('Logox 已接收结果');
    }}});
  try {
    await app.ensemble.dispatch('techne', '仅子角色：写文件后报告', 'logox', {inputKind: 'director', authorization: ['写文件后报告']}).done; await waitFor(() => resumes, count => count >= 1); await waitFor(() => app.store.getSnapshot().activities.filter(task => task.ownerId === 'techne').at(-1)?.status, status => status === 'completed'); await idle(app.ensemble);
    assert.equal(writes, 1); assert.equal(resumes, 1);
    assert.equal((await app.journal.load('s', 'techne')).filter(entry => entry.message?.role === 'tool' && entry.message.name === 'write').length, 1);
    assert.equal(app.store.getSnapshot().activities.filter(task => task.ownerId === 'techne').at(-1)?.status, 'completed');
    repeatFailure = true;
    await app.ensemble.dispatch('techne', '仅子角色：重复超时', 'logox', {inputKind: 'director', authorization: ['重复超时']}).done; await waitFor(() => limited, reached => reached); await idle(app.ensemble);
    assert.equal(limited, true, JSON.stringify(app.store.getSnapshot().activities.map(task => ({owner: task.ownerId, status: task.status, detail: task.detail}))));
    assert.equal(resumes, 3, 'One successful continuation plus two recovery attempts for this task');
    const events = await app.journal.systemEvents('s');
    assert.ok(events.every(event => event.kind !== 'environment_change' || !event.text.includes('当前可用工具：无')));
    await app.submit('继续新目标'); await idle(app.ensemble);
    assert.ok(seen.at(-1)!.tools.some(tool => tool.name.toLowerCase() === 'write'), 'New human work retains the normal tools');
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('assigned legacy reports recover across restart and failed recipients while successful work consumes once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-assigned-reports-')), path = join(directory, 'state.json');
  try {
    const first = new ActorRecovery('s', path); await first.recover();
    first.defer('actor-root', '已完成读取，尚待Logox核对'); await first.flush();
    assert.match(first.resume('queued-director'), /已完成读取/); await first.flush();
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(saved.pending.length, 0); assert.equal(saved.assigned[0].activityId, 'queued-director');

    const restarted = new ActorRecovery('s', path);
    await restarted.recover(new Set(['actor-root'])); // The recipient checkpoint may be incomplete; the original Actor report remains valid.
    assert.match(restarted.resume(), /已完成读取/);
    assert.match(restarted.resume('retry-director'), /已完成读取/);
    await restarted.settled('retry-director', 'failed');
    assert.match(restarted.resume(), /已完成读取/);
    assert.match(restarted.resume('cancelled-director'), /已完成读取/);
    await restarted.settled('cancelled-director', 'cancelled');
    assert.match(restarted.resume('completed-director'), /已完成读取/);
    await restarted.settled('completed-director', 'completed');
    const completed = new ActorRecovery('s', path); await completed.recover(new Set(['actor-root']));
    assert.equal(completed.resume('later-input'), '');

    completed.defer('rewound-root', '应被回退清除'); completed.resume('another-director'); await completed.flush();
    const rewound = new ActorRecovery('s', path); await rewound.recover(new Set(['actor-root']));
    assert.equal(rewound.resume(), '');
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('empty recovery creates no files and legacy state defaults assigned reports safely', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-empty-recovery-')), path = join(directory, 'state.json');
  try {
    const recovery = new ActorRecovery('s', path); await recovery.recover();
    assert.equal(recovery.resume('empty'), ''); await recovery.flush();
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    recovery.defer('root', '报告'); await recovery.flush();
    const old = JSON.parse(await readFile(path, 'utf8')); delete old.assigned;
    await writeFile(path, JSON.stringify(old));
    const compatible = new ActorRecovery('s', path); await compatible.recover(new Set(['root']));
    assert.match(compatible.resume('receiver'), /报告/); await compatible.flush();
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('resumeTask with resumeBatch keeps the paused dependents queued and releases them when the resumed task completes', {timeout: 8000}, async () => {
  let batchId = '', failed = '', kalonRuns = 0, kalonPrompt = '';
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === '开始') {
      const result = await services.execute({id: 'd', name: 'dispatch_role', arguments: JSON.stringify({tasks: [
        {id: 'broken', ownerId: 'techne', prompt: '故障任务'}, {ownerId: 'kalon', prompt: '依赖任务', after: ['broken']}]})}, context);
      assert.equal(result.isError, false);
    } else if (prompt.startsWith('故障任务')) throw new Error('暂时工具故障');
    else if (prompt === '用户允许继续') {
      const result = await services.execute({id: 'resume', name: 'dispatch_role', arguments: JSON.stringify({
        tasks: [{ownerId: 'techne', resumeTask: failed, prompt: '继续剩余工作'}], resumeBatch: batchId})}, context);
      assert.equal(result.isError, false, result.text);
    } else if (context.ownerId === 'kalon') {kalonRuns++; kalonPrompt = prompt; context.say('依赖任务完成');}
    else context.say('完成');
  });
  try {
    await f.ensemble.dispatch('logox', '开始', 'direct').done; await idle(f.ensemble);
    const dependent = f.store.getSnapshot().activities.find(task => task.ownerId === 'kalon')!;
    batchId = dependent.batchId!; failed = f.store.getSnapshot().activities.find(task => task.ownerId === 'techne')!.activityId;
    assert.equal(dependent.status, 'paused');
    const user = f.ensemble.dispatch('logox', '用户允许继续', 'direct');
    f.services.resumeDirector(user.activityId);
    await user.done; await idle(f.ensemble);
    const activities = f.store.getSnapshot().activities;
    assert.equal(activities.find(task => task.activityId === dependent.activityId)?.status, 'completed', activities.find(task => task.activityId === dependent.activityId)?.detail);
    assert.equal(kalonRuns, 1);
    const resumed = activities.filter(task => task.ownerId === 'techne').at(-1)!;
    assert.notEqual(resumed.activityId, failed);
    assert.equal(kalonPrompt, '依赖任务', 'the brief stays the brief');
    const report = (await f.journal.load('s', 'kalon')).find(entry => entry.activityId === dependent.activityId && entry.source === 'techne');
    assert.match(report?.text ?? '', /^\[Report from techne[^\]]*\]\n[\s\S]*完成/, 'the dependent receives the resumed task report from Techne');
  } finally {await f.close();}
});

test('a companion that delivered nothing wakes an idle Director under its own recovery key, never an inherited one', {timeout: 5000}, async () => {
  let wake = '';
  const f = await fixture(async (prompt, context) => {
    if (context.ownerId === 'techne') throw new ExecutionRecoveryError('no_delivery', 'stop');
    wake = prompt; context.say('已收到');
  });
  try {
    await f.ensemble.dispatch('techne', '组装', 'logox', {inputKind: 'director', recovery: {key: 'provider:temporary:UND_ERR_SOCKET', attempt: 1}}).done; await idle(f.ensemble);
    const failure = f.services.deliveries.snapshot().find(item => item.kind === 'failure')!;
    assert.equal(failure.deferredUntilHuman, false, 'a companion failure is not held back until a human writes');
    assert.equal(failure.origin?.recovery?.key, 'execution:no_delivery');
    assert.equal(failure.status, 'delivered');
    assert.match(wake, /delivered nothing|Runtime termination cause/);
    assert.equal(f.store.getSnapshot().activities.filter(task => task.ownerId === 'logox').at(-1)?.status, 'completed');
  } finally {await f.close();}
});

test('success reports and Director cancellations carry no recovery state and spend no budget', {timeout: 5000}, async () => {
  const stale = {key: 'provider:temporary:UND_ERR_SOCKET', attempt: 2, exhausted: true as const};
  const hold = barrier();
  const f = await fixture(async (_prompt, context) => {
    if (context.ownerId === 'kalon') {await hold.promise; context.signal.throwIfAborted();}
    else context.say('done');
  });
  try {
    await f.ensemble.dispatch('techne', '收尾', 'logox', {inputKind: 'director', recovery: stale}).done; await idle(f.ensemble);
    const report = f.services.deliveries.snapshot().find(item => item.kind === 'report')!;
    assert.equal(report.origin?.recovery, undefined, 'a success report resolves the failure instead of repeating it');
    const kalon = f.ensemble.dispatch('kalon', '走查', 'logox', {inputKind: 'director', recovery: stale});
    await waitFor(() => f.ensemble.getActiveTask('kalon'), task => !!task, {label: 'kalon running'});
    assert.equal(f.ensemble.cancelActor('kalon', 'activity', undefined, 'not needed').success, true);
    await kalon.done; hold.resolve(); await idle(f.ensemble);
    const cancelled = f.services.deliveries.snapshot().find(item => item.kind === 'failure' && item.source === 'kalon')!;
    assert.equal(cancelled.origin?.recovery, undefined, 'the Director\'s own cancel never counts as a repeated failure');
    assert.notEqual(cancelled.deferredUntilHuman, true);
  } finally {hold.resolve(); await f.close();}
});

test('a failed companion task reaches the Director with an Options block of the verbs valid now', {timeout: 5000}, async () => {
  const f = await fixture(async (_prompt, context) => {
    if (context.ownerId === 'techne') throw new Error('tool crashed');
    context.say('ok');
  });
  try {
    await f.ensemble.dispatch('techne', 'build it', 'logox', {inputKind: 'director'}).done; await idle(f.ensemble);
    const failure = f.services.deliveries.snapshot().find(item => item.kind === 'failure')!;
    const block = failure.text.slice(failure.text.indexOf('Options:'), failure.text.indexOf('Actor techne'));
    console.log(block);
    assert.match(block, /^Options:\n- resume: Actor\(\{"tasks":\[\{"ownerId":"techne","resumeTask":"[^"]+","prompt":"<what remains>"\}\]\}\)\n- reassign: Actor\(.*"ownerId":"[a-z|]*kalon[a-z|]*".*\)\n- take over: do it yourself/);
    assert.ok(!/"ownerId":"[^"]*techne[^"]*","title"/.test(block), 'the failed owner is not offered as a reassign target');
  } finally {await f.close();}
});

test('new successful results lift an exhausted recovery for the activity that receives them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-recovery-lift-'));
  try {
    const queue = new DeliveryQueue('s', new Journal(join(directory, 'journal')));
    const recovery = {key: 'stop:stalled', attempt: 2, exhausted: true as const};
    const base = {ownerId: 'logox', inputKind: 'actor' as const, rootActivityId: 'root'};
    await queue.enqueue({...base, id: 'failure', source: 'kalon', kind: 'failure', text: 'failed', origin: {recovery}});
    await queue.drain('logox', 'director-1');
    assert.equal(queue.recoveryFor('director-1', 'root', undefined)?.exhausted, true, 'the failure alone stays exhausted');
    await queue.enqueue({...base, id: 'report', source: 'techne', kind: 'report', text: 'done', origin: {recovery}});
    await queue.drain('logox', 'director-1');
    assert.equal(queue.recoveryFor('director-1', 'root', recovery), undefined, 'a newer success report ends the restriction');
    await queue.enqueue({...base, id: 'again', source: 'techne', kind: 'failure', text: 'failed again', origin: {recovery}});
    await queue.drain('logox', 'director-1');
    assert.equal(queue.recoveryFor('director-1', 'root', undefined)?.exhausted, true, 'a later identical failure restricts again');
  } finally {await rm(directory, {recursive: true, force: true});}
});
