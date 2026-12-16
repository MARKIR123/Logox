import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {REASONING_CUTOFF_REMINDER} from '../src/prompts/runtime/recovery.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {toolRunFoldId} from '../src/tui/timeline/fold-id.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';

const thought = (): ModelTurn => ({message: {role: 'assistant', text: '', reasoning: '核对当前步骤的实现方式'},
  stop: 'length', usage: {input: 7000, output: 16384}});
const answer = (): ModelTurn => ({message: {role: 'assistant', text: '已核对文件内容。'}, stop: 'complete'});
const tool = (name: string, arguments_: unknown): ModelTurn => ({message: {role: 'assistant', text: '',
  toolCalls: [{id: 'call', name, arguments: JSON.stringify(arguments_)}]}, stop: 'tools'});

async function fixture(turns: ModelTurn[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-task-flow-'));
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request, onDelta) {
    requests.push(request);
    const turn = turns.shift(); assert.ok(turn, 'Unexpected additional model request');
    if (turn.message.reasoning) onDelta({kind: 'reasoning', text: turn.message.reasoning});
    if (turn.message.text) onDelta({kind: 'text', text: turn.message.text});
    return structuredClone(turn);
  }};
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}}, {}, cwd, cwd);
  const app = await createApplication({cwd, sessionId: 'task-flow', config, provider, resourceOptions: {home: cwd, boundary: cwd}});
  return {cwd, config, app, provider, requests, async close() {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}

test('Director stops after repeated reasoning-only turns while preserving usage and valid history', async () => {
  const f = await fixture([thought(), thought(), thought()]);
  try {
    const handle = f.app.ensemble.dispatch('logox', '核对这个任务'); await handle.done;
    assert.equal(f.requests.length, 3);
    assert.equal(f.app.store.activities.get('task-flow', handle.activityId)?.status, 'failed');
    assert.equal(f.requests[1]!.messages.findLast(message => message.role === 'context' && message.kind === 'reminder')?.text, REASONING_CUTOFF_REMINDER);
    assert.equal(f.requests[2]!.messages.findLast(message => message.role === 'context' && message.kind === 'reminder')?.text, REASONING_CUTOFF_REMINDER);
    for (const request of f.requests) assert.ok(request.messages.every(message => message.role !== 'assistant' || message.text.trim() || message.toolCalls?.length));
    const history = await f.app.journal.load('task-flow', 'logox');
    const reasoning = history.filter(entry => entry.message?.role === 'assistant' && entry.message.reasoning);
    assert.equal(reasoning.length, 3, 'The final exhausted turn retains original reasoning');
    const usage = f.app.contexts.meter({sessionId: 'task-flow', ownerId: 'logox'}).usageRecords();
    assert.equal(usage.filter(record => record.category === 'task').reduce((sum, record) => sum + record.output, 0), 3 * 16384,
      'Terminal requests retain actual usage');
  } finally {await f.close();}
});

test('truncated batches execute no effects and preserve valid history across bounded recovery', async () => {
  const truncated: ModelTurn = {message: {role: 'assistant', text: '已确认目标是独立文件。', toolCalls: [
    {id: 'first', name: 'write', arguments: '{"file_path":"bad.txt","content":"must not write"}'},
    {id: 'second', name: 'read', arguments: '{"file_path":'},
  ]}, stop: 'length'};
  const f = await fixture([truncated, truncated, truncated]);
  try {
    const handle = f.app.ensemble.dispatch('logox', '创建文件'); await handle.done;
    assert.equal(f.requests.length, 3);
    await assert.rejects(readFile(join(f.cwd, 'bad.txt')));
    assert.equal(f.app.store.interactions.list().length, 0, 'Truncated batches do not enter approval or execution');
    for (const request of f.requests.slice(1)) assert.ok(request.messages.every(message =>
      message.role !== 'assistant' || !message.toolCalls?.length));
    assert.ok(f.requests[1]!.messages.some(message => message.role === 'assistant' && message.text === truncated.message.text),
      'Valid text survives removal of truncated tool calls');
    const history = await f.app.journal.load('task-flow', 'logox');
    assert.equal(history.filter(entry => entry.role === 'tool').length, 6, 'All unexecuted batch results remain recorded');
    assert.match(f.app.store.activities.get('task-flow', handle.activityId)!.detail, /truncated/);
  } finally {await f.close();}
});

const withText = (text: string, turn: ModelTurn): ModelTurn => ({...turn, message: {...turn.message, text}});

test('assistant prose and tool calls restore without adding step phases', async () => {
  const f = await fixture([
    withText('⏵ Reading facts', tool('read', {path: 'facts.txt'})), thought(),
    withText('⏵ Preparing the report', tool('read', {path: 'facts.txt'})),
    thought(), answer(),
  ]);
  try {
    await writeFile(join(f.cwd, 'facts.txt'), 'confirmed');
    const handle = f.app.ensemble.dispatch('logox', '读取并核对事实'); await handle.done;
    const activity = f.app.store.activities.get('task-flow', handle.activityId)!;
    assert.equal(activity.status, 'completed');
    assert.ok(!('progress' in activity));
    assert.equal(f.requests.length, 5);
    const seen = f.requests[4]!.messages.filter(message => message.role === 'assistant').map(message => message.text);
    assert.deepEqual(seen, ['⏵ Reading facts', '⏵ Preparing the report']);
    const history = await f.app.journal.load('task-flow', 'logox');
    assert.ok(history.every(entry => entry.step?.stage === undefined));
    await f.app.close();
    const restored = await createApplication({cwd: f.cwd, sessionId: 'task-flow', config: f.config, provider: f.provider,
      resourceOptions: {home: f.cwd, boundary: f.cwd}});
    try {
      assert.equal(f.requests.length, 5);
      const messages = restored.store.getSnapshot().messages;
      assert.deepEqual(messages.filter(message => message.role === 'assistant' && seen.includes(message.text)).map(message => message.text), seen);
      assert.equal(restored.store.getSnapshot().messages.filter(message => message.kind === 'thinking').length, 5);
    } finally {await restored.close();}
  } finally {await f.close();}
});

test('permission denials retain a distinct disposition from execution errors', async () => {
  const f = await fixture([tool('write', {path: 'blocked.txt', content: 'blocked'}), tool('read', {path: 'missing.txt'}), answer()]);
  try {
    await f.app.permissions.add({scope: 'session', decision: 'deny', tool: 'write', pattern: '**'});
    const handle = f.app.ensemble.dispatch('logox', '尝试文件操作'); await handle.done;
    const messages = f.app.store.getSnapshot().messages;
    const denied = messages.find(message => message.kind === 'tool' && message.step?.title.startsWith('write'))!;
    const failed = messages.find(message => message.kind === 'tool' && message.step?.title.startsWith('read'))!;
    assert.equal(denied.step?.disposition, 'denied');
    assert.equal(failed.step?.disposition, 'error');
    const snapshot = f.app.store.getSnapshot(), run = toolRunFoldId(denied.id);
    const folded = buildStageRows(snapshot, 'task-flow', 'logox', 100, {}, null);
    assert.match(folded.find(row => row.messageId === run)?.text ?? '', /1 denied · 1 failed/);
    const rows = buildStageRows(snapshot, 'task-flow', 'logox', 100, {[run]: true}, null);
    assert.ok(rows.some(row => row.text.includes('Denied')));
    assert.ok(!rows.some(row => /Error\s*$/.test(row.text)), 'errors show their reason inline, never a trailing Error label');
    assert.ok(!rows.some(row => row.text.includes('许可已拒绝')));
  } finally {await f.close();}
});
