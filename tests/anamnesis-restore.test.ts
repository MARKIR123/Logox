import assert from 'node:assert/strict';
import {link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {MemoryStore, serializeMemoryFile} from '../src/anamnesis/memory.js';
import {applyOperations} from '../src/anamnesis/operations.js';
import {SkillStore} from '../src/anamnesis/skills.js';
import {skillRevision} from '../src/resources/skill-provenance.js';
import {AssetHistory} from '../src/store/asset-history.js';

const source = {sessionId: 'private-session', actor: 'techne', activityId: 'private-activity', via: 'harvest' as const};
const fact = (content: string) => ({op: 'save', name: 'policy', description: 'Drafts', type: 'project' as const, content});
async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-restore-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const project = join(root, 'work'), user = join(root, 'home'), dataDir = join(root, 'private');
  const history = new AssetHistory(dataDir), locks = {
    before: async (_path: string): Promise<void> => {},
    async withLock<T>(path: string, run: () => Promise<T>) {await this.before(path); return run();},
  };
  const memory = new MemoryStore(project, user, locks, history.memory.bind(history));
  const skills = new SkillStore({project: join(project, '.logox', 'skills'), user: join(user, '.logox', 'skills'), dataDir, locks},
    undefined, undefined, history.learned.bind(history));
  return {history, memory, skills, locks, root};
}

test('a project save captures exact prior bytes, not a reserialization; restore is a new revision, never a resurrection', async t => {
  const {memory, history, locks} = await setup(t);
  const path = await memory.save(fact('Review.'));
  const before = Buffer.from(serializeMemoryFile(fact('Review.')).replaceAll('\n', '\r\n'));
  await writeFile(path, before);
  const apply = async (...ops: unknown[]) => applyOperations(memory, ops, undefined, {snapshot: await memory.snapshot(), source});
  await apply(fact('Publish.'), {...fact('Private.'), name: 'likes', type: 'user'});
  const read = () => history.learning('memory', 'policy', path);
  const change = (await read())!, after = await readFile(path);
  assert.deepEqual(change.source, source);
  assert.deepEqual(await change.comparison!.bytes(), before);
  assert.equal(change.revision, skillRevision(after));
  assert.doesNotMatch(after.toString(), /private-session|private-activity/);
  assert.deepEqual(await history.list('memory:project:likes'), []);
  const expected = {scope: 'project' as const, path, name: 'policy', revision: change.revision};
  await assert.rejects(memory.restore(expected, Buffer.from(before.toString().replace('policy', 'other'))));
  await assert.rejects(memory.restore({...expected, path: memory.indexPathFor('project')}, before));
  locks.before = async file => writeFile(file, 'newer edit');
  await assert.rejects(memory.restore(expected, before), /changed/);
  assert.equal(await readFile(path, 'utf8'), 'newer edit');
  locks.before = async () => {};
  await writeFile(path, after);
  await link(path, path + '.alias');
  await assert.rejects(memory.restore(expected, before));
  await rm(path + '.alias');
  await memory.restore(expected, before);
  assert.deepEqual(await readFile(path), before);
  assert.equal((await read())!.source, undefined);
  assert.deepEqual(await (await read())!.comparison!.bytes(), after);
  await apply({op: 'delete', name: 'policy'});
  assert.equal((await history.list('memory:project:policy'))[0]?.event, 'Deleted');
  await assert.rejects(memory.restore({...expected, revision: skillRevision(before)}, after));
  assert.deepEqual(await memory.list('project'), []);
});

test('a public package patch belongs to its actual worker, not its creator; restore binds live location, contents and scope', async t => {
  const {skills, history, locks, root} = await setup(t);
  const name = 'review-drafts';
  const create = await skills.apply([{op: 'create', actor: 'public', category: 'publishing', category_description: 'Drafts',
    name, description: 'Review drafts', body: 'Review.'}], 'kalon', 'creator-session', undefined, 'creator-activity');
  const path = create.changes[0]!.path, before = await readFile(path);
  const read = () => history.learning('skill', name, path);
  assert.deepEqual((await read())?.source, {actor: 'kalon', sessionId: 'creator-session', activityId: 'creator-activity', via: 'harvest'});
  const patch = await skills.apply([{op: 'patch', name, old: 'Review.', new: 'Publish.'}], 'techne', source.sessionId,
    await skills.reviewFor('techne'), source.activityId);
  assert.deepEqual(patch.refused, []);
  const change = (await read())!, after = await readFile(path);
  assert.deepEqual(change.source, source);
  assert.deepEqual(await change.comparison!.bytes(), before);
  assert.doesNotMatch(after.toString(), /creator-session|private-session|private-activity/);
  const expected = {name, scope: 'project' as const, path, revision: (await skills.listLearned())[0]!.revision!};
  assert.equal(expected.revision, change.revision);
  await assert.rejects(skills.restore(expected, Buffer.from(before.toString().replace(name, 'different-name'))));
  await assert.rejects(skills.restore(expected, Buffer.from(before.toString().replace('metadata:', 'actors: [logox]\nmetadata:'))));
  const attachment = join(dirname(path), 'README.md');
  await writeFile(attachment, 'attachment');
  await assert.rejects(skills.restore({...expected, revision: (await skills.listLearned())[0]!.revision!}, before), /attachments/);
  await rm(attachment);
  const duplicate = join(root, 'home', '.logox', 'skills', 'public', 'publishing', name, 'SKILL.md');
  await mkdir(dirname(duplicate), {recursive: true});
  await writeFile(duplicate, before);
  await assert.rejects(skills.restore(expected, before), /ambiguous/);
  await rm(duplicate);
  await rename(dirname(path), dirname(path) + '-moved');
  await assert.rejects(skills.restore(expected, before));
  await rename(dirname(path) + '-moved', dirname(path));
  locks.before = async file => writeFile(file, before);
  await assert.rejects(skills.restore(expected, before), /changed/);
  locks.before = async () => {};
  await writeFile(path, after);
  await skills.restore(expected, before);
  assert.deepEqual(await readFile(path), before);
  assert.equal((await read())!.source, undefined);
  assert.deepEqual(await (await read())!.comparison!.bytes(), after);
});
