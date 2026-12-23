import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {act, type ReactElement} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import type {ActorContext} from '../src/actors/ensemble.js';
import {builtinActors} from '../src/actors/builtins.js';
import {createApplication} from '../src/application.js';
import {buildEnsemble, type EnsembleSources} from '../src/commands/ensemble-model.js';
import {contextPolicySchema} from '../src/config/config.js';
import {projectDataDir} from '../src/config/project-data.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {Resources, type SkillResource} from '../src/resources/manager.js';
import {moveSkillScope} from '../src/resources/skill-archive.js';
import {RetiredSkillError, SkillCurator} from '../src/resources/skill-curator.js';
import {SkillUsage} from '../src/resources/skill-usage.js';
import type {EnsembleData, EnsembleSkillAction} from '../src/runtime/ensemble-view.js';
import {Tools} from '../src/tools/tools.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {EnsemblePage} from '../src/tui/panels/ensemble-page.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {workroom} from '../src/tui/studio/workspace.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
const skillText = (name: string, extra = '') => '---\nname: ' + name + '\ndescription: Test skill ' + name + ' about deploy\n' + extra + '---\n# ' + name + '\nSteps for ' + name + '.\n';

async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-skill-flow-')));
  const home = join(root, 'home'), cwd = join(root, 'proj');
  const userRoot = join(home, '.logox', 'skills'), projectRoot = join(cwd, '.logox', 'skills');
  await mkdir(join(userRoot, 'techne'), {recursive: true});
  await mkdir(join(projectRoot, 'techne', 'eng'), {recursive: true});
  const resources = new Resources(cwd, {home, boundary: root});
  const dataDir = projectDataDir(cwd, home);
  const usage = new SkillUsage({home, cwd, dataDir, resources});
  const curator = resources.curator = new SkillCurator({usage, resources});
  return {root, home, cwd, userRoot, projectRoot, dataDir, resources, usage, curator,
    visibleTo: (actorId: string) => resources.skillsFor({actorId}).map(skill => skill.name).sort(),
    async record(name: string) {return JSON.parse(await readFile(join(dataDir, 'skill-usage.json'), 'utf8')).archive[name] as {retiredAt?: number; restores: number} | undefined;},
    async done() {await rm(root, {recursive: true, force: true});}};
}
type World = Awaited<ReturnType<typeof world>>;

/** The Skill tool wired like `src/project-host.ts`; `raw` leaves out the host's filter of retired skills to reach the curator's own refusal. */
function skillTool(f: World, raw = false) {
  const tools = new Tools(f.cwd, undefined, new PermissionEngine(f.cwd, 'default'), {home: f.home, dataDir: f.dataDir});
  tools.skills = {visible: actorId => f.resources.skillsFor({actorId}), uses: skills => f.usage.entriesFor(skills),
    archived: actorId => f.resources.archivedFor({actorId}).filter(skill => raw || !f.curator.isRetired(skill.source === 'user' ? 'user' : 'project', skill.name)),
    restore: name => f.curator.restore(name)};
  const context = (): ActorContext => ({sessionId: 's', activityId: 'act', ownerId: 'techne', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {throw new Error('Unexpected approval');}});
  let n = 0;
  return async (args: object) => {
    const result = await tools.execute({id: 'c' + ++n, name: 'Skill', arguments: JSON.stringify(args)}, context());
    await f.usage.idle();
    return result;
  };
}

test('retire: the skill moves to the archive, the Skill tool neither lists nor restores it, and only an explicit restore brings it back', async () => {
  const f = await world();
  try {
    const file = join(f.projectRoot, 'techne', 'eng', 'ship-it.md');
    await writeFile(file, skillText('ship-it'));
    await f.resources.reload(); await f.curator.run();
    const retired = await f.curator.retire('ship-it', file);
    assert.equal(retired.scope, 'project');
    assert.ok(!existsSync(file) && existsSync(join(f.projectRoot, '.archive', 'techne', 'eng', 'ship-it.md')), 'moved, not deleted');
    assert.equal(typeof (await f.record('ship-it'))?.retiredAt, 'number');
    assert.equal(f.curator.isRetired('project', 'ship-it'), true);
    const run = skillTool(f);
    assert.doesNotMatch((await run({action: 'search', query: 'deploy'})).text, /ship-it/, 'search does not offer a retired skill');
    const load = await run({action: 'load', name: 'ship-it'});
    assert.equal(load.isError, true);
    assert.ok(!existsSync(file), 'a Skill load does not bring it back');
    // Even a library without the host's filter cannot restore it: the curator refuses every non-explicit restore.
    const rawLoad = await skillTool(f, true)({action: 'load', name: 'ship-it'});
    assert.equal(rawLoad.isError, true);
    assert.match(rawLoad.text, /ship-it is retired; restore it from \/skills/);
    await assert.rejects(f.curator.restore('ship-it'), RetiredSkillError);
    // A fresh curator (a new session) reads the record from disk.
    const later = new SkillCurator({usage: f.usage, resources: f.resources});
    await assert.rejects(later.restore('ship-it'), RetiredSkillError);
    await later.run();
    assert.equal(later.isRetired('project', 'ship-it'), true);
    await later.restore('ship-it', {explicit: true});
    assert.ok(existsSync(file), 'the explicit restore moves it back');
    assert.equal((await f.record('ship-it'))?.retiredAt, undefined, 'and clears the retirement');
    assert.equal(later.isRetired('project', 'ship-it'), false);
    // Restored this session (adopted, not yet reloaded): it is manageable at once, by a move and by a second retire.
    assert.ok(!f.resources.snapshot().skills.some(skill => skill.name === 'ship-it'), 'the load snapshot does not list it yet');
    const moved = await later.move('ship-it', file, 'public');
    assert.ok(existsSync(moved.path));
    await later.retire('ship-it', moved.path);
    assert.ok(existsSync(join(f.projectRoot, '.archive', 'public', 'eng', 'ship-it.md')));
    await later.restore('ship-it', {explicit: true});
    await later.retire('ship-it', moved.path);
    assert.equal(later.isRetired('project', 'ship-it'), true, 'retire works right after a restore, before any reload');
  } finally {await f.done();}
});

test('retire refuses built-in skills and a path that is not the named live skill', async () => {
  const f = await world();
  try {
    const file = join(f.projectRoot, 'techne', 'eng', 'real.md');
    await writeFile(file, skillText('real'));
    await f.resources.reload();
    await assert.rejects(f.curator.retire('real', join(f.projectRoot, 'techne', 'eng', 'other.md')), /No live skill named real at/);
    const builtIn = f.resources.snapshot().skills.find(skill => skill.source === 'built-in');
    if (builtIn) await assert.rejects(f.curator.retire(builtIn.name, builtIn.path), /built-in skills stay/);
    assert.ok(existsSync(file));
  } finally {await f.done();}
});

test('share and unshare move a project skill between an actor folder and public/, and visibility follows at once', async () => {
  const f = await world();
  try {
    const file = join(f.projectRoot, 'techne', 'eng', 'ship-it.md');
    await writeFile(file, skillText('ship-it'));
    // A SKILL.md folder moves whole, with its own files.
    await mkdir(join(f.projectRoot, 'techne', 'eng', 'bundle'), {recursive: true});
    await writeFile(join(f.projectRoot, 'techne', 'eng', 'bundle', 'SKILL.md'), skillText('bundle'));
    await writeFile(join(f.projectRoot, 'techne', 'eng', 'bundle', 'helper.py'), 'print(1)\n');
    await f.resources.reload();
    assert.ok(!f.visibleTo('kalon').includes('ship-it'));
    const inStudio = () => workroom(new RuntimeStore(), 's', [], f.projectRoot, f.resources.skillsFor({actorId:'logox'}), 'logox')
      .methods.some(method => method.title === 'ship-it');
    assert.equal(inStudio(), false);
    const shared = await f.curator.move('ship-it', file, 'public');
    assert.equal(inStudio(), true, 'use the public flag: shared skills also have the roster in actors');
    assert.equal(shared.path, join(f.projectRoot, 'public', 'eng', 'ship-it.md'));
    assert.ok(!existsSync(file) && existsSync(shared.path));
    assert.ok(f.visibleTo('kalon').includes('ship-it') && f.visibleTo('techne').includes('ship-it'));
    assert.equal(f.resources.liveSkills().find(skill => skill.name === 'ship-it')?.declaredActors, undefined);
    const back = await f.curator.move('ship-it', shared.path, 'techne');
    assert.equal(back.path, file);
    assert.equal(inStudio(), false, 'the studio stops offering it immediately after unshare');
    assert.ok(!f.visibleTo('kalon').includes('ship-it'), 'unshare narrows it again');
    const bundle = await f.curator.move('bundle', join(f.projectRoot, 'techne', 'eng', 'bundle', 'SKILL.md'), 'public');
    assert.equal(bundle.path, join(f.projectRoot, 'public', 'eng', 'bundle', 'SKILL.md'));
    assert.ok(existsSync(join(f.projectRoot, 'public', 'eng', 'bundle', 'helper.py')));
  } finally {await f.done();}
});

test('share refuses overwrites, user skills, frontmatter actors, root-level skills, other folders and links', async () => {
  const f = await world();
  try {
    const file = join(f.projectRoot, 'techne', 'eng', 'ship-it.md');
    await writeFile(file, skillText('ship-it'));
    await mkdir(join(f.projectRoot, 'public', 'eng'), {recursive: true});
    const squatter = join(f.projectRoot, 'public', 'eng', 'ship-it.md');
    await writeFile(squatter, 'someone else\n');
    const declared = join(f.projectRoot, 'techne', 'eng', 'declared.md');
    await writeFile(declared, skillText('declared', 'actors: [techne]\n'));
    const top = join(f.projectRoot, 'house.md');
    await writeFile(top, skillText('house'));
    const mine = join(f.userRoot, 'techne', 'personal.md');
    await writeFile(mine, skillText('personal'));
    await f.resources.reload();
    await assert.rejects(f.curator.move('ship-it', file, 'public'), /already exists/);
    assert.equal(await readFile(squatter, 'utf8'), 'someone else\n', 'the existing file is untouched');
    assert.ok(existsSync(file));
    assert.equal(f.resources.liveSkills().find(skill => skill.name === 'declared')?.declaredActors, true);
    await assert.rejects(f.curator.move('declared', declared, 'public'), /frontmatter names actors/);
    await assert.rejects(f.curator.move('house', top, 'public'), /Only skills in an actor folder or public/);
    await assert.rejects(f.curator.move('personal', mine, 'public'), /Only project skills/);
    await assert.rejects(f.curator.move('ship-it', file, 'custom-actor'), /personal to logox, kalon, techne or aletheia/);
    await assert.rejects(f.curator.move('ship-it', file, 'kalon'), /only between an actor folder and public/);
    // A junction inside the root that points outside: neither the source path nor the target folder may go through it.
    const outside = join(f.root, 'outside');
    await mkdir(join(outside, 'eng'), {recursive: true});
    await writeFile(join(outside, 'eng', 'escape.md'), skillText('escape'));
    await symlink(outside, join(f.projectRoot, 'kalon'), 'junction');
    await assert.rejects(moveSkillScope(f.projectRoot, join(f.projectRoot, 'kalon', 'eng', 'escape.md'), 'public'), /link/);
    assert.ok(existsSync(join(outside, 'eng', 'escape.md')));
    // The target folder must be real too: with `public` a link to outside, sharing is refused before anything moves.
    await rm(join(f.projectRoot, 'public'), {recursive: true});
    await symlink(outside, join(f.projectRoot, 'public'), 'junction');
    await assert.rejects(f.curator.move('ship-it', file, 'public'), /not a real folder/);
    assert.ok(existsSync(file) && !existsSync(join(outside, 'eng', 'ship-it.md')), 'nothing left the root');
  } finally {await f.done();}
});

test('application: /skills retires, /<name> then refuses it, and the /skills restore brings it back; share and unshare refresh the page', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-skill-flow-app-')));
  let app: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const home = join(root, 'home'), cwd = join(root, 'proj');
    const skills = join(cwd, '.logox', 'skills');
    await mkdir(join(skills, 'logox', 'eng'), {recursive: true});
    await mkdir(join(home, '.logox'), {recursive: true});
    const file = join(skills, 'logox', 'eng', 'ship-it.md');
    await writeFile(file, skillText('ship-it'));
    app = await createApplication({cwd, env: {}, resourceOptions: {home, boundary: root}, authPath: join(home, '.logox', 'auth.json'),
      statusbarPath: join(home, '.logox', 'statusbar.json'),
      provider: {async respond() {return {message: {role: 'assistant' as const, text: 'ok\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'})}, stop: 'complete' as const};}}});
    await app.submit('/skills');
    const surface = app.surfaces.getSnapshot();
    assert.equal(surface?.kind, 'ensemble');
    if (surface?.kind !== 'ensemble') return;
    const action = (kind: EnsembleSkillAction['kind'], path: string): EnsembleSkillAction => ({kind, name: 'ship-it', path, actorId: 'logox'});
    const shared = await app.surfaces.ensembleSkill(surface.id, action('share', file));
    assert.deepEqual(shared, {ok: true, message: 'Shared skill ship-it with every actor'});
    const publicFile = join(skills, 'public', 'eng', 'ship-it.md');
    const page = () => {const now = app!.surfaces.getSnapshot(); return now?.kind === 'ensemble' ? now.data.actors.find(actor => actor.id === 'kalon')! : undefined;};
    assert.equal(page()?.skills.find(skill => skill.name === 'ship-it')?.path, publicFile, 'the open page shows it where it went');
    assert.deepEqual(await app.surfaces.ensembleSkill(surface.id, action('unshare', publicFile)), {ok: true, message: 'Skill ship-it is now only Logox\'s'});
    assert.ok(existsSync(file));
    const retired = await app.surfaces.ensembleSkill(surface.id, action('retire', file));
    assert.equal(retired.ok, true);
    const director = () => {const now = app!.surfaces.getSnapshot(); return now?.kind === 'ensemble' ? now.data.actors.find(actor => actor.id === 'logox')! : undefined;};
    assert.equal(director()?.archivedSkills.find(skill => skill.name === 'ship-it')?.retired, true);
    app.surfaces.cancel();
    await assert.rejects(app.submit('/ship-it'), /ship-it is retired; restore it from \/skills/);
    assert.ok(!existsSync(file));
    await app.submit('/skills');
    const reopened = app.surfaces.getSnapshot();
    if (reopened?.kind !== 'ensemble') return assert.fail('the page reopens');
    assert.deepEqual(await app.surfaces.ensembleRestore(reopened.id, 'ship-it'), {ok: true, message: 'Restored skill ship-it'});
    assert.ok(existsSync(file));
    const refused = await app.surfaces.ensembleSkill(reopened.id, {kind: 'share', name: 'ship-it', path: join(skills, '..', '..', 'elsewhere.md'), actorId: 'logox'});
    assert.equal(refused.ok, false, 'a path that is not the live skill is refused');
  } finally {
    try {await app?.close();} finally {await rm(root, {recursive: true, force: true});}
  }
});

// ---- The /skills page: keys and mouse ----
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

function pageData(cwd: string, home: string, retired = false): EnsembleData {
  const own = join(cwd, '.logox', 'skills', 'techne', 'eng', 'ship-it.md'), shared = join(cwd, '.logox', 'skills', 'public', 'eng', 'common.md');
  const archivedFile = join(cwd, '.logox', 'skills', '.archive', 'techne', 'eng', 'old.md');
  const live: SkillResource[] = [{name: 'ship-it', description: 'Ship it', path: own, level: 'domain', category: 'eng'},
    {name: 'pinned-list', description: 'Declared', path: join(cwd, '.logox', 'skills', 'public', 'eng', 'pinned-list.md'), level: 'domain', category: 'eng', actors: ['techne', 'kalon'], declaredActors: true},
    {name: 'common', description: 'Common', path: shared, level: 'domain', category: 'eng', public: true}];
  const registry = new ToolRegistry(cwd, home);
  const sources: EnsembleSources = {actors: () => builtinActors, cwd, home,
    status: id => ({ownerId: id, name: id, state: 'Ready', model: {provider: 'p', model: 'm'}, effort: 'high', modelInfo: {window: 200000}}),
    policy: () => contextPolicySchema.parse({}), tools: id => registry.resolveForActor(id), skills: () => live,
    archived: () => [{name: 'old', description: 'Old', path: archivedFile, level: 'domain', category: 'eng'}], retired: () => retired,
    snapshot: () => ({revision: 1, pending: [], interactions: [], messages: [], activities: []} as never), usage: () => ({input: 0, output: 0})};
  return buildEnsemble(sources, 'techne', 'skills');
}

async function mount(data: EnsembleData) {
  const columns = 110, rows = 36, input = new Input(), output = new TerminalScreen(); output.columns = columns; output.rows = rows;
  const calls = {skill: [] as EnsembleSkillAction[], restored: [] as string[], notices: [] as string[]};
  const listeners = new Set<(event: SgrMouseEvent) => void>();
  let instance!: ReturnType<typeof render>;
  const element = (current: EnsembleData): ReactElement => <MouseHost subscribe={handler => {listeners.add(handler); return () => {listeners.delete(handler);};}} color="#ff8800">
    <EnsemblePage data={current} width={columns} height={rows} home="" readText={() => '# body'}
      onClose={() => {}} onModel={() => {}} onEdit={() => {}} onNotice={text => {calls.notices.push(text);}}
      onRestore={name => {calls.restored.push(name);}} onSkill={action => {calls.skill.push(action);}}/>
  </MouseHost>;
  await act(async () => {instance = render(element(data), {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const send = async (x: number, y: number, action: SgrMouseEvent['action']) => {await act(async () => {for (const listener of listeners) listener({button: 0, x, y, action}); await delay(5);}); await flush();};
  await flush();
  const lines = () => output.lines.map(line => line.trimEnd());
  /** The first row at or below `from` holding `text`. */
  const rowOf = (text: string, from = 0) => {const at = lines().findIndex((line, index) => index >= from && line.includes(text)); assert.ok(at >= 0, 'row with ' + text + '\n' + lines().join('\n')); return at;};
  return {calls, lines, rowOf, screen: () => output.lines.join('\n'),
    key: async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 5);}); await flush();},
    click: async (text: string, from = 0) => {const y = rowOf(text, from); const x = lines()[y]!.indexOf(text) + 1; await send(x, y, 'press'); await send(x, y, 'release');},
    footer: () => lines().filter(line => line.trim()).at(-1)!,
    close: async () => {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}

test('/skills page: h asks before sharing and runs on the second h; Esc cancels; x asks before retiring; u unshares at once', async () => {
  const ui = await mount(pageData(join('C:', 'p'), join('C:', 'h')));
  try {
    // Open the folders and the skill by mouse: Project › techne › eng › ship-it.
    await ui.click('techne'); await ui.click('eng'); await ui.click('ship-it');
    assert.match(ui.screen(), /personal to techne/);
    assert.match(ui.screen(), /h share/); assert.match(ui.screen(), /x retire/);
    await ui.key('h');
    assert.match(ui.screen(), /Share ship-it with every actor\? h confirm · Esc cancel/);
    assert.equal(ui.calls.skill.length, 0, 'the first press only asks');
    await ui.key('\x1b');
    assert.doesNotMatch(ui.screen(), /Share ship-it with every actor/, 'Esc cancels the question and stays on the page');
    assert.match(ui.screen(), /personal to techne/);
    await ui.key('h'); await ui.key('h');
    assert.deepEqual(ui.calls.skill.map(item => [item.kind, item.name, item.actorId]), [['share', 'ship-it', 'techne']]);
  } finally {await ui.close();}
  const mouse = await mount(pageData(join('C:', 'p'), join('C:', 'h')));
  try {
    await mouse.click('techne'); await mouse.click('eng'); await mouse.click('ship-it');
    await mouse.click('x retire');
    assert.match(mouse.screen(), /Retire ship-it\? Only r here brings it back\. x confirm · Esc cancel/);
    await mouse.click('x confirm');
    assert.deepEqual(mouse.calls.skill.map(item => item.kind), ['retire'], 'the footer clicks ask and confirm');
  } finally {await mouse.close();}
  const unshare = await mount(pageData(join('C:', 'p'), join('C:', 'h')));
  try {
    await unshare.click('public'); await unshare.click('eng'); await unshare.click('common');
    assert.match(unshare.screen(), /shared with every actor/);
    assert.doesNotMatch(unshare.screen(), /h share/);
    assert.match(unshare.screen(), /u only Techne/, 'the hint names who keeps the skill');
    await unshare.click('u only Techne');
    assert.deepEqual(unshare.calls.skill.map(item => [item.kind, item.name, item.actorId]), [['unshare', 'common', 'techne']]);
  } finally {await unshare.close();}
  // A skill whose frontmatter names actors: says so, and offers neither share nor unshare even in public/.
  const declared = await mount(pageData(join('C:', 'p'), join('C:', 'h')));
  try {
    await declared.click('public'); await declared.click('eng'); await declared.click('pinned-list');
    assert.match(declared.screen(), /visible to techne, kalon \(frontmatter actors\)/);
    assert.doesNotMatch(declared.screen(), /shared with every actor|h share|u only/);
    assert.match(declared.screen(), /x retire/);
    await declared.key('u'); await declared.key('h');
    assert.equal(declared.calls.skill.length, 0);
    assert.match(declared.calls.notices.join('\n'), /frontmatter actors: list decides who sees it/);
  } finally {await declared.close();}
});

test('/skills page: a retired skill is marked in the tree and on its page, and r restores it', async () => {
  const ui = await mount(pageData(join('C:', 'p'), join('C:', 'h'), true));
  try {
    await ui.click('Archived');
    await ui.click('techne', ui.rowOf('Archived')); await ui.click('eng', ui.rowOf('Archived'));
    assert.match(ui.lines()[ui.rowOf('old', ui.rowOf('Archived'))]!, /retired/);
    await ui.click('old', ui.rowOf('Archived'));
    assert.match(ui.screen(), /Retired · only r here restores it/);
    assert.doesNotMatch(ui.screen(), /x retire|h share/, 'an archived skill offers neither retire nor share');
    await ui.key('r');
    assert.deepEqual(ui.calls.restored, ['old']);
  } finally {await ui.close();}
});
