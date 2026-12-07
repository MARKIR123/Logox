import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {composeBaseSystemPrompt} from '../src/prompts/boundary.js';
import {createAgent} from '../src/kernel/agent.js';
import {ToolPacing, type AutomaContextPolicy} from '../src/kernel/tool-pacing.js';
import {automaConfigSchema} from '../src/config/config.js';
import {EnsembleRuntime} from '../src/actors/ensemble.js';
import {RuntimeStore} from '../src/runtime/store.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {Journal} from '../src/store/journal.js';
import {Tools, toolDefinitions} from '../src/tools/index.js';

const glob = (id: string, pattern = '*'): ModelTurn => ({message: {role: 'assistant', text: '', toolCalls: [{id, name: 'Glob', arguments: JSON.stringify({pattern})}]}, stop: 'tools'});
const reply = (text: string, calls: NonNullable<ModelTurn['message']['toolCalls']> = []): ModelTurn => ({message: {role: 'assistant', text, ...(calls.length ? {toolCalls: calls} : {})}, stop: calls.length ? 'tools' : 'complete'});
const closed = '\n\n' + synopsisBlock({title: 'Waiting', summary: 'Round outcome.'});

async function director(respond: (request: ModelRequest, index: number) => ModelTurn, opts: {companion?: boolean; refuseTools?: string} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-pacing-'));
  const store = new RuntimeStore();
  if (opts.companion !== false) store.activities.create({sessionId: 's', activityId: 'peer', ownerId: 'techne', kind: 'actor', title: 'Rig', status: 'running', stage: 'x', detail: ''});
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request, delta, signal) {
    signal.throwIfAborted();
    requests.push(request);
    const value = respond(request, requests.length);
    if (value.message.text) delta({kind: 'text', text: value.message.text});
    return value;
  }};
  const execute = createAgent({cwd, store, tools: new Tools(cwd), provider: () => provider, iterations: 0, retries: 0,
    requestBase: async () => ({...composeBaseSystemPrompt({cwd, ownerId: 'logox', builtinPrompt: 'Test'}), tools: toolDefinitions, ...(opts.refuseTools ? {refuseTools: opts.refuseTools} : {})})});
  const ensemble = new EnsembleRuntime<string>('s', store, new Journal(join(cwd, 'sessions')), execute, {handoff: async () => {}});
  const task = ensemble.dispatch('logox', 'Go', 'direct');
  await task.done;
  const activity = store.activities.get('s', task.activityId);
  return {requests, activity, cleanup: async () => { await ensemble.close(); await rm(cwd, {recursive: true, force: true}); }};
}
const toolNames = (request: ModelRequest) => request.tools.map(tool => tool.name);
const toolTexts = (request: ModelRequest) => request.messages.filter(message => message.role === 'tool').map(message => message.text);

const polls = 9;
const untouched = (request: ModelRequest) => !request.messages.some(message => message.role === 'context' && message.kind === 'reminder');

test('a Director that keeps re-reading while a companion runs is left alone: tools run, no note is injected', async () => {
  const f = await director((_request, index) => index <= polls ? glob('poll-' + index) : reply('Waiting on Techne.' + closed));
  try {
    assert.equal(f.activity?.status, 'completed', f.activity?.detail);
    assert.equal(f.requests.length, polls + 1, 'every look is answered, then the round closes');
    for (const request of f.requests) {
      assert.deepEqual(request.tools, f.requests[0]!.tools);
      assert.ok(untouched(request), 'no runtime note');
      assert.ok(!toolTexts(request).some(text => /withdrawn|not executed|\[Runtime\]/i.test(text)), 'every result is the real one');
    }
    assert.equal(toolTexts(f.requests.at(-1)!).length, polls);
  } finally { await f.cleanup(); }
});

test('a restricted request keeps its tool list, refuses the call, and a second refused batch fails the round', async () => {
  const obeys = await director((_request, index) => index === 1 ? glob('once') : reply('Recovery is exhausted.' + closed), {companion: false, refuseTools: 'Not executed: restricted.'});
  try {
    assert.equal(obeys.activity?.status, 'completed', obeys.activity?.detail);
    assert.deepEqual(toolTexts(obeys.requests[1]!), ['Not executed: restricted.']);
    assert.deepEqual(obeys.requests[1]!.tools, obeys.requests[0]!.tools);
  } finally { await obeys.cleanup(); }
  const ignores = await director((_request, index) => glob('again-' + index), {companion: false, refuseTools: 'Not executed: restricted.'});
  try {
    assert.equal(ignores.activity?.status, 'failed', ignores.activity?.detail);
    assert.equal(ignores.requests.length, 2);
  } finally { await ignores.cleanup(); }
});

test('a Director that says nothing while a companion runs ends its round instead of being retried', async () => {
  const f = await director(() => reply(''));
  try {
    assert.equal(f.activity?.status, 'completed', f.activity?.detail);
    assert.equal(f.requests.length, 1);
  } finally { await f.cleanup(); }
});

test('with no companion running, repeated calls and an empty reply keep their old behavior', async () => {
  const f = await director((_request, index) => index <= 6 ? glob('same-' + index) : reply('Done.' + closed), {companion: false});
  try {
    assert.equal(f.activity?.status, 'completed', f.activity?.detail);
    assert.equal(f.requests.length, 7);
    assert.ok(toolNames(f.requests.at(-1)!).includes('Glob'), 'tools are never withdrawn');
    assert.ok(!toolTexts(f.requests.at(-1)!).some(text => text.includes('Same result')));
  } finally { await f.cleanup(); }
});

const priced: AutomaContextPolicy = {mode: 'shadow', dispatcherModel: 'fixture/full', readModel: 'fixture/light', dispatcherPrice: 100, readPrice: 35};
const chunk = (tokens: number) => 'x'.repeat(4 * tokens);

test('Automa volume needs separate batches, resets volume and fires once per activity', () => {
  const pacing = new ToolPacing();
  const log = (tokens: number) => pacing.observe(chunk(tokens), priced, () => 1_000);
  assert.equal(log(8_000), undefined);
  assert.equal(log(8_000), undefined, 'multiple results from one batch do not qualify');
  pacing.reset();
  assert.equal(log(6_000), undefined);
  pacing.beginBatch();
  assert.deepEqual(log(6_000), {mode: 'shadow', tokens: 12_000, batches: 2, threshold: 12_000, tier: 'tiered',
    contextTokens: 1_000, dispatcherModel: priced.dispatcherModel, readModel: priced.readModel});
  pacing.reset();
  assert.equal(log(20_000), undefined);
  pacing.beginBatch();
  assert.equal(log(20_000), undefined, 'a reset does not give the activity a second note');
  assert.equal(new ToolPacing(true).observe(chunk(30_000), priced, () => 10), undefined, 'a resumed activity keeps its crossing');
});

test('unknown and near-equal prices use the untiered volume threshold', () => {
  for (const [readPrice, context, threshold] of [[undefined, 120_000, 28_000], [36, 120_000, 28_000], [36, 120_001, 12_000]] as const) {
    const pacing = new ToolPacing(), policy = {...priced, readPrice};
    assert.equal(pacing.observe(chunk(threshold - 1), policy, () => context), undefined);
    pacing.beginBatch();
    const outcome = pacing.observe(chunk(1), policy, () => context);
    assert.equal(outcome?.threshold, threshold);
    assert.equal(outcome.tier, 'untiered');
  }
});

test('Automa context signal defaults to shadow and accepts only the three declared modes', () => {
  assert.equal(automaConfigSchema.parse({}).context_signal, 'shadow');
  for (const mode of ['off', 'shadow', 'on']) assert.equal(automaConfigSchema.parse({context_signal: mode}).context_signal, mode);
  assert.equal(automaConfigSchema.safeParse({context_signal: true}).success, false);
});
