import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {observeSkillEdit} from '../src/resources/skill-package-watch.js';
import {readSkillPackage} from '../src/resources/skill-package.js';
import {AssetHistory} from '../src/store/asset-history.js';

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'skill-watch-')));
  t.after(() => rm(dir, {force: true, recursive: true}));
  const home = join(dir, 'home'), cwd = join(dir, 'project'), history = new AssetHistory(join(dir, 'data'));
  const root = join(cwd, '.logox', 'skills'), user = join(home, '.logox', 'skills');
  const put = async (path: string, text: string) => {await mkdir(dirname(path), {recursive: true}); await writeFile(path, text);};
  const watch = (path: string) => observeSkillEdit(path, cwd, home, history, 'techne');
  return {dir, cwd, root, user, history, put, watch};
}
const body = '---\nname: palette\ndescription: Pick a color.\n---\nPick one.';

test('an edit to a reference, script or entry observes the whole outer package and attributes the author', async t => {
  const {history, root, user, put, watch} = await fixture(t);
  const folder = join(root, 'techne', 'design', 'palette'), entry = join(folder, 'SKILL.md');
  const attachment = join(folder, 'references', 'nested', 'SKILL.md');
  await put(entry, body);
  await put(attachment, 'red');
  await watch(entry);
  await put(attachment, 'blue');
  await watch(attachment);
  const script = join(folder, 'scripts', 'pick.py');
  await put(script, 'print(1)');
  await watch(script);
  const rows = await history.list('skill:project:palette');
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.revision, (await readSkillPackage(entry)).revision);
  assert.deepEqual(rows[0]!.files, ['SKILL.md', 'references/nested/SKILL.md', 'scripts/pick.py']);
  assert.match(await rows[1]!.diff(), /^-red$[\s\S]*^\+blue$/m);
  assert.ok(rows.every(row => row.actor === 'techne' && row.event === 'Observed after edit'));
  const single = join(user, 'public', 'alias.md');
  await put(single, body);
  await watch(single);
  assert.equal((await history.list('skill:user:palette'))[0]?.revision, (await readSkillPackage(single)).revision);
});

test('non-skill paths, archived entries, broken packages, links and absent attachments do not create history', async t => {
  const {dir, cwd, root, user, history, put, watch} = await fixture(t);
  const calls = t.mock.method(history, 'observe');
  for (const path of [join(cwd, '.logox', 'skills-other', 'palette.md'), join(cwd, '.logox', 'programs', 'palette.md'),
    join(root, '.archive', 'palette.md'), join(root, 'agent.md'), join(root, '.hidden.md'), join(root, 'note.txt')]) {
    await put(path, body); await watch(path);
  }
  const folder = join(root, 'palette'), ref = join(folder, 'references', 'notes.md');
  await put(join(folder, 'SKILL.md'), '# Missing metadata');
  await put(ref, body); await watch(ref);
  await put(join(folder, 'SKILL.md'), body);
  await watch(join(folder, 'missing.txt'));
  const external = join(dir, 'outside');
  await put(join(external, 'palette.md'), body);
  await mkdir(dirname(user), {recursive: true});
  await symlink(external, user, process.platform === 'win32' ? 'junction' : 'dir');
  await watch(join(user, 'palette.md'));
  await symlink(external, join(folder, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');
  await watch(ref);
  assert.equal(calls.mock.callCount(), 0);
});
