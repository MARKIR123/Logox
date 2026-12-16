import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {composeBaseSystemPrompt} from '../src/prompts/boundary.js';
import {createAgent} from '../src/kernel/agent.js';
import {automaContextNote} from '../src/prompts/runtime/recovery.js';
import {estimateText} from '../src/context/budget.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {cleanScratchpadDir, getActorScratchpadDir, TURN_TOOL_RESULTS_LIMIT} from '../src/kernel/scratchpad.js';
import {EnsembleRuntime} from '../src/actors/ensemble.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {createRuntimeContextMessage, withoutAnsweredTransient} from '../src/runtime/context-updates.js';
import {retainRuntimeContext} from '../src/context/continuity.js';
import {modelMessageSchema, type ModelMessage, type ModelRequest, type ModelTurn, type Provider} from '../src/runtime/messages.js';
import {Journal} from '../src/store/journal.js';
import {Tools, toolDefinitions} from '../src/tools/index.js';
import {synopsisBlock} from '../src/context/synopsis.js';

const glob = (id: string, pattern = '*'): ModelTurn => ({message: {role: 'assistant', text: '', toolCalls: [{id, name: 'Glob', arguments: JSON.stringify({pattern})}]}, stop: 'tools'});
const reply = (text: string, calls: NonNullable<ModelTurn['message']['toolCalls']> = []): ModelTurn => ({message: {role: 'assistant', text, ...(calls.length ? {toolCalls: calls} : {})}, stop: calls.length ? 'tools' : 'complete'});
const closed = '\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'});

async function run(turns: ModelTurn[] | ((cwd: string) => ModelTurn[]), opts: {
  companion?: boolean; appendOnly?: boolean; mode?: 'shadow' | 'on'; noAutoma?: boolean; evidence?: boolean;
  extraInput?: 'human' | 'director' | 'peer';
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-transient-'));
  if (opts.evidence) {
    await writeFile(join(cwd, 'medium.txt'), 'x'.repeat(30_000));
    await writeFile(join(cwd, 'pages.txt'), '界'.repeat(50_000) + '\n' + 'x'.repeat(130_000));
    await writeFile(join(cwd, 'large.txt'), '界'.repeat(50_000));
    for (const file of ['a', 'b', 'c', 'd']) await writeFile(join(cwd, file + '.txt'), '界'.repeat(6_050));
  }
  const scripted = typeof turns === 'function' ? turns(cwd) : turns;
  const store = new RuntimeStore();
  if (opts.companion) store.activities.create({sessionId: 's', activityId: 'peer', ownerId: 'techne', kind: 'actor', title: 'Rig', status: 'running', stage: 'x', detail: ''});
  const requests: ModelRequest[] = [];
  const provider: Provider = {...opts.appendOnly ? {capabilities: {toolDiscovery: 'none', runtimeInstructions: 'meta-user', caching: 'anthropic', appendOnlyHistory: true}} : {},
    async respond(request, delta) {
      requests.push(structuredClone(request));
      if (requests.length === 1 && opts.extraInput) {
        const source = opts.extraInput === 'director' ? 'logox' : opts.extraInput === 'peer' ? 'techne' : 'direct';
        assert.ok(await ensemble.injectTaskMessage('logox', 'A new instruction.', source, undefined, 'queue', opts.extraInput === 'human' ? {inputKind: 'human'} : {}));
      }
      const value = scripted[requests.length - 1] ?? reply('Done.' + closed);
      if (value.message.text) delta({kind: 'text', text: value.message.text});
      return value;
    }};
  const journal = new Journal(join(cwd, 'sessions'));
  const execute = createAgent({cwd, store, tools: new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd}), provider: () => provider, iterations: 0, retries: 0,
    automaContextPolicy: () => opts.mode ? {mode: opts.mode, dispatcherModel: 'test/full', readModel: 'test/read', dispatcherPrice: 10, readPrice: 1} : undefined,
    requestBase: async () => ({...composeBaseSystemPrompt({cwd, ownerId: 'logox', builtinPrompt: 'Test'}),
      tools: opts.noAutoma ? toolDefinitions.filter(tool => tool.name !== 'Automa') : toolDefinitions})});
  const ensemble = new EnsembleRuntime<string>('s', store, journal, execute, {handoff: async () => {}});
  const task = ensemble.dispatch('logox', 'Go', 'direct');
  await task.done;
  return {requests, journal, activity: store.activities.get('s', task.activityId),
    cleanup: async () => { await ensemble.close(); await cleanScratchpadDir(cwd, 's'); await rm(cwd, {recursive: true, force: true}); }};
}
const notes = (request: ModelRequest, needle = '') => request.messages.filter(message => message.role === 'context' && message.kind === 'reminder' && message.text.includes(needle));
const toolTexts = (request: ModelRequest) => request.messages.filter(message => message.role === 'tool').map(message => message.text);
const prefixOf = (before: ModelRequest, after: ModelRequest) => before.messages.every((message, index) => JSON.stringify(message) === JSON.stringify(after.messages[index]));

test('a recovery note reaches the request that follows it and is gone once the model answered', async () => {
  // An empty first reply makes the runtime ask again; the note rides on the second request only.
  const f = await run([reply(''), glob('g1', 'a'), glob('g2', 'b'), reply('Done.' + closed)], {companion: false});
  try {
    assert.equal(f.activity?.status, 'completed', f.activity?.detail);
    assert.equal(f.requests.length, 4);
    assert.equal(notes(f.requests[0]!).length, 0);
    assert.equal(notes(f.requests[1]!).length, 1, 'the request after the failure carries the recovery note');
    assert.equal(notes(f.requests[2]!).length, 0, 'the answered note is not replayed');
    assert.equal(notes(f.requests[3]!).length, 0);
    const ledger = await f.journal.loadRaw('s', 'logox');
    assert.ok(ledger.some(entry => entry.message?.role === 'context' && entry.message.kind === 'reminder'), 'the ledger still keeps it for audit and restore');
    assert.ok(prefixOf(f.requests[2]!, f.requests[3]!), 'after the drop each request extends the previous one byte for byte');
  } finally { await f.cleanup(); }
});

test('on an append-only protocol recovery notes stay in history', async () => {
  const f = await run([reply(''), glob('g1', 'a'), glob('g2', 'b'), reply('Done.' + closed)], {companion: false, appendOnly: true});
  try {
    assert.equal(f.requests.length, 4);
    assert.equal(notes(f.requests[1]!).length, 1);
    for (const request of f.requests.slice(2)) assert.equal(notes(request).length, 1, 'never removed');
    for (let index = 1; index < f.requests.length; index++) assert.ok(prefixOf(f.requests[index - 1]!, f.requests[index]!), 'request ' + index + ' keeps the earlier bytes');
  } finally { await f.cleanup(); }
});

const tool = (id: string, name: string, args: object): ModelTurn => reply('', [{id, name, arguments: JSON.stringify(args)}]);
const read = (id: string, file: string): ModelTurn => tool(id, 'Read', {file_path: file + '.txt'});
const signalText = /Non-mutating tool output has added/;

test('a Read page boundary survives the saved index and a journal reload without its guest data', async () => {
  const f = await run([read('page', 'pages')], {evidence: true});
  try {
    const entry = (await f.journal.loadRaw('s', 'logox')).find(entry => entry.role === 'tool');
    assert.equal(entry?.message?.role, 'tool');
    assert.deepEqual(entry.message.read, {kind: 'text', offset: 1, lines: 1, nextOffset: 2});
    assert.equal(entry.step?.facts?.indexed, true);
    assert.match(entry.text, /^<persisted-output>[\s\S]+Next Read offset: 2/);
    assert.equal(entry.text.split('Next Read offset:').length, 2);
    assert.ok(!JSON.stringify(entry).includes('scriptData'));
  } finally {await f.cleanup();}
});

test('one turn shares its output budget across execution groups and keeps the journaled prefix', async () => {
  const calls = Array.from({length: 10}, (_, i) => ({id: 'page-' + i, name: 'Read',
    arguments: JSON.stringify({file_path: 'medium.txt', limit: i + 1})}));
  const f = await run([reply('', calls), glob('later')], {evidence: true, appendOnly: true});
  try {
    const raw = (await f.journal.loadRaw('s', 'logox')).filter(entry => entry.role === 'tool').slice(0, calls.length);
    assert.deepEqual(raw.map(entry => entry.step?.callId), calls.map(call => call.id));
    assert.ok(raw.map(entry => entry.text).join('').length <= TURN_TOOL_RESULTS_LIMIT);
    assert.match(raw[0]!.text, /^1: x/);
    assert.ok(raw.some(entry => entry.text.startsWith('<persisted-output>')));
    assert.deepEqual(toolTexts(f.requests[1]!), raw.map(entry => entry.text));
    assert.ok(prefixOf(f.requests[1]!, f.requests[2]!));
  } finally {await f.cleanup();}
});

for (const mode of ['shadow', 'on'] as const) test(`Automa ${mode} measures offloaded and deduplicated output and saves one crossing`, async () => {
  const f = await run([read('large', 'large'), read('a', 'a'), read('again', 'a'), read('b', 'b'), read('c', 'c'), read('d', 'd')],
    {mode, evidence: true});
  try {
    const raw = (await f.journal.loadRaw('s', 'logox')).filter(entry => entry.role === 'tool');
    assert.equal(f.activity?.status, 'completed', f.activity?.detail);
    assert.match(raw[0]!.text, /^<persisted-output>/);
    assert.match(raw[2]!.text, /^Unchanged\./);
    const fact = raw[2]!.step?.facts?.read;
    assert.ok(fact?.kind === 'text' && fact.reused);
    const repeated = raw[2]!.message;
    assert.ok(repeated?.role === 'tool' && repeated.readRef?.callId === 'a');
    assert.doesNotMatch(JSON.stringify(f.requests), /"readRef":|"reused":|"nextOffset":/);
    const hits = raw.filter(entry => entry.step?.automaContextSignal);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.step?.callId, 'b');
    const signal = hits[0]!.step!.automaContextSignal!;
    const suffix = '\n\n' + automaContextNote(signal.tokens);
    const bodies = raw.slice(0, 4).map(entry => mode === 'on' ? entry.text.replace(suffix, '') : entry.text);
    assert.equal(signal.tokens, bodies.reduce((sum, text) => sum + estimateText(text), 0));
    assert.equal(signal.batches, 4);
    assert.equal(hits[0]!.text.endsWith(suffix), mode === 'on');
    assert.equal(toolTexts(f.requests.at(-1)!).filter(text => signalText.test(text)).length, mode === 'on' ? 1 : 0);
    assert.ok(prefixOf(f.requests[4]!, f.requests[5]!));
    assert.ok(f.requests.every(request => !notes(request, 'read-only calls in a row').length));
  } finally {await f.cleanup();}
});

test('Automa volume resets for workspace writes and is kept for scratchpad writes', async () => {
  for (const scratch of [false, true]) {
    const f = await run(cwd => [read('a', 'a'), tool('w', 'Write', {file_path: scratch ? join(getActorScratchpadDir(cwd, 's', 'logox'), 'probe.txt') : 'code.txt', content: 'x'}),
      read('b', 'b'), read('c', 'c')], {mode: 'shadow', evidence: true});
    try {
      const raw = await f.journal.loadRaw('s', 'logox');
      assert.equal(raw.find(entry => entry.step?.callId === 'w')?.step?.state, 'completed');
      assert.equal(raw.find(entry => entry.step?.automaContextSignal)?.step?.callId, scratch ? 'b' : 'c');
    } finally {await f.cleanup();}
  }
});

test('Automa volume is silent when disabled, unavailable or the Director is waiting', async () => {
  for (const opts of [{}, {mode: 'on', noAutoma: true}, {mode: 'on', companion: true}] as const) {
    const f = await run([read('a', 'a'), read('b', 'b'), read('c', 'c')], {...opts, evidence: true});
    try {
      assert.ok(!(await f.journal.loadRaw('s', 'logox')).some(entry => entry.step?.automaContextSignal));
      assert.ok(!toolTexts(f.requests.at(-1)!).some(text => signalText.test(text)));
    } finally {await f.cleanup();}
  }
});

test('Automa volume starts over for user and Director messages, and carries through peer reports', async () => {
  for (const extraInput of ['human', 'director', 'peer'] as const) {
    const f = await run([read('a', 'a'), read('b', 'b'), read('c', 'c')], {mode: 'shadow', evidence: true, extraInput});
    try {
      const raw = await f.journal.loadRaw('s', 'logox');
      assert.ok(f.requests[1]?.messages.some(message => message.role === 'user' && message.text.includes('A new instruction.')));
      assert.equal(raw.find(entry => entry.step?.automaContextSignal)?.step?.callId, extraInput === 'peer' ? 'b' : 'c');
    } finally {await f.cleanup();}
  }
});

test('the projection drops only answered transient notes and compaction does not bring them back', () => {
  const note = createRuntimeContextMessage('reminder', 'Retry.', {activityId: 'a', slot: 'x'});
  const other = createRuntimeContextMessage('task-state', 'Keep.', {activityId: 'a', slot: 'y'});
  assert.equal(modelMessageSchema.safeParse({role: 'context', kind: 'recovery', text: 'Old.'}).success, false);
  const history: ModelMessage[] = [{role: 'user', text: 'Go'}, note, other, {role: 'assistant', text: 'ok'}, {role: 'user', text: 'More'}, note];
  const projected = withoutAnsweredTransient(history);
  assert.deepEqual(projected, [history[0], other, history[3], history[4], note]);
  assert.deepEqual(withoutAnsweredTransient(projected), projected, 'idempotent');
  assert.deepEqual(retainRuntimeContext(history, 'a').map(message => message.kind), ['task-state'], 'compaction keeps no recovery note');
});
