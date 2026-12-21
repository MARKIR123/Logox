import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFile, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {ProviderError} from '../src/providers/http.js';
import type {Provider} from '../src/runtime/messages.js';
import {projectInterruptions} from '../src/actors/provider-interruptions.js';
import {derivePlan} from '../src/runtime/plan.js';
import type {TaskCheckpoint} from '../src/store/journal.js';
import type {Delivery} from '../src/runtime/delivery.js';
import {actorCall} from './delegation-fixture.js';
import {createTestApplication} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

for (const mode of ['warm', 'restart', 'early return']) test('returning after quota exhaustion: resume original assignments without replaying effects' + ': ' + mode, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-return-'));
  const owners = ['techne', 'kalon', 'aletheia'];
  const artifact = join(cwd, 'techne.txt');
  const resumed = new Map<string, string>();
  const assignments = owners.map(ownerId => ({ownerId, prompt: 'finish ' + ownerId, title: 'Work ' + ownerId,
    owns: [ownerId + '.txt'], acceptance: ['verify ' + ownerId]}));
  let started = false, back = false, notice = '', early = false, earlyNotice = '';
  const resetAt = Date.now() + 3600_000;
  const respond: Provider['respond'] = async request => {
    const owner = request.fingerprint?.ownerId;
    if (!started) {
      started = true;
      return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [actorCall(assignments)]}};
    }
    if (!back && owner === 'techne' && !request.messages.some(m => m.role === 'tool')) {
      return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [
        {name: 'Write', id: 'progress', arguments: JSON.stringify({file_path: artifact, content: 'partial'})},
      ]}};
    }
    if (early) {
      earlyNotice ||= request.messages.map(m => m.text).join('\n');
      return {stop: 'complete', message: {role: 'assistant', text: 'No work requested.'}};
    }
    if (!back) throw new ProviderError('Account usage limit reached.', false, 'quota', {status: 429, code: 'usage_limit_reached', ...(mode === 'early return' ? {resetAt} : {})});
    if (owner === 'logox' && !notice) {
      notice = request.messages.map(m => m.text).join('\n');
      // Use only the Actor examples the Director actually received, not the store's private task IDs.
      const tasks = new Map<string, string>();
      for (const match of notice.matchAll(/Actor\((\{"tasks":\[.*?\]\})\)/g)) {
        for (const task of JSON.parse(match[1]!).tasks) if (task.resumeTask) tasks.set(task.ownerId, task.resumeTask);
      }
      const continuation = actorCall([...tasks].map(([ownerId, resumeTask]) => ({ownerId, resumeTask, prompt: 'complete remaining work'})));
      return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{...continuation, id: 'continue'}]}};
    }
    if (owner && owner !== 'logox') resumed.set(owner, request.messages.findLast(m => m.role === 'user')?.text ?? '');
    return {stop: 'complete', message: {role: 'assistant', text: 'done'}};
  };
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: 0}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const open = (resume: boolean) => createTestApplication({cwd, config, sessionId: 's', resume, provider: {respond}, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  let app = await open(false);
  try {
    await app.submit('start');
    await waitFor(() => app.ensemble.isBusy(), busy => !busy);
    const failed = app.store.getSnapshot().activities.filter(a => a.ownerId !== 'logox');
    assert.deepEqual(failed.map(a => a.status), owners.map(() => 'failed'));
    assert.equal(new Set(failed.map(a => a.rootActivityId)).size, 1);
    assert.ok(failed[0]?.rootActivityId);
    for (const a of failed) {
      assert.deepEqual(a.ownedFiles, [a.ownerId + '.txt']);
      assert.deepEqual(a.acceptance, ['verify ' + a.ownerId]);
    }
    assert.equal(await readFile(artifact, 'utf8'), 'partial');
    await appendFile(artifact, ' + human edit');
    if (mode === 'early return') {
      early = true;
      await app.submit('Only report the status. Do not continue.');
      await waitFor(() => app.ensemble.isBusy(), busy => !busy);
      assert.match(earlyNotice, /still ahead/);
      assert.doesNotMatch(earlyNotice, /- resume: Actor/);
      assert.equal(app.store.getSnapshot().activities.filter(a => a.resumeTaskId).length, 0);
      early = false;
    }
    t.mock.timers.enable({apis: ['Date'], now: Date.now() + 4 * 3600_000});
    if (mode === 'restart') {
      await app.close();
      app = await open(true);
      assert.equal(app.ensemble.isBusy(), false, 'opening a session does not start work');
    }
    back = true;
    await app.submit('继续');
    await waitFor(() => app.ensemble.isBusy(), busy => !busy);
    const continued = app.store.getSnapshot().activities.filter(a => a.resumeTaskId);
    assert.equal(continued.length, owners.length);
    for (const original of failed) {
      const next = continued.find(a => a.resumeTaskId === original.activityId);
      assert.equal(next?.ownerId, original.ownerId);
      assert.equal(next?.rootActivityId, original.rootActivityId);
      assert.equal(next?.status, 'completed');
      assert.ok(resumed.get(original.ownerId)?.includes('finish ' + original.ownerId));
      assert.deepEqual(next?.ownedFiles, original.ownedFiles);
      assert.deepEqual(next?.acceptance, original.acceptance);
    }
    assert.equal(await readFile(artifact, 'utf8'), 'partial + human edit');
    assert.equal(notice.match(/- resume: Actor\(/g)?.length, 1, 'one suggestion for the original batch');
    assert.doesNotMatch(notice, /- take over:|- reassign:/);
    assert.match(notice, /Historical failure \(quota, 4h 0m ago\)/, 'identify the old failure');
    assert.ok(/current availability unknown/i.test(notice), 'do not assume a continuing outage');
    assert.ok(/resume the original/i.test(notice), 'preserve the division of work');
    if (mode === 'early return') assert.match(notice, /has passed, not proof of recovery/);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('recovery suggestions are a fresh view, not permanent commands or a new grant', () => {
  const task: TaskCheckpoint = {activityId: 'a', ownerId: 'techne', prompt: 'finish', source: 'logox', time: 100,
    status: 'failed', rootActivityId: 'r', planNode: '1', batchId: 'b'};
  const event: Delivery = {id: 'e', sessionId: 's', source: task.ownerId, ownerId: 'logox', sourceActivityId: 'a', rootActivityId: 'r',
    kind: 'failure', inputKind: 'actor', time: 101, text: 'original report', status: 'pending', providerInterruption: {category: 'quota'}};
  const node = {id: '1', title: 'finish', owner: 'techne', links: [{activityId: 'a'}], acceptance: [], after: []};
  const plan = derivePlan({id: 'p', root: 'r', title: 'demo', sessionId: 's', createdAt: 1, updatedAt: 1,
    nodes: [node], status: 'active'}, [{id: 'a', status: 'failed'}]);
  const state = {now: 500, actors: new Set(['techne']), activities: [], saved: new Map([['a', task]]),
    ended: new Set<string>(), origins: new Map(), plan};
  const project = (change: Partial<Parameters<typeof projectInterruptions>[1]>, input = event) =>
    projectInterruptions([input], {...state, ...change}).get('e')!;
  assert.match(project({}), /"resumeTask":"a"/);
  for (const category of ['model_missing', 'authentication'] as const) {
    const text = project({}, {...event, providerInterruption: {category}});
    assert.match(text, /configuration or sign-in/); assert.doesNotMatch(text, /resumeTask/);
  }
  const outputs = [project({actors: new Set()}), project({plan: undefined}), project({saved: new Map()}),
    project({origins: new Map([['queued', {resumeTaskId: 'a'}]])}),
    project({}, {...event, origin: {recovery: {key: 'provider:temporary:request', attempt: 2, exhausted: true}}}),
    ...[{owner: 'kalon'}, {abandoned: true}, {accepted: {by: 'logox', at: 200, evidence: ['checked']}},
      {links: [...node.links, {activityId: 'replacement'}]}].map(change => project({plan: {...plan, nodes: [{...plan.nodes[0]!, ...change}]}})),
    ...(['running', 'completed', 'failed', 'cancelled'] as const).map(status => project({saved: new Map([['a', task],
      ['later', {...task, activityId: 'later', time: 200, status, resumeTaskId: 'a', ...(status === 'cancelled' ? {stopReason: 'cancelled_by_user' as const} : {})}]])})),
  ];
  for (const text of outputs) assert.doesNotMatch(text, /resumeTask|take over:|reassign:/);
});
