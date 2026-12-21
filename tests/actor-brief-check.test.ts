import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DynamicEnsemble, type ActorContext} from '../src/actors/ensemble.js';
import {ActorServices} from '../src/actors/services.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {Resources} from '../src/resources/manager.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {Journal} from '../src/store/journal.js';
import {loadConfig} from '../src/config/config.js';
import type {ThinkingEffort} from '../src/config/model-preferences.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {Tools} from '../src/tools/index.js';
import {killActiveProcess} from '../src/tools/process.js';
import {getScratchpadDir} from '../src/kernel/scratchpad.js';
import {actorSchema} from '../src/tools/orchestration/ActorTool/ActorTool.js';
import {ACTOR_DESCRIPTION, BRIEF_CHECK_ALREADY_CHECKED, BRIEF_CHECK_STOPPED_TEXT, BRIEF_CHECK_SYSTEM_PROMPT, BRIEF_CHECK_TURN_CAP_REMINDER, briefCheckBlocked} from '../src/tools/orchestration/ActorTool/prompt.js';
import {BRIEF_CHECK_MAX_TOKENS, BRIEF_CHECK_MAX_TURNS, BRIEF_CHECK_TIMEOUT_MS, briefCheckNeeded, inspectBriefCheckWorkspace, renderBriefCheckInput, type BriefCheckInput, type BriefCheckOutcome} from '../src/tools/orchestration/ActorTool/brief-check.js';
import type {AutomaProvider} from '../src/tools/orchestration/AutomaTool/AutomaTool.js';
import type {ModelMessage, ModelRequest} from '../src/runtime/messages.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import {createTestApplication} from './runtime-fixture.js';
import {rowText} from './tool-fixture.js';

const call = (input: Record<string, unknown>) => ({id: 'assign', name: 'Actor', arguments: JSON.stringify(input)});
const short = (ownerId: string, extra: Record<string, unknown> = {}) => ({ownerId, title: 'Task for ' + ownerId, prompt: 'Do the ' + ownerId + ' part.', ...extra});
const dependent = () => [short('techne', {id: 'build', owns: ['src/a.ts'], acceptance: ['it builds']}), short('kalon', {after: ['build']})];

async function fixture(checker: ((input: BriefCheckInput, context: ActorContext) => Promise<BriefCheckOutcome>) | undefined) {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-brief-check-'));
  const config = await loadConfig(directory, {}, {}, directory, directory);
  const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
  const journal = new Journal(join(directory, 'journal')), store = new RuntimeStore(), deliveries = new DeliveryQueue('s', journal);
  let services!: ActorServices;
  let run: (context: ActorContext) => Promise<void> = async () => {};
  const ensemble = new DynamicEnsemble('s', store, journal, async (prompt, context) => {
    services.definition(context);
    if (prompt === 'start') await run(context); else context.say('done');
  }, {concurrency: 'actor', deliveries, member: owner => catalog.find(owner), handoff: result => services.handoff(result),
    settled: (activity, status) => services.settled(activity, status)});
  services = new ActorServices({projectDir: directory, sessionId: 's', catalog, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
    resources: new Resources(directory, {home: directory, boundary: directory}), getSnapshot: () => store.getSnapshot(),
    getActiveTask: owner => ensemble.getActiveTask(owner), canReceiveMessage: owner => ensemble.canReceiveMessage(owner),
    requireIdle() {}, enqueue: (owner, prompt, source, origin) => ensemble.dispatch(owner, prompt, source, origin),
    pauseBatch: id => ensemble.pauseBatch(id), resumeBatch: id => ensemble.resumeBatch(id), coordinationPath: join(directory, 'coordination.json')});
  if (checker) services.setBriefCheck(checker);
  await services.recover();
  /** Runs one Director turn that makes the given Actor call and returns the call's result. */
  const dispatch = async (input: Record<string, unknown>) => {
    let result: Awaited<ReturnType<ActorServices['execute']>> | undefined;
    run = async context => {result = await services.execute(call(input), context);};
    await ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    return result!;
  };
  /** Runs a sequence of Actor calls inside one Director activity (e.g. blocked call followed by revised call). */
  const dispatchSequence = async (inputs: readonly Record<string, unknown>[]) => {
    const results: Awaited<ReturnType<ActorServices['execute']>>[] = [];
    run = async context => {
      for (let i = 0; i < inputs.length; i++) {
        results.push(await services.execute({id: 'assign-' + i, name: 'Actor', arguments: JSON.stringify(inputs[i])}, context));
      }
    };
    await ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    return results;
  };
  const started = () => store.activities.list().filter(activity => activity.ownerId !== 'logox').map(activity => activity.ownerId).sort();
  return {dispatch, dispatchSequence, started, ensemble, async close() {await ensemble.close(); await services.flush(); await rm(directory, {recursive: true, force: true});}};
}

test('briefCheckNeeded runs only for multi-task batches with dependencies or shared paths, never for single-companion, independent parallel, or resumeTask dispatches', () => {
  const task = (prompt = 'short', extra: Record<string, unknown> = {}) => ({prompt, ...extra});
  // Single-companion dispatches never run the brief check regardless of prompt length or after.
  assert.equal(briefCheckNeeded([task()], tmpdir()), false, 'one short task');
  assert.equal(briefCheckNeeded([task('x'.repeat(3500))], tmpdir()), false, 'one long prompt is not checked');
  assert.equal(briefCheckNeeded([task('short', {after: ['earlier-act'], owns: ['src/a.ts']})], tmpdir()), false, 'single task with after');
  // Resumed tasks are excluded.
  assert.equal(briefCheckNeeded([task('x'.repeat(5000), {resumeTask: 'a1'})], tmpdir()), false, 'a resumed task');
  assert.equal(briefCheckNeeded([task('short', {resumeTask: 'a1', after: ['a0']}), task('short', {resumeTask: 'a2', owns: ['src/a.ts']})], tmpdir()), false, 'two resumed tasks');
  assert.equal(briefCheckNeeded([task('short', {resumeTask: 'a1', owns: ['src/a.ts']}), task('edit src/a.ts', {owns: ['src/a.ts']})], tmpdir()), false, 'only one of them is new');
  assert.equal(briefCheckNeeded([], tmpdir()), false);
  // Independent parallel multi-task batches with no dependencies and disjoint paths skip the check.
  assert.equal(briefCheckNeeded([task('Build engine.'), task('Draw art.')], tmpdir()), false, 'two parallel tasks with no shared paths or deps');
  assert.equal(briefCheckNeeded([task('Edit src/engine.ts', {owns: ['src/engine.ts']}), task('Draw art/pelican.svg', {owns: ['art/pelican.svg']})], tmpdir()), false, 'disjoint paths');
  // Multi-task batches with `after` dependencies are checked.
  assert.equal(briefCheckNeeded([task('Build engine.'), task('Assemble it.', {after: ['engine']})], tmpdir()), true, 'in-batch after dependency');
  assert.equal(briefCheckNeeded([task('Part A.', {after: ['prev-1']}), task('Part B.')], tmpdir()), true, 'external after dependency');
  // Multi-task batches sharing or overlapping workspace paths are checked.
  assert.equal(briefCheckNeeded([task('Update pelican-bike.html animation.'), task('Style pelican-bike.html layout.')], tmpdir()), true, 'same file named in both prompts');
  assert.equal(briefCheckNeeded([task('Edit module', {owns: ['src/']}), task('Inspect src/app.ts')], tmpdir()), true, 'owned directory overlaps path referenced in another prompt');
  assert.equal(briefCheckNeeded([task('Build', {owns: ['src/*.ts']}), task('Verify', {acceptance: ['src/index.ts compiles']})], tmpdir()), true, 'owned glob overlaps acceptance path');
  assert.equal(briefCheckNeeded([task('Write docs/a.md', {acceptance: ['shared/types.ts matches']}), task('Write docs/b.md', {acceptance: ['shared/types.ts exports foo']})], tmpdir()), true, 'shared path in acceptance');
});

test('briefCheck accepts only "skip", and the parameter is described on itself, not in the main description', () => {
  assert.ok(actorSchema.safeParse({tasks: [short('techne')], briefCheck: 'skip'}).success);
  assert.ok(!actorSchema.safeParse({tasks: [short('techne')], briefCheck: 'run'}).success);
  assert.doesNotMatch(ACTOR_DESCRIPTION, /briefCheck/);
  const schema = JSON.stringify(actorSchema.toJSONSchema());
  assert.match(schema, /"briefCheck":\{[^}]*"description":"Set to \\"skip\\"/);
});

test('the check input carries every field of every task and the companions', () => {
  const text = renderBriefCheckInput({companions: ['Techne', 'Kalon'], tasks: [
    {ownerId: 'techne', title: 'Build', prompt: 'Build it.', owns: ['src/a.ts'], acceptance: ['it builds'], after: []},
    {ownerId: 'kalon', title: 'Style', prompt: 'Style it.', owns: [], acceptance: [], after: ['techne']}]});
  for (const part of ['Techne, Kalon', 'Task 1: Build', 'Build it.', '- src/a.ts', '- it builds', 'Task 2: Style', 'Style it.', '- techne']) assert.ok(text.includes(part), part);
});

test('single tasks (even long ones) and independent parallel batches start at once without running the check', {timeout: 10000}, async () => {
  const seen: BriefCheckInput[] = [];
  const f = await fixture(async input => {seen.push(input); return {status: 'clear'};});
  try {
    const singleLong = await f.dispatch({tasks: [short('techne', {prompt: 'x'.repeat(2500)})]});
    assert.equal(seen.length, 0);
    assert.doesNotMatch(singleLong.text, /Brief check/);
    const independent = await f.dispatch({tasks: [short('techne', {owns: ['src/engine.ts']}), short('kalon', {owns: ['art/pelican.svg']})]});
    assert.equal(seen.length, 0);
    assert.doesNotMatch(independent.text, /Brief check/);
    assert.deepEqual(f.started(), ['kalon', 'techne', 'techne']);
  } finally {await f.close();}
});

test('Steer during a brief check lets the check finish but does not dispatch the old assignments', async () => {
  const f = await fixture(async (_, context) => {
    await f.ensemble.injectTaskMessage('logox', 'Wait for revised instructions.', 'steered', undefined, 'queue',
      {activityId: context.activityId, inputKind: 'human'});
    return {status: 'clear'};
  });
  try {
    const result = await f.dispatch({tasks: dependent()});
    assert.deepEqual(f.started(), []);
    assert.equal(result.unexecuted, true);
  } finally {await f.close();}
});

test('two tasks with dependencies are checked once with all fields; clear dispatches them and the receipt says so', {timeout: 10000}, async () => {
  const seen: BriefCheckInput[] = [];
  const f = await fixture(async input => {seen.push(input); return {status: 'clear'};});
  try {
    const result = await f.dispatch({tasks: dependent()});
    assert.equal(result.isError, false);
    assert.equal(seen.length, 1);
    assert.deepEqual([...seen[0]!.companions].sort(), ['Kalon', 'Techne']);
    const techne = seen[0]!.tasks.find(task => task.ownerId === 'techne')!;
    assert.deepEqual([techne.title, techne.prompt, techne.owns, techne.acceptance, techne.after], ['Task for techne', 'Do the techne part.', ['src/a.ts'], ['it builds'], []]);
    assert.deepEqual(seen[0]!.tasks.find(task => task.ownerId === 'kalon')!.after, ['build']);
    assert.match(result.text, /^Brief check: clear\.$/m);
    assert.deepEqual(f.started(), ['kalon', 'techne']);
  } finally {await f.close();}
});

test('two parallel tasks sharing a path in their prompts are checked', {timeout: 10000}, async () => {
  let calls = 0;
  const f = await fixture(async () => {calls++; return {status: 'clear'};});
  try {
    const result = await f.dispatch({tasks: [short('techne', {prompt: 'Animate pelican-bike.html.'}), short('kalon', {prompt: 'Polish art in pelican-bike.html.'})]});
    assert.equal(calls, 1);
    assert.match(result.text, /^Brief check: clear\.$/m);
  } finally {await f.close();}
});

test('blocked: nothing starts, result tells Director to fix briefly without expanding, and the revised dispatch proceeds without a second check', {timeout: 10000}, async () => {
  let calls = 0;
  const gaps = '- Task "Build": references missing input spec.md that no earlier task creates.';
  const f = await fixture(async () => {calls++; return {status: 'blocked', gaps};});
  try {
    const [first, conflict, revised] = await f.dispatchSequence([
      {tasks: dependent()},
      // A deterministic owns conflict on an intermediate retry must not consume the once-per-batch pass.
      {tasks: [short('techne', {owns: ['src/a.ts']}), short('kalon', {owns: ['src/a.ts']})]},
      // Revised dispatch proceeds without invoking the checker a second time.
      {tasks: dependent()},
    ]);
    assert.equal(calls, 1, 'checker runs at most once per batch');
    assert.equal(first!.isError, false);
    assert.equal(first!.text, briefCheckBlocked(gaps));
    assert.match(first!.text, /Fix only the named points briefly—do not expand the briefs—and call Actor again; the revised dispatch will proceed without another check\./);
    assert.equal(conflict!.isError, true);
    assert.match(conflict!.text, /both own the same files/);
    assert.equal(revised!.isError, false);
    assert.ok(revised!.text.includes(BRIEF_CHECK_ALREADY_CHECKED), revised!.text);
    assert.deepEqual(f.started(), ['kalon', 'techne']);

    // A genuinely new batch in a later Director turn gets its own single check.
    const nextBatch = await f.dispatch({tasks: dependent()});
    assert.equal(calls, 2);
    assert.equal(nextBatch.text, briefCheckBlocked(gaps));
  } finally {await f.close();}
});

test('briefCheck "skip" runs no check, says so, and dispatches', {timeout: 10000}, async () => {
  let calls = 0;
  const f = await fixture(async () => {calls++; return {status: 'blocked', gaps: '- x'};});
  try {
    const result = await f.dispatch({tasks: dependent(), briefCheck: 'skip'});
    assert.equal(calls, 0);
    assert.match(result.text, /^Brief check: skipped\.$/m);
    assert.deepEqual(f.started(), ['kalon', 'techne']);
  } finally {await f.close();}
});

test('the owns gate runs before any check and is never skipped: tasks that may run together cannot own the same file', {timeout: 10000}, async () => {
  let calls = 0;
  const f = await fixture(async () => {calls++; return {status: 'clear'};});
  try {
    for (const briefCheck of [undefined, 'skip']) {
      const result = await f.dispatch({tasks: [short('techne', {owns: ['src/a.ts']}), short('kalon', {owns: ['src/']})], ...(briefCheck ? {briefCheck} : {})});
      assert.equal(result.isError, true);
      assert.match(result.text, /^Nothing was dispatched: tasks that may run at the same time both own the same files\.$/m);
      assert.match(result.text, /^- techne and kalon both own src\/a\.ts$/m);
      assert.deepEqual(f.started(), []);
    }
    assert.equal(calls, 0, 'the brief check never ran');
    const ordered = await f.dispatch({tasks: [short('techne', {id: 'first', owns: ['src/a.ts']}), short('kalon', {owns: ['src/'], after: ['first']})]});
    assert.equal(ordered.isError, false, 'ordered with after: dispatched');
  } finally {await f.close();}
});

test('a failed or stalled check never blocks: failed outcome, throw, worker stall, or timeout all dispatch with the failure line', {timeout: 10000}, async () => {
  for (const checker of [
    async (): Promise<BriefCheckOutcome> => ({status: 'failed', reason: 'provider unavailable'}),
    async (): Promise<BriefCheckOutcome> => ({status: 'failed', reason: 'timed out'}),
    async (): Promise<BriefCheckOutcome> => {throw new Error('boom');},
  ]) {
    const f = await fixture(checker);
    try {
      const result = await f.dispatch({tasks: dependent()});
      assert.equal(result.isError, false);
      assert.match(result.text, /^Brief check: failed \((?:provider unavailable|timed out|boom)\); dispatched without it\.$/m);
      assert.deepEqual(f.started(), ['kalon', 'techne']);
    } finally {await f.close();}
  }

  // Real Tools.runBriefCheck with a stalled (hung) provider times out cleanly and lets dispatch proceed.
  assert.ok(BRIEF_CHECK_TIMEOUT_MS > 0);
  const hung = await checkRun(async (_req, _turn, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {once: true});
  }));
  const f = await fixture((input, ctx) => hung.tools.runBriefCheck(input, {...ctx, sessionId: 's'}, 40));
  try {
    const result = await f.dispatch({tasks: dependent()});
    assert.equal(result.isError, false);
    assert.match(result.text, /^Brief check: failed \(timed out\); dispatched without it\.$/m);
    assert.deepEqual(f.started(), ['kalon', 'techne']);
  } finally {
    await f.close();
    await hung.done();
  }

  // Real Tools.runBriefCheck where the worker stalls at BRIEF_CHECK_MAX_TURNS also lets dispatch proceed.
  const stalled = await checkRun(() => ({name: 'Read', args: {file_path: 'spec.md'}}));
  const fStalled = await fixture((input, ctx) => stalled.tools.runBriefCheck(input, {...ctx, sessionId: 's'}));
  try {
    const result = await fStalled.dispatch({tasks: dependent()});
    assert.equal(result.isError, false);
    assert.match(result.text, /^Brief check: failed \(.+\); dispatched without it\.$/m);
    assert.deepEqual(fStalled.started(), ['kalon', 'techne']);
  } finally {
    await fStalled.close();
    await stalled.done();
  }
});

test('without a checker (minimal setups) nothing is checked and no line is added', {timeout: 10000}, async () => {
  const f = await fixture(undefined);
  try {
    const result = await f.dispatch({tasks: dependent()});
    assert.doesNotMatch(result.text, /Brief check/);
    assert.deepEqual(f.started(), ['kalon', 'techne']);
  } finally {await f.close();}
});

/** The Tools side: a real read-only worker run against a scripted provider. */
async function checkRun(script: (request: {system: string; tools: readonly string[]; messages: readonly ModelMessage[]; maxTokens?: number}, turn: number, signal: AbortSignal) => {name: string; args: unknown} | Promise<{name: string; args: unknown}>) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-brief-check-'));
  await writeFile(join(cwd, 'spec.md'), 'The spec.\n');
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  const requests: {system: string; tools: readonly string[]; messages: readonly ModelMessage[]; maxTokens?: number}[] = [];
  const provider: AutomaProvider = {async respond(request: ModelRequest, _onDelta, signal) {
    const shown = {system: request.system, tools: request.tools.map(tool => tool.name), messages: [...request.messages], ...(request.maxTokens !== undefined ? {maxTokens: request.maxTokens} : {})};
    requests.push(shown);
    const step = await script(shown, requests.length - 1, signal);
    return {message: {role: 'assistant', text: '', toolCalls: [{id: 'call_' + requests.length, name: step.name, arguments: JSON.stringify(step.args)}]}, stop: 'tools', usage: {input: 7, output: 3}};
  }};
  const asked: string[] = [], efforts: (ThinkingEffort | undefined)[] = [], charged: [string, string][] = [];
  tools.setAutomaEnvironment({retries: () => 0, resolveModel: (_preferred, _vision, route, effort) => {asked.push(route); efforts.push(effort); return {provider, model: 'mock/' + route, route};},
    charge: (context, _usage, model) => {charged.push([context.ownerId, model]);}});
  const context: ActorContext = {sessionId: 's', activityId: 'act', ownerId: 'logox', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {throw new Error('Unexpected approval');}};
  const input: BriefCheckInput = {companions: ['Techne'], tasks: [{ownerId: 'techne', title: 'Build', prompt: 'Build it per spec.md.', owns: [], acceptance: [], after: []}]};
  return {cwd, tools, requests, asked, efforts, charged, context, input, async done() {await rm(getScratchpadDir(cwd, 's'), {recursive: true, force: true}); await rm(cwd, {recursive: true, force: true});}};
}

test('the check worker is read-only on the code model: it offers Read, Glob and Grep, refuses a Write call, and charges the dispatcher', {timeout: 10000}, async () => {
  const f = await checkRun((_request, turn) => turn === 0 ? {name: 'Write', args: {file_path: 'spec.md', content: 'overwritten'}}
    : turn === 1 ? {name: 'Read', args: {file_path: 'spec.md'}}
    : {name: 'Finish', args: {status: 'done', summary: 'Techne builds it per spec.md.'}});
  try {
    const outcome = await f.tools.runBriefCheck(f.input, f.context);
    assert.deepEqual(outcome, {status: 'clear'});
    assert.deepEqual(f.requests[0]!.tools, ['Read', 'Glob', 'Grep', 'Finish']);
    assert.equal(f.requests[0]!.system, BRIEF_CHECK_SYSTEM_PROMPT);
    assert.match(String(f.requests[0]!.messages[0]!.text), /Build it per spec\.md\./);
    assert.deepEqual([...new Set(f.asked)], ['code'], 'the code model is asked for');
    const refused = f.requests[1]!.messages.flatMap(message => message.role === 'tool' ? [message] : [])[0]!;
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Tool `Write` is not available to a worker\. Available: Read, Glob, Grep\./);
    assert.equal(await readFile(join(f.cwd, 'spec.md'), 'utf8'), 'The spec.\n', 'nothing was written');
    assert.ok(f.charged.length >= 3 && f.charged.every(entry => entry[0] === 'logox' && entry[1] === 'mock/code'), 'usage is charged to the dispatcher on the code model');
  } finally {await f.done();}
});

test('the check worker reports gaps through Finish blocked, and a failed worker is a failed outcome that never throws', {timeout: 10000}, async () => {
  const blocked = await checkRun(() => ({name: 'Finish', args: {status: 'blocked', summary: 'gaps', question: '1. Task "Build": "the format" is undefined.'}}));
  try {
    assert.deepEqual(await blocked.tools.runBriefCheck(blocked.input, blocked.context), {status: 'blocked', gaps: '1. Task "Build": "the format" is undefined.'});
  } finally {await blocked.done();}
  const failed = await checkRun(() => ({name: 'Finish', args: {status: 'failed', summary: 'could not read the repository'}}));
  try {
    assert.deepEqual(await failed.tools.runBriefCheck(failed.input, failed.context), {status: 'failed', reason: 'could not read the repository'});
  } finally {await failed.done();}
  const crashed = await checkRun(() => {throw new Error('provider exploded');});
  try {
    const outcome = await crashed.tools.runBriefCheck(crashed.input, crashed.context);
    assert.equal(outcome.status, 'failed');
  } finally {await crashed.done();}
});

test('brief check workspace facts include project listing and named-path existence, skip ignored folders, and respect the bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-brief-facts-'));
  const empty = await mkdtemp(join(tmpdir(), 'logox-brief-empty-'));
  try {
    await mkdir(join(root, 'src', 'nested'), {recursive: true});
    await mkdir(join(root, 'node_modules', 'pkg'), {recursive: true});
    await mkdir(join(root, '.git'), {recursive: true});
    await mkdir(join(root, 'dist'), {recursive: true});
    await writeFile(join(root, 'spec.md'), 'spec\n');
    await writeFile(join(root, 'src', 'app.ts'), 'export {};\n');
    await writeFile(join(root, 'src', 'nested', 'deep.ts'), 'export {};\n');
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'ignored\n');
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(root, 'dist', 'app.js'), 'compiled\n');
    const tasks = [{
      ownerId: 'techne', title: 'Build',
      prompt: 'Follow spec.md and `rig-contract.md`. Inspect src/ and never touch ../outside.md.',
      owns: ['src/app.ts', 'src/missing.ts'],
      acceptance: ['src/nested/deep.ts compiles'], after: [],
    }];
    const workspace = await inspectBriefCheckWorkspace(root, tasks);
    const rendered = renderBriefCheckInput({companions: ['Techne'], tasks, workspace});
    assert.match(rendered, /## Project files \(authoritative\)/);
    for (const expected of ['- spec.md', '- src/', '- src/app.ts', '- src/nested/', '- src/nested/deep.ts']) {
      assert.ok(rendered.includes(expected), expected + '\n' + rendered);
    }
    assert.doesNotMatch(rendered, /node_modules|\.git|dist/);
    assert.match(rendered, /## Named paths/);
    assert.match(rendered, /- spec\.md: exists/);
    assert.match(rendered, /- rig-contract\.md: missing/);
    assert.match(rendered, /- src\/: exists \(directory\)/);
    assert.match(rendered, /- src\/app\.ts: exists/);
    assert.match(rendered, /- src\/missing\.ts: missing/);
    assert.match(rendered, /- \.\.\/outside\.md: outside project root/);

    // Bounding: when more entries exist than the limit, the listing is truncated cleanly.
    for (let i = 0; i < 10; i++) await writeFile(join(root, `extra-${i}.txt`), 'x\n');
    const bounded = await inspectBriefCheckWorkspace(root, tasks, 4);
    assert.equal(bounded.files.length, 4);
    assert.equal(bounded.truncated, true);
    assert.match(renderBriefCheckInput({companions: ['Techne'], tasks, workspace: bounded}), /truncated at 4 paths/);

    // Empty project folder is reported explicitly as empty.
    const emptyWs = await inspectBriefCheckWorkspace(empty, tasks);
    assert.deepEqual(emptyWs.files, []);
    assert.match(renderBriefCheckInput({companions: ['Techne'], tasks, workspace: emptyWs}), /\(empty directory\)/);
  } finally {
    await rm(root, {recursive: true, force: true});
    await rm(empty, {recursive: true, force: true});
  }
});

test('checker path confinement refuses Read, Glob and Grep paths outside the project root', {timeout: 10000}, async () => {
  const outsideDir = await mkdtemp(join(tmpdir(), 'logox-brief-outside-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  await writeFile(outsideFile, 'OUTSIDE_SECRET_CONTENT\n');
  const f = await checkRun((_request, turn) => {
    if (turn === 0) return {name: 'Read', args: {file_path: outsideFile}};
    if (turn === 1) return {name: 'Glob', args: {pattern: '**/*', path: '..'}};
    if (turn === 2) return {name: 'Grep', args: {pattern: 'OUTSIDE', path: outsideDir}};
    return {name: 'Finish', args: {status: 'done', summary: 'Checked in-root only.'}};
  });
  try {
    await f.tools.runBriefCheck(f.input, f.context);
    const toolMsgs = f.requests.at(-1)!.messages.filter(m => m.role === 'tool');
    assert.equal(toolMsgs.length, 3);
    for (const msg of toolMsgs) {
      assert.equal(msg.isError, true);
      assert.match(msg.text, /outside the project root/);
      assert.doesNotMatch(msg.text, /OUTSIDE_SECRET_CONTENT/);
    }
    // The initial user message also carries the project listing and named path existence.
    const firstUser = f.requests[0]!.messages[0]!.text;
    assert.match(firstUser, /## Project files \(authoritative\)/);
    assert.match(firstUser, /- spec\.md: exists/);
  } finally {
    await f.done();
    await rm(outsideDir, {recursive: true, force: true});
  }
});

test('effort override: brief check requests low effort and modest token budget even when session effort is high', {timeout: 15000}, async () => {
  // Unit check: runBriefCheck passes 'low' to resolveModel and sets BRIEF_CHECK_MAX_TOKENS.
  const unit = await checkRun(() => ({name: 'Finish', args: {status: 'done', summary: 'ok'}}));
  try {
    assert.deepEqual(await unit.tools.runBriefCheck(unit.input, unit.context), {status: 'clear'});
    assert.deepEqual(unit.efforts, ['low']);
    assert.equal(unit.requests[0]!.maxTokens, BRIEF_CHECK_MAX_TOKENS);
  } finally {await unit.done();}

  // Integration check through createTestApplication + request assembly + real ProviderRegistry/http provider.
  const sse = (chunk: unknown) => 'data: ' + JSON.stringify(chunk) + '\n\n';
  const finishResponse = () => new Response(
    sse({choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'c1', type: 'function', function: {name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'all clear'})}}]}, finish_reason: 'tool_calls'}]}) +
    sse({choices: [], usage: {prompt_tokens: 10, completion_tokens: 4}}) + 'data: [DONE]\n\n',
    {status: 200, headers: {'content-type': 'text/event-stream'}});

  for (const scenario of [
    {label: 'deepseek with low level', model: 'deepseek-flash', levels: undefined, expectedEffort: 'low'},
    {label: 'model whose minimal non-zero level is medium', model: 'deepseek-flash', levels: ['auto', 'off', 'medium', 'high'] as ThinkingEffort[], expectedEffort: 'medium'},
  ]) {
    const cwd = await mkdtemp(join(tmpdir(), 'logox-brief-effort-'));
    const bodies: Record<string, unknown>[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return finishResponse();
    };
    const config = await loadConfig(cwd, {
      permissions: {mode: 'creative'},
      provider: {name: 'deepseek', model: scenario.model, thinking_effort: 'high'},
      providers: {deepseek: {base_url: 'http://127.0.0.1:7777/v1'}},
      models: {['deepseek/' + scenario.model]: {context_window: 64000, ...(scenario.levels ? {thinking_levels: scenario.levels} : {})}},
      kernel: {max_retries: 0},
    }, {}, cwd, cwd);
    const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, env: {DEEPSEEK_API_KEY: 'test-key'}, authPath: join(cwd, 'auth.json'), fetcher, sessionId: 'effort-session'});
    try {
      const ctx: ActorContext = {sessionId: 'effort-session', activityId: 'act-1', ownerId: 'logox', history: [], signal: new AbortController().signal,
        report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {throw new Error('Unexpected');}};
      const outcome = await app.tools.runBriefCheck({companions: ['Techne'], tasks: [{ownerId: 'techne', title: 'Build', prompt: 'Do it.', owns: [], acceptance: [], after: []}]}, ctx);
      assert.deepEqual(outcome, {status: 'clear'}, scenario.label);
      assert.equal(bodies.length, 1, scenario.label);
      assert.equal(bodies[0]!.reasoning_effort, scenario.expectedEffort, scenario.label);
      assert.equal(bodies[0]!.max_tokens, BRIEF_CHECK_MAX_TOKENS, scenario.label);
    } finally {
      await app.close();
      await rm(cwd, {recursive: true, force: true, maxRetries: 20, retryDelay: 25});
    }
  }
});

test('turn cap restricts the final turn to Finish and prevents exceeding the cap', {timeout: 10000}, async () => {
  // Model inspects until the final turn offers only Finish, then finishes with what it has.
  const capped = await checkRun(request => request.tools.includes('Read')
    ? {name: 'Read', args: {file_path: 'spec.md'}}
    : {name: 'Finish', args: {status: 'done', summary: 'Finished at cap.'}});
  try {
    const outcome = await capped.tools.runBriefCheck(capped.input, capped.context);
    assert.deepEqual(outcome, {status: 'clear'});
    assert.equal(capped.requests.length, BRIEF_CHECK_MAX_TURNS);
    for (let i = 0; i < BRIEF_CHECK_MAX_TURNS - 1; i++) assert.deepEqual(capped.requests[i]!.tools, ['Read', 'Glob', 'Grep', 'Finish']);
    const last = capped.requests.at(-1)!;
    assert.deepEqual(last.tools, ['Finish']);
    assert.ok(last.messages.some(m => m.text.includes(BRIEF_CHECK_TURN_CAP_REMINDER)), 'final turn includes turn-cap reminder');
  } finally {await capped.done();}

  // A stubborn model that never calls Finish still stops at BRIEF_CHECK_MAX_TURNS instead of looping.
  const stubborn = await checkRun(() => ({name: 'Read', args: {file_path: 'spec.md'}}));
  try {
    const outcome = await stubborn.tools.runBriefCheck(stubborn.input, stubborn.context);
    assert.equal(stubborn.requests.length, BRIEF_CHECK_MAX_TURNS);
    assert.equal(outcome.status, 'failed');
  } finally {await stubborn.done();}
});

test('Actor card shows the live brief-check progress line while pending, hides on completion, and cancelling stops the check cleanly', {timeout: 10000}, async () => {
  // 1. Timeline rendering of the pending Actor brief-check card + live clock decoration.
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Build it.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  const id = steps.tool({id: 'actor-1', name: 'Actor', arguments: JSON.stringify({tasks: [short('techne'), short('kalon')]})});
  steps.start(id);
  const startedAt = Date.now() - 42_000;
  steps.briefCheck(id, {startedAt, detail: 'thinking'});
  const thinkingRows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  const thinkingRow = thinkingRows.find(row => row.messageId === id);
  assert.ok(thinkingRow, 'Actor card is visible while brief check runs');
  assert.match(rowText(thinkingRow), /Actor\(techne, kalon\) · Checking briefs · 0:4\d · thinking/);
  assert.ok(thinkingRow.controls?.some(control => control.action.kind === 'stop_actor'), 'pending brief check exposes Stop control');
  // Live clock decoration advances the m:ss slot in place without rebuilding rows.
  const ticked = decorateRow(thinkingRow, startedAt + 47_000, false);
  assert.match(rowText(ticked), /Checking briefs · 0:47 · thinking/);

  // Updating to latest tool replaces "thinking" with the tool title.
  steps.briefCheck(id, {startedAt, detail: 'Read rig-contract.md'});
  const toolRow = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null).find(row => row.messageId === id);
  assert.ok(toolRow);
  assert.match(rowText(toolRow), /Checking briefs · 0:4\d · Read rig-contract\.md/);

  // Once the brief check finishes and the Actor step completes, the hidden Actor tool card disappears again.
  steps.briefCheck(id, undefined);
  steps.finish(id, 'completed', 'Actor\nDispatched');
  assert.equal(buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null).find(row => row.messageId === id), undefined);

  // 2. Cancelling via AbortSignal (Esc) and via killActiveProcess (Stop button) both abort the check and dispatch nothing.
  for (const mode of ['abort', 'stop-tool'] as const) {
    let checkerAborted = false;
    let release!: () => void;
    const entered = new Promise<void>(resolve => {release = resolve;});
    const reported: (string | undefined)[] = [];
    const directory = await mkdtemp(join(tmpdir(), 'logox-brief-cancel-'));
    try {
      const config = await loadConfig(directory, {}, {}, directory, directory);
      const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
      const journal = new Journal(join(directory, 'journal')), s = new RuntimeStore(), deliveries = new DeliveryQueue('s', journal);
      let services!: ActorServices;
      const ensemble = new DynamicEnsemble('s', s, journal, async () => {}, {concurrency: 'actor', deliveries, member: owner => catalog.find(owner)});
      services = new ActorServices({projectDir: directory, sessionId: 's', catalog, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
        resources: new Resources(directory, {home: directory, boundary: directory}), getSnapshot: () => s.getSnapshot(),
        getActiveTask: owner => ensemble.getActiveTask(owner), canReceiveMessage: owner => ensemble.canReceiveMessage(owner),
        requireIdle() {}, enqueue: (owner, prompt, source, origin) => ensemble.dispatch(owner, prompt, source, origin),
        pauseBatch: id => ensemble.pauseBatch(id), resumeBatch: id => ensemble.resumeBatch(id), coordinationPath: join(directory, 'coordination.json')});
      services.setBriefCheck(async (_input, ctx) => {
        ctx.reportBriefCheck?.({startedAt: Date.now(), detail: 'thinking'});
        release();
        return await new Promise<BriefCheckOutcome>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {checkerAborted = true; reject(ctx.signal.reason ?? new Error('aborted'));}, {once: true});
        });
      });
      await services.recover();
      const controller = new AbortController();
      const ctx: ActorContext = {sessionId: 's', activityId: 'director-1', ownerId: 'logox', history: [], signal: controller.signal,
        reportBriefCheck: status => {reported.push(status?.detail);},
        report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {return true;}};
      const execPromise = services.execute(call({tasks: dependent()}), ctx);
      await entered;
      if (mode === 'abort') {
        controller.abort(new Error('User cancelled'));
        await assert.rejects(execPromise);
      } else {
        assert.equal(killActiveProcess('assign', 'Stopped by user', 'user', 's'), true);
        const result = await execPromise;
        assert.equal(result.isError, true);
        assert.equal(result.text, BRIEF_CHECK_STOPPED_TEXT);
      }
      assert.equal(checkerAborted, true, mode + ' aborts the brief check worker');
      assert.equal(reported[0], 'thinking');
      assert.equal(reported.at(-1), undefined, 'progress is cleared on cancel');
      assert.deepEqual(s.activities.list(), [], 'nothing was dispatched');
      await ensemble.close();
      await services.flush();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }
});
