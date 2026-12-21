import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeStore} from '../src/runtime/store.js';
import {executeListActors} from '../src/tools/coordination/ListActorsTool/ListActorsTool.js';
import {ActorServices} from '../src/actors/services.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {Resources} from '../src/resources/manager.js';
import {Journal} from '../src/store/journal.js';
import {loadConfig} from '../src/config/config.js';
import type {ActorContext} from '../src/actors/ensemble.js';
import {EnsembleRuntime} from '../src/actors/ensemble.js';
import {createAgent} from '../src/kernel/agent.js';
import {composeBaseSystemPrompt, PROMPT_CACHE_BOUNDARY} from '../src/prompts/boundary.js';
import {createRuntimeContextMessage} from '../src/runtime/context-updates.js';
import {anthropicSystem, systemText} from '../src/providers/http.js';
import {canonicalJson} from '../src/kernel/execution-recovery.js';
import {resolveProviderCapabilities} from '../src/providers/capabilities.js';
import {Mcp} from '../src/extensions/mcp.js';
import {builtinToolRegistrations} from '../src/tools/catalog.js';
import {canonicalToolName} from '../src/tools/types.js';
import {Tools, toolDefinitions} from '../src/tools/index.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {synopsisBlock} from '../src/context/synopsis.js';

function activity(store: RuntimeStore, id: string, owner: string, status: 'running' | 'waiting_input' | 'queued' | 'paused' | 'completed', formal = true) {
  store.activities.create({sessionId: 's', activityId: id, ownerId: owner, kind: owner === 'logox' ? 'director' : 'actor',
    title: id, status, stage: 'Current operation', detail: 'Private task instructions',
    inputKind: formal ? 'director' : 'human', rootActivityId: formal ? 'root' : 'direct-root', ...(formal ? {parentActivityId: 'root'} : {})});
}
function context(activityId = 'root', ownerId = 'logox'): ActorContext {
  return {sessionId: 's', activityId, ownerId, rootActivityId: activityId, history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {return false;}};
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-facts-'));
  const config = await loadConfig(directory, {}, {}, directory, directory);
  const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
  const store = new RuntimeStore();
  const services = new ActorServices({projectDir: directory, sessionId: 's', catalog, config, journal: new Journal(join(directory, 'journal')),
    registry: new ProviderRegistry(config, {}), resources: new Resources(directory, {home: directory, boundary: directory}),
    requireIdle() {}, enqueue() {throw new Error('Facts must not schedule work');}, getSnapshot: () => store.getSnapshot()});
  const facts = (ctx = context()): string => {
    const project = Reflect.get(services, 'facts');
    assert.equal(typeof project, 'function', 'ActorServices must expose the same resident facts used in requests');
    return Reflect.apply(project, services, [ctx]) as string;
  };
  return {store, services, facts, async close() {await services.flush(); await rm(directory, {recursive: true, force: true});}};
}

test('ListActors discovers dynamic roles and reports waiting, queued and paused work as non-idle', () => {
  const store = new RuntimeStore();
  activity(store, 'waiting', 'scout', 'waiting_input'); activity(store, 'queued', 'techne', 'queued'); activity(store, 'paused', 'kalon', 'paused');
  const data = JSON.parse(executeListActors({}, {caller: 'logox', getSnapshot: () => store.getSnapshot(), roles: {scout: {name: 'Scout'}}}).text);
  assert.equal(data.actors.find((item: {id: string}) => item.id === 'scout')?.activityStatus, 'waiting_input');
  assert.equal(data.actors.find((item: {id: string}) => item.id === 'techne')?.activityStatus, 'queued');
  assert.equal(data.actors.find((item: {id: string}) => item.id === 'kalon')?.activityStatus, 'paused');
  assert.ok(data.actors.every((item: {status: string}) => item.status !== 'idle'));
});

test('ListActors separates the displayed task model from an idle forecast, including after fallback', () => {
  const store = new RuntimeStore();
  const initial = {provider: 'lab', model: 'cedar'}, fallback = {provider: 'lab', model: 'ash'};
  const roster = {caller: 'logox', getSnapshot: () => store.getSnapshot(), idleModel: () => initial};
  const row = () => JSON.parse(executeListActors({}, roster).text).actors.find((item: {id: string}) => item.id === 'kalon');
  assert.equal(row().nextModel, 'lab/cedar');
  activity(store, 'review', 'kalon', 'running');
  const unknown = row();
  assert.equal(unknown.taskModel, undefined);
  assert.equal(unknown.nextModel, undefined);
  store.activities.update('s', 'review', {taskModel: {initial, actual: initial, inherited: false, switched: false, phase: 'ready'}});
  assert.equal(row().taskModel, 'lab/cedar');
  store.activities.update('s', 'review', {taskModel: {initial, actual: fallback, inherited: false, switched: true, phase: 'ready'}});
  const switched = row();
  assert.equal(switched.taskModel, 'lab/ash');
  assert.equal(switched.switchedFrom, 'lab/cedar');
  store.activities.update('s', 'review', {status: 'completed'});
  const idle = row();
  assert.equal(idle.activityId, 'review');
  assert.equal(idle.taskModel, 'lab/ash');
  assert.equal(idle.nextModel, 'lab/cedar');
  assert.match(executeListActors({}, roster).text, /No change/);
  activity(store, 'next', 'kalon', 'queued');
  assert.equal(row().taskModel, undefined, 'never associate the last result with a queued assignment');
});

test('ListActors includes recent completed tool outcomes without private output, for the Director and for companions alike', () => {
  const store = new RuntimeStore(); activity(store, 'child', 'techne', 'running');
  store.message('s', 'techne', 'assistant', 'Private output', {activityId: 'child', kind: 'tool',
    step: {title: 'Read', callId: 'read-1', state: 'completed', elapsedMs: 3}});
  const director = JSON.parse(executeListActors({}, {caller: 'logox', getSnapshot: () => store.getSnapshot()}).text).actors.find((item: {id: string}) => item.id === 'techne');
  assert.equal(director.recentTools?.[0]?.callId, 'read-1');
  assert.equal(director.recentTools?.[0]?.state, 'completed');
  assert.ok(!JSON.stringify(director).includes('Private output'));
  const peer = JSON.parse(executeListActors({}, {caller: 'kalon', getSnapshot: () => store.getSnapshot()}).text).actors.find((item: {id: string}) => item.id === 'techne');
  // Companions no longer get a per-request roster, so ListActors gives them the same detail.
  assert.equal(peer.recentTools?.[0]?.callId, 'read-1'); assert.equal(peer.activityId, 'child');
  assert.ok(!JSON.stringify(peer).includes('Private output'));
});

test('ListActors shows status, task title, owned files, running tool and held-report progress, and is callable by companions', async () => {
  const f = await fixture();
  try {
    f.store.activities.create({sessionId: 's', activityId: 'child', ownerId: 'techne', kind: 'actor', title: 'child', taskTitle: 'Rig the pedals', ownedFiles: ['src/a.ts'],
      status: 'running', stage: 'Current operation', detail: '', inputKind: 'director', rootActivityId: 'root', parentActivityId: 'root'});
    f.store.message('s', 'techne', 'assistant', '', {activityId: 'child', kind: 'tool', step: {title: 'Shell · npm test', callId: 's1', state: 'running', elapsedMs: 0}});
    activity(f.store, 'late', 'aletheia', 'running');
    const delivery = {id: 'r', sessionId: 's', status: 'pending', time: 1, ownerId: 'logox', source: 'kalon', sourceActivityId: 'k', rootActivityId: 'root', kind: 'report', inputKind: 'actor', text: 'done', hold: 'root'} as never;
    for (const caller of ['logox', 'kalon']) {
      const result = await f.services.execute({id: 'c', name: 'ListActors', arguments: '{}'}, context('x', caller));
      assert.equal(result.isError, false, caller + ': ' + result.text);
      const techne = JSON.parse(result.text).actors.find((item: {id: string}) => item.id === 'techne');
      assert.equal(techne.activityStatus, 'running'); assert.equal(techne.taskTitle, 'Rig the pedals');
      assert.deepEqual(techne.ownedFiles, ['src/a.ts']); assert.equal(techne.currentTool, 'Shell · npm test');
    }
    const direct = JSON.parse(executeListActors({}, {caller: 'logox', getSnapshot: () => f.store.getSnapshot(), deliveries: () => [delivery]}).text);
    assert.match(direct.heldReports, /^Reported 1\/3; still running: /);
  } finally {await f.close();}
});

test('ListActors retains terminal tool evidence without presenting a completed task as executing', () => {
  const store = new RuntimeStore(); activity(store, 'finished', 'techne', 'completed');
  store.message('s', 'techne', 'assistant', 'Recorded result', {activityId: 'finished', kind: 'tool',
    step: {title: 'Read', callId: 'completed-read', state: 'completed', elapsedMs: 2}});
  store.message('s', 'techne', 'assistant', 'Old incomplete step', {activityId: 'finished', kind: 'tool',
    step: {title: 'Shell', callId: 'stale-shell', state: 'running', elapsedMs: 0}});
  const actor = JSON.parse(executeListActors({}, {caller: 'logox', getSnapshot: () => store.getSnapshot()}).text).actors.find((item: {id: string}) => item.id === 'techne');
  assert.equal(actor.status, 'idle'); assert.equal(actor.activityStatus, 'completed');
  assert.equal(actor.activityId, 'finished'); assert.equal(actor.currentTool, undefined);
  assert.equal(actor.recentTools[0].callId, 'completed-read');
});

test('solo Director and direct Actor conversations produce no resident roster or empty-section notice', async () => {
  const f = await fixture();
  try {
    assert.equal(f.facts(), '');
    activity(f.store, 'direct', 'techne', 'running', false);
    assert.equal(f.facts(), '');
    activity(f.store, 'closed-old', 'kalon', 'completed');
    assert.equal(f.facts(context('new-human-root')), '');
    assert.equal(f.facts(context('root', 'techne')), '');
  } finally {await f.close();}
});

test('resident facts distinguish tool completion from task acceptance', async () => {
  const f = await fixture();
  try {
    activity(f.store, 'child', 'techne', 'running');
    f.store.message('s', 'techne', 'assistant', 'Tests passed according to Actor', {activityId: 'child'});
    for (let index = 0; index < 6; index++) f.store.message('s', 'techne', 'assistant', 'Large private result body', {activityId: 'child', kind: 'tool',
      step: {title: 'Read', callId: 'read-' + index, state: 'completed', elapsedMs: index}});
    const text = f.facts();
    const data = JSON.parse(text.slice(text.indexOf('\n') + 1));
    const child = data.tasks.find((item: {activityId: string}) => item.activityId === 'child');
    assert.deepEqual(Object.keys(child).sort(), ['activityId', 'ownerId', 'status'], 'the record has no live subtitle');
    assert.equal(child.status, 'running');
    assert.ok(!text.includes('Tests passed according to Actor'));
    assert.ok(!text.includes('Large private result body')); assert.ok(!text.includes('Private task instructions'));
    assert.equal(f.facts(), text, 'an unchanged ensemble produces identical text, so no new record is written');
    f.store.message('s', 'techne', 'assistant', 'More work', {activityId: 'child', kind: 'tool', step: {title: 'Read', callId: 'read-9', state: 'completed', elapsedMs: 1}});
    assert.equal(f.facts(), text, 'tool activity is not a change in who is doing what');
    f.store.activities.update('s', 'child', {status: 'completed'});
    assert.notEqual(f.facts(), text, 'a status change is');
    assert.ok(!f.facts().includes('Tests passed according to Actor'), 'a finished task shows no subtitle');
    const roster = JSON.parse(executeListActors({}, {caller: 'logox', getSnapshot: () => f.store.getSnapshot()}).text).actors.find((item: {id: string}) => item.id === 'techne');
    assert.equal(roster.recentTools.at(-1).callId, 'read-9', 'detail is still available through ListActors');
  } finally {await f.close();}
});

test('resident facts bound large ensembles without hiding the count of additional relevant work', async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 12; index++) activity(f.store, 'child-' + index, 'dynamic-' + index, 'queued');
    const text = f.facts(); const data = JSON.parse(text.slice(text.indexOf('\n') + 1));
    assert.equal(data.tasks.length, 8); assert.equal(data.additionalTasks, 4);
    assert.equal(data.tasks[0].status, 'queued');
  } finally {await f.close();}
});

test('the companion record is empty when solo and lists active peers with task title and owned files only', async () => {
  const f = await fixture();
  try {
    activity(f.store, 'techne-1', 'techne', 'running');
    assert.equal(f.facts(context('techne-1', 'techne')), '');

    activity(f.store, 'kalon-idle', 'kalon', 'completed');
    assert.equal(f.facts(context('techne-1', 'techne')), '');

    f.store.activities.create({
      sessionId: 's',
      activityId: 'kalon-active',
      ownerId: 'kalon',
      kind: 'actor',
      title: 'Kalon · 审美官',
      taskTitle: 'Refine palette tokens',
      status: 'running',
      stage: '处理中',
      detail: 'Check contrast ratios',
      inputKind: 'director',
      rootActivityId: 'root',
      parentActivityId: 'root',
    });
    f.store.message('s', 'kalon', 'assistant', '', {
      activityId: 'kalon-active',
      kind: 'tool',
      step: {
        title: 'Edit · src/tui/theme.ts',
        callId: 'edit-1',
        state: 'completed',
        elapsedMs: 12,
        call: {id: 'edit-1', name: 'Edit', arguments: JSON.stringify({file_path: 'src\\tui\\theme.ts', old_string: 'a', new_string: 'b'})},
      },
    });
    f.store.message('s', 'kalon', 'assistant', '', {
      activityId: 'kalon-active',
      kind: 'tool',
      step: {
        title: 'Read · docs/design.md',
        callId: 'read-1',
        state: 'completed',
        elapsedMs: 5,
        call: {id: 'read-1', name: 'Read', arguments: JSON.stringify({file_path: 'docs/design.md'})},
      },
    });
    f.store.message('s', 'kalon', 'assistant', '', {
      activityId: 'kalon-active',
      kind: 'tool',
      step: {
        title: 'Shell · npm test',
        callId: 'shell-1',
        state: 'running',
        elapsedMs: 200,
      },
    });

    const roster = f.facts(context('techne-1', 'techne'));
    assert.match(roster, /^\[Ensemble record, written after your context was folded or the session restarted:/);
    assert.match(roster, /^- kalon \(running\): Refine palette tokens$/m);
    assert.ok(!roster.includes('处理中') && !roster.includes('files:') && !roster.includes('running: Shell'), 'no live subtitle, files or running tool');

    f.store.activities.update('s', 'kalon-active', {status: 'completed'});
    assert.equal(f.facts(context('techne-1', 'techne')), '');
  } finally {await f.close();}
});

test('Actor dispatch with title preserves natural prompt without task-book headers, sets taskTitle, and renders Main Title · SubTitle while running and Main Title on completion', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-actor-title-'));
  const config = await loadConfig(directory, {}, {}, directory, directory);
  const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
  const store = new RuntimeStore();
  const journal = new Journal(join(directory, 'journal'));
  const {EnsembleRuntime} = await import('../src/actors/ensemble.js');
  const {buildStageRows} = await import('../src/tui/timeline/stage.js');

  let receivedPrompt = '';
  let runningContext!: ActorContext;
  let startedResolve!: () => void;
  const started = new Promise<void>(resolve => {startedResolve = resolve;});
  let finishResolve!: () => void;
  const finishGate = new Promise<void>(resolve => {finishResolve = resolve;});

  const ensemble = new EnsembleRuntime('s', store, journal, async (prompt, ctx) => {
    receivedPrompt = prompt;
    runningContext = ctx;
    startedResolve();
    await finishGate;
    ctx.say('Completed token audit.');
  });

  let dispatchedHandle!: import('../src/actors/ensemble.js').TaskHandle;
  const services = new ActorServices({projectDir: directory,
    sessionId: 's',
    catalog,
    config,
    journal,
    registry: new ProviderRegistry(config, {}),
    resources: new Resources(directory, {home: directory, boundary: directory}),
    requireIdle() {},

    enqueue: (owner, prompt, source, origin) => {
      dispatchedHandle = ensemble.dispatch(owner as 'techne', prompt, source, origin);
      return dispatchedHandle;
    },
    getSnapshot: () => store.getSnapshot(),
  });

  try {
    const dispatchRes = await services.execute({
      id: 'call-actor-1',
      name: 'Actor',
      arguments: JSON.stringify({
        tasks: [{
          ownerId: 'techne',
          title: 'Audit theme contrast',
          prompt: 'Verify header and statusbar contrast ratios against WCAG AA.',
        }],
      }),
    }, context('root', 'logox'));

    assert.equal(dispatchRes.isError, false, dispatchRes.text);
    await started;

    assert.equal(receivedPrompt, 'Verify header and statusbar contrast ratios against WCAG AA.');
    assert.doesNotMatch(receivedPrompt, /【User Goal|用户目标|Task Card Main Title|任务卡主标题/);

    const act = store.activities.get('s', runningContext.activityId);
    assert.ok(act);
    assert.equal(act.taskTitle, 'Audit theme contrast');

    store.message('s', 'techne', 'assistant', '**Checking statusbar tokens**', {activityId: runningContext.activityId, reasoningSource: 'summary', kind: 'thinking', step: {title: 'Thinking', state: 'completed', elapsedMs: 10, groupId: 'g1'}});
    store.message('s', 'techne', 'assistant', 'Working.', {activityId: runningContext.activityId});

    const runningRows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {[runningContext.activityId]: false}, null)
      .map(row => row.text).join('\n');
    assert.match(runningRows, /Audit theme contrast · Checking statusbar tokens/);

    finishResolve();
    await dispatchedHandle.done;

    const completedAct = store.activities.get('s', runningContext.activityId);
    assert.equal(completedAct?.status, 'completed');
    const completedRows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {[runningContext.activityId]: false}, null)
      .map(row => row.text).join('\n');
    assert.match(completedRows, /Audit theme contrast/);
    assert.doesNotMatch(completedRows, /Audit theme contrast · Checking statusbar tokens/);
  } finally {
    finishResolve();
    await ensemble.close();
    await services.flush();
    await rm(directory, {recursive: true, force: true});
  }
});

test('no request carries an ensemble snapshot, and copies stored by older sessions are not replayed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-snapshot-'));
  const store = new RuntimeStore();
  const requests: ModelRequest[] = [];
  const turns: ModelTurn[] = [
    {message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'Glob', arguments: '{"pattern":"a*"}'}]}, stop: 'tools'},
    {message: {role: 'assistant', text: '', toolCalls: [{id: 'g2', name: 'Glob', arguments: '{"pattern":"b*"}'}]}, stop: 'tools'},
    {message: {role: 'assistant', text: 'Done.' + '\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'})}, stop: 'complete'},
  ];
  const provider: Provider = {async respond(request, delta) {
    requests.push(structuredClone(request));
    const turn = turns[requests.length - 1]!;
    if (turn.message.text) delta({kind: 'text', text: turn.message.text});
    return turn;
  }};
  const execute = createAgent({cwd: directory, store, tools: new Tools(directory), provider: () => provider, iterations: 0, retries: 0,
    requestBase: async () => ({...composeBaseSystemPrompt({cwd: directory, ownerId: 'logox', builtinPrompt: 'Test'}), tools: toolDefinitions})});
  const journal = new Journal(join(directory, 'sessions'));
  const old = createRuntimeContextMessage('task-state', 'stale facts', {slot: 'director-facts', activityId: 'a'});
  const savedFacts = {role: 'context', text: old.text, message: old} as unknown as ActorContext['history'][number];
  const ensemble = new EnsembleRuntime<string>('s', store, journal, async (prompt, context) => execute(prompt, {...context, history: [...context.history, savedFacts]}), {handoff: async () => {}});
  try {
    await ensemble.dispatch('logox', 'Go', 'direct').done;
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.ok(!request.messages.some(message => message.role === 'context' && (message.kind === 'snapshot' || message.data?.slot === 'ensemble')), 'no snapshot message');
      assert.ok(!JSON.stringify(request.messages).includes('stale facts'), 'copies stored by older sessions are not replayed');
    }
  } finally { await ensemble.close(); await rm(directory, {recursive: true, force: true}); }
});

test('where the API binds thinking to history, requests carry no snapshot and nothing is ever removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-append-'));
  const store = new RuntimeStore();
  const requests: ModelRequest[] = [];
  const turn = (id: string): ModelTurn => ({message: {role: 'assistant', text: '', toolCalls: [{id, name: 'Glob', arguments: JSON.stringify({pattern: id})}]}, stop: 'tools'});
  const turns = [turn('g1'), turn('g2'), turn('g3'),
    {message: {role: 'assistant' as const, text: 'Done.' + '\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'})}, stop: 'complete' as const},
    {message: {role: 'assistant' as const, text: 'Again.' + '\n\n' + synopsisBlock({title: 'Again', summary: 'Round outcome.'})}, stop: 'complete' as const}];
  const provider: Provider = {capabilities: {toolDiscovery: 'none', runtimeInstructions: 'meta-user', caching: 'anthropic', appendOnlyHistory: true},
    async respond(request, delta) {
      requests.push(structuredClone(request));
      const value = turns[requests.length - 1]!;
      if (value.message.text) delta({kind: 'text', text: value.message.text});
      return value;
    }};
  const execute = createAgent({cwd: directory, store, tools: new Tools(directory), provider: () => provider, iterations: 0, retries: 0,
    requestBase: async () => ({...composeBaseSystemPrompt({cwd: directory, ownerId: 'logox', builtinPrompt: 'Test'}), tools: toolDefinitions})});
  const ensemble = new EnsembleRuntime<string>('s', store, new Journal(join(directory, 'sessions')), execute, {handoff: async () => {}});
  try {
    await ensemble.dispatch('logox', 'Go', 'direct').done;
    assert.equal(requests.length, 4);
    const copies = (request: ModelRequest) => request.messages.filter(message => message.role === 'context' && message.kind === 'task-state' && message.data?.slot === 'ensemble').map(message => message.text);
    assert.deepEqual(copies(requests.at(-1)!), []);
    assert.ok(!requests.some(request => request.messages.some(message => message.role === 'context' && message.kind === 'snapshot')));
    await ensemble.dispatch('logox', 'Again', 'direct').done;
    assert.equal(requests.length, 5);
    assert.ok(requests[4]!.messages.some(message => message.role === 'assistant' && message.text.includes('Done.')),
      'the closed round stays in history when the next round starts (append-only history keeps its synopsis too)');
    for (let index = 1; index < requests.length; index++) {
      const before = requests[index - 1]!.messages, after = requests[index]!.messages;
      // Key order inside a stored record is not part of the wire format; the provider rebuilds each block in a fixed shape.
      const same = (a: unknown, b: unknown) => JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b));
      const diverged = before.findIndex((message, at) => !same(message, after[at]));
      assert.equal(diverged, -1, `request ${index} rewrote message ${diverged}: ${JSON.stringify(before[diverged])} became ${JSON.stringify(after[diverged])}`);
    }
  } finally { await ensemble.close(); await rm(directory, {recursive: true, force: true}); }
});

test('only the Anthropic protocol is append-only', () => {
  const settings = {kind: 'anthropic', baseUrl: 'https://proxy.example/v1', model: 'm', key: '', temperature: 0, maxTokens: 1, timeoutMs: 1} as const;
  assert.equal(resolveProviderCapabilities(settings as never).appendOnlyHistory, true);
  assert.equal(resolveProviderCapabilities({...settings, kind: 'openai_compat'} as never).appendOnlyHistory, undefined);
});

test('the system prompt is two cached parts for Anthropic and plain text everywhere else', () => {
  const {system} = composeBaseSystemPrompt({cwd: '/w', ownerId: 'techne', builtinPrompt: 'Persona', rulesContext: 'Project rule'});
  const parts = anthropicSystem(system) as readonly {text: string; cache_control: unknown}[];
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => part.cache_control));
  assert.ok(parts[0]!.text.includes('# Team Collaboration') && !parts[0]!.text.includes('Project rule'));
  assert.ok(parts[1]!.text.startsWith('# Project Guidelines'));
  assert.ok(!systemText(system).includes(PROMPT_CACHE_BOUNDARY));
  assert.ok(!parts.some(part => part.text.includes(PROMPT_CACHE_BOUNDARY)));
  const changed = anthropicSystem(composeBaseSystemPrompt({cwd: '/elsewhere', ownerId: 'techne', builtinPrompt: 'Persona', rulesContext: 'Another rule'}).system) as readonly {text: string}[];
  assert.equal(changed[0]!.text, parts[0]!.text, 'a new project or rule leaves the fixed part byte-identical');
});

test('an actor connecting to its own browser leaves the model tool prefix unchanged', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-mcp-prefix-'));
  const mcp = new Mcp(cwd, {playwright: {transport: 'stdio', command: process.execPath,
    args: [join(process.cwd(), 'tests/fixtures/mcp-server.mjs'), join(cwd, 'server.jsonl'), 'screenshot'],
    env: {}, enabled: true, description: '', timeout: 3, startup_timeout_s: 3}});
  try {
    const before = JSON.stringify(mcp.definitions());
    assert.match(before, /Servers: playwright"/);
    const actor = context('task', 'techne');
    const result = await mcp.execute({id: 'list', name: 'mcp', arguments: JSON.stringify({server: 'playwright', action: 'list'})}, actor);
    assert.equal(result.isError, false, result.text);
    assert.equal(mcp.status(actor)[0]!.state, 'connected');
    assert.equal(mcp.status(context())[0]!.state, 'stopped');
    assert.equal(JSON.stringify(mcp.definitions()), before);
  } finally {await mcp.close(); await rm(cwd, {recursive: true, force: true});}
});

test('BorrowSkill is gone', () => {
  assert.ok(!builtinToolRegistrations().some(item => item.metadata.name === 'BorrowSkill'));
  assert.equal(canonicalToolName('borrow_skill'), undefined);
});

test('the ensemble record keeps who, status, title, owned files and paused batches, and no live detail', async () => {
  const f = await fixture();
  try {
    f.store.activities.create({sessionId: 's', activityId: 'child', ownerId: 'techne', kind: 'actor', title: 'child', taskTitle: 'Rig the pedals', ownedFiles: ['src/a.ts'],
      status: 'running', stage: 'Current operation', detail: '', inputKind: 'director', rootActivityId: 'root', parentActivityId: 'root'});
    const record = () => f.services.facts(context());
    const first = record();
    assert.ok(first.includes('Rig the pedals') && first.includes('src/a.ts') && !first.includes('subtitle'));
    f.store.activities.update('s', 'child', {stage: 'Reading b'});
    assert.equal(record(), first, 'a new activity stage is not a change');
    f.store.activities.create({sessionId: 's', activityId: 'held', ownerId: 'kalon', kind: 'actor', title: 'held', taskTitle: 'Wait for it', batchId: 'b-1',
      status: 'paused', stage: 'Paused', detail: '', inputKind: 'director', rootActivityId: 'root', parentActivityId: 'root'});
    assert.match(record(), /"ownerId":"kalon","status":"paused","taskTitle":"Wait for it","batchId":"b-1"/);
    f.store.activities.update('s', 'child', {status: 'waiting_input'});
    assert.notEqual(record(), first, 'a status change is');
    const peers = f.services.facts(context('kalon-1', 'kalon'));
    assert.match(peers, /^- techne \(waiting_input\): Rig the pedals \| owns: src\/a\.ts$/m);
    assert.ok(!peers.includes('Reading b'));
  } finally {await f.close();}
});

test('the account route has no conversation-cache capability any more and is not append-only', () => {
  const settings = {kind: 'openai_compat', baseUrl: 'https://api.openai.com/v1', model: 'm', key: 'oauth-token', temperature: 0, maxTokens: 1, timeoutMs: 1} as const;
  const caps = resolveProviderCapabilities(settings as never);
  assert.equal(Reflect.has(caps, 'conversationCache'), false);
  assert.equal(caps.appendOnlyHistory, undefined);
});

async function snapshotRun(capabilities: Provider['capabilities'],
  update: (step: number, context: ActorContext) => ReturnType<typeof createRuntimeContextMessage>[] = () => [], stored: (update: unknown) => void = () => {}) {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-conv-'));
  const store = new RuntimeStore();
  const requests: ModelRequest[] = [];
  const glob = (id: string): ModelTurn => ({message: {role: 'assistant', text: '', toolCalls: [{id, name: 'Glob', arguments: JSON.stringify({pattern: id})}]}, stop: 'tools'});
  const turns: ModelTurn[] = [glob('g1'), glob('g2'), glob('g3'), glob('g4'),
    {message: {role: 'assistant', text: 'Done.' + '\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'})}, stop: 'complete'}];
  const provider: Provider = {...capabilities ? {capabilities} : {}, async respond(request, delta) {
    requests.push(structuredClone(request));
    const value = turns[requests.length - 1]!;
    if (value.message.text) delta({kind: 'text', text: value.message.text});
    return value;
  }};
  const execute = createAgent({cwd: directory, store, tools: new Tools(directory), provider: () => provider, iterations: 0, retries: 0,
    contextUpdated: (_context, value) => stored(value),
    requestBase: async (ctx: ActorContext) => ({...composeBaseSystemPrompt({cwd: directory, ownerId: 'logox', builtinPrompt: 'Test'}), tools: toolDefinitions, contextUpdates: update(requests.length, ctx)})});
  const ensemble = new EnsembleRuntime<string>('s', store, new Journal(join(directory, 'sessions')), execute, {handoff: async () => {}});
  await ensemble.dispatch('logox', 'Go', 'direct').done;
  const records = (request: ModelRequest) => request.messages.filter(message => message.role === 'context' && message.kind === 'task-state' && message.data?.slot === 'ensemble').map(message => message.text);
  const snapshots = (request: ModelRequest) => request.messages.filter(message => message.role === 'context' && message.kind === 'snapshot').length;
  const diverged = (index: number) => {
    const same = (a: unknown, b: unknown) => JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b));
    const before = requests[index - 1]!.messages, after = requests[index]!.messages;
    return before.findIndex((message, at) => !same(message, after[at]));
  };
  return {requests, records, snapshots, diverged, async close() {await ensemble.close(); await rm(directory, {recursive: true, force: true});}};
}

for (const [label, capabilities] of [['without appendOnlyHistory', undefined],
  ['with appendOnlyHistory', {toolDiscovery: 'none', runtimeInstructions: 'meta-user', caching: 'anthropic', appendOnlyHistory: true}],
  ['on the account route', {toolDiscovery: 'none', runtimeInstructions: 'meta-user', caching: 'openai-key'}]] as const) {
  test('a normal tool loop ' + label + ' carries no snapshot and every request is a pure append of the previous one', async () => {
    const f = await snapshotRun(capabilities);
    try {
      assert.equal(f.requests.length, 5);
      for (const request of f.requests) {
        assert.equal(f.snapshots(request), 0, 'no snapshot message');
        assert.deepEqual(f.records(request), [], 'no ensemble record either');
      }
      for (let index = 1; index < f.requests.length; index++) assert.equal(f.diverged(index), -1, 'request ' + index + ' is a pure append');
    } finally {await f.close();}
  });
}

test('the restore record is appended once after a fold, never per request, and not when no work is open', async () => {
  const f = await fixture();
  try {
    const due = (ctx: ActorContext) => {
      const text = f.services.restoreRecord(ctx);
      return text ? [createRuntimeContextMessage('task-state', text, {slot: 'ensemble'})] : [];
    };
    f.store.activities.create({sessionId: 's', activityId: 'child', ownerId: 'techne', kind: 'actor', title: 'child', taskTitle: 'Rig the pedals', ownedFiles: ['src/a.ts'],
      status: 'running', stage: 'Current operation', detail: '', inputKind: 'director', rootActivityId: 'root', parentActivityId: 'root'});
    const writes: string[] = [];
    // The fold happens before request 2 (the manager calls `folded`, which the application wires to recordDueFor).
    const run = await snapshotRun(undefined, (step, ctx) => {
      if (step === 2 && !writes.length && !f.services.restoreRecord(ctx)) f.services.recordDueFor('logox');
      // Live changes between requests must not produce further records.
      f.store.activities.update('s', 'child', {stage: 'step ' + step});
      return due(ctx);
    }, value => {
      if ((value as {data?: {slot?: string}}).data?.slot === 'ensemble') {writes.push((value as {text: string}).text); f.services.recordStored('logox');}
    });
    try {
      assert.equal(run.requests.length, 5);
      assert.equal(writes.length, 1, 'exactly one record: ' + JSON.stringify(writes));
      assert.ok(writes[0]!.includes('Rig the pedals') && writes[0]!.includes('src/a.ts') && !writes[0]!.includes('step '));
      assert.equal(run.records(run.requests[1]!).length, 0, 'not before the fold');
      assert.equal(run.records(run.requests.at(-1)!).length, 1);
      for (let index = 1; index < run.requests.length; index++) assert.equal(run.diverged(index), -1);
    } finally {await run.close();}
    // Nothing open: the flag clears without producing a record.
    f.store.activities.update('s', 'child', {status: 'completed'});
    f.services.recordDueFor('logox');
    assert.equal(f.services.restoreRecord(context()), '');
    assert.equal(f.services.restoreRecord(context()), '', 'and it is no longer due');
  } finally {await f.close();}
});

test('a companion with active teammates on its root gets the roster record after a restart, a companion alone gets none', async () => {
  const f = await fixture();
  try {
    activity(f.store, 'k1', 'kalon', 'running');
    f.services.recordDueFor('techne');
    const record = f.services.restoreRecord(context('t1', 'techne'));
    assert.match(record, /^- kalon \(running\): k1$/m);
    assert.equal(f.services.restoreRecord(context('t1', 'techne')), record, 'kept unchanged until it is stored');
    f.services.recordStored('techne');
    assert.equal(f.services.restoreRecord(context('t1', 'techne')), '');
    f.services.recordDueFor('kalon');
    assert.equal(f.services.restoreRecord(context('k1', 'kalon')), '');
  } finally {await f.close();}
});
