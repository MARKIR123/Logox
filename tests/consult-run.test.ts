import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ModelTurn, Provider, ToolCall} from '../src/runtime/messages.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {Tools} from '../src/tools/index.js';
import {runConsult, type ConsultOptions} from '../src/tools/coordination/SendMessageTool/consult.js';

function setup(respond: Provider['respond']): ConsultOptions {
  return {cwd: tmpdir(), model: 'fixture', provider: {respond}, system: 'Expert', question: 'Where?',
    context: {sessionId: 's', ownerId: 'techne', activityId: 'a', signal: new AbortController().signal, history: [],
      report() {}, say() {assert.fail();}, async record() {assert.fail();}, async ask() {assert.fail();}, async permission() {assert.fail();}},
    async execute() {assert.fail('unexpected call');}};
}
const call = (name: string, args: object = {}): ToolCall => ({name, id: name, arguments: JSON.stringify(args)});
const calls = (...toolCalls: ToolCall[]): ModelTurn => ({message: {role: 'assistant', text: 'checking', toolCalls}, stop: 'tools'});
const reply: ModelTurn = {message: {role: 'assistant', text: ' Answer. '}, stop: 'complete'};

test('one plain answer ends a fresh consult and accounts for just that request', async () => {
  let requests = 0, usage = 0;
  const options = setup(async request => {
    assert.deepEqual(request.tools.map(t => t.name).sort(), ['Glob', 'Grep', 'Read']);
    assert.match(request.system, /Expert/);
    assert.deepEqual(request.messages.map(m => m.text), ['Where?']);
    return reply;
  });
  assert.equal(await runConsult({...options, onUsage() {usage++;}, onRequest() {requests++;}}), 'Answer.');
  assert.deepEqual([requests, usage], [1, 1]);
});

test('a trailing round synopsis is neither a colleague answer nor part of it', async () => {
  const respond = (text: string) => setup(async () => ({stop:'complete', message:{role:'assistant', text}}));
  const block = '<synopsis title="Review">\nInternal record.\n</synopsis>';
  assert.equal(await runConsult(respond('Ochre.\n\n' + block)), 'Ochre.');
  await assert.rejects(runConsult(respond(block)), /without a plain answer/);
});

test('real tools read the project only, under the caller with separate observations, even in creative mode', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-consult-')));
  try {
    const cwd = join(root, 'project'), other = join(root, 'other');
    await mkdir(cwd); await mkdir(other);
    await writeFile(join(cwd, 'a.txt'), 'visible'); await writeFile(join(other, 'b.txt'), 'private');
    await symlink(other, join(cwd, 'link'), 'junction');
    const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: root, dataDir: join(root, 'data')});
    const workers = new Set<string>(), cleaned: string[] = [];
    const options = setup(async request => {
      const results = request.messages.filter(m => m.role === 'tool');
      if (!results.length) return calls(call('Read', {file_path: join(cwd, 'a.txt')}), call('Read', {file_path: join(cwd, 'link', 'b.txt')}),
        call('Grep', {pattern: 'private', path: other}), call('Glob', {pattern: '*', path: other}));
      assert.deepEqual(results.map(m => m.isError), [false, true, true, true]);
      assert.match(results[0]!.text, /visible/);
      return reply;
    });
    for (let i = 0; i < 2; i++) assert.equal(await runConsult({...options, cwd,
      context: {...options.context, parentTurn: {} as never},
      execute(call, ctx) {
        assert.equal(ctx.ownerId, 'techne'); assert.equal(ctx.parentTurn, undefined);
        workers.add(ctx.via!.workerId);
        return tools.execute(call, ctx);
      }, forget(sessionId, id) {cleaned.push(id); tools.forgetFileViews(sessionId, id);}}), 'Answer.');
    assert.equal(workers.size, 2); assert.deepEqual(cleaned, [...workers]);
  } finally {await rm(root, {recursive: true, force: true});}
});

test('unoffered calls cannot chain, and the final request is answer only', async () => {
  let turns = 0;
  const options = setup(async request => {
    if (++turns === 3) assert.deepEqual(request.tools, []);
    return turns === 1 ? calls(...['SendMessage', 'Script', 'Actor', 'Automa', 'Shell', 'Write'].map(name => call(name))) : calls(call('SendMessage'));
  });
  await assert.rejects(runConsult(options), /answer/i);
  assert.equal(turns, 3);
});

test('only four lookups in total, including a batch, none in the last turn', async () => {
  let count = 0;
  const options = setup(async () => calls(...Array.from({length: 6}, () => call('Glob', {pattern: '*'}))));
  await assert.rejects(runConsult({...options, async execute() {count++; return {isError: false, text: 'ok'};}}), /answer/i);
  assert.equal(count, 4);
});

test('the caller retains permission review while only the colleague question goes to the model', async () => {
  const options = setup(async req => req.messages.length === 1 ? calls(call('Glob', {pattern: '*'})) : reply);
  const reviewMessages = () => [{role: 'user' as const, text: 'Original permission scope.'}];
  await runConsult({...options, context: {...options.context, reviewMessages}, async execute(_call, ctx) {
    assert.deepEqual(ctx.reviewMessages?.(), reviewMessages());
    return {isError: false, text: 'ok'};
  }});
});

test('an expired deadline cancels the provider without stopping the parent', async () => {
  const options = setup(async (_request, _delta, signal) => new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  }));
  await assert.rejects(runConsult({...options, timeoutMs: 5}), /timed out/);
  assert.equal(options.context.signal.aborted, false);
});

test('Steer aborts an in-flight consult, detaches the listener and forgets only the worker', async () => {
  let pending = false, forgotten = 0, detached = false, notify!: () => void;
  const options = setup(async (_request, _delta, signal) => {
    pending = true; notify(); signal.throwIfAborted(); return reply;
  });
  await assert.rejects(runConsult({...options, context: {...options.context, steerPending: () => pending,
    subscribeInbox(listener) {notify = listener; return () => {detached = true;};}}, forget() {forgotten++;}}), {name: 'AbortError'});
  assert.equal(options.context.signal.aborted, false); assert.equal(detached, true); assert.equal(forgotten, 1);
});
