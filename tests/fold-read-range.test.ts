import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ActorContext} from '../src/actors/ensemble.js';
import {contextPolicySchema} from '../src/config/config.js';
import {ContextManager} from '../src/context/manager.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {RESTORED_FILES_HEADER} from '../src/prompts/compaction.js';
import {Journal} from '../src/store/journal.js';
import {Tools} from '../src/tools/index.js';

// Independent folds: a successful Edit would itself register a fresh view and mask a missing restore.
for (const changed of [false, true]) test(`cold fold of Read at line 760: ${changed ? 'protect an outside change' : 'restore and edit the range'}`, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-fold-range-')));
  t.after(() => rm(cwd, {recursive: true, force: true, maxRetries: 5}));
  const file = join(cwd, 'ports.ts'), target = 'const requestedPort = 8081;';
  const lines = Array.from({length: 800}, (_, i) => `export const port${i + 1} = ${2000 + i};`);
  lines[759] = target;
  const source = lines.join('\n');
  await writeFile(file, source);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd, dataDir: join(cwd, 'data')});
  const journal = new Journal(join(cwd, 'state')), signal = new AbortController().signal;
  const id = {sessionId: 's', ownerId: 'logox'}, next = {...id, activityId: 'next'};
  const ctx: ActorContext = {...id, activityId: 'old', history: [], signal, report() {}, say() {}, async record() {},
    async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {assert.fail('Unexpected approval');}};
  const old = {...id, version: 1 as const, time: 1_700_000_000_000, activityId: 'old'};
  const call = {id: 'read', name: 'Read', arguments: JSON.stringify({file_path: file, offset: 760, limit: 1})};
  await journal.append({...old, role: 'user', text: 'Find the port.'});
  await journal.append({...old, role: 'assistant', text: '', message: {role: 'assistant', text: '', toolCalls: [call]}});
  const result = await tools.execute(call, ctx);
  assert.ok(!result.isError, result.text);
  assert.partialDeepStrictEqual(result.facts?.read, {kind: 'text', offset: 760, lines: 1});
  await journal.append({...old, role: 'tool', text: result.text,
    message: {role: 'tool', name: call.name, callId: call.id, text: result.text, isError: result.isError, read: result.facts?.read},
    step: {title: 'Read ports', call, facts: result.facts, state: 'completed', elapsedMs: 1}});
  await journal.append({...old, role: 'assistant', text: 'work '.repeat(9000) + '\n\n<synopsis title="Settings">\nInspected settings.\n</synopsis>'});
  await journal.finishRecord(id.sessionId, id.ownerId, old.activityId, 'completed');
  await journal.append({...old, ...next, role: 'user', text: 'Update that port.'});
  const manager = new ContextManager({journal, cwd, maxOutput: 256, now: () => old.time + 600_000,
    cacheLifetime: () => ({ms: 300_000, confidence: 'known'}), model: () => ({identity: 'fixture', window: 131072}),
    policy: () => contextPolicySchema.parse({keep_recent_rounds: 0, keep_recent_tools: 0}), summarizer: () => assert.fail('offline'),
    folded: who => tools.forgetFileViews(who.sessionId, who.ownerId),
    restored: (who, files) => tools.noteRestoredReads(who.sessionId, who.ownerId, files)});
  const base = {system: 'fixture', tools: []};
  const messages = async () => (await manager.prepare(next, base, signal)).request.messages;
  assert.ok((await messages()).some(m => m.role === 'tool' && m.text.includes(`760: ${target}`)));
  await manager.roundStart(next, base, signal, {keepLast: false});
  const folded = await messages();
  assert.ok(!folded.some(m => m.role === 'tool'));
  const block = folded.find(m => m.text.startsWith(RESTORED_FILES_HEADER));
  assert.ok(block);
  assert.ok(block.text.includes(`760: ${target}`), 'fold dropped the only line read at 760');
  assert.ok(!block.text.includes(lines[0]!), 'unrelated file head restored');

  // Match the unchanged name, not the value: a stale Edit would still find its unique match.
  const disk = changed ? source.replace('8081', '9001') : source;
  if (changed) await writeFile(file, disk);
  const edit = await tools.execute({id: 'edit', name: 'Edit', arguments: JSON.stringify({file_path: file,
    old_string: 'requestedPort', new_string: 'servicePort'})}, {...ctx, ...next});
  assert.equal(await readFile(file, 'utf8'), changed ? disk : source.replace('requestedPort', 'servicePort'));
  if (changed) {
    assert.ok(edit.isError);
    assert.match(edit.text, /lines 760 .*changed since you last saw/);
  } else assert.ok(!edit.isError, edit.text);
});
