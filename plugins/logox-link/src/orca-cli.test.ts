import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {test} from 'node:test';
import {OrcaCli, type OrcaMessage} from './orca-cli.js';

const terminal = 'term_local';
const message: OrcaMessage = {id: 'msg_58dd4be18421', from: 'term_fixture',
  type: 'question', subject: 'x', body: 'text'};

// Node is the only executable used here. No Orca installation, account or fixture files.
function fake(script: string): OrcaCli {
  return new OrcaCli(process.execPath, terminal, ['-e', script, '--']);
}

function response(value: unknown, expected?: string[]): OrcaCli {
  return fake(`
    const expected = ${JSON.stringify(expected)};
    if (expected) require('node:assert/strict').deepEqual(process.argv.slice(1), expected);
    console.error('keepalive');
    console.log(${JSON.stringify(JSON.stringify(value))});
  `);
}

test('reports query only the bound run without waiting, acknowledging or consuming mail', async () => {
  const data = {runId: 'run_here', messages: []};
  const cli = response({ok: true, result: data}, ['orchestration', 'check', '--all', '--full', '--json']);
  assert.deepEqual(await cli.reports(new AbortController().signal), data);
});

test('check reads nested messages and ignores stderr keepalives', async () => {
  const cli = response({ok: true, result: {messages: [message]}},
    ['orchestration', 'check', '--terminal', terminal, '--wait', '--timeout-ms', '120000', '--json']);
  const {signal} = new AbortController();
  assert.deepEqual(await cli.wait(signal), [message]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('check distinguishes an empty wait from errors and malformed messages', async () => {
  const {signal} = new AbortController();
  assert.deepEqual(await response({ok: true, result: {messages: []}}).wait(signal), []);
  await assert.rejects(response([]).wait(signal), /Invalid Orca JSON/);
  await assert.rejects(response({ok: false, error: 'denied', messages: []}).wait(signal), /check failed/);
  await assert.rejects(response({ok: true, result: {messages: [message, {id: 'msg_bad'}]}}).wait(signal), /Invalid Orca message/);
});

test('CLI failures redact diagnostics and bound output', async () => {
  const {signal} = new AbortController();
  const cli = fake(`console.error('private diagnostic'); console.log('private output'); process.exitCode = 7`);
  await assert.rejects(cli.wait(signal), {message: 'Orca check failed (exit 7).'});
  await assert.rejects(fake(`console.log('private output')`).wait(signal), {message: 'Invalid Orca JSON response.'});
  await assert.rejects(fake(`process.stderr.write('x'.repeat(5 * 1024 * 1024))`).wait(signal), /output limit/);
});

test('abort rejects before launch or after stopping a pending child and removes listeners', {timeout: 10_000}, async () => {
  const controller = new AbortController();
  const cli = fake('setInterval(() => {}, 1000)');
  const pending = cli.wait(controller.signal);
  controller.abort(new Error('private reason'));
  const expected = {name: 'AbortError', message: 'Orca request cancelled.'};
  await assert.rejects(pending, expected);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  await assert.rejects(cli.wait(controller.signal), expected);
});

test('discovery requires a nonblank agent identity on the peer only and never guesses by title', async () => {
  const local = {handle: terminal, connected: true, orphaned: false, worktreePath: process.cwd()};
  const agent = {...local, handle: message.from, agentIdentity: 'example', title: 'Shell'};
  const terminals = [local, agent, agent, {...local, handle: 'term_plain', title: 'Logox Agent'},
    ...['', ' \t ', null, true].map((agentIdentity, i) => ({...agent, handle: 'term_invalid_' + i, agentIdentity})),
    {...agent, handle: 'term_other', worktreePath: '..'}, {...agent, handle: 'term_offline', connected: false},
    {...agent, handle: 'term_orphan', orphaned: true}, {...agent, handle: 'bad'}];
  const cli = response({ok: true, result: {terminals}}, ['terminal', 'list', '--worktree', 'current', '--json']);
  assert.deepEqual(await cli.peers(process.cwd(), new AbortController().signal), [{id: message.from, title: 'Shell', identity: 'example'}]);
});

test('explicit connections need both live endpoints in this project but no agent identity', async () => {
  const {signal} = new AbortController();
  const local = {handle: terminal, connected: true, orphaned: false, worktreePath: process.cwd()};
  const peer = {...local, handle: message.from};
  const check = (...terminals: unknown[]) => response({ok: true, result: {terminals}},
    ['terminal', 'list', '--worktree', 'current', '--json']).sameProject(message.from, process.cwd(), signal);

  assert.equal(await check(local, peer), true);
  assert.equal(await check(peer), false);
  assert.equal(await check(local, {...peer, worktreePath: '..'}), false);
  assert.equal(await check(local, {...peer, connected: false}), false);
  assert.equal(await check(local, {...peer, orphaned: true}), false);
});
