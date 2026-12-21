import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';
import {createTestApplication, waitForSnapshot} from './runtime-fixture.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import {waitFor} from './wait-for.js';

function gate() {let resolve!: () => void; const promise = new Promise<void>(done => {resolve = done;}); return {promise, resolve};}
const correction = 'Change target: write only fresh.txt now.';
const write = (id: string, file_path: string) => ({id, name: 'Write', arguments: JSON.stringify({file_path, content: id})});

for (const [mode, boundary] of [['steer', 'provider'], ['steer', 'read'], ['steer', 'between'], ['queue', 'between'], ['cancel', 'between']] as const) {
  test(`${mode} at ${boundary}: dispatch only the calls still eligible in this activity`, {timeout: 15000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'logox-test-steer-'));
    const first = join(cwd, 'first.txt'), old = join(cwd, 'old.txt'), fresh = join(cwd, 'fresh.txt');
    const between = boundary === 'between', steer = mode === 'steer';
    const pending = boundary === 'read' ? {id: 'old', name: 'Read', arguments: JSON.stringify({file_path: old})} : write('old', old);
    const calls = between ? [write('first', first), pending] : [pending];
    const reached = gate(), release = gate();
    const requests: ModelRequest[] = [];
    const provider: Provider = {async respond(request) {
      requests.push(request);
      if (requests.length === 1) {
        if (!between) {reached.resolve(); await release.promise;}
        return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: calls}};
      }
      if (steer && requests.length === 2) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [write('fresh', fresh)]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }};
    const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
    const app = await createTestApplication({cwd, config, sessionId: 's', provider, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
    try {
      if (boundary === 'read') await writeFile(old, 'old-file-sentinel');
      // Hold the loop only after the first result is durable, before it can dispatch the next call.
      const append = app.journal.append.bind(app.journal);
      app.journal.append = async entry => {
        await append(entry);
        if (entry.message?.role === 'tool' && entry.message.callId === 'first') {reached.resolve(); await release.promise;}
      };
      const task = app.ensemble.dispatch('logox', 'Process the old target.');
      await Promise.race([reached.promise, task.done.then(() => assert.fail('missed dispatch boundary'))]);
      if (mode === 'cancel') app.cancel(task.activityId);
      else if (steer) await app.submit(correction, 'logox', {mode, activityId: task.activityId});
      else await app.submit(correction, 'logox', {mode});
      if (between) assert.equal(await readFile(first, 'utf8'), 'first');
      assert.equal(existsSync(old), boundary === 'read');
      release.resolve(); await task.done;
      if (mode === 'queue') await waitFor(() => !app.ensemble.isBusy() && requests.length >= 3, Boolean, {label: 'queued round'});
      if (between) assert.equal(await readFile(first, 'utf8'), 'first');
      if (boundary !== 'read') assert.equal(existsSync(old), mode === 'queue', 'old write must yield only to Steer or cancellation');
      const rows = (await app.journal.load('s', 'logox')).flatMap(e => e.message?.role === 'tool' ? [e.message] : []);
      assert.deepEqual(rows.map(m => [m.callId, m.isError]), [
        ...(between ? [['first', false]] : []), ['old', mode !== 'queue'], ...(steer ? [['fresh', false]] : []),
      ]);
      if (mode === 'cancel') {assert.equal(requests.length, 1); return;}
      const next = requests[1]!.messages;
      assert.deepEqual(next.flatMap(m => m.role === 'assistant' ? m.toolCalls?.map(c => c.id) ?? [] : []), calls.map(c => c.id));
      const results = next.filter(m => m.role === 'tool');
      assert.deepEqual(results.map(m => m.callId), calls.map(c => c.id));
      assert.equal(next.some(m => m.role === 'user' && m.text.includes(correction)), steer);
      if (steer) {
        assert.match(results.at(-1)!.text, /Not dispatched.*Steer/is);
        assert.ok(!results.at(-1)!.text.includes('old-file-sentinel'));
        assert.equal(await readFile(fresh, 'utf8'), 'fresh');
      } else assert.ok(requests[2]!.messages.some(m => m.role === 'user' && m.text.includes(correction)));
    } finally {release.resolve(); await app.close(); await rm(cwd, {recursive: true, force: true});}
  });
}

for (const mode of ['direct', 'script', 'follow-up'] as const) {
  test('Steer withdraws only the pending approval: ' + mode, {timeout: 15000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'logox-test-approval-'));
    const path = join(cwd, 'old.txt'), sessionId = 'approval';
    const requests: ModelRequest[] = [];
    const args = {file_path: path, content: 'saved'};
    const code = 'await tools.Write(' + JSON.stringify(args) + ');';
    const call = mode === 'script'
      ? {id: 'old', name: 'Script', arguments: JSON.stringify({description: 'Save example', code})}
      : {id: 'old', name: 'Write', arguments: JSON.stringify({...args, ...(mode === 'follow-up' ? {run: 'node -e "console.log(123)"'} : {})})};
    const provider: Provider = {async respond(request) {
      requests.push(request);
      if (requests.length === 1) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }};
    const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'fixture', context_window: 131072}, permissions: {mode: 'default'}}, {}, cwd, cwd);
    const app = await createTestApplication({cwd, sessionId, config, provider, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
    const pending = async () => {
      await waitForSnapshot(app.store, s => s.interactions.some(item => item.status === 'pending') || requests.length > 1);
      const item = app.store.interactions.list().find(i => i.status === 'pending');
      assert.ok(item?.kind === 'permission', JSON.stringify(requests[1]?.messages.at(-1)));
      return item;
    };
    try {
      const task = app.ensemble.dispatch('logox', 'Save an example.');
      if (mode === 'follow-up') assert.ok(app.store.interactions.respond(answerEnvelope(await pending(), {kind: 'permission', decision: 'allow_once'})).ok);
      const approval = await pending();
      assert.equal(existsSync(path), mode === 'follow-up');
      await app.submit(correction, 'logox', {mode: 'steer', activityId: task.activityId});
      await task.done;
      assert.equal(app.store.interactions.respond(answerEnvelope(approval, {kind: 'permission', decision: 'allow_once'})).ok, false);
      assert.equal(app.tools.permissionGuard({sessionId}).snapshot().some(item => item.decision === 'deny'), false);
      assert.equal(existsSync(path), mode === 'follow-up');
      const next = requests[1]!.messages, result = next.find(m => m.role === 'tool');
      assert.ok(next.some(m => m.role === 'user' && m.text.includes(correction)));
      assert.ok(result?.isError);
      assert.match(result.text, /Not dispatched.*Steer/is);
      assert.equal(!!result.unexecuted, mode === 'direct');
      assert.equal(!!result.fileWritten, mode === 'follow-up');
      if (mode === 'follow-up') assert.equal(await readFile(path, 'utf8'), 'saved');
    } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
  });
}
