import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {composeBaseSystemPrompt} from '../src/prompts/boundary.js';
import {createAgent} from '../src/kernel/agent.js';
import {LOOP_EXEMPT_TOOLS, LOOP_STREAK, READ_MEMORY_LIMIT, RepeatGuard} from '../src/kernel/repeat-guard.js';
import {EnsembleRuntime} from '../src/actors/ensemble.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {RuntimeStore} from '../src/runtime/store.js';
import type {ModelRequest, ModelTurn, Provider, ToolCall} from '../src/runtime/messages.js';
import {Journal} from '../src/store/journal.js';
import {Tools, toolDefinitions} from '../src/tools/index.js';
import {READ_UNCHANGED_NOTE} from '../src/tools/ReadTool/prompt.js';
import {REPEATED_FAILURE_NOTE} from '../src/prompts/runtime/recovery.js';

const CWD = process.platform === 'win32' ? 'C:\\work' : '/work';
const call = (name: string, args: object, id = 'c'): ToolCall => ({id, name, arguments: JSON.stringify(args)});
const ok = (text: string) => ({text, isError: false});

test('a read that returns what the previous read of the same range returned says so, until the file is edited', () => {
  const guard = new RepeatGuard(CWD);
  const read = call('Read', {file_path: 'a.ts', offset: 1, limit: 10});
  assert.equal(guard.readNote(read, ok('1: x')), undefined, 'the first read');
  assert.equal(guard.readNote(read, ok('1: x')), READ_UNCHANGED_NOTE);
  assert.equal(guard.readNote(call('Read', {file_path: 'a.ts', offset: 2, limit: 10}), ok('1: x')), undefined, 'another range is another selector');
  assert.equal(guard.readNote(call('Read', {file_path: join(CWD, 'a.ts'), offset: 1, limit: 10}), ok('1: x')), READ_UNCHANGED_NOTE, 'a relative and an absolute path are one file');
  assert.equal(guard.readNote(read, ok('1: y')), undefined, 'different output');
  assert.equal(guard.readNote(read, ok('1: y')), READ_UNCHANGED_NOTE);
  assert.equal(guard.readNote(call('Edit', {file_path: 'a.ts', old_string: 'y', new_string: 'z'}), ok('edited')), undefined);
  assert.equal(guard.readNote(read, ok('1: y')), undefined, 'an edit in between: no claim');
  assert.equal(guard.readNote(read, ok('1: y')), READ_UNCHANGED_NOTE);
  assert.equal(guard.readNote(call('Write', {file_path: 'a.ts', content: 'q'}), ok('written')), undefined);
  assert.equal(guard.readNote(read, ok('1: y')), undefined, 'a write too');
  assert.equal(guard.readNote(call('Read', {file_path: 'b.ts'}), {text: 'Error', isError: true}), undefined);
  assert.equal(guard.readNote(call('Read', {file_path: 'b.ts'}), {text: 'Error', isError: true}), undefined, 'failures never claim anything');
  const image = {text: '[Image]', isError: false, images: [{}]};
  assert.equal(guard.readNote(call('Read', {file_path: 'i.png'}), image), undefined);
  assert.equal(guard.readNote(call('Read', {file_path: 'i.png'}), image), undefined, 'images are left alone');
});

test('the read memory is capped and forgets the least recently read selector first', () => {
  const guard = new RepeatGuard(CWD);
  for (let index = 0; index < READ_MEMORY_LIMIT + 5; index++) guard.readNote(call('Read', {file_path: 'f' + index + '.ts'}), ok('content ' + index));
  assert.equal(guard.readNote(call('Read', {file_path: 'f0.ts'}), ok('content 0')), undefined, 'forgotten');
  assert.equal(guard.readNote(call('Read', {file_path: 'f' + (READ_MEMORY_LIMIT + 4) + '.ts'}), ok('content ' + (READ_MEMORY_LIMIT + 4))), READ_UNCHANGED_NOTE, 'remembered');
});

test('identical calls escalate only at 3, 5 and 8 and reach the stop limit at 12', () => {
  const guard = new RepeatGuard(CWD);
  const grep = call('Grep', {pattern: 'a', path: 'src'});
  const notes = Array.from({length: 12}, (_, index) => {
    const note = guard.loopNote(grep, ok('same'), false);
    assert.equal(guard.atStopLimit, index === 11);
    return note;
  });
  assert.deepEqual(notes.flatMap((note, index) => note ? [index + 1] : []), [3, 5, 8]);
  assert.match(notes[2]!, new RegExp(`Grep.*${LOOP_STREAK} times.*same arguments.*same text`));
  assert.match(notes[4]!, /Grep.*5 times.*check/i);
  assert.match(notes[7]!, /8 times/);
  // Key order and spacing of the arguments do not matter; a new streak may remind again.
  assert.equal(guard.loopNote({id: 'x', name: 'grep', arguments: '{"path": "src",  "pattern": "a"}'}, ok('same'), false), undefined, 'still the old streak');
  guard.loopNote(call('Glob', {pattern: '*'}), ok('g'), false);
  const again = [guard.loopNote(grep, ok('same'), false), guard.loopNote(grep, ok('same'), false), guard.loopNote(grep, ok('same'), false)];
  assert.ok(again[2], 'a streak after a different call is a new streak');
});

test('identical receipts cannot establish whether a script advanced its work', () => {
  const guard = new RepeatGuard(CWD);
  const script = call('Script', {code: 'await advancePrivateBatch(); return "ok";'});
  const unattended = new RepeatGuard(CWD, true);
  const warnings = Array.from({length: 8}, () => unattended.loopNote(script, ok('ok'), false));
  assert.match(warnings[7]!, /8 times.*stops at 12/);
  const notes = Array.from({length: 12}, () => guard.loopNote(script, ok('ok'), false)).filter(Boolean).join('\n');
  assert.match(notes, /Script.*same text/);
  assert.doesNotMatch(notes, /advancePrivateBatch|not making progress|do not repeat|stop calling tools/i);
  assert.equal(guard.atStopLimit, true);
});

test('paging arguments, new input and successful file operations reset the repeat streak', () => {
  const guard = new RepeatGuard(CWD);
  for (const key of ['offset', 'limit', 'page', 'cursor']) {
    for (let i = 1; i < 13; i++) assert.equal(guard.loopNote(call('Grep', {pattern: 'x', [key]: i}), ok('same'), false), undefined);
  }
  for (const tool of ['Write', 'Edit']) {
    const write = call(tool, {file_path: 'x'});
    for (let i = 0; i < 15; i++) assert.equal(guard.loopNote(write, ok('updated'), false), undefined);
    assert.equal(guard.atStopLimit, false);
  }
  const grep = call('Grep', {pattern: 'x'});
  guard.loopNote(grep, ok('same'), false);
  guard.loopNote(grep, ok('same'), false);
  guard.reset();
  assert.equal(guard.loopNote(grep, ok('same'), false), undefined);
});

test('a failure note counts at most once per reply, resets on success and is scoped to path and shell command', () => {
  const guard = new RepeatGuard(CWD);
  const read = call('Read', {file_path: 'a.ts'});
  const failure = (attempt: number) => ({isError: true, text: `Error on line ${attempt}\nmore details`});
  for (let reply = 1; reply <= 5; reply++) {
    guard.beginReply();
    assert.equal(guard.failureNote(read, failure(reply)), reply === 3 ? REPEATED_FAILURE_NOTE : undefined);
    assert.equal(guard.failureNote(read, failure(reply + 10)), undefined);
  }
  guard.failureNote(call('Edit', {file_path: 'a.ts'}), ok('updated'));
  guard.beginReply();
  assert.equal(guard.failureNote(read, failure(6)), undefined);
  guard.beginReply();
  assert.equal(guard.failureNote(read, failure(7)), undefined);
  guard.beginReply();
  assert.equal(guard.failureNote(call('Read', {file_path: 'other.ts'}), failure(7)), undefined);
  for (let i = 0; i < 5; i++) {
    guard.beginReply();
    assert.equal(guard.failureNote(call('Shell', {command: 'npm test ' + i}), failure(i)), undefined);
  }
  const shell = call('Shell', {command: 'npm test app'});
  for (let i = 1; i <= 3; i++) {
    guard.beginReply();
    assert.equal(guard.failureNote(shell, {isError: true, text: 'Exit code: 1\nchanged output ' + i}), i === 3 ? REPEATED_FAILURE_NOTE : undefined);
  }
  guard.failureNote(shell, ok('Exit code: 0'));
  guard.beginReply();
  assert.equal(guard.failureNote(shell, {isError: true, text: 'Exit code: 1'}), undefined);
});

test('a changed result, changed arguments or a failure-to-success change break the streak', () => {
  const guard = new RepeatGuard(CWD);
  const shell = call('Shell', {command: 'npm test'});
  assert.equal(guard.loopNote(shell, ok('1 failing'), false), undefined);
  assert.equal(guard.loopNote(shell, ok('1 failing'), false), undefined);
  assert.equal(guard.loopNote(shell, ok('0 failing'), false), undefined, 'the result changed');
  assert.equal(guard.loopNote(shell, ok('0 failing'), false), undefined);
  assert.equal(guard.loopNote(shell, {text: '0 failing', isError: true}, false), undefined, 'the same text as an error is a change');
  assert.equal(guard.loopNote(call('Shell', {command: 'npm run build'}), ok('0 failing'), false), undefined);
  const steady = call('Read', {file_path: 'a.ts'});
  assert.equal(guard.loopNote(steady, ok('x'), false), undefined);
  assert.equal(guard.loopNote(call('Edit', {file_path: 'a.ts'}), ok('e'), false), undefined);
  assert.equal(guard.loopNote(steady, ok('x'), false), undefined);
  assert.equal(guard.loopNote(steady, ok('x'), false), undefined, 'a call in between restarts the count');
});

test('polling tools, coordination and MCP calls are exempt, and a waiting Director is left alone', () => {
  assert.deepEqual([...LOOP_EXEMPT_TOOLS].sort(), ['AskUserQuestion', 'ListActors', 'LoadTools', 'ReadActor', 'SendMessage', 'ShellJob']);
  for (const polled of [call('ShellJob', {job_id: 'j1'}), call('ReadActor', {actor: 'techne'}), call('ListActors', {}), call('mcp__playwright__browser_snapshot', {}), call('mcp', {server: 'x'})]) {
    const guard = new RepeatGuard(CWD);
    for (let index = 0; index < LOOP_STREAK * 3; index++) assert.equal(guard.loopNote(polled, ok('still running'), false), undefined, polled.name);
  }
  const waiting = new RepeatGuard(CWD);
  for (let index = 0; index < LOOP_STREAK * 3; index++) assert.equal(waiting.loopNote(call('Glob', {pattern: '*'}), ok('same'), true), undefined);
});

// The whole path: a model that repeats itself gets the facts and the reminder in its next requests.
const reply = (text: string, calls: ToolCall[] = []): ModelTurn => ({message: {role: 'assistant', text, ...(calls.length ? {toolCalls: calls} : {})}, stop: calls.length ? 'tools' : 'complete'});
const closed = '\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'});

async function run(script: (index: number, cwd: string, ensemble: EnsembleRuntime<string>) => ModelTurn | Promise<ModelTurn>) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-repeat-'));
  await writeFile(join(cwd, 'notes.txt'), 'alpha\nbeta\n');
  const store = new RuntimeStore();
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request, delta, signal) {
    signal.throwIfAborted();
    requests.push(request);
    const value = await script(requests.length, cwd, ensemble);
    if (value.message.text) delta({kind: 'text', text: value.message.text});
    return value;
  }};
  const execute = createAgent({cwd, store, tools: new Tools(cwd, undefined, undefined, {home: cwd}), provider: () => provider, iterations: 0, retries: 0,
    requestBase: async () => ({...composeBaseSystemPrompt({cwd, ownerId: 'logox', builtinPrompt: 'Test'}), tools: toolDefinitions})});
  const ensemble = new EnsembleRuntime<string>('s', store, new Journal(join(cwd, 'sessions')), execute, {handoff: async () => {}});
  const task = ensemble.dispatch('logox', 'Go', 'direct');
  await task.done;
  return {requests, status: store.activities.get('s', task.activityId)?.status, cleanup: async () => {await ensemble.close(); await rm(cwd, {recursive: true, force: true});}};
}
const toolResults = (request: ModelRequest) => request.messages.flatMap(message => message.role === 'tool' && message.name === 'Read' ? [message.text] : []);

test('an agent that re-reads an unchanged range is told so in the result, and not after the file changed', async () => {
  const f = await run(async (index, cwd) => {
    if (index === 3) await writeFile(join(cwd, 'notes.txt'), 'alpha\ngamma\n');
    return index <= 4 ? reply('', [call('Read', {file_path: 'notes.txt'}, 'r' + index)]) : reply('Done.' + closed);
  });
  try {
    assert.equal(f.status, 'completed');
    const results = toolResults(f.requests.at(-1)!);
    assert.equal(results.length, 4);
    assert.ok(!results[0]!.includes(READ_UNCHANGED_NOTE), 'the first read');
    assert.equal(results[1], results[0] + '\n' + READ_UNCHANGED_NOTE, 'the second read returned the same bytes');
    assert.ok(!results[2]!.includes(READ_UNCHANGED_NOTE), 'the file changed');
    assert.equal(results[3], results[2] + '\n' + READ_UNCHANGED_NOTE, 'and then it did not');
  } finally {await f.cleanup();}
});

test('interactive repeat notices are part of results and do not force-stop the run', async () => {
  const f = await run(index => index <= 13 ? reply('', [call('Glob', {pattern: '*.txt'}, 'g' + index)]) : reply('Done.' + closed));
  try {
    assert.equal(f.status, 'completed');
    assert.equal(f.requests.length, 14);
    const results = f.requests.at(-1)!.messages.flatMap(message => message.role === 'tool' ? [message.text] : []);
    assert.match(results[2]!, /Glob.*3 times in a row/);
    assert.match(results[4]!, /Glob.*5 times/);
    assert.match(results[7]!, /8 times/);
    assert.doesNotMatch(results.join('\n'), /not making progress|stop calling tools|do not repeat|stops at 12/i);
  } finally {await f.cleanup();}
});

test('a user message received between tool batches restarts the repeat streak', async () => {
  const f = await run(async (index, _cwd, ensemble) => {
    if (index === 2) assert.equal(await ensemble.injectTaskMessage('logox', 'Take another look.', 'user', undefined, 'queue', {inputKind: 'human'}), true);
    return index <= 5 ? reply('', [call('Glob', {pattern: '*.txt'}, 'g' + index)]) : reply('Done.' + closed);
  });
  try {
    assert.equal(f.status, 'completed');
    // g2 was superseded before dispatch. Its receipt accompanies the Steer once,
    // so offsets in a later request no longer identify the original calls.
    const receipt = f.requests[2]!.messages.find(m => m.role === 'tool' && m.callId === 'g2');
    assert.match(receipt?.text ?? '', /Not dispatched: the user sent a Steer/);
    const results = f.requests.at(-1)!.messages.filter(message => message.role === 'tool');
    assert.deepEqual(results.map(m => m.callId), ['g1', 'g3', 'g4', 'g5']);
    assert.deepEqual(results.filter(m => m.text.includes('You called Glob')).map(m => m.callId), ['g5']);
  } finally {await f.cleanup();}
});
