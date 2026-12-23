import assert from 'node:assert/strict';
import {link, mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {Resources} from '../src/resources/manager.js';
import {readSkillPackage} from '../src/resources/skill-package.js';
import {skillRevision} from '../src/resources/skill-provenance.js';
import {executeSkill, readSkill} from '../src/tools/SkillTool/SkillTool.js';

const entry = `---
name: color-atlas
description: >-
  Look up colors
  for a new theme.
metadata:
  logox-origin: learned
  logox-learned-by: techne
  logox-learned-at: '2026-12-21'
allowed-tools: Shell
---
Choose a palette.`;
async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'skill-package-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const home = join(dir, 'home'), cwd = join(dir, 'project'), root = join(cwd, '.logox', 'skills');
  const folder = join(root, 'public', 'color-atlas'), path = join(folder, 'SKILL.md');
  const put = async (path: string, data: Buffer | string) => {await mkdir(dirname(path), {recursive: true}); await writeFile(path, data);};
  await put(path, entry);
  const resources = new Resources(cwd, {home, boundary: dir});
  return {resources, dir, home, cwd, root, folder, path, put};
}

test('only package entries participate in discovery, visibility, provenance, categories and usage', async t => {
  const {resources, home, root, put, path, folder} = await setup(t);
  await put(join(home, '.logox', 'skills', 'public', 'color-atlas.md'), 'Hidden fallback');
  await put(join(folder, 'references', 'palette.md'), 'ATTACHMENT-SECRET');
  await put(join(folder, 'agent.md'), '---\ncategories:\n  bogus: Not a category\n---');
  await put(join(folder, 'scripts', 'nested', 'SKILL.md'), 'Nested');
  await put(join(folder, 'scripts', 'test.js'), 'throw Error("Do not execute");');
  await put(join(folder, 'assets', 'logo.bin'), Buffer.from([255, 0]));
  await put(join(root, 'techne', 'engineering', 'mine', 'SKILL.md'), entry.replace('color-atlas', 'mine'));
  const observed: string[] = [];
  resources.onSkillScanned = async (skill, pkg) => {assert.equal(skill.revision, pkg.revision); observed.push(skill.path);};
  const snapshot = await resources.reload();
  assert.deepEqual(snapshot.issues, []);
  assert.deepEqual(snapshot.categories, []);
  assert.equal(snapshot.skills.length, 2);
  assert.equal(observed.length, 2);
  assert.ok(observed.includes(path));
  const [skill] = resources.skillsFor({actorId: 'kalon'});
  assert.ok(skill);
  assert.equal(skill.level, 'core');
  assert.equal(skill.name, 'color-atlas');
  assert.equal(skill.description, 'Look up colors for a new theme.');
  assert.equal(skill.learnedBy, 'techne');
  assert.equal(skill.learnedAt, '2026-12-21');
  assert.equal(skill.entryRevision, skillRevision(entry));
  assert.notEqual(skill.revision, skill.entryRevision);
  assert.equal(resources.skillsFor({actorId: 'techne'}).find(item => item.name === 'mine')?.category, 'engineering');
  assert.doesNotMatch(resources.promptSections({actorId: 'kalon'}).skills, /palette|references|ATTACHMENT|bogus|mine/);
  const library = {visible: (actorId: string) => resources.skillsFor({actorId}), uses: async () => ({})};
  const calls: unknown[] = [];
  const result = await executeSkill({action: 'load', name: skill.name}, 'kalon', library, (file, revision, current, pkg) => {
    calls.push([file, revision, current.revision, pkg.revision, pkg.files.length]);
  });
  assert.deepEqual(calls, [[path, skill.revision, skill.revision, skill.revision, 6]]);
  assert.equal(result.isError, false);
  assert.match(result.text, /Choose a palette/);
  assert.match(result.text, /references\/palette.md/);
  assert.match(result.text, /scripts\/test.js/);
  assert.doesNotMatch(result.text, /ATTACHMENT|allowed-tools|Do not execute/);
});

test('an attachment-only change invalidates a command pin, not the entry digest', async t => {
  const {resources, cwd, path, folder, root, put} = await setup(t);
  await put(join(cwd, '.logox', 'commands', 'palette.md'), '---\nskill: color-atlas\n---\n');
  await resources.reload();
  const actor = {actorId: 'kalon'}, first = resources.command('/palette', actor)!;
  const before = first.skill!;
  assert.equal(before.entryRevision, before.revision);
  const revisions = new Set([before.revision]);
  for (const relative of ['scripts/render.py', 'assets/form.csv', 'references/palette.md']) {
    for (const body of ['v1', 'v2']) {
      await put(join(folder, relative), body);
      const pkg = await readSkillPackage(path, root);
      assert.equal(pkg.entryRevision, before.entryRevision);
      assert.ok(!revisions.has(pkg.revision));
      revisions.add(pkg.revision);
      let used = false;
      const refused = await readSkill(before, () => {used = true;}, false, before.revision);
      assert.ok(refused.isError);
      assert.equal(used, false);
      const result = await readSkill(before, () => {});
      assert.ok(result.text.includes(pkg.revision.slice(0, 12)));
      await resources.reload();
      const current = resources.command('/palette', actor)!;
      assert.notEqual(first.key, current.key);
      assert.equal(current.skill?.revision, pkg.revision);
    }
  }
});

test('invalid, oversized and linked packages are refused as a unit, even after discovery', async t => {
  const {resources, dir, path, folder, put} = await setup(t);
  const skill = (await resources.reload()).skills[0]!;
  const refused = async () => {
    const result = await readSkill(skill, () => {});
    assert.equal(result.isError, true);
    const snapshot = await resources.reload();
    assert.equal(snapshot.skills.length, 0);
    assert.equal(snapshot.issues.length, 1);
  };
  await put(join(folder, 'references', 'not-a-skill.md'), 'Example');
  await put(path, entry.replace('color-atlas', 'wrong-name'));
  await refused();
  await put(path, entry);
  const asset = join(folder, 'data.bin');
  await put(asset, Buffer.alloc(8 * 1024 * 1024));
  await refused();
  await rm(asset);
  const outside = join(dir, 'outside');
  await put(join(outside, 'secret.md'), 'secret');
  await link(join(outside, 'secret.md'), asset);
  await refused();
  await rm(asset);
  await symlink(outside, join(folder, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await refused();
});
