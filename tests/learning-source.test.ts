import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication, waitForSnapshot, projectData} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {AssetHistory} from '../src/store/asset-history.js';
import {serializeMemoryFile} from '../src/anamnesis/memory.js';
import {skillRevision} from '../src/resources/skill-provenance.js';
import {executeEchoes} from '../src/tools/coordination/EchoesTool/EchoesTool.js';
import {Journal} from '../src/store/journal.js';

const note = (content: string) => serializeMemoryFile({name: 'light', type: 'project', description: 'Logo lighting', content});
const good = 'Only on this logo.', bad = 'Everywhere.';
async function setup(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'learning-source-'))), cwd = join(root, 'project'), home = join(root, 'home');
  await mkdir(home); await mkdir(cwd);
  const filePath = join(cwd, '.logox', 'memory', 'light.md');
  const target = {name: 'light', scope: 'project', kind: 'memory', filePath} as const;
  const config = await loadConfig(cwd, {permissions: {mode: 'creative'}, provider: {model: 'fixture', context_window: 131072, cache_ttl_seconds: 300}}, {}, home, root);
  const output: string[] = [], sessionId = 'source-window';
  let harvest = '';
  const app = await createTestApplication({cwd, config, sessionId, env: {}, resourceOptions: {home, boundary: root}, authPath: join(root, 'auth.json'),
    provider: {async respond(request) {
      const last = request.messages.findLast(m => m.role !== 'context');
      const tool = (name: string, args: object) => ({id: 'call-' + output.length, name, arguments: JSON.stringify(args)});
      const usage = {input: 2000, output: 20, cacheRead: 1800};
      if (request.purpose === 'harvest') return {message: {role: 'assistant', text: harvest}, stop: 'complete', usage};
      if (last?.role === 'tool') output.push(last.text);
      const call = last?.role !== 'user' ? undefined : last.text === 'Use side lighting here' ? tool('Write', {file_path: filePath, content: note(good)}) :
        last.text === 'Make a second version' ? tool('Edit', {file_path: filePath, old_string: good, new_string: bad}) :
        last.text.startsWith('lookup ') ? tool('Echoes', {learning: last.text.slice(7)}) : undefined;
      if (call) return {message: {role: 'assistant', text: '', toolCalls: [call]}, stop: 'tools', usage};
      return {message: {role: 'assistant', text: 'Saved.'}, stop: 'complete', usage};
    }}});
  t.after(async () => {await app.close(); await rm(root, {recursive: true, force: true, maxRetries: 5});});
  const speak = async (text: string) => {
    const count = app.store.getSnapshot().activities.length;
    await app.submit(text);
    await waitForSnapshot(app.store, snap => snap.activities.length > count && snap.activities.at(-1)?.status === 'completed' && !app.ensemble.isBusy());
  };
  const dream = async (memory: object, skill: object) => {
    harvest = '<memory>' + JSON.stringify([memory]) + '</memory>\n<skills>' + JSON.stringify([skill]) + '</skills>';
    assert.equal((await app.anamnesis.runNow('dream').done).status, 'completed');
  };
  return {app, speak, output, dream, target, cwd, home, filePath};
}

test('real app: Write → Edit → /new → Echoes → compare → intervening edit blocks restore', async t => {
  const {app, speak, output, target, filePath} = await setup(t);
  await speak('Use side lighting here');
  assert.equal(await readFile(filePath, 'utf8'), note(good));
  await speak('Make a second version');
  assert.equal(await readFile(filePath, 'utf8'), note(bad));
  await app.submit('/new');
  await speak('lookup memory/light');
  assert.match(output.at(-1)!, /"sessionId":"source-window".*"by":"human","text":"Make a second version"/);
  assert.doesNotMatch(output.at(-1)!, /Use side lighting here/);
  await app.submit('/anamnesis memory light');
  const page = app.surfaces.getSnapshot();
  assert.ok(page?.kind === 'anamnesis');
  const preview = await app.surfaces.anamnesisRevision(page.id, target);
  assert.match(preview.source!, /File tool · logox .*Session source-window\nActivity /s);
  assert.match(preview.diff!, /-Only on this logo\.\s+\+Everywhere\./);
  assert.ok(preview.token);
  const newer = note(bad + '\nKeep this later sentence.');
  await writeFile(filePath, newer);
  assert.equal((await app.surfaces.anamnesisRestoreRevision(page.id, target, preview.token)).ok, false);
  assert.equal(await readFile(filePath, 'utf8'), newer);
  assert.equal((await app.anamnesis.revision(target)).token, undefined);
  app.surfaces.close();
  await speak('lookup memory/light');
  assert.match(output.at(-1)!, /unavailable/);
});

test('a real harvest binds the fork, not a proposed source or public audience; undo is a new edition', async t => {
  const {app, speak, output, target, dream, cwd, filePath} = await setup(t);
  const save = {op: 'save', name: 'light', description: 'Test', type: 'project', content: good, sessionId: 'fabricated'};
  const create = {op: 'create', actor: 'public', category: 'design', category_description: 'Visual checks', name: 'lens', description: 'Try alternatives.', body: good};
  await speak('Set a narrow rule');
  await dream(save, create);
  const original = await readFile(filePath);
  assert.doesNotMatch(original.toString(), /source-window|fabricated/);
  await speak('Review alternatives');
  await dream({...save, content: bad}, {op: 'patch', name: 'lens', old: good, new: bad});
  const skill = {name: 'lens', scope: 'project', kind: 'skill', filePath: join(cwd, '.logox', 'skills', 'public', 'design', 'lens', 'SKILL.md')} as const;
  assert.doesNotMatch(await readFile(skill.filePath, 'utf8'), /source-window|fabricated/);
  await speak('lookup skill/lens');
  assert.match(output.at(-1)!, /"via":"harvest".*"text":"Review alternatives"/);
  for (const item of [target, skill]) {
    const preview = await app.anamnesis.revision(item);
    assert.match(preview.source!, /Harvest fork · logox .*Session source-window\nActivity /s);
    assert.ok(preview.token, JSON.stringify(preview));
    assert.equal((await app.anamnesis.restoreRevision({...item, filePath: item.filePath + '.other'}, preview.token)).ok, false);
    await app.submit('/anamnesis ' + (item.kind === 'memory' ? 'memory ' : 'skills ') + item.name);
    const page = app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'anamnesis');
    const restored = await app.surfaces.anamnesisRestoreRevision(page.id, item, preview.token);
    assert.ok(restored.ok, restored.message);
    assert.equal(item.kind === 'memory' ? restored.data?.memories[0]?.content : restored.data?.skills[0]?.body, good);
    app.surfaces.close();
    assert.equal((await app.anamnesis.restoreRevision(item, preview.token)).ok, false);
    const again = await app.anamnesis.revision(item);
    assert.equal(again.latest, preview.previous);
    assert.equal(again.previous, preview.latest);
    assert.doesNotMatch(again.source!, /source-window/);
  }
  assert.deepEqual(await readFile(filePath), original);
  assert.equal((await app.anamnesis.learnedSkills())[0]?.body, good);
  await speak('lookup memory/light');
  assert.match(output.at(-1)!, /unavailable/);
});

test('recreating identical bytes does not inherit the deleted note’s writer or undo link', async t => {
  const root = await mkdtemp(join(tmpdir(), 'learning-recreated-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const history = new AssetHistory(root), bytes = Buffer.from(note(bad));
  const source = {sessionId: 'old', actor: 'logox', via: 'tool' as const};
  await history.memory('light', Buffer.from(note(good)), bytes, source);
  await history.memory('light', null, bytes, {...source, sessionId: 'new'});
  const current = await history.learning('memory', 'light', 'light.md');
  assert.equal(current?.source?.sessionId, 'new');
  assert.equal(current?.comparison, undefined);
  await history.memory('private', null, Buffer.from(note('password=private')), source);
  assert.deepEqual(await history.list('memory:project:private'), []);
});

test('no cross-role, stale, ambiguous transcript, or rewound learning lookup', async t => {
  const {cwd} = await setup(t);
  const journal = new Journal(join(cwd, 'ledgers'));
  const identity = {ownerId: 'logox', sessionId: 'one', signal: new AbortController().signal};
  const source = {actor: 'logox', sessionId: 'one', activityId: 'act', via: 'tool' as const};
  await journal.append({version: 1, sessionId: 'one', activityId: 'act', ownerId: 'logox', role: 'user', text: 'specific words', inputKind: 'human'});
  const args = {learning: 'memory/light'};
  const read = async (lookup: Parameters<typeof executeEchoes>[4]) => (await executeEchoes(journal, identity, args, undefined, lookup)).text;
  assert.match(await read(async () => source), /unavailable/);
  await journal.finishRecord('one', 'logox', 'act', 'completed');
  assert.match(await read(async () => source), /specific words/);
  assert.match(await read(async () => ({...source, actor: 'kalon'})), /unavailable/);
  assert.match(await read(async () => ({...source, via: 'dream'})), /unavailable/);
  let checks = 0;
  assert.match(await read(async () => ++checks === 1 ? source : undefined), /unavailable/);
  for (const extra of [{sessionId: 'one'}, {round: 1}, {queries: ['words']}, {learning: 'memory/../light'}]) {
    await assert.rejects(executeEchoes(journal, identity, {...args, ...extra}));
  }
  await journal.fork('one', ['logox'], ['act']);
  assert.match(await read(async () => source), /unavailable/);
});

test('a damaged prior blob cannot be restored; observation order alone does not grant restore', async t => {
  const {app, speak, cwd, home, target, filePath} = await setup(t);
  await speak('Use side lighting here');
  await speak('Make a second version');
  const {token} = await app.anamnesis.revision(target);
  assert.ok(token);
  const data = await projectData(cwd, home);
  await writeFile(join(data, 'asset-history', 'content', skillRevision(note(good)) + '.gz'), 'not a snapshot');
  assert.equal((await app.anamnesis.restoreRevision(target, token)).ok, false);
  assert.equal(await readFile(filePath, 'utf8'), note(bad));
  const history = new AssetHistory(data);
  await history.observe('memory:project:light', skillRevision('new'), [{path: 'light.md', bytes: Buffer.from('new')}], 'Observed');
  assert.equal(await history.learning('memory', 'light', filePath), undefined);
});
