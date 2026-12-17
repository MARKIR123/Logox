import {ledgerEffects} from '../src/tools/facts.js';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {access, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ActorContext} from '../src/actors/ensemble.js';
import {ledgerFacts} from '../src/context/round-memory.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {killBackgroundJobs, listBackgroundJobs} from '../src/tools/process.js';
import {diagnoseToolError} from '../src/tools/diagnostics.js';
import {Tools} from '../src/tools/tools.js';
import {toolFixture, rowText} from './tool-fixture.js';

const sessionId = 'test-file-run';
const call = (name: string, args: unknown, id = name) => ({id, name, arguments: JSON.stringify(args)});
const node = process.platform === 'win32' ? `& '${process.execPath}'` : `'${process.execPath}'`;
const run = node + ' script.cjs';

async function fixture(t: TestContext, mode: ConstructorParameters<typeof PermissionEngine>[1] = 'creative') {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-test-file-run-'));
  t.after(async () => {
    killBackgroundJobs(undefined, sessionId);
    await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });
  const context: ActorContext = {sessionId, ownerId: 'techne', activityId: 'task', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {return false;}};
  const permissions = new PermissionEngine(cwd, mode);
  const tools = new Tools(cwd, undefined, permissions, {home: cwd});
  const script = join(cwd, 'script.cjs');
  return {cwd, script, context, permissions, tools, execute: (name: string, args: unknown) => tools.execute(call(name, args), context)};
}

test('Write and Edit run the saved script, return both results and share Shell auditing', async t => {
  const f = await fixture(t);
  const script = `require('node:fs').writeFileSync('created.txt', 'first'); console.log('first');`;
  const write = await f.execute('Write', {file_path: f.script, content: script, run});
  assert.equal(write.isError, false, write.text);
  assert.match(write.text, /^Created\.\nExit code: 0\nfirst/);
  assert.deepEqual(write.changedFiles, ['created.txt']);
  assert.equal(await readFile(join(f.cwd, 'created.txt'), 'utf8'), 'first');

  const editCall = call('Edit', {file_path: f.script, old_string: `'first'`, new_string: `'second'`, replace_all: true, run});
  const edit = await f.tools.execute(editCall, f.context);
  assert.equal(edit.isError, false, edit.text);
  assert.match(edit.text, /^Applied 2 replacements\.\nExit code: 0\nsecond/);
  assert.deepEqual(edit.changedFiles, ['created.txt']);
  assert.deepEqual(await f.tools.snapshots.changedPaths([f.context.activityId], sessionId), [await realpath(f.script)]);
  assert.equal(await readFile(join(f.cwd, 'created.txt'), 'utf8'), 'second');
  assert.deepEqual(ledgerFacts([{role: 'assistant', text: '', toolCalls: [editCall]},
    {role: 'tool', name: 'Edit', callId: editCall.id, text: 'unrelated preview', ...ledgerEffects(edit), isError: false, changedFiles: ['created.txt']}]),
  {files: [f.script, 'created.txt'], commands: [{text: run, exit: '0'}]});
});

test('a failed run preserves the successful write and the command output in the runtime record', async t => {
  const f = await fixture(t);
  const content = `require('node:fs').writeFileSync('created.txt', 'before error'); console.error('command reported ENOENT'); process.exitCode = 3;`;
  const writeCall = call('Write', {file_path: f.script, content, run});
  const result = diagnoseToolError(writeCall, await f.tools.execute(writeCall, f.context));
  assert.equal(result.isError, true);
  const exit = /\nExit code: ([1-9]\d*)\b/.exec(result.text)?.[1];
  assert.ok(exit, result.text);
  assert.match(result.text, /^Created\.[\s\S]*command reported ENOENT/);
  assert.equal(await readFile(f.script, 'utf8'), content);
  assert.deepEqual(ledgerFacts([{role: 'assistant', text: '', toolCalls: [writeCall]},
    {role: 'tool', name: 'Write', callId: writeCall.id, ...result, ...ledgerEffects(result)}]),
  {files: [f.script, 'created.txt'], commands: [{text: run, exit}]});
});

test('failed writes and edits do not execute or request approval for the command', async t => {
  const f = await fixture(t);
  await mkdir(f.script);
  const result = await f.execute('Write', {file_path: f.script, content: 'unused', run: 'echo SKIP_COMMAND'});
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.text, /Shell result|SKIP_COMMAND/);
  const edit = await f.execute('Edit', {file_path: join(f.cwd, 'missing.txt'), old_string: 'before', new_string: 'after', run: 'echo SKIP_COMMAND'});
  assert.match(edit.text, /File not found/);
  assert.doesNotMatch(edit.text, /Shell result|SKIP_COMMAND/);
  assert.ok(f.tools.permissionGuard(f.context).snapshot().every(record => record.tool !== 'shell'));
});

for (const mode of ['default', 'auto', 'creative'] as const) {
  test(`Write run passes Shell permission rules in ${mode} mode`, async t => {
    const f = await fixture(t, mode);
    await f.permissions.add({scope: 'session', decision: 'allow', tool: 'write', pattern: '*'}, sessionId);
    await f.permissions.add({scope: 'session', decision: 'deny', tool: 'shell', pattern: '*'}, sessionId);
    const output = join(f.cwd, 'created.txt');
    const args = {file_path: f.script, content: `require('node:fs').writeFileSync('created.txt', 'ran')`, run};
    const denied = await f.execute('Write', args);
    assert.equal(denied.disposition, 'denied', denied.text);
    assert.match(denied.text, /^Created\.\n.*denied/i);
    assert.equal(denied.facts?.file?.kind, 'create');
    assert.equal(denied.facts?.command?.state, 'denied');
    assert.equal(await readFile(f.script, 'utf8'), args.content);
    await assert.rejects(access(output), {code: 'ENOENT'});
    assert.deepEqual(f.tools.permissionGuard(f.context).snapshot().map(record => [record.owner, record.tool, record.decision]),
      [['techne', 'write', 'allow'], ['techne', 'shell', 'deny']]);
    if (mode === 'default') {
      f.permissions.skipChecks = true;
      const allowed = await f.execute('Write', args);
      assert.equal(allowed.isError, false, allowed.text);
      assert.equal(await readFile(output, 'utf8'), 'ran');
    }
  });
}

test('Write run uses the Shell auto-background threshold, metadata and log', {timeout: 20_000}, async t => {
  const f = await fixture(t);
  f.tools.shellAutoBackgroundMs = () => 150;
  const content = `const fs = require('node:fs'); const timer = setInterval(() => {if (fs.existsSync('release')) {console.log('complete'); clearInterval(timer);}}, 20);`;
  const result = await f.execute('Write', {file_path: f.script, content, run});
  assert.equal(result.isError, false, result.text);
  const id = /moved to background job (job-\d+)/.exec(result.text)?.[1];
  assert.ok(id, result.text);
  assert.deepEqual(result.facts?.command, {jobId: id, state: 'running'});
  const [job] = listBackgroundJobs(sessionId).filter(job => job.id === id);
  assert.ok(job);
  assert.equal(job.ownerId, f.context.ownerId);
  assert.equal(job.activityId, f.context.activityId);
  assert.equal(job.callId, 'Write');
  assert.ok(job.logPath && result.text.includes(job.logPath));
  const waiting = f.execute('ShellJob', {id, wait: 'unlimited'});
  await writeFile(join(f.cwd, 'release'), '');
  const finished = await waiting;
  assert.deepEqual(finished.facts?.command, {jobId: id, state: 'exited', exitCode: 0});
  assert.equal(finished.facts?.launchId, job.callId);
  assert.equal(result.facts?.command?.state, 'running', 'the original observation never changes');
  assert.match(finished.text, /exited with code 0[\s\S]*complete/);
  assert.match(await readFile(job.logPath!, 'utf8'), /complete/);
});

test('Automa run requires a Shell grant and stays in the foreground when granted', {timeout: 20_000}, async t => {
  const f = await fixture(t);
  f.tools.shellAutoBackgroundMs = () => 10;
  const args = {file_path: f.script, content: `setTimeout(() => console.log('finished'), 200);`, run};
  const grant = {writes: ['script.cjs'], exclusive: []};
  const via = {label: 'test worker', workerId: 'T1', grant};
  const denied = await f.tools.execute(call('Write', args), {...f.context, via: {...via, grant: {...grant, tools: ['Write']}}});
  assert.equal(denied.disposition, 'denied');
  await assert.rejects(access(f.script), {code: 'ENOENT'});
  const result = await f.tools.execute(call('Write', args), {...f.context, via});
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Exit code: 0\nfinished/);
  assert.doesNotMatch(result.text, /moved to background job/);
});

test('file tool cards show the chained command and its outcome', () => {
  const write = toolFixture('Write', {file_path: 'script.cjs', content: 'code', run: 'node script.cjs'},
    'Saved.\nExit code: 0\nscript output', 'completed', 0, {file: {path: 'script.cjs', kind: 'create', stats: {added: 1, removed: 0}},
      commandStart: 7, command: {state: 'exited', exitCode: 0, outputStart: 13}}).rows().map(rowText).join('\n');
  assert.match(write, /Write.*exit 0/);
  assert.match(write, /\$ node script\.cjs[\s\S]*script output/);
  assert.match(write, /\bcode\b/);
  const edit = toolFixture('Edit', {file_path: 'script.cjs', old_string: 'x', new_string: 'y', run: 'node script.cjs'},
    'Saved.\nExit code: 2\ncommand error', 'failed', 0, {file: {path: 'script.cjs', kind: 'edit', replacements: 1},
      commandStart: 7, command: {state: 'exited', exitCode: 2, outputStart: 13}}).rows().map(rowText).join('\n');
  assert.match(edit, /Edit\(script\.cjs\)[^\n]*Saved[^\n]* · Error · Exit 2/);
  assert.match(edit, /\$ node script\.cjs[\s\S]*command error/);
});
