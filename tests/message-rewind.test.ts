import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, readFile, rm, writeFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config/config.js';
import {createTestApplication, finalizingProvider, waitForSnapshot} from './runtime-fixture.js';
import {createTerminalApplication} from '../src/application.js';

async function fixture(t: TestContext, terminal = false) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'message-rewind-')));
  const config = await loadConfig(cwd, {provider: {name: 'local', model: 'first'}, providers: {local: {base_url: 'http://127.0.0.1:7777/v1'}},
    models: {'local/first': {context_window: 131072}}}, {}, cwd, cwd);
  const create = terminal ? createTerminalApplication : createTestApplication;
  const app = await create({cwd, config, sessionId: 'first', env: {}, authPath: join(cwd, 'auth.json'),
    resourceOptions: {home: cwd, boundary: cwd}, provider: finalizingProvider({async respond() {
      return {message: {role: 'assistant', text: 'done'}, stop: 'complete', usage: {input: 10, output: 2}};
    }})});
  t.after(async () => {await app.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 5});});
  async function send(owner = 'logox', attached = false) {
    const before = app.store.getSnapshot().messages.length;
    await app.submit('[Image #1] [Image #1]', owner, {mode: 'queue', attachments: attached ? [{start: 11, number: 1}] : []});
    const message = app.store.getSnapshot().messages.slice(before).find(m => m.inputKind === 'human')!;
    await waitForSnapshot(app.store, state => state.activities.some(a => a.activityId === message.activityId && a.status === 'completed'));
    while (app.ensemble.isBusy()) await new Promise<void>(resolve => setImmediate(resolve));
    return message;
  }
  return {app, send, file: join(cwd, 'a.txt')};
}

test('a member message selects the exact round across windows; only genuine attachment offsets return', async t => {
  const {app, send, file} = await fixture(t);
  const dir = app.ensemble.deliveries.pastedImages!;
  await mkdir(dir, {recursive: true}); await writeFile(join(dir, 'image-1.png'), 'image');
  const kept = await send('techne'), selected = await send('techne', true);
  await send();
  await app.tools.snapshots.apply(file, null, Buffer.from('new'), selected.activityId!, new AbortController().signal, 'techne', app.sessionId);
  const preview = await app.previewMessageRewind(selected.id);
  assert.equal(preview.ownerId, 'techne'); assert.equal(preview.text, selected.text);
  assert.deepEqual(preview.attachments, [{start: 11, number: 1}]);
  assert.equal(preview.rounds, 2); assert.deepEqual(preview.files, [file]);
  assert.equal(await readFile(file, 'utf8'), 'new');
  let callbacks = 0;
  await app.confirmMessageRewind(preview, () => callbacks++);
  assert.equal(callbacks, 1);
  await assert.rejects(readFile(file), {code: 'ENOENT'});
  const human = app.store.getSnapshot().messages.filter(m => m.inputKind === 'human' && m.role === 'user');
  assert.deepEqual(human.map(m => m.activityId), [kept.activityId]);
  assert.deepEqual((await app.previewMessageRewind(human[0]!.id)).attachments, []);
  await assert.rejects(app.confirmMessageRewind(preview));
});

test('reject Steer, changed scope, switched session and changed snapshot chains without starting recovery', async t => {
  const {app, send, file} = await fixture(t);
  const selected = await send();
  const steer = app.store.message(app.sessionId, selected.ownerId, 'user', selected.text, {activityId: selected.activityId!, source: 'steered', inputKind: 'human'});
  await assert.rejects(app.previewMessageRewind(steer));
  const old = await app.previewMessageRewind(selected.id);
  await send();
  await assert.rejects(app.confirmMessageRewind(old));
  const apply = (before: string | null, after: string) => app.tools.snapshots.apply(file, before === null ? null : Buffer.from(before), Buffer.from(after), selected.activityId!, new AbortController().signal, 'logox', app.sessionId);
  await apply(null, 'first');
  const changed = await app.previewMessageRewind(selected.id);
  await apply('first', 'second');
  await assert.rejects(app.confirmMessageRewind(changed));
  const modified = await app.previewMessageRewind(selected.id);
  await writeFile(file, 'external');
  await assert.rejects(app.confirmMessageRewind(modified));
  assert.equal(await readFile(file, 'utf8'), 'external');
  assert.equal(await app.journal.pending(app.sessionId), undefined);
  await writeFile(file, 'second');
  const switched = await app.previewMessageRewind(selected.id);
  await app.submit('/new');
  await assert.rejects(app.confirmMessageRewind(switched));
  assert.equal(await readFile(file, 'utf8'), 'second');
});

test('terminal host restores a draft after resetting the view and before publishing', async t => {
  const {app, send} = await fixture(t, true);
  const message = await send();
  const preview = await app.previewMessageRewind(message.id);
  const events: string[] = [];
  app.bindViews(() => false, () => {}, () => events.push('reset'));
  const off = app.subscribeSession(() => events.push('publish'));
  try {await app.confirmMessageRewind(preview, () => events.push('draft'));} finally {off();}
  assert.deepEqual(events, ['reset', 'draft', 'publish']);
});
