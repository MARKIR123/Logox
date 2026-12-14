import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {actorCall, delegationFixture} from './delegation-fixture.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import {PlanBoard} from '../src/store/plans.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {nodesReopenedNote} from '../src/tools/orchestration/ActorTool/prompt.js';
import type {RuntimeStore} from '../src/runtime/store.js';

const planCall = (args: unknown) => ({id: 'plan', name: 'Plan', arguments: JSON.stringify(args)});

async function fixture(execute: Parameters<typeof delegationFixture>[0]) {
  const project = await mkdtemp(join(tmpdir(), 'logox-plan-rework-'));
  const holder: {store?: RuntimeStore} = {};
  const plans = new PlanBoard({cwd: project, sessionId: 's', work: () => holder.store ? projectDelegations({snapshot: holder.store.getSnapshot(), sessionId: 's'}) : [],
    workRevision: () => holder.store?.getSnapshot().revision ?? 0, evidence: async node => ['Reported: ' + node.title], knownOwners: () => ['logox', 'techne', 'kalon', 'aletheia']});
  const f = await delegationFixture(execute, {plans}, 'actor');
  holder.store = f.store;
  return {...f, plans, async close() {await f.close(); await rm(project, {recursive: true, force: true, maxRetries: 50, retryDelay: 50});}};
}

test('a failed task and its continuation keep both plan links but share the original card', async () => {
  let failed = '', resumed = '';
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      await services.execute(planCall({op: 'create', title: 'Parser', nodes: [{title: 'Fix parser', owner: 'techne'}]}), context);
      assert.equal((await services.execute(actorCall([{ownerId: 'techne', title: 'Fix parser', prompt: 'work on it', node: '1'}], {briefCheck: 'skip'}), context)).isError, false);
    } else if (prompt.startsWith('work on it')) {
      throw new Error('provider exploded');
    } else if (prompt === 'again') {
      const result = await services.execute(actorCall([{ownerId: 'techne', resumeTask: failed, prompt: 'carry on'}]), context);
      assert.equal(result.isError, false, result.text);
    }
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'direct').done;
    await f.idle();
    failed = f.store.getSnapshot().activities.find(activity => activity.ownerId === 'techne')!.activityId;
    assert.equal(f.store.activities.get('s', failed)?.status, 'failed');
    await f.ensemble.dispatch('logox', 'again', 'direct').done;
    await f.idle();
    const attempts = f.store.getSnapshot().activities.filter(activity => activity.ownerId === 'techne');
    assert.equal(attempts.length, 2);
    resumed = attempts.find(activity => activity.resumeTaskId === failed)!.activityId;
    assert.equal(f.store.activities.get('s', resumed)?.planNode, '1', 'the continuation inherits the node');
    assert.deepEqual(f.plans.active()!.nodes.find(node => node.id === '1')!.links.map(link => link.activityId), [failed, resumed]);
    const cards = buildStageRows(f.store.getSnapshot(), 's', 'logox', 120, {}, null).filter(row => row.action?.kind === 'actor_summary');
    assert.deepEqual(cards.map(row => row.action!.foldId), [failed]);
    assert.equal(cards[0]!.action?.value, resumed);
    assert.match(cards[0]!.text, /Fix parser/);
    assert.doesNotMatch(cards[0]!.text, /resumed|rework|Failed|Completed/);
  } finally {await f.close();}
});

test('the Director dispatching on an accepted node reopens it (rework); a companion cannot dispatch on it at all and leaves it accepted', async () => {
  const receipts: string[] = [];
  let first = '';
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      await services.execute(planCall({op: 'create', title: 'Parser', nodes: [{title: 'Fix parser', owner: 'techne'}]}), context);
      await services.execute(actorCall([{ownerId: 'techne', title: 'Fix parser', prompt: 'first pass', node: '1'}], {briefCheck: 'skip'}), context);
    } else if (prompt === 'accept') {
      assert.equal((await services.execute(planCall({op: 'accept', id: '1', evidence: ['tests pass']}), context)).isError, false);
    } else if (prompt === 'companion') {
      receipts.push((await services.execute(actorCall([{ownerId: 'kalon', title: 'Side check', prompt: 'look at it', node: '1'}], {briefCheck: 'skip'}), {...context, ownerId: 'techne'})).text);
    } else if (prompt === 'rework') {
      receipts.push((await services.execute(actorCall([{ownerId: 'techne', title: 'Fix parser again', prompt: 'fix what was delivered', node: '1'}], {briefCheck: 'skip'}), context)).text);
    }
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'direct').done;
    await f.idle();
    first = f.store.getSnapshot().activities.find(activity => activity.ownerId === 'techne')!.activityId;
    await f.ensemble.dispatch('logox', 'accept', 'direct').done;
    assert.equal(f.plans.active()!.nodes[0]!.status, 'accepted');
    await f.ensemble.dispatch('logox', 'companion', 'direct').done;
    await f.idle();
    assert.ok(f.plans.active()!.nodes[0]!.accepted, 'the node stays accepted');
    assert.match(receipts[0]!, /unavailable for this actor: Actor/, 'companions are not offered Actor; the reopen is Director-only anyway');
    assert.doesNotMatch(receipts[0]!, /reopened/);
    await f.ensemble.dispatch('logox', 'rework', 'direct').done;
    await f.idle();
    assert.ok(receipts[1]!.includes(nodesReopenedNote(['1'])), receipts[1]);
    const node = f.plans.active()!.nodes[0]!;
    assert.equal(node.accepted, undefined, 'the accepted mark is cleared');
    assert.equal(node.status, 'done', 'the new work finished, the node awaits acceptance again');
    const rework = f.store.getSnapshot().activities.find(activity => activity.taskTitle === 'Fix parser again')!;
    assert.equal(rework.planNode, '1');
    const cards = buildStageRows(f.store.getSnapshot(), 's', 'logox', 120, {}, null).filter(row => row.action?.kind === 'actor_summary');
    assert.deepEqual(cards.map(row => row.action!.foldId), [first, rework.activityId]);
    assert.match(cards[1]!.text, /Fix parser again · rework/);
  } finally {await f.close();}
});
