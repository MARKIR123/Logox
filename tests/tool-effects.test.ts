import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {observeTool} from '../src/extensions/runtime.js';
import type {Hooks} from '../src/extensions/hooks.js';
import type {ActorContext} from '../src/actors/ensemble.js';
import {stepSchema, type Message} from '../src/runtime/contracts.js';
import {withCommand, ledgerEffects} from '../src/tools/facts.js';
import {diagnoseToolError} from '../src/tools/diagnostics.js';
import {cleanScratchpadDir, outputForCall, settleToolResults} from '../src/kernel/scratchpad.js';
import {fileChanges} from '../src/tui/panels/changes-model.js';
import {ledgerFacts} from '../src/context/round-memory.js';

const call = {id: 'a', name: 'Write', arguments: JSON.stringify({file_path: 'private.txt', content: 'private data', run: 'node check'})};
const file = {text: 'Saved under a new name.', isError: false, fileWritten: true, facts: {file: {path: 'private.txt', kind: 'create', stats: {added: 1, removed: 0}}}} as const;
const context = {sessionId: 's', activityId: 'a', ownerId: 'logox'} as ActorContext;

test('observer distinguishes pre-write denial, post-write denial and failure without receiving content or paths', () => {
  const events: object[] = [];
  const hooks = {emit(_event, payload) {events.push(payload);}} as Hooks;
  const denial = {isError: true, text: 'private refusal', disposition: 'denied'} as const;
  observeTool(hooks, call, context, denial);
  observeTool(hooks, call, context, withCommand(file, denial));
  observeTool(hooks, call, context, withCommand(file, {text: 'private stdout', isError: true, facts: {command: {state: 'exited', exitCode: 3}}}));
  const base = {session_id: 's', activity_id: 'a', owner_id: 'logox', call_id: 'a', tool: 'Write', ok: false};
  assert.deepEqual(events, [{...base, disposition: 'denied'}, {...base, disposition: 'denied', file_written: true, command_state: 'denied'},
    {...base, file_written: true, command_state: 'exited', exit_code: 3}]);
});

test('partial results survive minimal offload, round summary and Changes, including nested Script', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'effect-summary-'));
  t.after(async () => {await cleanScratchpadDir(cwd, 's'); await rm(cwd, {recursive: true, force: true});});
  const result = withCommand(file, {text: 'Exit code: 0\n' + 'x'.repeat(50000), isError: true, facts: {command: {state: 'exited', exitCode: 3}}});
  const [saved] = await settleToolResults([outputForCall(call, result)], cwd, 's', 'logox', 1);
  assert.match(saved!.text, /File saved\. Command: exit 3\./);
  assert.doesNotMatch(saved!.text, /Exit code: 0/);
  assert.equal(await readFile(saved!.file!, 'utf8'), result.text);
  assert.deepEqual(ledgerFacts([{role: 'assistant', text: '', toolCalls: [call]},
    {role: 'tool', name: 'Write', callId: call.id, text: saved!.text, isError: true, ...ledgerEffects(result)}]),
    {files: ['private.txt'], commands: [{text: 'node check', exit: '3'}]});
  const child = {state: 'failed', call, elapsedMs: 1, facts: result.facts};
  for (const step of [{...child, title: 'Write'}, {title: 'Script', state: 'failed', elapsedMs: 2, script: [{...child, text: 'unrelated'}]}]) {
    const replay = stepSchema.parse(JSON.parse(JSON.stringify(step)));
    const [change] = fileChanges([{id: 'msg', sessionId: 's', kind: 'tool', step: replay} as Message], 's');
    assert.equal(change?.path, 'private.txt');
    assert.equal(change?.added, 1);
    assert.deepEqual(change?.edits[0]?.patch, ['+private data']);
  }
});

test('command diagnostics do not infer an exit or a timeout from untrusted output', () => {
  for (const text of ['Exit code: 127\n', 'Command timed out after 10ms']) {
    const result = withCommand(file, {text, isError: true, facts: {command: {state: 'exited', exitCode: 1, outputStart: 0}}});
    assert.equal(diagnoseToolError(call, result).text, result.text);
  }
});
