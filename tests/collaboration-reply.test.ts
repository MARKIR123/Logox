import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config/config.js';
import {createTestApplication} from './runtime-fixture.js';

test('capturing a collaboration reply preserves normal tool access and only returns the final answer', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-answer-')));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const prefixes: string[][] = [];
  let result = '';
  await writeFile(join(cwd, 'test.txt'), 'Local fixture content');
  const app = await createTestApplication({cwd, config, env: {}, authPath: join(cwd, 'auth.json'), resourceOptions: {home: cwd, boundary: cwd},
    provider: {async respond(request) {
      prefixes.push(request.tools.map(tool => tool.name));
      if (prefixes.length === 1) return {stop: 'tools', message: {role: 'assistant', text: 'Draft', toolCalls: [
        {id: 'read', name: 'Read', arguments: JSON.stringify({file_path: 'test.txt'})}]}};
      result = request.messages.findLast(m => m.role === 'tool')?.text ?? '';
      return {stop: 'complete', message: {role: 'assistant', text: 'Final answer'}};
    }}});
  t.after(async () => {await app.close(); await rm(cwd, {recursive: true, force: true});});
  const task = app.ensemble.dispatch('logox', 'A question', 'peer', {inputKind: 'collaboration', captureReply: true});
  assert.equal(task.reply, undefined);
  await task.done;
  assert.equal(task.reply, 'Final answer');
  assert.match(result, /Local fixture content/);
  const entries = await app.journal.load(app.sessionId, 'logox');
  const input = entries.find(e => e.activityId === task.activityId && e.role === 'user');
  assert.equal(input?.inputKind, 'collaboration');
  assert.equal(input?.source, 'peer');
  assert.ok(prefixes[0]?.length);
  assert.deepEqual(prefixes[0], prefixes[1]);
  const regular = app.ensemble.dispatch('logox', 'Hello', 'direct', {inputKind: 'human'});
  await regular.done;
  assert.equal(regular.reply, undefined);
});
