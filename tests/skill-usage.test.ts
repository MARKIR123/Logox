import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, readdir, rm, realpath} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join, sep} from 'node:path';
import {tmpdir} from 'node:os';
import type {ActorContext} from '../src/actors/ensemble.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {projectDataDir} from '../src/config/project-data.js';
import {Resources} from '../src/resources/manager.js';
import {readSkillPackage} from '../src/resources/skill-package.js';
import {SkillUsage, activeDaysSince, dayOf} from '../src/resources/skill-usage.js';
import {Tools} from '../src/tools/tools.js';

const skillText = (name: string) => '---\nname: ' + name + '\ndescription: Test skill ' + name + '\n---\n# ' + name + '\nSteps.\n';
const NOON = new Date(2026, 10, 27, 12).getTime();

async function setup(now: () => number = () => NOON) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-skill-usage-')));
  const home = join(root, 'home'), cwd = join(root, 'proj');
  const userDir = join(home, '.logox', 'skills', 'techne'), projectDir = join(cwd, '.logox', 'skills', 'techne');
  await mkdir(userDir, {recursive: true}); await mkdir(projectDir, {recursive: true});
  await writeFile(join(userDir, 'agent.md'), '---\ncategories:\n  eng: Engineering\n---\n');
  await writeFile(join(userDir, 'alpha.md'), skillText('alpha'));
  await writeFile(join(projectDir, 'beta.md'), skillText('beta'));
  await writeFile(join(cwd, 'notes.md'), '# Notes\n');
  const resources = new Resources(cwd, {home, boundary: root});
  await resources.reload();
  const dataDir = projectDataDir(cwd, home);
  const errors: unknown[] = [];
  const usage = new SkillUsage({home, cwd, dataDir, resources, now, onError: error => errors.push(error)});
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home, dataDir});
  tools.onSkillRead = (path, context, bytes, skill, complete) => usage.read(path, context, bytes, skill, complete);
  const context = (activityId = 'act', via?: ActorContext['via']): ActorContext => ({sessionId: 's', activityId, ownerId: 'techne', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {throw new Error('Unexpected approval');},
    ...(via ? {via} : {})});
  let n = 0;
  const read = async (file: string, ctx = context()) => {
    const result = await tools.execute({id: 'c' + ++n, name: 'Read', arguments: JSON.stringify({file_path: file})}, ctx);
    await usage.idle();
    return result;
  };
  return {root, home, cwd, dataDir, resources, usage, tools, read, context, errors, userDir, projectDir,
    async done() {await rm(root, {recursive: true, force: true});}};
}

test('Read counts the package revision, never its Markdown attachments, before and after reload', async t => {
  const f = await setup(); t.after(f.done);
  const folder = join(f.projectDir, 'bundle'), path = join(folder, 'SKILL.md'), attachment = join(folder, 'references', 'example.md');
  await mkdir(join(folder, 'references'), {recursive: true});
  await writeFile(attachment, skillText('example'));
  await f.resources.reload(); // This was a free-standing skill before SKILL.md appeared.
  await writeFile(path, skillText('bundle'));
  const observed: string[] = [];
  f.resources.onSkillScanned = async (_, pkg) => {observed.push(pkg.revision);};
  assert.equal((await f.read(attachment)).isError, false);
  assert.deepEqual(observed, []);
  const first = await readSkillPackage(path);
  assert.equal((await f.read(path)).isError, false);
  assert.deepEqual(observed, [first.revision]);
  assert.deepEqual(await f.usage.projectDeliveries('bundle', first.revision), ['s']);
  assert.deepEqual(await f.usage.projectDeliveries('bundle', first.entryRevision), []);
  await f.resources.reload();
  await writeFile(attachment, 'New example');
  observed.length = 0;
  assert.equal((await f.read(attachment)).isError, false);
  assert.deepEqual(observed, []);
  assert.equal((await f.read(path)).isError, false);
  const second = await readSkillPackage(path);
  assert.deepEqual(observed, [second.revision]);
  assert.deepEqual(await f.usage.projectDeliveries('bundle', second.revision), ['s']);
  const {project} = await f.usage.usage();
  assert.equal(project.bundle?.count, 1);
  assert.equal(project.example, undefined);
  assert.deepEqual(f.errors, []);
});

test('only a complete delivery from this project qualifies; old revisions without a range remain observations', async () => {
  const f = await setup();
  try {
    const file_path = join(f.projectDir, 'beta.md'), user = join(f.userDir, 'beta.md');
    const bytes = await readFile(file_path), revision = createHash('sha256').update(bytes).digest('hex');
    await writeFile(user, bytes);
    assert.equal((await f.read(user)).isError, false);
    await f.usage.update('project', state => {
      state.activations.old = {sessionId: 'old', activityId: 'old', time: NOON, name: 'beta', source: 'project', revisions: [revision]};
      return state;
    });
    const tail = await f.tools.execute({id: 'tail', name: 'Read', arguments: JSON.stringify({file_path, offset: 2})}, f.context());
    assert.equal(tail.isError, false);
    assert.deepEqual(await f.usage.projectDeliveries('beta', revision), []);
    assert.deepEqual(await f.usage.sessionsFor('user', 'beta'), ['s']);
    assert.deepEqual(await f.usage.sessionsFor('project', 'beta'), ['s']);
    assert.equal((await f.read(file_path)).isError, false);
    assert.deepEqual(await f.usage.projectDeliveries('beta', revision), ['s']);
    assert.equal((await f.usage.usage()).project.beta?.count, 1);
    assert.deepEqual(f.errors, []);
  } finally {await f.done();}
});

test('a successful Read of a skill counts it in the user file; agent.md and other files never count', async () => {
  const f = await setup();
  try {
    await f.read(join(f.userDir, 'agent.md'));
    await f.read(join(f.cwd, 'notes.md'));
    assert.deepEqual((await f.usage.usage()).user, {});
    const result = await f.read(join(f.userDir, 'alpha.md'));
    assert.notEqual(result.isError, true);
    const seen = await f.usage.usage();
    assert.deepEqual(seen.user, {alpha: {count: 1, lastUsedAt: NOON, lastUsedDay: dayOf(NOON)}});
    assert.deepEqual(seen.activeDays, [dayOf(NOON)]);
    assert.ok(existsSync(join(f.home, '.logox', 'skills', '.usage.json')));
    assert.deepEqual(f.errors, []);
  } finally {await f.done();}
});

test('a skill counts once per activity and again in the next one', async () => {
  const f = await setup();
  try {
    const file = join(f.userDir, 'alpha.md');
    await f.read(file); await f.read(file); await f.read(file, f.context('act'));
    assert.equal((await f.usage.usage()).user.alpha?.count, 1);
    await f.read(file, f.context('act-2'));
    assert.equal((await f.usage.usage()).user.alpha?.count, 2);
  } finally {await f.done();}
});

test('Read retains distinct byte revisions in one activation without storing the instructions', async t => {
  const f = await setup(); t.after(f.done);
  const path = join(f.userDir, 'alpha.md');
  const texts = [skillText('alpha'), skillText('alpha') + 'Private body'];
  for (const text of texts) {
    await writeFile(path, text);
    await f.read(path);
    await f.read(path);
  }
  const raw = await readFile(join(f.home, '.logox', 'skills', '.usage.json'), 'utf8');
  assert.doesNotMatch(raw, /Private body|Steps/);
  const {activations, skills} = JSON.parse(raw);
  assert.equal(skills.alpha.count, 1);
  assert.equal(Object.keys(activations).length, 1);
  const row = activations[Object.keys(activations)[0]!];
  assert.equal(row.source, 'user');
  assert.deepEqual(row.revisions, texts.map(text => createHash('sha256').update(text).digest('hex')));
});

test('an unverified read cannot borrow a discovered revision; a later verified Read still counts once', async t => {
  const f = await setup(); t.after(f.done);
  const path = join(f.userDir, 'alpha.md');
  f.usage.read(path, f.context());
  await f.usage.idle();
  await f.read(path);
  const raw = await readFile(join(f.home, '.logox', 'skills', '.usage.json'), 'utf8');
  const {activations, skills} = JSON.parse(raw);
  assert.equal(skills.alpha.count, 1);
  assert.deepEqual(activations[Object.keys(activations)[0]!].revisions, ['unknown', createHash('sha256').update(skillText('alpha')).digest('hex')]);
});

test('a failed Read does not count', async () => {
  const f = await setup();
  try {
    const result = await f.read(join(f.userDir, 'missing.md'));
    assert.equal(result.isError, true);
    assert.deepEqual((await f.usage.usage()).user, {});
    // Nothing was counted, so the real read in the same activity still counts.
    await f.read(join(f.userDir, 'alpha.md'));
    assert.equal((await f.usage.usage()).user.alpha?.count, 1);
  } finally {await f.done();}
});

test('a project skill is counted in the project data folder and nothing else is written into the project', async () => {
  const f = await setup();
  try {
    await f.read(join(f.projectDir, 'beta.md'));
    const seen = await f.usage.usage();
    assert.equal(seen.project.beta?.count, 1);
    assert.deepEqual(seen.user, {});
    assert.ok(existsSync(join(f.dataDir, 'skill-usage.json')));
    assert.deepEqual((await readdir(join(f.cwd, '.logox'), {recursive: true})).map(name => name.replaceAll(sep, '/')).sort(), ['skills', 'skills/techne', 'skills/techne/beta.md']);
    assert.deepEqual((await readdir(f.cwd)).sort(), ['.logox', 'notes.md']);
    assert.deepEqual((await readdir(join(f.home, '.logox', 'skills'), {recursive: true})).map(name => name.replaceAll(sep, '/')).filter(name => name.includes('usage')), ['.usage.json']);
  } finally {await f.done();}
});

test('active days: a session start records today, days are distinct, sorted and bounded; activeDaysSince counts strictly later days', async () => {
  let now = NOON;
  const f = await setup(() => now);
  try {
    f.usage.recordDay(); f.usage.recordDay();
    for (let i = 0; i < 405; i++) {now = NOON + (i + 1) * 86_400_000; f.usage.recordDay();}
    const days = (await f.usage.usage()).activeDays;
    assert.equal(days.length, 400);
    assert.deepEqual([...days].sort(), days);
    assert.equal(days.at(-1), dayOf(now));
    assert.equal(activeDaysSince(['2026-01-01', '2026-01-02', '2026-01-02', '2026-01-05'], '2026-01-01'), 2);
    assert.equal(activeDaysSince(['2026-01-01'], '2026-01-01'), 0);
  } finally {await f.done();}
});

test('a worker read counts too', async () => {
  const f = await setup();
  try {
    await f.read(join(f.userDir, 'alpha.md'), f.context('act', {label: "Techne's reader", workerId: 'w1', grant: {} as never}));
    assert.equal((await f.usage.usage()).user.alpha?.count, 1);
  } finally {await f.done();}
});

test('concurrent records in one process do not lose updates', async () => {
  const f = await setup();
  try {
    const file = join(f.userDir, 'alpha.md');
    await Promise.all(['a', 'b', 'c', 'd', 'e'].map(id => f.tools.execute({id, name: 'Read', arguments: JSON.stringify({file_path: file})}, f.context('act-' + id))));
    await f.usage.idle();
    assert.equal((await f.usage.usage()).user.alpha?.count, 5);
  } finally {await f.done();}
});

test('distinct session IDs are recorded per skill on reads and recordSession without writing into the project', async () => {
  const f = await setup();
  try {
    const file = join(f.projectDir, 'beta.md');
    await f.read(file, {...f.context('act-1'), sessionId: 's1'});
    await f.read(file, {...f.context('act-2'), sessionId: 's1'});
    await f.read(file, {...f.context('act-3'), sessionId: 's2'});
    assert.deepEqual(await f.usage.sessionsFor('project', 'beta'), ['s1', 's2']);
    await f.usage.recordSession('project', 'beta', 's3');
    await f.usage.recordSession('project', 'beta', 's2');
    assert.deepEqual(await f.usage.sessionsFor('project', 'beta'), ['s1', 's2', 's3']);
    // User skill reads also record both use count and session ID.
    await f.read(join(f.userDir, 'alpha.md'), {...f.context('act-4'), sessionId: 's9'});
    assert.deepEqual(await f.usage.sessionsFor('user', 'alpha'), ['s9']);
    assert.equal((await f.usage.usage()).user.alpha?.count, 1);
  } finally {await f.done();}
});

test('a Read of a newly written skill file inside a project or user skill root counts before /reload, while archived and ordinary files do not', async () => {
  const f = await setup();
  try {
    const freshProject = join(f.projectDir, 'testing', 'fresh-proj.md');
    const freshUser = join(f.userDir, 'testing', 'fresh-user.md');
    const archived = join(f.cwd, '.logox', 'skills', '.archive', 'techne', 'old-skill.md');
    await mkdir(join(f.projectDir, 'testing'), {recursive: true});
    await mkdir(join(f.userDir, 'testing'), {recursive: true});
    await mkdir(join(f.cwd, '.logox', 'skills', '.archive', 'techne'), {recursive: true});
    await writeFile(freshProject, skillText('fresh-proj'));
    await writeFile(freshUser, skillText('fresh-user'));
    await writeFile(archived, skillText('old-skill'));

    // Read without calling resources.reload() — simulates reading a skill created by a harvest in the same session.
    await f.read(freshProject, {...f.context('act-1'), sessionId: 's10'});
    await f.read(freshUser, {...f.context('act-2'), sessionId: 's11'});
    await f.read(archived, {...f.context('act-3'), sessionId: 's12'});
    await f.read(join(f.cwd, 'notes.md'), {...f.context('act-4'), sessionId: 's13'});

    const seen = await f.usage.usage();
    assert.equal(seen.project['fresh-proj']?.count, 1);
    assert.deepEqual(seen.sessions.project['fresh-proj'], ['s10']);
    assert.equal(seen.user['fresh-user']?.count, 1);
    assert.deepEqual(seen.sessions.user['fresh-user'], ['s11']);
    assert.equal(seen.project['old-skill'], undefined, 'archived skill reads do not count');
    assert.equal(seen.project['notes'], undefined, 'ordinary file reads do not count');
  } finally {await f.done();}
});
