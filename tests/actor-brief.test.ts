import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DynamicEnsemble, type ActorContext} from '../src/actors/ensemble.js';
import {dispatchGraph, earlierTasks} from '../src/actors/dispatch-graph.js';
import type {Activity} from '../src/runtime/contracts.js';
import {ActorServices} from '../src/actors/services.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {Resources} from '../src/resources/manager.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Journal} from '../src/store/journal.js';
import {loadConfig} from '../src/config/config.js';
import {waitForSnapshot} from './runtime-fixture.js';
import {actorSchema} from '../src/tools/orchestration/ActorTool/ActorTool.js';
import {ACTOR_DESCRIPTION, dispatchedResult, endedBatchResult, resumedBatchResult} from '../src/tools/orchestration/ActorTool/prompt.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {renderBrief, BRIEF_LABELS} from '../src/tools/orchestration/ActorTool/brief.js';

function gate() {let resolve!: () => void; const promise = new Promise<void>(done => {resolve = done;}); return {promise, resolve};}
const call = (tasks: unknown[]) => ({id: 'assign', name: 'Actor', arguments: JSON.stringify({tasks})});
const parse = (task: Record<string, unknown>) => actorSchema.safeParse({tasks: [{ownerId: 'techne', prompt: 'Build', ...task}]});

async function fixture(execute: (prompt: string, context: ActorContext, services: ActorServices) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-brief-'));
  const config = await loadConfig(directory, {}, {}, directory, directory);
  const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
  const journal = new Journal(join(directory, 'journal')), store = new RuntimeStore(), deliveries = new DeliveryQueue('s', journal);
  let services!: ActorServices;
  const ensemble = new DynamicEnsemble('s', store, journal, async (prompt, context) => {
    services.definition(context); await execute(prompt, context, services);
  }, {concurrency: 'actor', deliveries, member: owner => catalog.find(owner), handoff: result => services.handoff(result),
    settled: (activity, status) => services.settled(activity, status)});
  services = new ActorServices({sessionId: 's', catalog, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
    resources: new Resources(directory, {home: directory, boundary: directory}), getSnapshot: () => store.getSnapshot(),
    getActiveTask: owner => ensemble.getActiveTask(owner), canReceiveMessage: owner => ensemble.canReceiveMessage(owner),
    requireIdle() {}, enqueue: (owner, prompt, source, origin) => ensemble.dispatch(owner, prompt, source, origin),
    pauseBatch: id => ensemble.pauseBatch(id), resumeBatch: id => ensemble.resumeBatch(id), coordinationPath: join(directory, 'coordination.json')});
  await services.recover();
  return {ensemble, services, store, journal, async close() {await ensemble.close(); await services.flush(); await rm(directory, {recursive: true, force: true});}};
}
test('Actor schema accepts the brief fields it keeps and rejects malformed or removed ones', () => {
  const ok = parse({owns: ['src/**'], acceptance: ['renders'], after: ['kalon']});
  assert.ok(ok.success);
  assert.ok(parse({}).success, 'every brief field is optional');
  for (const bad of [{deliverables: ['art.svg']}, {interfaces: 'ids'}, {verified: ['x']}, {files: ['a']}, {goal: 'x'}, {owns: ['']}, {acceptance: [1]}, {after: 'kalon'}, {after: ['']}, {after: Array(9).fill('a')}, {unknown: 1}]) {
    assert.ok(!parse(bad).success, JSON.stringify(bad));
  }
  assert.match(ACTOR_DESCRIPTION, /`after`/);
});

test('renderBrief renders a compact labelled block and nothing for a bare task', () => {
  assert.equal(renderBrief({}), '');
  const block = renderBrief({owns: ['assets/**', 'assets/**', 'a.css'], acceptance: ['opens in browser']});
  assert.ok(block.startsWith('Brief\n'));
  for (const label of Object.values(BRIEF_LABELS)) assert.ok(block.includes(label + ':'), label);
  assert.equal(block.match(/assets\/\*\*/g)?.length, 1, 'repeated owns collapse');
  assert.match(block, /- a\.css/);
});

test('the brief is appended to the assignment and owns feeds the ownership notes', {timeout: 8000}, async () => {
  const prompts: string[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') await services.execute(call([{ownerId: 'techne', prompt: 'Build the page', owns: ['index.html'], acceptance: ['loads without console errors']}]), context);
    else {prompts.push(prompt); context.say('done');}
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'completed'));
    assert.match(prompts[0]!, /^Build the page\n\nBrief\n/);
    assert.match(prompts[0]!, /Acceptance:\n- loads without console errors/);
    assert.deepEqual(f.store.activities.list().find(activity => activity.ownerId === 'techne')?.ownedFiles, ['index.html']);
  } finally {await f.close();}
});

test('after holds the dependent task as waiting and releases it with the dependency report', {timeout: 8000}, async () => {
  const kalonRelease = gate();
  const prompts: Record<string, string> = {};
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') await services.execute(call([
      {ownerId: 'techne', prompt: 'Wire the animation', after: ['wheel']},
      {id: 'wheel', ownerId: 'kalon', prompt: 'Draw the wheel'}]), context);
    else {
      prompts[context.ownerId] = prompt;
      if (context.ownerId === 'kalon') {await kalonRelease.promise; context.say('Wheel drawn with ids #wheel and #crank.');} else context.say('Wired.');
    }
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'kalon' && activity.status === 'running'));
    const waiting = f.store.activities.list().find(activity => activity.ownerId === 'techne')!;
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.stage, 'Waiting on Kalon');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(prompts.techne, undefined, 'dependent task must not start before its dependency completes');
    kalonRelease.resolve();
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'completed'));
    assert.equal(prompts.techne, 'Wire the animation', 'the brief stays the brief');
    // The report follows it as a report from Kalon, in the ledger and in Techne's window; the Director does not forward it.
    const ledger = (await f.journal.load('s', 'techne')).filter(entry => entry.role === 'user');
    assert.deepEqual(ledger.map(entry => [entry.source, entry.inputKind]), [['logox', 'director'], ['kalon', 'collaboration']]);
    assert.match(ledger[1]!.text, /^\[Report from kalon · [^\]]+\]\nWheel drawn with ids #wheel and #crank\./);
    const shown = f.store.getSnapshot().messages.filter(message => message.ownerId === 'techne' && message.role === 'user');
    assert.deepEqual(shown.map(message => message.source), ['logox', 'kalon']);
    assert.ok(!shown.some(message => message.text.includes('waiting for')), 'no Logox-attributed forwarding block');
  } finally {kalonRelease.resolve(); await f.close();}
});

test('one call holds the waves of a pipeline: an actor may have several tasks, each its own activity, ordered by task ids', {timeout: 10000}, async () => {
  const started: string[] = [];
  const prompts: Record<string, string> = {};
  let receipt = '';
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      receipt = (await services.execute(call([
        {id: 'assets', ownerId: 'kalon', title: 'Draw the assets', prompt: 'DRAW', owns: ['art/']},
        {id: 'engine', ownerId: 'techne', title: 'Write the engine', prompt: 'ENGINE', owns: ['src/engine.js']},
        {id: 'build', ownerId: 'techne', title: 'Assemble the page', prompt: 'ASSEMBLE', owns: ['index.html'], after: ['assets', 'engine']},
        {ownerId: 'kalon', title: 'Review the screenshots', prompt: 'REVIEW', after: ['build']},
        {ownerId: 'aletheia', title: 'Check the edges', prompt: 'CHECK', after: ['build']}]), context)).text;
      return;
    }
    const word = /\b(DRAW|ENGINE|ASSEMBLE|REVIEW|CHECK)$/m.exec(prompt)?.[1] ?? prompt;
    started.push(word); prompts[word] = prompt;
    context.say(word + ' finished.');
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.filter(activity => activity.ownerId !== 'logox' && activity.status === 'completed').length === 5);
    const mine = f.store.activities.list().filter(activity => activity.ownerId !== 'logox');
    assert.equal(mine.length, 5, 'five tasks, five activities: no merging by actor');
    assert.deepEqual(mine.filter(activity => activity.ownerId === 'techne').map(activity => activity.taskTitle), ['Write the engine', 'Assemble the page']);
    assert.deepEqual(mine.find(activity => activity.taskTitle === 'Assemble the page')?.ownedFiles, ['index.html'], 'each task keeps its own owns');
    assert.equal(new Set(mine.map(activity => activity.batchId)).size, 1, 'one batch: the Director is woken once, when the last task ends');
    // The assembly starts after both first-wave tasks and gets both reports; the reviews start after the assembly.
    const at = (word: string) => started.indexOf(word);
    assert.ok(at('ASSEMBLE') > at('DRAW') && at('ASSEMBLE') > at('ENGINE') && at('REVIEW') > at('ASSEMBLE') && at('CHECK') > at('ASSEMBLE'), started.join(' '));
    // Reports arrive after the brief as messages from their authors in the dependent activity's ledger.
    const reportsFor = async (title: string) => {
      const activity = mine.find(item => item.taskTitle === title)!;
      return (await f.journal.load('s', activity.ownerId)).filter(entry => entry.activityId === activity.activityId && entry.role === 'user' && entry.inputKind === 'collaboration')
        .map(entry => entry.source + ': ' + entry.text).join('\n');
    };
    const assembly = await reportsFor('Assemble the page');
    assert.match(assembly, /^kalon: \[Report from kalon[\s\S]*DRAW finished\./m);
    assert.match(assembly, /^techne: \[Report from techne[\s\S]*ENGINE finished\./m);
    assert.match(await reportsFor('Review the screenshots'), /ASSEMBLE finished\./);
    assert.ok(!/Report from/.test(prompts.ASSEMBLE!), 'the brief carries no reports');
    assert.match(receipt, / techne \(engine\): Write the engine/);
    assert.match(receipt, / techne \(build\): Assemble the page \| owns: index\.html \| after: \S+, \S+/);
  } finally {await f.close();}
});

test('a task whose dependency fails never starts: the failed batch pauses it and a resume cancels it', {timeout: 8000}, async () => {
  const ran: string[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') await services.execute(call([{id: 'draw', ownerId: 'kalon', prompt: 'Draw'}, {ownerId: 'techne', prompt: 'Wire', after: ['draw']}]), context);
    else {ran.push(context.ownerId); if (context.ownerId === 'kalon') throw new Error('boom');}
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'paused'));
    assert.ok(!ran.includes('techne'));
    f.ensemble.resumeBatch(f.store.activities.list().find(activity => activity.ownerId === 'techne')!.batchId!);
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'cancelled'));
    assert.ok(!ran.includes('techne'));
  } finally {await f.close();}
});

test('after resolves a short id from another Actor call, waits for its report and accepts it once ended', {timeout: 10000}, async () => {
  const release = gate(), receipts: string[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      const first = await services.execute(call([{id: 'art', ownerId: 'kalon', prompt: 'Draw'}]), context);
      const next = await services.execute(call([{ownerId: 'techne', prompt: 'Animate', after: ['art']}]), context);
      receipts.push(first.text, next.text);
    } else if (prompt === 'again') {
      receipts.push((await services.execute(call([{ownerId: 'techne', prompt: 'Polish', after: ['art']}]), context)).text);
    } else {
      if (context.ownerId === 'kalon') await release.promise;
      context.say(context.ownerId === 'kalon' ? 'Artwork ready.' : 'Done.');
    }
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    const art = f.store.activities.list().find(a => a.ownerId === 'kalon')!;
    const motion = f.store.activities.list().find(a => a.ownerId === 'techne');
    assert.ok(motion, receipts.join('\n'));
    assert.deepEqual(motion.after, [art.activityId]);
    assert.equal(motion.status, 'queued');
    release.resolve();
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(a => a.activityId === motion.activityId && a.status === 'completed'));
    assert.ok((await f.journal.load('s', 'techne')).some(entry => entry.source === 'kalon' && entry.text.includes('Artwork ready.')));
    await f.ensemble.dispatch('logox', 'again', 'logox', {inputKind: 'human'}).done;
    assert.match(receipts[2]!, /Dispatched to techne/);
  } finally {release.resolve(); await f.close();}
});

test('task ids are scoped, prefer the current call and otherwise follow the latest dispatch and its rework', () => {
  const task = (activityId: string, order: number, taskId?: string, dispatcher = 'logox'): Activity => ({
    sessionId: 's', activityId, ownerId: 'kalon', rootActivityId: 'root', kind: 'actor', status: 'running', title: 'Art',
    stage: '', detail: '', version: 1, actorDispatch: {dispatcher, order, taskId},
  });
  const prior = earlierTasks([
    {...task('retry', 4), resumeTaskId: 'revision'},
    {...task('revision', 3), planNode: '2'},
    {...task('latest', 2, 'art'), planNode: '2'},
    {...task('original', 1, 'art'), planNode: '1'},
    {...task('other-root', 5), rootActivityId: 'other', planNode: '2'},
    task('other-owner', 6, 'art', 'techne'),
    {...task('other-session', 7, 'art'), sessionId: 'other'},
  ], {sessionId: 's', ownerId: 'logox'});
  assert.equal(prior('art')?.activityId, 'retry');
  assert.equal(prior('original')?.activityId, 'original');
  assert.equal(prior('other-session'), undefined);
  const graph = dispatchGraph([{id: 'art', ownerId: 'kalon'}, {ownerId: 'techne', after: ['art', '#1']}], prior, () => false);
  assert.deepEqual(graph.ordered[1]?.inCall, ['art']);
  assert.deepEqual(graph.ordered[1]?.external, []);
});

test('after rejects unknown references, self references and cycles', {timeout: 8000}, async () => {
  const f = await fixture(async () => {});
  try {
    const ctx = {sessionId: 's', ownerId: 'logox', activityId: 'root', history: [], signal: new AbortController().signal, report() {}, say() {}, async record() {},
      async ask() {return {status: 'cancelled' as const, reason: 'test'};}, async permission() {return true;}} as unknown as ActorContext;
    const run = (tasks: unknown[]) => f.services.execute(call(tasks), ctx);
    const unknown = await run([{ownerId: 'techne', prompt: 'x', after: ['nobody']}]);
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /Unknown `after` reference "nobody".*earlier calls.*#position.*activity ID/);
    assert.equal((await run([{id: 'x', ownerId: 'techne', prompt: 'x', after: ['x']}])).isError, true);
    const byName = await run([{ownerId: 'kalon', prompt: 'y'}, {ownerId: 'techne', prompt: 'x', after: ['kalon']}]);
    assert.equal(byName.isError, true);
    assert.match(byName.text, /`after` takes task ids, not actor names: "kalon"/);
    assert.equal((await run([{id: 'techne', ownerId: 'techne', prompt: 'x'}])).isError, true, 'a task id cannot be an actor id');
    assert.equal((await run([{id: 'a', ownerId: 'techne', prompt: 'x'}, {id: 'a', ownerId: 'kalon', prompt: 'y'}])).isError, true, 'ids are unique');
    const cycle = await run([{id: 'a', ownerId: 'techne', prompt: 'x', after: ['b']}, {id: 'b', ownerId: 'kalon', prompt: 'y', after: ['a']}]);
    assert.equal(cycle.isError, true); assert.match(cycle.text, /Circular/);
    assert.equal(f.store.activities.list().length, 0);
  } finally {await f.close();}
});

test('a peer message for an actor whose dispatched task is still held folds into that task instead of opening a card that runs first', {timeout: 8000}, async () => {
  const kalonRelease = gate();
  const prompts: Record<string, string[]> = {};
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') await services.execute(call([
      {ownerId: 'techne', prompt: 'Review the result', after: ['draw']}, {id: 'draw', ownerId: 'kalon', prompt: 'Draw'}]), context);
    else {
      (prompts[context.ownerId] ??= []).push(prompt);
      if (context.ownerId === 'kalon') {await kalonRelease.promise; context.say('Drawn.');} else context.say('Reviewed.');
    }
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'kalon' && activity.status === 'running'));
    const held = f.store.activities.list().find(activity => activity.ownerId === 'techne')!;
    const handle = f.ensemble.dispatch('techne', '[Message from logox · start now]\nAlso diff the inline copy.', 'logox', {inputKind: 'collaboration', rootActivityId: held.rootActivityId!});
    assert.equal(handle.activityId, held.activityId, 'the message joins the held task');
    assert.equal(f.store.activities.list().filter(activity => activity.ownerId === 'techne').length, 1, 'no second Techne card');
    kalonRelease.resolve();
    await handle.done;
    assert.equal(prompts.techne!.length, 1, 'Techne runs once');
    assert.match(prompts.techne![0]!, /Review the result[\s\S]*Also diff the inline copy\./);
  } finally {kalonRelease.resolve(); await f.close();}
});

test('a ready task behind its actor\'s current activity says why it waits, starts when unblocked, and shows in the Director timeline', {timeout: 8000}, async () => {
  const release = gate();
  const order: string[] = [];
  const f = await fixture(async (prompt, context) => {
    order.push(prompt);
    if (prompt === 'first') await release.promise;
    context.say('ok');
  });
  try {
    const first = f.ensemble.dispatch('techne', 'first', 'logox', {inputKind: 'director', taskTitle: 'First job'});
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.activityId === first.activityId && activity.status === 'running'));
    const second = f.ensemble.dispatch('techne', 'second', 'logox', {inputKind: 'director', taskTitle: 'Second job'});
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.activityId === second.activityId && activity.stage === "Waiting on Techne's current task"));
    const rows = buildStageRows(f.store.getSnapshot(), 's', 'logox', 100, {}, null).map(row => row.text).join('\n');
    assert.match(rows, /Second job/);
    assert.match(rows, /Waiting on Techne's current task/);
    assert.match(rows, /First job/, 'the running activity also has a card');
    release.resolve();
    await second.done;
    assert.deepEqual(order.filter(item => item === 'first' || item === 'second'), ['first', 'second']);
  } finally {release.resolve(); await f.close();}
});

test('any activity an actor runs for the Director, including a peer-message wake, has its own card in the Director timeline', {timeout: 8000}, async () => {
  const release = gate();
  const f = await fixture(async (prompt, context) => {if (prompt.startsWith('[Message')) await release.promise; context.say('ok');});
  try {
    const wake = f.ensemble.dispatch('techne', '[Message from logox · Check the inline copy]\nDiff it.', 'logox', {inputKind: 'collaboration', taskTitle: 'Check the inline copy', rootActivityId: 'root'});
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.activityId === wake.activityId && activity.status === 'running'));
    const rows = buildStageRows(f.store.getSnapshot(), 's', 'logox', 100, {}, null).map(row => row.text).join('\n');
    assert.match(rows, /Check the inline copy/);
    assert.match(rows, /Running/);
  } finally {release.resolve(); await f.close();}
});

test('the dispatch result carries the waiting contract and the description no longer promises tool withdrawal', {timeout: 8000}, async () => {
  assert.doesNotMatch(ACTOR_DESCRIPTION, /withdraw|Companions keep running|busy-poll/i);
  assert.match(ACTOR_DESCRIPTION, /Tasks without `after` run in parallel/);
  let result = '';
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') result = (await services.execute(call([{ownerId: 'techne', prompt: 'Build'}, {ownerId: 'kalon', prompt: 'Draw'}]), context)).text;
    else context.say('done');
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    const batch = f.store.activities.list().find(activity => activity.ownerId === 'techne')!.batchId!;
    const NL = String.fromCharCode(10);
    const notes = ['techne', 'kalon'].map(actor => NL + 'Note: ' + actor + ' has no `owns`, so teammates are not told which files it is changing.').join('');
    const idOf = (owner: string) => f.store.activities.list().find(activity => activity.ownerId === owner)!.activityId;
    const receipt = [{activityId: idOf('techne'), ownerId: 'techne', title: 'Build', owns: [], after: []}, {activityId: idOf('kalon'), ownerId: 'kalon', title: 'Draw', owns: [], after: []}];
    assert.equal(result.startsWith(dispatchedResult(receipt, batch)), true);
    assert.equal(result, 'Dispatched to techne, kalon (Batch ' + batch + '):' + NL + '- ' + idOf('techne') + ' techne: Build' + NL + '- ' + idOf('kalon') + ' kalon: Draw' + NL + 'They work in the background, and their reports wake you automatically once all of this work has ended, or earlier with an urgent message. Until then you know nothing about their results: do not report, assume or predict them, and do not re-check their files or progress. Do your own independent work, or tell the user in one line what is running and end your reply.' + notes);
    assert.match(resumedBatchResult('b1'), /^Resumed batch b1: its paused tasks are queued again. They start and work in the background/);
    assert.doesNotMatch(endedBatchResult('b1'), /wake you/);
  } finally {await f.close();}
});

test('the report that reaches the Director carries the runtime record, while the companion ledger stays clean', {timeout: 8000}, async () => {
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {
      await services.execute(call([{ownerId: 'techne', prompt: 'Build the page', owns: ['index.html'], acceptance: ['loads without console errors']}]), context);
      return;
    }
    await context.record({role: 'assistant', text: '', toolCalls: [
      {id: 'e1', name: 'Edit', arguments: JSON.stringify({file_path: 'index.html'})},
      {id: 'e2', name: 'Write', arguments: JSON.stringify({file_path: 'notes.md'})},
      {id: 's1', name: 'Shell', arguments: JSON.stringify({command: 'npm test'})}]});
    await context.record({role: 'tool', callId: 'e1', name: 'Edit', text: 'ok', isError: false});
    await context.record({role: 'tool', callId: 'e2', name: 'Write', text: 'ok', isError: false});
    await context.record({role: 'tool', callId: 's1', name: 'Shell', text: 'Exit code: 0\nok', isError: false});
    context.say('I built the page.');
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'completed'));
    await waitForSnapshot(f.store, () => f.services.deliveries.snapshot().some(item => item.kind === 'report'));
    const report = f.services.deliveries.snapshot().find(item => item.kind === 'report')!;
    assert.match(report.text, /\n\n\[Runtime record of this activity: recorded by the runtime, not written by techne\]\nChanged: index\.html, notes\.md\nOutside owns: notes\.md\nCommands: "npm test" exit 0\n/);
    assert.match(report.text, /Acceptance, as you wrote it:\n- loads without console errors$/);
    const ledger = await f.journal.load('s', 'techne');
    assert.ok(!ledger.some(entry => entry.text.includes('Runtime record of this activity')));
  } finally {await f.close();}
});
