import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm, realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {ActorContext} from '../src/actors/ensemble.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {seedActorProfiles} from '../src/actors/profiles.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {projectDataDir} from '../src/config/project-data.js';
import {Resources} from '../src/resources/manager.js';
import {SkillUsage} from '../src/resources/skill-usage.js';
import {Tools} from '../src/tools/tools.js';
import {schemas, descriptions} from '../src/tools/index.js';

const skill = (name: string, description: string, body = 'Steps.') => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n${body}\n`;
const names = (text: string) => text.split('\n').map(line => line.split(' · ')[0]);

async function setup(installed = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-skill-tool-')));
  const home = join(root, 'home'), cwd = join(root, 'proj');
  const base = join(home, '.logox', 'skills');
  await mkdir(join(base, 'techne', 'eng'), {recursive: true});
  await mkdir(join(base, 'kalon'), {recursive: true});
  await writeFile(join(base, 'techne', 'agent.md'), '---\ncategories:\n  eng: Engineering\n---\n');
  await writeFile(join(base, 'techne', 'deploy-guide.md'), skill('deploy-guide', 'How to deploy a service', 'Deploy body line.'));
  await writeFile(join(base, 'techne', 'eng', 'ship-notes.md'), skill('ship-notes', 'Notes on deploy checklists'));
  await writeFile(join(base, 'techne', 'eng', 'lint-rules.md'), skill('lint-rules', 'Lint configuration rules'));
  await writeFile(join(base, 'kalon', 'secret-palette.md'), skill('secret-palette', 'Private palette for deploy screens'));
  await mkdir(cwd, {recursive: true});
  const resources = new Resources(cwd, installed ? {home} : {home, boundary: root});
  await resources.reload();
  const dataDir = projectDataDir(cwd, home);
  const usage = new SkillUsage({home, cwd, dataDir, resources});
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'default'), {home, dataDir});
  tools.onSkillRead = (path, context, evidence, loaded) => usage.read(path, {...context, actorId: context.ownerId}, evidence, loaded);
  tools.skills = {visible: actorId => resources.skillsFor({actorId}), uses: skills => usage.entriesFor(skills)};
  let prompts = 0;
  const context = (activityId = 'act', ownerId = 'techne'): ActorContext => ({sessionId: 's', activityId, ownerId, history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};},
    async permission() {prompts++; throw new Error('Unexpected approval');}});
  let n = 0;
  const run = async (args: object, ctx = context()) => {
    const result = await tools.execute({id: 'c' + ++n, name: 'Skill', arguments: JSON.stringify(args)}, ctx);
    await usage.idle();
    return result;
  };
  return {root, cwd, usage, resources, run, context, prompts: () => prompts, base,
    async done() {await rm(root, {recursive: true, force: true});}};
}

test('Kalon can follow the design guide using only package skills before and after profile installation', async t => {
  const f = await setup(true); t.after(f.done);
  const home = join(f.root, 'home');
  const catalog = new ActorCatalog(f.cwd, {home});
  const ctx = f.context('design', 'kalon');
  const load = async (name: string) => {
    const result = await f.run({action: 'load', name}, ctx);
    assert.equal(result.isError, false, name);
    assert.match(result.text, /\[built-in@/);
    return result.text;
  };
  for (const installed of [false, true]) {
    if (installed) await seedActorProfiles(home);
    assert.deepEqual((await catalog.load()).issues, []);
    const actor = catalog.find('kalon')!;
    const visible = f.resources.skillsFor({actorId: actor.id, skills: actor.skills});
    assert.deepEqual(actor.skills.filter(name => !visible.some(skill => skill.name === name)), []);
    assert.match(f.resources.promptSections({actorId: actor.id, skills: actor.skills}).skills, /- design-principles:/);
  }
  const guide = await load('design-principles');
  for (const [topic, name] of [['terminal', 'tui-layout-craft'], ['hierarchy', 'visual-hierarchy-audit'], ['direction', 'design-brief-and-direction']] as const) {
    assert.ok(guide.includes(name), name);
    assert.ok(names((await f.run({action: 'search', query: topic}, ctx)).text).includes(name), topic);
    await load(name);
  }
});

test('team and setup-team are discoverable package references, including for a new actor', async t => {
  const f = await setup(true);
  t.after(f.done);
  for (const owner of ['logox', 'kalon', 'specialist']) {
    const ctx = f.context('choose', owner);
    const prompt = f.resources.promptSections({actorId: owner}).skills;
    assert.match(prompt, /- team: .*setup-team/);
    for (const [name, query, heading] of [['team', 'second opinion', 'Choose complementary help'],
      ['setup-team', 'model preferences', 'Learn when to use a model']] as const) {
      assert.ok(names((await f.run({action: 'search', query}, ctx)).text).includes(name));
      const result = await f.run({action: 'load', name}, ctx);
      assert.equal(result.isError, false);
      const file = join('builtin-skills', 'public', name === 'team' ? '' : 'ops', name + '.reference.md');
      assert.ok(result.text.includes(file) && result.text.includes('# ' + heading));
      assert.ok(!prompt.includes(heading), 'the body is loaded only on demand');
    }
  }
});

test('same-name package, personal and project loads keep separate totals across reloads', async t => {
  const f = await setup(true); t.after(f.done);
  const load = async (source: string) => {
    await f.resources.reload();
    const result = await f.run({action: 'load', name: 'team'});
    assert.ok(result.text.includes('[' + source + '@'), result.text);
    const entry = f.resources.skillsFor({actorId: 'techne'}).find(s => s.name === 'team')!;
    assert.equal((await f.usage.entriesFor([entry])).team?.count, 1);
  };
  await load('built-in');
  assert.deepEqual(await f.usage.sessionsFor('user', 'team'), []);
  await f.run({action: 'load', name: 'team'}, f.context('second'));
  await writeFile(join(f.base, 'techne', 'team.md'), skill('team', 'Personal'));
  await load('user');
  const local = join(f.cwd, '.logox', 'skills', 'techne');
  await mkdir(local, {recursive: true});
  await writeFile(join(local, 'team.md'), skill('team', 'Project'));
  await load('project');
  const totals = await f.usage.usage();
  assert.deepEqual([totals['built-in'].team?.count, totals.user.team?.count, totals.project.team?.count], [2, 1, 1]);
});

test('Skill is a registered strict tool with a description', () => {
  assert.ok('Skill' in schemas && descriptions.Skill.length > 50);
  assert.equal(schemas.Skill.safeParse({action: 'search', query: 'x', extra: 1}).success, false);
});

test('search matches every word over name, description and category, and says so when nothing matches', async () => {
  const f = await setup();
  try {
    const hit = await f.run({action: 'search', query: 'DEPLOY'});
    assert.equal(hit.isError, false);
    const lines = hit.text.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^deploy-guide · core · uses 0 · How to deploy a service · .*deploy-guide\.md$/);
    assert.match(lines[1]!, /^ship-notes · eng · uses 0 /);
    assert.match((await f.run({action: 'search', query: 'deploy lint'})).text, /No skill matches/);
    assert.match((await f.run({action: 'search', query: 'kubernetes'})).text, /No skill matches "kubernetes".*broader/);
    assert.equal(names((await f.run({action: 'search', query: 'eng ship'})).text)[0], 'ship-notes');
    assert.equal((await f.run({action: 'search', query: '  '})).isError, true);
  } finally {await f.done();}
});

test('an actor cannot find or load another actor private skill', async () => {
  const f = await setup();
  try {
    assert.match((await f.run({action: 'search', query: 'palette'})).text, /No skill matches/);
    const load = await f.run({action: 'load', name: 'secret-palette'});
    assert.equal(load.isError, true);
    assert.match(load.text, /No skill named "secret-palette"/);
    assert.match((await f.run({action: 'search', query: 'palette'}, f.context('act', 'kalon'))).text, /^secret-palette · core/);
  } finally {await f.done();}
});

test('search ranks name hits first, then usage, then name', async () => {
  const f = await setup();
  try {
    // "deploy" is in deploy-guide's name and only in ship-notes' description: the name hit wins even against more uses.
    await f.run({action: 'load', name: 'ship-notes'});
    await f.run({action: 'load', name: 'ship-notes'}, f.context('act-2'));
    assert.deepEqual(names((await f.run({action: 'search', query: 'deploy'})).text), ['deploy-guide', 'ship-notes']);
    assert.match((await f.run({action: 'search', query: 'deploy'})).text, /ship-notes · eng · uses 2/);
    // Equal name hits: usage decides, then the name.
    await writeFile(join(f.base, 'techne', 'alpha-rules.md'), skill('alpha-rules', 'Rules for alpha'));
    await f.resources.reload();
    assert.deepEqual(names((await f.run({action: 'search', query: 'rules'})).text), ['alpha-rules', 'lint-rules']);
    await f.run({action: 'load', name: 'lint-rules'});
    assert.deepEqual(names((await f.run({action: 'search', query: 'rules'})).text), ['lint-rules', 'alpha-rules']);
  } finally {await f.done();}
});

test('search lists at most ten skills', async () => {
  const f = await setup();
  try {
    for (let i = 0; i < 12; i++) await writeFile(join(f.base, 'techne', `bulk-${String(i).padStart(2, '0')}.md`), skill(`bulk-${String(i).padStart(2, '0')}`, 'Bulk'));
    await f.resources.reload();
    const lines = (await f.run({action: 'search', query: 'bulk'})).text.split('\n');
    assert.equal(lines.filter(line => line.startsWith('bulk-')).length, 10);
    assert.match(lines.at(-1)!, /2 more/);
  } finally {await f.done();}
});

test('load returns the body without frontmatter, counts a use and asks nothing', async () => {
  const f = await setup();
  try {
    const result = await f.run({action: 'load', name: 'Deploy-Guide'});
    assert.equal(result.isError, false);
    assert.match(result.text, /^Skill deploy-guide \(.*deploy-guide\.md\) \[user@[a-f0-9]{12}\]\n\n# deploy-guide\nDeploy body line\.$/);
    assert.doesNotMatch(result.text, /description:|---/);
    assert.equal((await f.usage.usage()).user['deploy-guide']?.count, 1);
    await f.run({action: 'load', name: 'deploy-guide'});
    assert.equal((await f.usage.usage()).user['deploy-guide']?.count, 1, 'once per activity');
    await f.run({action: 'search', query: 'deploy'});
    assert.equal(f.prompts(), 0);
  } finally {await f.done();}
});

test('load reports the bytes actually returned, not the discovery revision', async t => {
  const f = await setup(); t.after(f.done);
  const path = join(f.base, 'techne', 'deploy-guide.md');
  const body = skill('deploy-guide', 'deploy', 'Updated!').replaceAll('\n', '\r\n');
  await writeFile(path, body);
  const result = await f.run({action: 'load', name: 'deploy-guide'});
  const revision = createHash('sha256').update(body).digest('hex');
  assert.ok(result.text.includes('(' + path + ') [user@' + revision.slice(0, 12) + ']'), result.text);
  assert.match(result.text, /Updated!/);
  await rm(path);
  assert.equal((await f.run({action: 'load', name: 'deploy-guide'}, f.context('deleted'))).isError, true);
  const raw = await readFile(join(f.base, '.usage.json'), 'utf8');
  assert.doesNotMatch(raw, /Updated!/);
  const rows = Object.values(JSON.parse(raw).activations);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {name: 'deploy-guide', actorId: 'techne', sessionId: 's', activityId: 'act', source: 'user',
    time: JSON.parse(raw).skills['deploy-guide'].lastUsedAt, revisions: [revision]});
});

test('an unknown name lists the closest visible names', async () => {
  const f = await setup();
  try {
    const result = await f.run({action: 'load', name: 'deploy'});
    assert.equal(result.isError, true);
    assert.match(result.text, /Closest names: deploy-guide/);
    assert.match((await f.run({action: 'load', name: 'zzz'})).text, /Use action "search"/);
    assert.equal((await f.run({action: 'load'})).isError, true);
  } finally {await f.done();}
});
