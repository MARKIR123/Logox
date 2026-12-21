import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ActorRecovery, budgetKey} from '../src/actors/recovery.js';
import {createPlans} from '../src/app/plans.js';
import {loadConfig} from '../src/config/config.js';
import {applyPlanOps, type Plan, type PlanEnv} from '../src/runtime/plan.js';
import {parsePlan, renderPlan} from '../src/runtime/plan-file.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import type {ModelTurn, Provider} from '../src/runtime/messages.js';
import type {RuntimeStore} from '../src/runtime/store.js';
import {PlanBoard} from '../src/store/plans.js';
import {PLAN_ABANDONED_STOP} from '../src/prompts/runtime/plan.js';
import {actorCall, barrier, delegationFixture} from './delegation-fixture.js';
import {createTestApplication, waitForSnapshot} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

const env = (extra: Partial<PlanEnv> = {}): PlanEnv => ({now: 1000, sessionId: 's', planId: () => 'p1', ...extra});
const planOf = (result: ReturnType<typeof applyPlanOps>): Plan => {assert.ok(result.ok, result.ok ? '' : result.error); return result.plan;};
const planCall = (args: unknown) => ({id: 'plan', name: 'Plan', arguments: JSON.stringify(args)});

// ------------------------------------------------------------------------------------------------------------------------------ the model and the file
test('create stores the acting root, an add on a closed plan reopens it under the new root, a plain add keeps it', () => {
  const created = planOf(applyPlanOps(undefined, [{op: 'create', title: 'Theme', nodes: [{title: 'Design', owner: 'techne'}]}], 'logox', env({root: 'R1'})));
  assert.equal(created.root, 'R1');
  const added = planOf(applyPlanOps(created, [{op: 'add', nodes: [{title: 'Ship', owner: 'kalon'}]}], 'logox', env({root: 'R2'})));
  assert.equal(added.root, 'R1', 'an open plan keeps its root');
  const accepted = planOf(applyPlanOps(added, [{op: 'accept', id: '1', evidence: ['x']}, {op: 'accept', id: '2', evidence: ['y']}, {op: 'close'}], 'logox', env()));
  assert.equal(accepted.status, 'closed');
  const reopened = planOf(applyPlanOps(accepted, [{op: 'add', nodes: [{title: 'More', owner: 'techne'}]}], 'logox', env({root: 'R3'})));
  assert.equal(reopened.status, 'active'); assert.equal(reopened.root, 'R3');
  const nobody = planOf(applyPlanOps(accepted, [{op: 'add', nodes: [{title: 'More', owner: 'techne'}]}], 'user', env({})));
  assert.equal(nobody.root, undefined, 'a reopening with no acting root drops the stale one');
});

test('the root lives in the plan file header, survives a round trip, and an old file without it parses', () => {
  const plan = planOf(applyPlanOps(undefined, [{op: 'create', title: 'Theme', nodes: [{title: 'Design', owner: 'techne'}]}], 'logox', env({root: 'act/1 2'})));
  const text = renderPlan(plan);
  assert.match(text.split('\n')[0]!, / root:act%2F1%202 -->$/);
  assert.equal(parsePlan(text, 'p1.md').plan!.root, 'act/1 2');
  const old = text.replace(/ root:\S+/, '');
  const parsed = parsePlan(old, 'p1.md');
  assert.equal(parsed.plan!.root, undefined); assert.equal(parsed.normalized, false);
});

test('the board persists the root, restores it on load, and a later session start reads it back', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-plan-root-'));
  try {
    const board = new PlanBoard({cwd, sessionId: 's', work: () => []});
    assert.equal(board.openPlanRoot(), undefined);
    const made = await board.apply([{op: 'create', title: 'Theme', nodes: [{title: 'Design', owner: 'techne'}]}], 'logox', {root: 'ROOT-A'});
    assert.ok(made.ok);
    assert.equal(board.openPlanRoot(), 'ROOT-A');
    await board.flush();
    assert.match(await readFile(join(cwd, '.logox', 'plans', 'p1.md'), 'utf8'), /root:ROOT-A/);
    const again = new PlanBoard({cwd, sessionId: 's', work: () => []});
    await again.load();
    assert.equal(again.openPlanRoot(), 'ROOT-A');
    // A person's edit on disk (a new title) keeps the runtime's root through the merge.
    const path = join(cwd, '.logox', 'plans', 'p1.md');
    await writeFile(path, (await readFile(path, 'utf8')).replace('Theme', 'Theme v2'), 'utf8');
    again.refresh();
    assert.equal(again.openPlanRoot(), 'ROOT-A');
    await board.apply([{op: 'abandon'}], 'logox');
    assert.equal(board.openPlanRoot(), undefined, 'an abandoned plan is not open');
  } finally {await rm(cwd, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});}
});

// ------------------------------------------------------------------------------------------------------------------------------ Director dispatch
test('a Director dispatch creates the plan under its own root and every later Director dispatch uses the plan root, whatever root the Director runs under', async () => {
  const holder: {store?: RuntimeStore} = {};
  const cwd = await mkdtemp(join(tmpdir(), 'logox-plan-root-'));
  const plans = new PlanBoard({cwd, sessionId: 's', work: () => holder.store ? projectDelegations({snapshot: holder.store.getSnapshot(), sessionId: 's'}) : [],
    workRevision: () => holder.store?.getSnapshot().revision ?? 0, knownOwners: () => ['logox', 'techne', 'kalon']});
  const f = await delegationFixture(async (prompt, context, services) => {
    if (prompt.startsWith('dispatch')) {
      const result = await services.execute(actorCall([{ownerId: 'techne', title: 'Work ' + prompt, prompt: 'do ' + prompt}], {briefCheck: 'skip'}), context);
      assert.equal(result.isError, false, result.text);
    }
  }, {plans});
  holder.store = f.store;
  try {
    const first = f.ensemble.dispatch('logox', 'dispatch one', 'direct');
    await first.done; await f.idle();
    const director1 = f.store.getSnapshot().activities.find(item => item.ownerId === 'logox')!;
    assert.equal(plans.openPlanRoot(), director1.rootActivityId, 'the auto-created plan takes the dispatching context\'s root');
    // A Director running under another root (a later task of its own) still dispatches on the plan's root.
    await f.ensemble.dispatch('logox', 'dispatch two', 'direct', {rootActivityId: 'some-other-root'}).done; await f.idle();
    const companions = f.store.getSnapshot().activities.filter(item => item.ownerId === 'techne');
    assert.equal(companions.length, 2);
    for (const item of companions) assert.equal(item.rootActivityId, plans.openPlanRoot());
  } finally {await f.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});}
});

// ------------------------------------------------------------------------------------------------------------------------------ recovery budgets
test('recovery budgets count per plan node, a human lift clears every node of the root, and old plain keys stay readable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-plan-root-'));
  try {
    const path = join(directory, 'coordination.json');
    const recovery = new ActorRecovery('s', path);
    const error = new Error('same fault');
    assert.equal(budgetKey('R'), 'R'); assert.equal(budgetKey('R', '1.2'), 'R#1.2');
    assert.equal((await recovery.next(budgetKey('R', '1'), error)).attempt, 1);
    assert.equal((await recovery.next(budgetKey('R', '1'), error)).attempt, 2);
    assert.equal((await recovery.next(budgetKey('R', '2'), error)).attempt, 1, 'another node of the same root has its own count');
    assert.equal((await recovery.next(budgetKey('R', '1'), error)).exhausted, true);
    assert.equal((await recovery.next('Rx', error)).attempt, 1, 'a root that merely starts with the same text is another root');
    // Execution budgets: node 1 spends its retries, node 2 still has them.
    assert.equal(await recovery.execution(budgetKey('R', '1'), 'no_delivery', 'techne'), 'retry');
    assert.equal(await recovery.execution(budgetKey('R', '1'), 'no_delivery', 'techne'), 'handoff');
    assert.equal(await recovery.execution(budgetKey('R', '2'), 'no_delivery', 'techne'), 'retry');
    assert.equal(recovery.hasExecution('R'), true);
    await recovery.flush();
    const restored = new ActorRecovery('s', path); await restored.recover();
    assert.equal((await restored.next(budgetKey('R', '2'), error)).attempt, 2, 'node keys persist');
    await restored.lift(['R']);
    assert.equal((await restored.next(budgetKey('R', '1'), error)).attempt, 1, 'lift clears the node-keyed counts');
    assert.equal((await restored.next(budgetKey('R', '2'), error)).attempt, 1);
    assert.equal((await restored.next('Rx', error)).attempt, 2, 'other roots keep theirs');
    await restored.grantExecution('R');
    assert.equal(await restored.execution(budgetKey('R', '1'), 'no_delivery', 'techne'), 'retry', 'a human grant frees the node budgets');
    // A saved state from before: plain root keys are read as they are.
    await writeFile(join(directory, 'old.json'), JSON.stringify({version: 1, sessionId: 's', stopped: false, roots: {OLD: {fault: 1}}, execution: {}, pending: [], assigned: []}));
    const old = new ActorRecovery('s', join(directory, 'old.json')); await old.recover();
    assert.equal((await old.next('OLD', new Error('fault'), {key: 'x', attempt: 0})).attempt >= 1, true);
    await old.lift(['OLD']);
  } finally {await rm(directory, {recursive: true, force: true});}
});

// ------------------------------------------------------------------------------------------------------------------------------ abandon
test('abandoning the whole plan cancels linked work, including a paused dependency, not direct work on the same root', async () => {
  const holder: {store?: RuntimeStore; cancel?: (id: string, reason: string) => void} = {};
  const cwd = await mkdtemp(join(tmpdir(), 'logox-plan-root-'));
  const cancelled: {id: string; reason: string}[] = [];
  const store = {getSnapshot: () => holder.store!.getSnapshot()} as unknown as RuntimeStore;
  const plans = createPlans({session: 's', cwd, store, journal: {} as never, actors: {list: () => ['logox', 'techne', 'kalon', 'aletheia'].map(id => ({id})), find: () => undefined} as never, notice: () => {},
    cancel: (id, reason) => {cancelled.push({id, reason}); holder.cancel?.(id, reason);}});
  const gate = barrier();
  const f = await delegationFixture(async (prompt, context, services) => {
    if (prompt === 'dispatch') {
      const result = await services.execute(actorCall([{id: 'first', ownerId: 'techne', title: 'Plan work', prompt: 'plan work'},
        {ownerId: 'kalon', title: 'Plan work 2', prompt: 'plan work two'},
        {ownerId: 'aletheia', title: 'Plan work 3', prompt: 'plan work three', after: ['first']}], {briefCheck: 'skip'}), context);
      assert.equal(result.isError, false, result.text);
    } else if (prompt.startsWith('plan work')) await new Promise<void>(resolve => {context.signal.addEventListener('abort', () => resolve(), {once: true}); void gate.promise.then(resolve);});
    else if (prompt === 'other') await gate.promise;
  }, {plans}, 'actor');
  holder.store = f.store; holder.cancel = (id, reason) => {f.ensemble.cancel(id, 'director_cancel', reason);};
  try {
    await f.ensemble.dispatch('logox', 'dispatch', 'direct').done;
    await waitFor(() => f.store.getSnapshot().activities.filter(item => item.status === 'running' && item.ownerId !== 'logox').length, count => count === 2, {label: 'two companions running'});
    const root = plans.openPlanRoot()!;
    const pending = f.store.getSnapshot().activities.find(item => item.ownerId === 'aletheia')!;
    f.ensemble.pauseBatch(pending.batchId!);
    assert.equal(f.store.activities.get('s', pending.activityId)?.status, 'paused');
    // Same root, owner and title as the paused assignment, but the human did not dispatch it through the plan.
    const aletheia = f.ensemble.dispatch('aletheia', 'other', 'direct', {rootActivityId: root, taskTitle: pending.taskTitle!});
    await waitFor(() => f.store.activities.get('s', aletheia.activityId)?.status, status => status === 'running', {label: 'direct work running'});
    // A numeric node id can occur in another plan. It cannot substitute for the exact assignment link.
    const unrelated = f.ensemble.dispatch('techne', 'other', 'logox', {rootActivityId: root, inputKind: 'director', planNode: '1'});
    const links = plans.active()!.nodes.flatMap(node => node.links.map(link => link.activityId));
    assert.equal(links.length, 3);
    assert.equal(f.store.activities.get('s', unrelated.activityId)?.status, 'queued');
    const result = await plans.apply([{op: 'abandon'}], 'logox');
    assert.ok(result.ok);
    assert.deepEqual(cancelled.map(item => item.id).sort(), links.sort());
    await waitFor(() => links.every(id => f.store.activities.get('s', id!)?.status === 'cancelled'), Boolean, {label: 'linked assignments cancelled'});
    assert.ok(cancelled.every(item => item.reason === PLAN_ABANDONED_STOP));
    assert.equal(f.store.activities.get('s', aletheia.activityId)?.status, 'running');
    gate.resolve(); await Promise.all([aletheia.done, unrelated.done]);
    assert.equal(f.store.activities.get('s', unrelated.activityId)?.status, 'completed');
  } finally {gate.resolve(); await f.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});}
});

// ------------------------------------------------------------------------------------------------------------------------------ human input
const done = (): ModelTurn => ({stop: 'complete', message: {role: 'assistant', text: 'Completed the requested work.'}});
async function appFixture(respond: Provider['respond']) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-plan-root-app-'));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: 0}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, sessionId: 's', provider: {respond}, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  return {app, async close() {await app.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});}};
}
const settle = (app: Awaited<ReturnType<typeof appFixture>>['app']) => waitForSnapshot(app.store, snapshot => snapshot.activities.length > 0 && snapshot.activities.every(item => ['completed', 'failed', 'cancelled'].includes(item.status)) && !snapshot.pending.length);
const planner: Provider['respond'] = async request => {
  const hasPlanTool = request.tools.some(tool => tool.name === 'Plan');
  const latest = request.messages.findLast(message => message.role === 'user')?.text ?? '';
  if (hasPlanTool && latest.includes('make a plan') && !request.messages.some(message => message.role === 'tool'))
    return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [planCall({op: 'create', title: 'Theme', nodes: [{title: 'Design', owner: 'techne'}]})]}};
  return done();
};

test('with no plan open every human message starts its own root, and "continue" is only text', async () => {
  const f = await appFixture(async () => done());
  try {
    await f.app.submit('first goal'); await settle(f.app);
    await f.app.submit('继续'); await settle(f.app);
    await f.app.submit('接着做', 'techne'); await settle(f.app);
    const activities = f.app.store.getSnapshot().activities;
    assert.equal(activities.length, 3);
    for (const item of activities) assert.equal(item.rootActivityId, item.activityId, 'each is its own root');
  } finally {await f.close();}
});

test('while a plan is open a human message joins its root: the Director and a companion addressed directly', async () => {
  const f = await appFixture(planner);
  try {
    await f.app.submit('make a plan'); await settle(f.app);
    const [first] = f.app.store.getSnapshot().activities;
    const planRoot = f.app.plans.active()!.root;
    assert.equal(planRoot, first!.rootActivityId, 'the plan takes the root of the request that made it');
    await f.app.submit('keep going'); await settle(f.app);
    await f.app.submit('a word with techne', 'techne'); await settle(f.app);
    const activities = f.app.store.getSnapshot().activities;
    assert.equal(activities.length, 3);
    for (const item of activities) assert.equal(item.rootActivityId, planRoot);
    assert.notEqual(activities[1]!.activityId, planRoot);
    // The plan ends: the next message is a new root again.
    await f.app.plans.apply([{op: 'abandon'}], 'user');
    await f.app.submit('something new'); await settle(f.app);
    const latest = f.app.store.getSnapshot().activities.at(-1)!;
    assert.equal(latest.rootActivityId, latest.activityId);
  } finally {await f.close();}
});

test('two plan nodes of one root that fail with the same fault each keep their own count in the saved state', async () => {
  const holder: {store?: RuntimeStore} = {};
  const cwd = await mkdtemp(join(tmpdir(), 'logox-plan-root-'));
  const plans = new PlanBoard({cwd, sessionId: 's', work: () => holder.store ? projectDelegations({snapshot: holder.store.getSnapshot(), sessionId: 's'}) : [],
    workRevision: () => holder.store?.getSnapshot().revision ?? 0, knownOwners: () => ['logox', 'techne', 'kalon']});
  const f = await delegationFixture(async (prompt, context, services) => {
    if (prompt === 'dispatch') {
      const created = await services.execute(planCall({op: 'create', title: 'Two', nodes: [{title: 'A', owner: 'techne'}, {title: 'B', owner: 'kalon'}]}), context);
      assert.equal(created.isError, false, created.text);
      const result = await services.execute(actorCall([{ownerId: 'techne', title: 'A', prompt: 'work a', node: '1'}, {ownerId: 'kalon', title: 'B', prompt: 'work b', node: '2'}], {briefCheck: 'skip'}), context);
      assert.equal(result.isError, false, result.text);
    } else if (prompt.startsWith('work')) throw new Error('the same fault');
  }, {plans}, 'actor');
  holder.store = f.store;
  try {
    await f.ensemble.dispatch('logox', 'dispatch', 'direct').done;
    await waitFor(() => f.store.getSnapshot().activities.filter(item => item.status === 'failed').length, count => count === 2, {label: 'both failed'});
    await f.services.flush();
    const root = plans.openPlanRoot()!;
    const saved = JSON.parse(await readFile(join(f.directory, 'coordination.json'), 'utf8')) as {roots: Record<string, Record<string, number>>};
    assert.deepEqual(Object.keys(saved.roots).filter(key => key.startsWith(root)).sort(), [root + '#1', root + '#2']);
    for (const counts of Object.values(saved.roots)) assert.deepEqual(Object.values(counts), [1]);
  } finally {await f.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});}
});
