import test from 'node:test';
import assert from 'node:assert/strict';
import type {TerminalSession, ToolReceipt} from '../../../dist/src/terminal-plugin.js';
import {OrcaCli} from './orca-cli.js';
import {activate} from './link.js';

const runId = 'run_current';
const receipt = (name: string, args: object, text: string): ToolReceipt => ({name, arguments: JSON.stringify(args), text, time: 1});
const json = (result: object) => JSON.stringify({ok: true, result});
const question = {...receipt('OrcaLink', {action:'ask', to:['term_one','term_two']}, 'Accepted'),
  receipt: JSON.stringify({run:runId, accepted:[{peer:'term_one',messageId:'msg_a'}, {peer:'term_two',messageId:'msg_b'}]})};
const background = receipt('Shell', {command: 'orca orchestration worker-start --agent example --json'}, 'Background job job-3 (pid 10) running in the background.');
const dispatch = {runId, dispatchId: 'ctx_d', taskId: 'task_x', terminal: 'term_worker', model: 'example'};
const job = receipt('ShellJob', {id: 'job-3'}, 'Background job job-3 exited with code 0.\nLast output:\n' + json(dispatch));
const status = {type: 'status', from_handle: 'term_two', thread_id: 'msg_b', id: 'msg_reply', subject: 'Reply', body: 'Full\n' + '文'.repeat(9000),
  run_id: runId, to_handle: 'run:' + runId, created_at: '2026-01-01T00:00:00Z'};
const worker = {...status, type: 'worker_done', from_handle: 'term_worker', thread_id: null, id: 'msg_done', body: 'Result', payload: JSON.stringify(dispatch)};

function fixture(receipts: ToolReceipt[]) {
  const prompts: string[] = [];
  const reports: Parameters<TerminalSession['report']>[0][] = [];
  const batches: Parameters<TerminalSession['replies']>[0][] = [];
  const listeners = new Set<(rs: readonly ToolReceipt[]) => void>();
  let run!: (s: string, app: TerminalSession) => void | Promise<void>, close!: () => void | Promise<void>;
  const make = (initial: ToolReceipt[]): TerminalSession => ({sessionId: 'same', permissionMode: 'default', persistent: true,
    onToolReceipts(cb) {listeners.add(cb); cb(initial); return () => listeners.delete(cb);},
    report(r) {reports.push(r);}, async replies(batch) {batches.push(batch);}, notice() {}, async pick() {assert.fail();}, async collaborate(prompt) {prompts.push(prompt);}});
  let current = make(receipts);
  const hooks = activate({cwd: process.cwd(), env: {ORCA_TERMINAL_HANDLE: 'term_here'}, session: () => current,
    registerTool() {}, registerCommand(_, command) {run = command.handler;}, onDispose(fn) {close = fn;}})!;
  return {reports, prompts, batches, close, listeners, disconnect: () => run('disconnect', current), manual: () => run('reports', current), publish: (...rs: ToolReceipt[]) => listeners.forEach(cb => cb(rs)),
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

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const target = {activityId: 'review', callId: 'ask', receiptId: 'receipt'};
const live = {...question, live: true, replyTo: target};

test('only new asks start watching, including later corrections; no CLI trigger or duplicate from a manual refresh', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let messages = [status];
  const check = t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => []);
  const f = fixture([]); t.after(f.close);
  f.publish(receipt('Shell', {command: 'orca orchestration inbox --json'}, ''));
  assert.equal(check.mock.callCount(), 0);
  f.publish(live);
  await flush();
  assert.equal(check.mock.calls[0]!.arguments[1], undefined, 'read the current mailbox before pinned reply-only runs');
  assert.deepEqual(f.batches.map(b => b.map(r => r.replyTo)), [[target]]);
  messages = [status, {...status, id:'msg_next'}, {...status, id:'msg_next'}, {...status, id:'msg_wrong', from_handle:'term_one'},
    {...status, id:'msg_wrongrun',run_id:'run_else'}, {...status, id:'msg_re', to_handle:'run:other'}];
  t.mock.timers.tick(5000);
  await f.manual();
  assert.equal(check.mock.callCount(), 2);
  assert.deepEqual(f.batches.map(b => b.map(r => r.key)), [['msg_reply'], ['msg_next']]);
  f.switch();
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(check.mock.callCount(), 2);
  assert.equal(f.reports.length, 0);
});

test('same sender and subject, different questions and out-of-order answers keep their own original targets', async t => {
  const another = {...live, replyTo: {...target, receiptId:'another'}, receipt: JSON.stringify({run:runId,
    accepted:[{peer:'term_two',messageId:'msg_second',name:'Snapshot'}]})};
  t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages: [
    {...status, id:'msg_early', thread_id:'msg_second'}, status]}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => []);
  const f = fixture([]); t.after(f.close);
  f.publish(live, another);
  await flush();
  assert.deepEqual(f.batches.map(b => b.map(r => [r.key, r.replyTo])), [[['msg_early', another.replyTo], ['msg_reply', target]]]);
  assert.equal(f.batches[0]![0]!.sender, 'Orca · Snapshot');
});

test('restored contacts wake on new Run requests only; reject wrong routing, offline peers and old mail', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.parse(status.created_at) + 1000});
  const old = {...status, id:'msg_old', thread_id:null, type:'question', body:'hello'};
  const messages: unknown[] = [status, old];
  const check = t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => [{id:'term_two',title:'peer'}, {id:'term_other',title:'not contacted'}]);
  const f = fixture([{...live, live:false}]); t.after(f.close);
  await flush();
  assert.deepEqual(f.prompts, []);
  t.mock.timers.tick(2000);
  const next = {...old, id:'msg_new',created_at:new Date().toISOString()};
  messages.push(next, next, {...next,id:'msg_offline',from_handle:'term_one'}, {...next,id:'msg_unknown',from_handle:'term_other'},
    {...next,id:'msg_thread',thread_id:'msg_a'}, {...next,id:'msg_else',run_id:'run_else'}, {...next,id:'msg_wrong',to_handle:'run:else'},
    {...next,id:'msg_big',body:'x'.repeat(8001)}, {...next,id:'msg_invalid',created_at:'bad'}, {...next,id:'msg_other',type:'unknown'},
    {...next,id:'msg_hand',type:'handoff'});
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(check.mock.callCount(), 2);
  assert.deepEqual(f.prompts.map(p => /replyTo: (\w+)/.exec(p)?.[1]), ['msg_new','msg_hand']);
  await f.manual();
  assert.equal(f.prompts.length, 2);
  await f.disconnect();
  messages.push({...next, id:'msg_disconnected'});
  await f.manual();
  assert.equal(f.prompts.length, 2);
  assert.equal(f.batches.length, 1);
});

test('a receipt without a host reply target does not start a watcher', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const check = t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId, messages: [status]}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => []);
  const f = fixture([question]); t.after(f.close);
  await flush();
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(check.mock.callCount(), 1);
  assert.equal(f.reports.length, 1);
});

test('a different bound run cannot satisfy a dispatch; manual refresh can recover without a live peer', async t => {
  let current = 'run_other';
  t.mock.method(OrcaCli.prototype, 'reports', async () => ({runId: current, messages: [worker, status].map(r => ({...r, run_id: current, to_handle: 'run:' + current}))}));
  t.mock.method(OrcaCli.prototype, 'peers', async () => {throw Error('offline');});
  const f = fixture([background, job, question]);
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
    receipt('OrcaLink', {action:'ask', to:['term_two']}, question.receipt),
    receipt('Shell', {command:'orca orchestration send --to term_two --type question --json'}, json({messageId:'msg_b'})),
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
