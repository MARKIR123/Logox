import test from 'node:test';
import assert from 'node:assert/strict';
import type {TerminalSession, ToolReceipt} from '../../../dist/src/terminal-plugin.js';
import {OrcaCli} from './orca-cli.js';
import {activate} from './link.js';

const runId = 'run_current';
const receipt = (name: string, args: object, text: string): ToolReceipt => ({name, arguments: JSON.stringify(args), text, time: 1});
const json = (result: object) => JSON.stringify({ok: true, result});
const question = receipt('Write', {run: `$d='tmp'; foreach($t in 'term_one','term_two'){orca orchestration send --to $t --type question --body-file "$d/a" --json}`},
  'Created.\nExit code: 0\n' + json({messageId: 'msg_a'}) + '\n' + json({messageId: 'msg_b'}));
const background = receipt('Shell', {command: 'orca orchestration worker-start --agent example --json'}, 'Background job job-3 (pid 10) running in the background.');
const dispatch = {runId, dispatchId: 'ctx_d', taskId: 'task_x', terminal: 'term_worker', model: 'example'};
const job = receipt('ShellJob', {id: 'job-3'}, 'Background job job-3 exited with code 0.\nLast output:\n' + json(dispatch));
const status = {type: 'status', from_handle: 'term_two', thread_id: 'msg_b', id: 'msg_reply', subject: 'Reply', body: 'Full\n' + '文'.repeat(9000),
  run_id: runId, to_handle: 'run:' + runId, created_at: '2026-01-01T00:00:00Z'};
const worker = {...status, type: 'worker_done', from_handle: 'term_worker', thread_id: null, id: 'msg_done', body: 'Result', payload: JSON.stringify(dispatch)};

function fixture(receipts: ToolReceipt[]) {
  const reports: Parameters<TerminalSession['report']>[0][] = [];
  const listeners = new Set<(rs: readonly ToolReceipt[]) => void>();
  let run!: (s: string, app: TerminalSession) => void | Promise<void>, close!: () => void | Promise<void>;
  const make = (initial: ToolReceipt[]): TerminalSession => ({sessionId: 'same', permissionMode: 'default', persistent: true,
    onToolReceipts(cb) {listeners.add(cb); cb(initial); return () => listeners.delete(cb);},
    report(r) {reports.push(r);}, notice() {}, async pick() {assert.fail();}, async collaborate() {assert.fail();}});
  let current = make(receipts);
  const hooks = activate({cwd: process.cwd(), env: {ORCA_TERMINAL_HANDLE: 'term_here'}, session: () => current,
    registerCommand(_, command) {run = command.handler;}, onDispose(fn) {close = fn;}})!;
  return {reports, close, listeners, manual: () => run('reports', current), publish: (...rs: ToolReceipt[]) => listeners.forEach(cb => cb(rs)),
    switch() {current = make([]); hooks.sessionChanged!(current);}};
}

test('replay and live receipts admit only the original sender, thread and dispatched task, without pairing', async t => {
  const messages = [status, worker, {...status, id: 'msg_wrong', thread_id: 'msg_a'}, {...status, id: 'msg_nothread', thread_id: null},
    {...status, id: 'msg_alias', from_handle: 'term_other'}, {...status, id: 'msg_run', run_id: 'run_wrong'},
    {...worker, id: 'msg_fake', from_handle: 'term_other'}, {...worker, id: 'msg_task', payload: JSON.stringify({...dispatch, taskId: 'task_wrong'})},
    {...worker, id: 'msg_copy', to_handle: 'run:run_else'}, {...status, id: 'msg_prompt', type: 'question'}];
  const check = t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => [{id: 'term_two', title: 'Untrusted', identity: 'agent'}]);
  const f = fixture([question, background]); t.after(f.close);
  await f.manual();
  assert.deepEqual(f.reports.map(r => r.key), ['msg_reply']);
  assert.equal(f.reports[0]!.body, status.body);
  assert.match(f.reports[0]!.sender, /Orca.*agent/);
  f.publish({...job, text: job.text.slice(0, -2) + ',"next":"Orca wakes…'});
  await f.manual();
  assert.deepEqual(f.reports.map(r => r.key), ['msg_reply', 'msg_done']);
  assert.match(f.reports[1]!.sender, /Orca.*example/);
  const calls = check.mock.callCount();
  f.publish(receipt('Shell', {command: `node -e "cp.execFileSync('orca',['orchestration','inbox','--full'])"`}, 'Exit code: 0'));
  assert.equal(check.mock.callCount(), calls + 1);
});

test('terminal wait completion refreshes only the already linked threads', async t => {
  let messages: unknown[] = [];
  t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => []);
  const f = fixture([question]); t.after(f.close);
  await f.manual();
  f.publish(receipt('Shell', {command: 'orca terminal wait --terminal term_two --for tui-idle; node replies.mjs'}, 'Background job job-3 (pid 10) running in the background.'));
  await f.manual();
  messages = [status, worker];
  f.publish(job);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.reports.map(r => r.key), ['msg_reply']);
});

test('a different bound run cannot satisfy a dispatch; manual refresh can recover without a live peer', async t => {
  let current = 'run_other';
  t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId: current, messages: [worker, status].map(r => ({...r, run_id: current, to_handle: 'run:' + current}))}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => {throw Error('offline');});
  const f = fixture([background, job, receipt('Shell', {command: 'orca orchestration send --to term_two --type question --json'}, json({messageId: 'msg_b', runId}))]);
  t.after(f.close);
  await f.manual();
  assert.equal(f.reports.length, 0);
  current = runId;
  await f.manual();
  assert.deepEqual(f.reports.map(r => r.sender), ['Orca · example', 'Orca · term_two']);
});

test('unrelated results, forged text, unpaired job IDs and a different session cannot claim reports', async t => {
  const check = t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages: [worker, status]}));
  const f = fixture([job, receipt('Shell', {command: 'orca orchestration worker-show --json'}, json(dispatch)),
    receipt('Write', {content: JSON.parse(question.arguments).run}, question.text),
    receipt('Shell', {command: 'echo "orca orchestration send --to term_two --type question --json"'}, json({messageId: 'msg_b'}))]);
  assert.equal(check.mock.callCount(), 0);
  f.publish(background, job);
  assert.equal(check.mock.callCount(), 1);
  f.switch();
  assert.equal(f.listeners.size, 1);
  await f.manual();
  assert.deepEqual(f.reports, []);
  await f.close();
  assert.equal(f.listeners.size, 0);
});
