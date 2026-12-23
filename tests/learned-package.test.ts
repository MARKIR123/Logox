import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {SkillStore, validSkillOperations} from '../src/anamnesis/skills.js';

const create = {op: 'create', name: 'read-fast', description: 'Check a failing test', body: 'Read one failure.', actor: 'techne', category: 'testing', category_description: 'Test diagnostics'};
const patch = {op: 'patch', name: create.name, old: 'one', new: 'every'};
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'logox-learned-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const roots = {user: join(root, 'user'), project: join(root, 'project'), dataDir: join(root, 'data')};
  const history: [string, string | undefined, string][] = [];
  const store = () => new SkillStore(roots, undefined, {projectDeliveries: async () => ['other']}, async (change, before, after) => {
    history.push([change.kind, before, after]);
  });
  return {roots, store, history, folder: join(roots.project, create.actor, create.category, create.name)};
}

test('no adoption of an existing directory or a nested skill inside another package', async t => {
  const {store, folder} = await fixture(t);
  await mkdir(folder, {recursive: true});
  await writeFile(join(folder, 'private.txt'), 'not part of a skill');
  assert.equal((await store().apply([create], 'techne')).changes.length, 0);
  assert.deepEqual(await readdir(folder), ['private.txt']);
  await writeFile(join(dirname(folder), 'SKILL.md'), 'invalid package');
  assert.equal((await store().apply([{...create, name: 'another'}], 'techne')).changes.length, 0);
  for (const name of ['bad_name', 'bad--name', 'bad-']) assert.equal(validSkillOperations([{...create, name}]).operations.length, 0);
});

test('attachments are never learned skills, patch targets or implicit cross-scope transfers', async t => {
  const {store, folder, history} = await fixture(t);
  const s = store();
  await s.apply([create], 'techne', 'private-session');
  const review = await s.reviewFor('techne');
  const references = join(folder, 'references');
  await mkdir(references);
  const file = join(references, 'sample.md');
  const text = '---\nname: sample\nmetadata: {logox-origin: learned}\n---\nNot standalone.';
  await writeFile(file, text);
  assert.deepEqual((await s.list()).map(x => x.name), [create.name]);
  assert.equal((await s.listLearned()).length, 1);
  assert.equal((await s.apply([patch], 'techne', 'new', review)).changes.length, 0);
  assert.equal((await s.reviewFor('techne')).targets.size, 0);
  assert.match(String(await s.promoteByUser(create.name)), /attachments/);
  assert.equal(await readFile(file, 'utf8'), text);
  assert.equal(history.length, 1);
});

test('revision provenance survives restart outside the package and history sees full before/after entries', async t => {
  const {store, folder, history} = await fixture(t);
  const leak = await store().apply([{...create, body: 'Look up private-session.'}], 'techne', 'private-session');
  assert.match(leak.refused[0]!, /private session/);
  await store().apply([create], 'techne', 'private-session');
  assert.deepEqual(await readdir(folder), ['SKILL.md']);
  const first = await readFile(join(folder, 'SKILL.md'), 'utf8');
  assert.doesNotMatch(first, /private-session/);
  const s = store();
  const review = await s.reviewFor('techne');
  assert.match(review.text, /eligible to promote/);
  assert.equal((await s.apply([patch], 'techne', 'other')).changes.length, 0, 'no review, no repair');
  assert.equal((await s.apply([patch], 'techne', 'other', review)).changes.length, 1);
  const second = first.replace('one failure', 'every failure');
  assert.equal((await s.apply([{op: 'promote', name: create.name}], 'techne', 'other', review)).changes.length, 0);
  const moved = await s.promoteByUser(create.name);
  assert.ok(typeof moved !== 'string');
  await writeFile(join(dirname(moved.path), 'extra.txt'), 'private');
  assert.match(String(await s.demoteByUser(create.name)), /attachments/);
  assert.deepEqual(history, [['created', undefined, first], ['patched', first, second], ['promoted', second, second]]);
});
