import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {actorCall, barrier, delegationFixture} from './delegation-fixture.js';
import {applyPlanOp, type Plan, type PlanEnv} from '../src/runtime/plan.js';
import {waitFor} from './wait-for.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import {PLAN_DONE_HINT} from '../src/prompts/runtime/plan.js';
import {PlanBoard} from '../src/store/plans.js';
import {executePlan} from '../src/tools/coordination/PlanTool/PlanTool.js';
import {AUTO_PLAN_NOTE} from '../src/tools/orchestration/ActorTool/prompt.js';
import type {RuntimeStore} from '../src/runtime/store.js';

const env = (extra: Partial<PlanEnv> = {}): PlanEnv => ({now: 1000, sessionId: 's', planId: () => 'p1', knownOwners: ['logox', 'techne', 'kalon'], ...extra});
const ok = (result: ReturnType<typeof applyPlanOp>): Plan => {assert.ok(result.ok, result.ok ? '' : result.error); return result.plan;};
const refused = (result: ReturnType<typeof applyPlanOp>): string => {assert.equal(result.ok, false, 'the op should be refused'); return result.ok ? '' : result.error;};
const accept = (plan: Plan, id: string) => ok(applyPlanOp(plan, {op: 'accept', id, evidence: ['ok']}, 'logox', env()));
const start = () => ok(applyPlanOp(undefined, {op: 'create', title: 'Theme', nodes: [{title: 'Design', owner: 'techne'}, {title: 'Ship', owner: 'kalon'}]}, 'logox', env()));

test('close is refused with the unsettled nodes, with running linked work, and for a companion; it is allowed once every node is settled', () => {
  let plan = start();
  assert.match(refused(applyPlanOp(plan, {op: 'close'}, 'logox', env())), /cannot close: unsettled top-level nodes 1 "Design"; 2 "Ship"\. Fix: accept each node on evidence or abandon it/);
  plan = accept(plan, '1');
  assert.match(refused(applyPlanOp(plan, {op: 'close'}, 'logox', env())), /unsettled top-level nodes 2 "Ship"\./);
  plan = ok(applyPlanOp(plan, {op: 'abandon', id: '2'}, 'logox', env()));
  assert.equal(plan.status, 'done', 'every node settled: done, awaiting the close');
  // Linked work still in progress blocks the close and is named.
  const busy = refused(applyPlanOp(plan, {op: 'close'}, 'logox', env({active: id => id === '1' ? ['act_7', 'act_8/T1'] : []})));
  assert.match(busy, /cannot close: linked work is still in progress \(1: act_7, act_8\/T1\)\. Fix: wait for the reports or stop that work/);
  assert.match(refused(applyPlanOp(plan, {op: 'close'}, 'techne', env())), /^Only the Director closes a plan\. Fix:/);
  const closed = ok(applyPlanOp(plan, {op: 'close'}, 'logox', env()));
  assert.equal(closed.status, 'closed');
  assert.match(refused(applyPlanOp(closed, {op: 'close'}, 'logox', env())), /already closed/);
  // A plan without a live top-level node has nothing to close.
  assert.match(refused(applyPlanOp(ok(applyPlanOp(undefined, {op: 'create', title: 'Empty'}, 'logox', env())), {op: 'close'}, 'logox', env())), /no live top-level node/);
});

test('a closed plan stays closed while every node stays settled and becomes active again when a change leaves one unsettled', () => {
  let plan = accept(accept(start(), '1'), '2');
  plan = ok(applyPlanOp(plan, {op: 'close'}, 'logox', env()));
  const noted = ok(applyPlanOp(plan, {op: 'update', id: '1', note: 'still fine'}, 'logox', env()));
  assert.equal(noted.status, 'closed');
  const reopened = ok(applyPlanOp(plan, {op: 'add', nodes: [{title: 'Follow-up', owner: 'techne'}]}, 'logox', env()));
  assert.equal(reopened.status, 'active');
  assert.equal(ok(applyPlanOp(reopened, {op: 'reopen', id: '1'}, 'logox', env())).status, 'active');
  // Settled again: done (not closed) until the Director closes it once more.
  assert.equal(accept(reopened, '3').status, 'done');
});

test('create is refused while a plan is active or done, and allowed after close or abandon', () => {
  const plan = start();
  assert.match(refused(applyPlanOp(plan, {op: 'create', title: 'Next'}, 'logox', env())), /already open.*close it with \{"op":"close"\}/);
  const done = accept(accept(plan, '1'), '2');
  assert.equal(done.status, 'done');
  assert.match(refused(applyPlanOp(done, {op: 'create', title: 'Next'}, 'logox', env())), /already open/);
  const closed = ok(applyPlanOp(done, {op: 'close'}, 'logox', env()));
  assert.equal(ok(applyPlanOp(closed, {op: 'create', title: 'Next', nodes: [{title: 'One', owner: 'techne'}]}, 'logox', env({planId: () => 'p2'}))).id, 'p2');
  assert.equal(ok(applyPlanOp(plan, {op: 'abandon'}, 'logox', env())).status, 'abandoned');
});

async function board() {
  const project = await mkdtemp(join(tmpdir(), 'logox-plan-close-'));
  const holder: {store?: RuntimeStore} = {};
  const plans = new PlanBoard({cwd: project, sessionId: 's', work: () => holder.store ? projectDelegations({snapshot: holder.store.getSnapshot(), sessionId: 's'}) : [],
    workRevision: () => holder.store?.getSnapshot().revision ?? 0, evidence: async node => ['Reported: ' + node.title], knownOwners: () => ['logox', 'techne', 'kalon']});
  return {plans, holder, async close() {await rm(project, {recursive: true, force: true, maxRetries: 50, retryDelay: 50});}};
}

test('the board: the settling accept gets the close hint, close ends the plan, add reopens it and create starts the next one', async () => {
  const f = await board();
  try {
    const call = (args: Parameters<typeof executePlan>[0], caller = 'logox') => executePlan(args, {caller, board: f.plans});
    assert.equal((await call({op: 'create', title: 'Theme', nodes: [{title: 'Design', owner: 'techne'}, {title: 'Ship', owner: 'kalon'}]})).isError, false);
    const first = await call({op: 'accept', id: '1', evidence: ['x']});
    assert.equal(first.text, 'Accepted 1; p1 active · 1/2 top-level accepted.');
    const second = await call({op: 'accept', id: '2', evidence: ['y']});
    assert.ok(second.text.endsWith('\n' + PLAN_DONE_HINT), second.text);
    assert.match(second.text, /^Accepted 2; p1 done · 2\/2 top-level accepted\./);
    assert.equal(f.plans.active()!.status, 'done', 'a done plan is still the open one');
    assert.match((await call({op: 'create', title: 'Next'})).text, /already open/);
    // A companion gets no hint and cannot close.
    assert.match((await call({op: 'close'}, 'techne')).text, /Only the Director closes/);
    const closed = await call({op: 'close'});
    assert.equal(closed.isError, false);
    assert.doesNotMatch(closed.text, /Close the plan/);
    assert.equal(closed.text, 'p1 closed · 2/2 top-level accepted.');
    assert.equal(closed.planOutline, (await call({})).text);
    assert.equal(f.plans.active(), undefined, 'a closed plan is not the open one');
    assert.equal(f.plans.peek()!.status, 'closed', 'but it stays readable as the latest plan');
    assert.match(f.plans.describe(), /^Plan p1 "Theme" \[closed\]/);
    assert.match(f.plans.check('1')!, /no active plan/);
    // `add` on the closed plan reopens it.
    const added = await call({op: 'add', nodes: [{title: 'Polish', owner: 'techne'}]});
    assert.equal(added.isError, false);
    assert.equal(f.plans.active()!.id, 'p1'); assert.equal(f.plans.active()!.status, 'active');
    // Close again, then the next plan can start and becomes the current one.
    await call({op: 'accept', id: '3', evidence: ['z']});
    assert.equal((await call({op: 'close'})).isError, false);
    assert.equal((await call({op: 'create', title: 'Second', nodes: [{title: 'Go', owner: 'kalon'}]})).isError, false);
    assert.equal(f.plans.active()!.id, 'p2');
    assert.match(f.plans.describe(), /^Plan p2 "Second" \[active\]/);
    // Closing while a plan batch also adds nothing unsettled is atomic: [accept, close] closes in one call without the hint.
    const both = await call({ops: [{op: 'accept', id: '1', evidence: ['done']}, {op: 'close'}]});
    assert.equal(both.isError, false, both.text);
    assert.equal(both.text, 'Accepted 1; p2 closed · 1/1 top-level accepted.');
    assert.equal(f.plans.peek()!.status, 'closed');
  } finally {await f.close();}
});

async function fixture(execute: Parameters<typeof delegationFixture>[0]) {
  const b = await board();
  const f = await delegationFixture(execute, {plans: b.plans}, 'actor');
  b.holder.store = f.store;
  return {...f, plans: b.plans, async close() {await f.close(); await b.close();}};
}

test('a Director dispatch without node opens a plan, adds a top-level node per task, links it and tells each companion its node', async () => {
  const receipts: string[] = [];
  const prompts: string[] = [];
  const release = barrier();
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      receipts.push((await services.execute(actorCall([{ownerId: 'techne', title: 'Build palette', prompt: 'build the palette'}, {ownerId: 'kalon', title: 'Ship it', prompt: 'ship it'}], {briefCheck: 'skip'}), context)).text);
      return;
    }
    prompts.push(prompt);
    await release.promise;
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'direct').done;
    assert.match(receipts[0]!, /^Dispatched to/);
    assert.ok(receipts[0]!.endsWith('\n' + AUTO_PLAN_NOTE), receipts[0]);
    const plan = f.plans.active()!;
    assert.equal(plan.title, 'Build palette', 'titled by the first task');
    assert.deepEqual(plan.nodes.map(node => [node.id, node.title, node.owner, node.links.length]), [['1', 'Build palette', 'techne', 1], ['2', 'Ship it', 'kalon', 1]]);
    const activities = f.store.getSnapshot().activities;
    assert.equal(activities.find(activity => activity.ownerId === 'techne')!.planNode, '1');
    assert.equal(activities.find(activity => activity.ownerId === 'kalon')!.planNode, '2');
    await waitFor(() => prompts.length, count => count >= 2, {label: 'both companions started'});
    // The task is told where its node sits, as if the Director had named it.
    assert.match(prompts.find(prompt => prompt.startsWith('build the palette'))!, /Plan context:\n1 Build palette \[[a-z]+\] techne {2}<- your task/);
    assert.equal(plan.status, 'active');
    release.resolve();
    await f.idle();
    assert.deepEqual(Object.fromEntries(f.plans.active()!.nodes.map(node => [node.id, node.status])), {'1': 'done', '2': 'done'});
  } finally {release.resolve(); await f.close();}
});

test('a second dispatch adds to the open plan, a node-less dispatch after close starts a new plan, and a task that names its node is not attached again', async () => {
  const receipts: string[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (prompt !== 'start') return;
    const send = async (tasks: Record<string, unknown>[]) => receipts.push((await services.execute(actorCall(tasks, {briefCheck: 'skip'}), context)).text);
    await send([{ownerId: 'techne', title: 'First', prompt: 'one'}]);
    await send([{ownerId: 'kalon', prompt: 'two goes here\nsecond line'}]);
    await send([{ownerId: 'techne', title: 'Explicit', prompt: 'three', node: '1'}]);
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'direct').done;
    await f.idle();
    assert.ok(receipts[0]!.endsWith(AUTO_PLAN_NOTE) && receipts[1]!.endsWith(AUTO_PLAN_NOTE));
    assert.doesNotMatch(receipts[2]!, /Plan: tasks without node/);
    const plan = f.plans.active()!;
    assert.deepEqual(plan.nodes.map(node => [node.id, node.title, node.links.length]), [['1', 'First', 2], ['2', 'two goes here', 1]]);
    assert.equal(f.plans.plans().length, 1);
    // Everything settled: accept and close, and the next node-less dispatch makes plan 2.
    assert.equal((await f.plans.apply([{op: 'accept', id: '1'}, {op: 'accept', id: '2'}, {op: 'close'}], 'logox')).ok, true);
    assert.equal(f.plans.active(), undefined);
  } finally {await f.close();}
  const g = await fixture(async (prompt, context, services) => {
    if (prompt !== 'start') return;
    await services.execute(actorCall([{ownerId: 'techne', title: 'Old work', prompt: 'old'}], {briefCheck: 'skip'}), context);
  });
  try {
    await g.ensemble.dispatch('logox', 'start', 'direct').done;
    await g.idle();
    await g.plans.apply([{op: 'accept', id: '1'}, {op: 'close'}], 'logox');
    const later = await g.plans.attach([{title: 'New work', owner: 'kalon'}], 'New work');
    assert.ok(later.ok && later.created && later.planId === 'p2' && later.nodes.join() === '1');
    assert.equal(g.plans.active()!.id, 'p2');
  } finally {await g.close();}
});

test('a close is refused while a linked task still runs, and a companion dispatch is never attached to the plan', async () => {
  const running = barrier(), release = barrier();
  const seen: string[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      await services.execute(actorCall([{ownerId: 'techne', title: 'Long job', prompt: 'long job'}], {briefCheck: 'skip'}), context);
      return;
    }
    if (prompt.startsWith('long job')) {
      running.resolve();
      // A companion's own Actor call leaves the plan alone.
      const before = JSON.stringify(f.plans.plans().map(plan => plan.nodes.map(node => node.title)));
      await services.execute(actorCall([{ownerId: 'kalon', title: 'Side task', prompt: 'side'}], {briefCheck: 'skip'}), context).catch(() => undefined);
      seen.push(before === JSON.stringify(f.plans.plans().map(plan => plan.nodes.map(node => node.title))) ? 'unchanged' : 'changed');
      await release.promise;
    }
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'direct').done;
    await running.promise;
    // Accepting a node while its work runs is allowed; closing is not.
    const result = await f.plans.apply([{op: 'accept', id: '1', evidence: ['early']}, {op: 'close'}], 'logox');
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /Op 2 \(close\) was refused: Plan p1 cannot close: linked work is still in progress \(1: [^)]+\)/);
    assert.equal(f.plans.active()!.nodes[0]!.accepted, undefined, 'nothing was applied');
    release.resolve();
    await f.idle();
    assert.deepEqual(seen, ['unchanged']);
    assert.equal((await f.plans.apply([{op: 'accept', id: '1'}, {op: 'close'}], 'logox')).ok, true);
  } finally {release.resolve(); await f.close();}
});
