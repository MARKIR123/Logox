import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {App} from '../src/tui/app.js';
import {commandCatalog, commandHelp} from '../src/commands.js';
import {commandSuggestions} from '../src/tui/commands/completion.js';
import {emptyDraft} from '../src/tui/input/editor.js';
import {MemoryStore} from '../src/anamnesis/memory.js';
import {SkillStore} from '../src/anamnesis/skills.js';
import {loadConfig} from '../src/config/config.js';
import {palette} from '../src/tui/appearance/theme.js';
import {roundedCard} from '../src/tui/panels/card-frame.js';
import {anamnesisLayout, initialAnamnesisState, stepAnamnesis} from '../src/tui/panels/anamnesis-layout.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt, type SceneRow} from '../src/tui/timeline/scene.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';
import type {CommandSurface} from '../src/runtime/command-surface.js';
import type {AnamnesisData} from '../src/runtime/anamnesis-view.js';
import {useClassicStyle, createTestApplication as createApplication, projectData, waitForSnapshot} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

// Application startup changes the process-wide theme; standalone renderers share it.
const originalTheme = {name: activeTheme(), family: activeThemeFamily(), colors: {...palette}};
test.afterEach(() => {setActiveTheme(originalTheme.name, originalTheme.family); applyTheme(originalTheme.colors);});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
type AppInstance = Awaited<ReturnType<typeof createApplication>>;
const isAnamnesis = (request: ModelRequest) => request.tools.length === 0 && request.system.startsWith('You are Anamnesis');
const isHarvest = (request: ModelRequest) => request.purpose === 'harvest';

async function fixture(options: {ttl?: number; harvestAnswer?: string | ((req: ModelRequest) => string)} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-anamnesis-cmd-')));
  const cwd = join(root, 'project'), home = join(root, 'home');
  await mkdir(cwd, {recursive: true}); await mkdir(join(home, '.logox'), {recursive: true});
  await writeFile(join(home, '.logox', 'models-store.json'), JSON.stringify({version: 1, updatedAt: Date.now(),
    models: [{provider: 'openai', id: 'model-a', window: 131072, thinkingLevels: ['low', 'high']}, {provider: 'openai', id: 'model-b', window: 131072}]}));
  const config = await loadConfig(cwd, {
    permissions: {mode: 'default'},
    provider: {model: 'fixture', context_window: 131072, ...(options.ttl ? {cache_ttl_seconds: options.ttl} : {})},
  }, {}, home, root);
  const seen: ModelRequest[] = [];
  const control = {hold: false, harvestAnswer: options.harvestAnswer};
  const provider: Provider = {async respond(request, _delta, signal) {
    seen.push(request);
    if (isHarvest(request)) {
      const text = typeof control.harvestAnswer === 'function' ? control.harvestAnswer(request)
        : control.harvestAnswer ?? '<recap>Done work\n\nDone: x</recap><memory>[]</memory><skills>[]</skills>';
      return {message: {role: 'assistant', text}, stop: 'complete'};
    }
    if (isAnamnesis(request)) {
      if (control.hold) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
      return {message: {role: 'assistant', text: request.system.includes('memory keeper of the LOGOX ensemble. While') ? '{"operations": []}' : 'Where it stands\n\nDone: x'}, stop: 'complete'};
    }
    return {message: {role: 'assistant', text: 'Understood, noted.'}, stop: 'complete'};
  }};
  const apps: AppInstance[] = [];
  const open = async (extra: Record<string, unknown> = {}, sessionId = 'anamnesis-cmd'): Promise<AppInstance> => {
    const app = await createApplication({cwd, config, provider, sessionId, resourceOptions: {home, boundary: root}, env: {}, authPath: join(root, 'auth.json'), ...extra});
    apps.push(app); return app;
  };
  const skills = new SkillStore({user: join(home, '.logox', 'skills'), project: join(cwd, '.logox', 'skills'), cwd}, () => '2026-12-05');
  return {root, cwd, home, seen, control, open, memory: new MemoryStore(cwd, home), skills,
    async close() {for (const app of apps) await app.close().catch(() => {}); await rm(root, {recursive: true, force: true});}};
}
async function speak(app: AppInstance, text: string) {
  const before = app.store.getSnapshot().activities.filter(activity => activity.status === 'completed').length;
  await app.submit(text);
  await waitForSnapshot(app.store, snapshot => snapshot.activities.filter(activity => activity.status === 'completed').length > before && !app.ensemble.isBusy());
}
const surface = (app: AppInstance) => app.surfaces.getSnapshot();
type Picker = Extract<CommandSurface, {kind: 'picker'}>;
type AnamnesisSurf = Extract<CommandSurface, {kind: 'anamnesis'}>;
const picker = (app: AppInstance): Picker => {const current = surface(app); assert.equal(current?.kind, 'picker', 'a picker is open: ' + current?.kind); return current as Picker;};
const anamnesisSurface = (app: AppInstance): AnamnesisSurf => {const current = surface(app); assert.equal(current?.kind, 'anamnesis', 'anamnesis surface is open: ' + current?.kind); return current as AnamnesisSurf;};
const controlMap = (app: AppInstance) => Object.fromEntries(anamnesisSurface(app).data.controls.map(item => [item.label, item.value]));
const statusTexts = (app: AppInstance) => app.store.getSnapshot().messages.filter(message => message.role === 'system').map(message => message.text);
const harvestNotices = (app: AppInstance) => app.notices.getSnapshot().filter(item => item.id.startsWith('harvest:'));

test('the catalog, /help and completion know /anamnesis and its two arguments', async () => {
  const entry = commandCatalog.find(command => command.name === 'anamnesis')!;
  assert.equal(entry.usage, '/anamnesis [recap|dream]');
  assert.match(entry.description, /Recap and memory:.*learned/);
  assert.ok(commandHelp().includes('/anamnesis [recap|dream]: Recap and memory'));
  const suggest = (text: string) => commandSuggestions({text, cursor: text.length}, {providers: [], loginProviders: [], models: []});
  assert.ok(suggest('/anam').some(item => item.label === '/anamnesis'));
  assert.deepEqual(suggest('/anamnesis ').map(item => item.label), ['recap', 'dream']);
  assert.deepEqual(suggest('/anamnesis d').map(item => item.label), ['dream']);
  assert.deepEqual(suggest('/anamnesis dream x'), []);
  void emptyDraft;
});

test('/anamnesis recap and dream start at once with a receipt, an unknown argument is a usage error, a busy foreground is a command error', async () => {
  const f = await fixture();
  try {
    const app = await f.open();
    await speak(app, 'something worth a note');
    await app.submit('/anamnesis recap');
    assert.equal(surface(app), null, 'no page opens');
    assert.ok(statusTexts(app).includes('Anamnesis is writing a recap.'));
    await waitFor(() => app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis'), card => card?.status === 'completed', {label: 'recap card'});
    assert.equal(app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis')!.stage, 'Where it stands');
    await app.submit('/anamnesis dream');
    assert.ok(statusTexts(app).includes('Anamnesis is reviewing the session.'));
    await waitFor(() => app.store.getSnapshot().activities.filter(activity => activity.kind === 'anamnesis' && activity.status === 'completed').length, count => count === 2, {label: 'dream card'});
    await assert.rejects(app.submit('/anamnesis nonsense'), /^Error: Usage: \/anamnesis \[recap\|dream\]$/);
    await assert.rejects(app.submit('/anamnesis recap now'), /Usage: \/anamnesis \[recap\|dream\]/);
    assert.equal(surface(app), null);
    await app.close();

    let release!: () => void;
    const blocked = new Promise<void>(resolve => {release = resolve;});
    const slow: Provider = {async respond() {await blocked; return {message: {role: 'assistant', text: 'late'}, stop: 'complete'};}};
    const working = await f.open({provider: slow}, 'busy-cmd');
    await working.submit('slow work');
    await waitForSnapshot(working.store, snapshot => snapshot.activities.some(activity => activity.status === 'running'));
    await assert.rejects(working.submit('/anamnesis recap'), /cannot run while tasks are running/);
    release();
    await waitForSnapshot(working.store, snapshot => snapshot.activities.every(activity => activity.status !== 'running'));
  } finally {await f.close();}
});

test('rounded card frame covers all four states (plain, selected, unread, selected+unread) plus hover', () => {
  applyThemePreset('logox-dark', 'classic');
  const borderSegs = (card: ReturnType<typeof roundedCard>) => [
    ...card[0]!.filter(seg => seg.text !== ' NEW! '),
    card[1]![0]!, card[1]!.at(-1)!,
    card[2]![0]!, card[2]!.at(-1)!,
    card[3]![0]!, card[3]!.at(-1)!,
    ...card[4]!,
  ];
  const base = {width: 72, title: 'run-fast', description: 'Run a single test file quickly', meta: 'techne/testing · project · 2026-12-05 · 3 uses'};
  const plain = roundedCard({...base, unread: false, selected: false});
  const selected = roundedCard({...base, unread: false, selected: true});
  const unread = roundedCard({...base, unread: true, selected: false});
  const both = roundedCard({...base, unread: true, selected: true});
  const hovered = roundedCard({...base, unread: true, selected: false, hovered: true, hoverColor: '#ff8800'});
  const textOf = (card: typeof unread) => card.map(row => row.map(seg => seg.text).join('')).join('\n');

  // 1. Plain (read, unselected): muted border, no NEW!, no ❯, no bg.
  assert.match(textOf(plain), /^╭─+╮$/m);
  assert.match(textOf(plain), /^╰─+╯$/m);
  assert.ok(!textOf(plain).includes('NEW!'), 'plain card never shows NEW!');
  assert.ok(!textOf(plain).includes('❯'), 'plain card has no cursor');
  assert.ok(borderSegs(plain).every(seg => seg.color === palette.borderMuted), 'plain border uses borderMuted');
  assert.ok(plain.flat().every(seg => !seg.bg));

  // 2. Selected (read): whole border, ❯ and title in palette.accent, no NEW!, no bg.
  assert.ok(!textOf(selected).includes('NEW!'));
  assert.ok(borderSegs(selected).every(seg => seg.color === palette.accent), 'selected whole border uses accent');
  assert.ok(selected[1]!.some(seg => seg.text === '❯ ' && seg.color === palette.accent && seg.bold === true));
  assert.ok(selected[1]!.some(seg => seg.text.startsWith('run-fast') && seg.color === palette.accent && seg.bold === true));
  assert.ok(selected.flat().every(seg => !seg.bg));

  // 3. Unread (unselected): muted border (the border means selection only), NEW! in palette.anamnesis, no ❯, no bg.
  assert.match(textOf(unread), /^╭─+ NEW! ─╮/m);
  assert.ok(!textOf(unread).includes('❯'));
  assert.ok(borderSegs(unread).every(seg => seg.color === palette.borderMuted), 'unread border stays muted; only NEW! marks it');
  assert.equal(unread[0]![1]!.text, ' NEW! ');
  assert.equal(unread[0]![1]!.color, palette.anamnesis);
  assert.ok(unread.flat().every(seg => !seg.bg));

  // 4. Selected + unread: selection wins on whole border (accent), NEW! stays palette.anamnesis, ❯ and title accent, no bg.
  assert.match(textOf(both), /^╭─+ NEW! ─╮/m);
  assert.ok(borderSegs(both).every(seg => seg.color === palette.accent), 'selected+unread whole border uses accent');
  assert.equal(both[0]![1]!.text, ' NEW! ');
  assert.equal(both[0]![1]!.color, palette.anamnesis, 'NEW! stays palette.anamnesis when selected');
  assert.ok(both[1]!.some(seg => seg.text === '❯ ' && seg.color === palette.accent && seg.bold === true));
  assert.ok(both[1]!.some(seg => seg.text.startsWith('run-fast') && seg.color === palette.accent && seg.bold === true));
  assert.ok(both.flat().every(seg => !seg.bg));

  // 5. Hover keeps the hover colour on the border.
  assert.ok(borderSegs(hovered).every(seg => seg.color === '#ff8800'), 'hovered border uses hoverColor');

  // Layout level: Skills tab renders one unread card and one read card with proper footer hints.
  const data: AnamnesisData = {
    memories: [],
    skills: [
      {id: 'run-fast', name: 'run-fast', scope: 'project', actor: 'techne', category: 'testing', description: 'Run a single test file quickly', body: 'Use node --test on the compiled file.', filePath: '/p/run-fast.md', learnedAt: '2026-12-05', learnedBy: 'techne', uses: 3, unread: true},
      {id: 'verify-migrations', name: 'verify-migrations', scope: 'user', actor: 'logox', category: 'db', description: 'Check rollback before changing schema', body: 'Write down rollback SQL first.', filePath: '/u/verify-migrations.md', learnedAt: '2026-11-28', learnedBy: 'logox', uses: 5, unread: false},
    ],
    controls: [{id: 'recap', label: 'Recap now', value: 'Write a note'}],
    initialTab: 'skills',
  };
  const state = initialAnamnesisState(data);
  const plan = anamnesisLayout({data, state, width: 80, height: 22, y: 0, pointer: null, hoverColor: palette.accent});
  const rendered = plan.rows.map(row => row.map(seg => seg.text).join('')).join('\n');
  assert.match(rendered, /╭─+ NEW! ─╮/);
  assert.match(rendered, /run-fast/);
  assert.match(rendered, /techne\/testing · project · 2026-12-05 · 3 uses/);
  assert.match(rendered, /verify-migrations/);
  assert.match(rendered, /logox\/db · user · 2026-11-28 · 5 uses/);
  assert.match(plan.footer.text, /Enter Open · e Edit · x Archive · p Promote/);
  // Selecting the user-root skill flips the footer hint to p Demote.
  const moved = stepAnamnesis(state, {kind: 'move', delta: 1}, plan, data).state;
  const plan2 = anamnesisLayout({data, state: moved, width: 80, height: 22, y: 0, pointer: null, hoverColor: palette.accent});
  assert.match(plan2.footer.text, /p Demote/);
});

test('tabs list memories and learned skills only (never hand-written), read state persists in project data, and edit reloads both stores', async () => {
  const f = await fixture();
  try {
    await f.memory.save({name: 'prefers-tabs', description: 'The user wants tabs', type: 'feedback', content: 'Tabs everywhere.', learnedAt: '2026-12-05', learnedBy: 'logox'}, 'project');
    await f.memory.save({name: 'role', description: 'Staff engineer', type: 'user', content: 'Staff.', learnedAt: '2026-12-01', learnedBy: 'logox'}, 'user');
    // One learned project skill, one learned user skill, and two hand-written skills (project + user) that MUST NOT appear.
    await f.skills.apply([{op: 'create', actor: 'techne', category: 'testing', name: 'run-fast', description: 'Run one test file', body: 'Run compiled js directly.', category_description: 'Running tests'}], 'techne', 'sess-1');
    const userLearned = join(f.home, '.logox', 'skills', 'logox', 'workflow', 'check-diffs', 'SKILL.md');
    await mkdir(join(userLearned, '..'), {recursive: true});
    await mkdir(join(f.home, '.logox', 'skills', 'logox', 'workflow'), {recursive: true});
    await writeFile(userLearned, '---\nname: check-diffs\ndescription: Inspect git diff first\nmetadata: {logox-origin: learned, logox-learned-at: 2026-12-02, logox-learned-by: logox}\n---\n\nAlways inspect git diff.\n');
    const handProject = join(f.cwd, '.logox', 'skills', 'techne', 'testing', 'manual-proj.md');
    await writeFile(handProject, '---\nname: manual-proj\ndescription: Hand-written project skill\n---\n\nManual steps.\n');
    const handUser = join(f.home, '.logox', 'skills', 'logox', 'workflow', 'manual-user.md');
    await writeFile(handUser, '---\nname: manual-user\ndescription: Hand-written user skill\n---\n\nManual user steps.\n');

    // Seed project skill usage count in project data (`skill-usage.json`).
    const projData = await projectData(f.cwd, f.home);
    await mkdir(projData, {recursive: true});
    await writeFile(join(projData, 'skill-usage.json'), JSON.stringify({version: 1, activeDays: [], skills: {'run-fast': {count: 4, lastUsedAt: Date.now(), lastUsedDay: '2026-12-05'}}, seen: {}, archive: {}, sessions: {}}));

    const edited: string[] = [];
    const editFile = async (path: string) => {
      edited.push(path);
      const raw = await readFile(path, 'utf8');
      await writeFile(path, raw.replace('Tabs everywhere.', 'Tabs updated by editor.').replace('Run compiled js directly.', 'Run node --test directly.'), 'utf8');
      return {ok: true, message: 'Edited ' + path};
    };

    const app = await f.open({editFile});
    await app.submit('/anamnesis');
    const surf = anamnesisSurface(app);
    assert.deepEqual(surf.data.memories.map(item => [item.id, item.unread]), [['project/prefers-tabs', true], ['user/role', true]]);
    assert.deepEqual(surf.data.skills.map(item => [item.name, item.scope, item.uses, item.unread]), [
      ['run-fast', 'project', 4, true],
      ['check-diffs', 'user', 0, true],
    ], 'only origin: learned skills from project and user roots appear; hand-written skills stay in /skills');

    // Opening marks read and persists in project data (`~/.logox/projects/<key>/anamnesis-read.json`), never in `<cwd>/.logox/`.
    await app.surfaces.anamnesisMarkRead(surf.id, 'memory', 'project/prefers-tabs');
    await app.surfaces.anamnesisMarkRead(surf.id, 'skill', 'run-fast');
    assert.equal(anamnesisSurface(app).data.memories.find(item => item.id === 'project/prefers-tabs')!.unread, false);
    assert.equal(anamnesisSurface(app).data.skills.find(item => item.name === 'run-fast')!.unread, false);
    assert.ok(existsSync(join(projData, 'anamnesis-read.json')), 'read state lives in project data');
    assert.ok(!existsSync(join(f.cwd, '.logox', 'anamnesis-read.json')), 'never written into the project directory');

    // Edit memory and skill via external editor -> both stores reload immediately.
    await app.surfaces.anamnesisEdit(surf.id, 'memory', 'project/prefers-tabs');
    assert.equal(anamnesisSurface(app).data.memories.find(item => item.id === 'project/prefers-tabs')!.content, 'Tabs updated by editor.');
    assert.equal((await app.anamnesis.memories()).find(item => item.name === 'prefers-tabs')!.content, 'Tabs updated by editor.');
    await app.surfaces.anamnesisEdit(surf.id, 'skill', 'run-fast');
    assert.equal(anamnesisSurface(app).data.skills.find(item => item.name === 'run-fast')!.body, 'Run node --test directly.');
    assert.ok(app.resources.snapshot().skills.some(item => item.name === 'run-fast'), 'Resources reloaded after editing skill');
    assert.equal(edited.length, 2);
    await app.surfaces.requestAnamnesis({tab: 'memory', items: ['project/prefers-tabs'], edit: true});
    await app.surfaces.requestAnamnesis({tab: 'skills', items: ['run-fast'], edit: true});
    assert.deepEqual(edited.slice(2), edited.slice(0, 2), 'Ctrl+click resolves the same files as Edit');

    // Persisted read state survives reopening in a brand-new application instance.
    app.surfaces.cancel();
    await app.close();
    const reopened = await f.open({}, 'anamnesis-reopen');
    await reopened.submit('/anamnesis');
    assert.equal(anamnesisSurface(reopened).data.memories.find(item => item.id === 'project/prefers-tabs')!.unread, false);
    assert.equal(anamnesisSurface(reopened).data.memories.find(item => item.id === 'user/role')!.unread, true);
    assert.equal(anamnesisSurface(reopened).data.skills.find(item => item.name === 'run-fast')!.unread, false);
    assert.equal(anamnesisSurface(reopened).data.skills.find(item => item.name === 'check-diffs')!.unread, true);
    reopened.surfaces.cancel();
  } finally {await f.close();}
});

test('delete removes memory and archives learned skill (restorable); promote/demote works for memories and skills (refusing project paths for skills)', async () => {
  const f = await fixture();
  try {
    await f.memory.save({name: 'old-note', description: 'Drop me', type: 'project', content: 'Temporary.'}, 'project');
    await f.memory.save({name: 'standing-pref', description: 'Use tabs', type: 'feedback', content: 'Always use tabs.'}, 'project');
    await f.skills.apply([{op: 'create', actor: 'techne', category: 'testing', name: 'clean-skill', description: 'General method', body: 'Isolate flaky tests with seed logging.', category_description: 'Testing habits'}], 'techne', 'sess-1');
    await f.skills.apply([{op: 'create', actor: 'techne', category: 'testing', name: 'path-coupled', description: 'Coupled to repo', body: 'Edit src/anamnesis/skills.ts before running.', category_description: 'Testing habits'}], 'techne', 'sess-1');
    const app = await f.open();
    await app.submit('/anamnesis');
    const id = anamnesisSurface(app).id;

    // 1. Delete memory removes the file.
    const removedMem = await app.surfaces.anamnesisRemove(id, 'memory', 'project/old-note');
    assert.equal(removedMem.ok, true);
    assert.ok(!existsSync(join(f.cwd, '.logox', 'memory', 'old-note.md')));
    assert.equal(anamnesisSurface(app).data.memories.length, 1);

    // 1b. Promote and demote a memory record on the user's say-so (preserving read state).
    await app.surfaces.anamnesisMarkRead(id, 'memory', 'project/standing-pref');
    const promotedMem = await app.surfaces.anamnesisPromote(id, 'memory', 'project/standing-pref');
    assert.equal(promotedMem.ok, true, promotedMem.message);
    assert.equal(anamnesisSurface(app).data.memories.find(m => m.name === 'standing-pref')!.scope, 'user');
    assert.equal(anamnesisSurface(app).data.memories.find(m => m.name === 'standing-pref')!.unread, false, 'read state moves with the record');
    assert.ok(existsSync(join(f.home, '.logox', 'memory', 'standing-pref.md')));
    assert.ok(!existsSync(join(f.cwd, '.logox', 'memory', 'standing-pref.md')));

    const demotedMem = await app.surfaces.anamnesisPromote(id, 'memory', 'user/standing-pref');
    assert.equal(demotedMem.ok, true, demotedMem.message);
    assert.equal(anamnesisSurface(app).data.memories.find(m => m.name === 'standing-pref')!.scope, 'project');
    assert.equal(anamnesisSurface(app).data.memories.find(m => m.name === 'standing-pref')!.unread, false);
    assert.ok(existsSync(join(f.cwd, '.logox', 'memory', 'standing-pref.md')));
    assert.ok(!existsSync(join(f.home, '.logox', 'memory', 'standing-pref.md')));

    // 2. Promote refuses a skill whose body names a project path and reports the reason.
    const refused = await app.surfaces.anamnesisPromote(id, 'skill', 'path-coupled');
    assert.equal(refused.ok, false);
    assert.match(refused.message ?? '', /cannot promote because the body names a project path \(src\/anamnesis\/skills\.ts\)/);
    assert.equal(anamnesisSurface(app).data.skills.find(s => s.name === 'path-coupled')!.scope, 'project');

    // 3. Promote moves a clean learned project skill to user root on the user's say-so (NO reuse evidence required!).
    const promoted = await app.surfaces.anamnesisPromote(id, 'skill', 'clean-skill');
    assert.equal(promoted.ok, true, promoted.message);
    assert.equal(anamnesisSurface(app).data.skills.find(s => s.name === 'clean-skill')!.scope, 'user');
    assert.ok(existsSync(join(f.home, '.logox', 'skills', 'techne', 'testing', 'clean-skill', 'SKILL.md')));
    assert.ok(!existsSync(join(f.cwd, '.logox', 'skills', 'techne', 'testing', 'clean-skill', 'SKILL.md')));

    // 4. Demote moves the user-root learned skill back to this project.
    const demoted = await app.surfaces.anamnesisPromote(id, 'skill', 'clean-skill');
    assert.equal(demoted.ok, true, demoted.message);
    assert.equal(anamnesisSurface(app).data.skills.find(s => s.name === 'clean-skill')!.scope, 'project');
    assert.ok(existsSync(join(f.cwd, '.logox', 'skills', 'techne', 'testing', 'clean-skill', 'SKILL.md')));
    assert.ok(!existsSync(join(f.home, '.logox', 'skills', 'techne', 'testing', 'clean-skill', 'SKILL.md')));

    // 5. Delete on a learned skill archives it through the curator so it can be restored!
    const archived = await app.surfaces.anamnesisRemove(id, 'skill', 'clean-skill');
    assert.equal(archived.ok, true, archived.message);
    assert.ok(!anamnesisSurface(app).data.skills.some(s => s.name === 'clean-skill'), 'gone from learned list');
    assert.ok(existsSync(join(f.cwd, '.logox', 'skills', '.archive', 'techne', 'testing', 'clean-skill', 'SKILL.md')), 'moved to curator archive');
    assert.ok(app.resources.archived().some(s => s.name === 'clean-skill'), 'visible to curator restore');
    await app.resources.curator!.restore('clean-skill');
    assert.ok(existsSync(join(f.cwd, '.logox', 'skills', 'techne', 'testing', 'clean-skill', 'SKILL.md')), 'restored back to project library');
    assert.ok((await app.anamnesis.learnedSkills()).some(s => s.name === 'clean-skill'));
    app.surfaces.cancel();
  } finally {await f.close();}
});

test('Controls tab keeps recap/dream/model/switches working and /model anamnesis returns to Controls', async () => {
  const f = await fixture();
  try {
    const app = await f.open();
    await speak(app, 'hello');
    await app.submit('/anamnesis');
    assert.deepEqual(controlMap(app), {
      'Recap now': 'Write a note on where the work stands',
      'Dream now': 'Review the session and update memory',
      Model: 'Follows Logox (openai / fixture)',
      'Recap when the cache expires': 'On',
      'Dream when the cache expires': 'On',
    });

    // Toggle switches stay open and persist to ~/.logox/anamnesis.json.
    const id = anamnesisSurface(app).id;
    await app.surfaces.anamnesisControl(id, 'auto-dream');
    assert.equal(controlMap(app)['Dream when the cache expires'], 'Off');
    assert.deepEqual(JSON.parse(await readFile(join(f.home, '.logox', 'anamnesis.json'), 'utf8')), {version: 1, dream: false});

    // Model row opens model picker; choosing saves and returns to /anamnesis Controls tab.
    await app.surfaces.anamnesisControl(id, 'model');
    assert.equal(picker(app).title, 'Select Model for Anamnesis');
    assert.equal(picker(app).items[0]!.label, 'Follow Logox (default)');
    await app.surfaces.choose(picker(app).id, picker(app).items.find(item => item.label === 'model-a')!.id, 'high');
    assert.equal(anamnesisSurface(app).data.initialTab, 'controls');
    assert.equal(controlMap(app).Model, 'openai / model-a · high');
    assert.deepEqual(app.anamnesis.anamnesisModel(), {provider: 'openai', model: 'model-a', effort: 'high', inherited: false});

    // Recap now closes page and starts run.
    await app.surfaces.anamnesisControl(anamnesisSurface(app).id, 'recap');
    assert.equal(surface(app), null);
    assert.ok(statusTexts(app).includes('Anamnesis is writing a recap.'));
    await waitFor(() => app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis'), card => card?.status === 'completed', {label: 'recap done'});

    // /model anamnesis direct text forms still work.
    const before = app.status('logox').model;
    await app.submit('/model anamnesis inherit');
    assert.equal(app.anamnesis.anamnesisModel().inherited, true);
    await assert.rejects(app.submit('/model anamnesis openai/ghost'), /Unknown model "ghost"/);
    assert.deepEqual(app.status('logox').model, before);
  } finally {await f.close();}
});

test('quiet harvest: single-item and multi-item actions still work, including on the timeline and after deletion', async () => {
  mock.timers.enable({apis: ['Date'], now: 1_900_000_000_000});
  const f = await fixture({
    ttl: 300,
    harvestAnswer: req => {
      if (req.messages.at(-1)!.text.includes('<recap>')) return '<recap>Recap only\n\nDone: nothing learned</recap>';
      return '<memory>' + JSON.stringify([
        {op: 'save', scope: 'project', type: 'feedback', name: 'prefer-tabs', description: 'Use tabs', content: 'Always use tabs.'},
        {op: 'save', scope: 'project', type: 'project', name: 'build-cmd', description: 'Build before test', content: 'Run npm run build.'},
      ]) + '</memory><skills>' + JSON.stringify([
        {op: 'create', actor: 'logox', category: 'testing', name: 'single-test', description: 'Run one test file', body: 'Run node --test on the file.', category_description: 'Test runs'},
      ]) + '</skills>';
    },
  });
  try {
    // Seed an unrelated older memory so we can verify the multi-item harvest filter isolates only this harvest's items.
    await f.memory.save({name: 'older-note', description: 'Older unrelated record', type: 'user', content: 'Kept from earlier.'}, 'user');
    const app = await f.open();
    await speak(app, 'Please always use tabs and run one test file.');

    await app.anamnesis.runNow('recap').done;
    assert.deepEqual(app.notices.getSnapshot(), []);
    // Advance past the coalescing window so Overview sees two receipts.
    mock.timers.tick(10_000);
    await speak(app, 'Remember tabs and build command too.');
    await app.anamnesis.runNow('dream').done;
    assert.deepEqual(app.notices.getSnapshot(), []);
    const dreamNotice = app.notices.records()[0]!;
    assert.deepEqual(dreamNotice.parts.map(part => part.text).slice(1), ['2 memories', '1 skill']);
    const memPart = dreamNotice.parts.find(part => part.text === '2 memories')!;
    const skillPart = dreamNotice.parts.find(part => part.text === '1 skill')!;
    assert.deepEqual(memPart.action, {
      kind: 'open-anamnesis',
      tab: 'memory',
      items: ['project/prefer-tabs', 'project/build-cmd'],
      counts: {created: 2, updated: 0, deleted: 0},
    });
    assert.deepEqual(skillPart.action, {
      kind: 'open-anamnesis',
      tab: 'skills',
      items: ['single-test'],
      counts: {created: 1, patched: 0, promoted: 0},
    });

    // 2. Timeline harvest card bullets use the exact same `open-anamnesis` NoticeAction.
    const dreamCard = app.store.getSnapshot().activities.findLast(a => a.kind === 'anamnesis')!;
    const rows = buildStageRows(app.store.getSnapshot(), app.sessionId, 'logox', 100, {[dreamCard.activityId]: true}, null);
    const skillRow = rows.find(row => (row.displayText ?? row.text).includes('single-test')) as SceneRow | undefined;
    const memRow = rows.find(row => (row.displayText ?? row.text).includes('prefer-tabs')) as SceneRow | undefined;
    assert.ok(skillRow && memRow, 'harvest card renders bullets for learned skill and memory');
    assert.deepEqual(actionAt(skillRow, skillRow.gutterCols + skillRow.text.indexOf('single-test')), {kind: 'notice_action', noticeAction: {kind: 'open-anamnesis', tab: 'skills', items: ['single-test']}});
    assert.deepEqual(actionAt(memRow, memRow.gutterCols + memRow.text.indexOf('prefer-tabs')), {kind: 'notice_action', noticeAction: {kind: 'open-anamnesis', tab: 'memory', items: ['project/prefer-tabs']}});

    // 3. Single-item link (`1 skill`) opens `/anamnesis` on Skills tab with cursor on that item, full text open, and marks it read.
    assert.equal(skillPart.action?.kind, 'open-anamnesis');
    if (skillPart.action?.kind === 'open-anamnesis') {
      await app.surfaces.requestAnamnesis({tab: skillPart.action.tab, items: skillPart.action.items});
    }
    const skillSurf = anamnesisSurface(app);
    assert.equal(skillSurf.data.initialTab, 'skills');
    assert.equal(skillSurf.data.initialOpen, 'single-test');
    assert.equal(skillSurf.data.skills.find(s => s.name === 'single-test')!.unread, false);
    const skillState = initialAnamnesisState(skillSurf.data);
    assert.equal(skillState.open?.id, 'single-test');
    assert.equal(skillState.selected.skills, 0);
    assert.deepEqual(harvestNotices(app), []);

    // 4. Multi-item link (`2 memories`) opens Memory tab filtered to this harvest, cursor on first, excluding older-note; Esc clears filter.
    assert.equal(memPart.action?.kind, 'open-anamnesis');
    if (memPart.action?.kind === 'open-anamnesis') {
      await app.surfaces.requestAnamnesis({tab: memPart.action.tab, items: memPart.action.items});
    }
    const memSurf = anamnesisSurface(app);
    assert.equal(memSurf.data.initialTab, 'memory');
    assert.equal(memSurf.data.initialOpen, undefined, 'multi-item link opens filtered list, not a single item');
    assert.deepEqual(memSurf.data.initialFilterItems, ['project/prefer-tabs', 'project/build-cmd']);
    const memState = initialAnamnesisState(memSurf.data);
    assert.equal(memState.selected.memory, 0, 'cursor starts on first item of harvest filter');
    const filteredPlan = anamnesisLayout({data: memSurf.data, state: memState, width: 84, height: 24, y: 0, pointer: null, hoverColor: palette.accent});
    const filteredText = filteredPlan.rows.map(row => row.map(seg => seg.text).join('')).join('\n');
    assert.match(filteredText, /Filter: this harvest \(2\) · Clear filter/);
    assert.match(filteredText, /project\/prefer-tabs/);
    assert.match(filteredText, /project\/build-cmd/);
    assert.ok(!filteredText.includes('user/older-note'), 'unrelated memory is filtered out');
    const cleared = stepAnamnesis(memState, {kind: 'back'}, filteredPlan, memSurf.data);
    assert.equal(cleared.effect, undefined, 'Esc clears harvest filter without closing page');
    assert.equal(cleared.state.memoryFilter, 'all');

    // Reading the memories changes their unread state without dropping the Overview receipt.
    await app.surfaces.anamnesisMarkRead(memSurf.id, 'memory', 'project/prefer-tabs');
    await app.surfaces.anamnesisMarkRead(memSurf.id, 'memory', 'project/build-cmd');
    assert.ok(app.notices.records().some(n => n.id === dreamNotice.id));

    // 6. Deleted-item case: deleting a memory then clicking its link opens the tab with a status line saying it no longer exists.
    await app.surfaces.anamnesisRemove(memSurf.id, 'memory', 'project/prefer-tabs');
    app.surfaces.cancel();
    await app.surfaces.requestAnamnesis({tab: 'memory', items: ['project/prefer-tabs']});
    const deletedMemSurf = anamnesisSurface(app);
    assert.equal(deletedMemSurf.data.initialTab, 'memory');
    assert.equal(deletedMemSurf.data.initialOpen, undefined);
    assert.equal(deletedMemSurf.data.initialNotice, 'project/prefer-tabs no longer exists.');
    const deletedPlan = anamnesisLayout({data: deletedMemSurf.data, state: initialAnamnesisState(deletedMemSurf.data), width: 84, height: 20, y: 0, pointer: null, hoverColor: palette.accent});
    assert.equal(deletedPlan.footer.text, 'project/prefer-tabs no longer exists.');

    // Multi-item link when one item was deleted since: filters to the remaining item and notes the deleted one.
    await app.surfaces.requestAnamnesis({tab: 'memory', items: ['project/prefer-tabs', 'project/build-cmd']});
    const partialSurf = anamnesisSurface(app);
    assert.deepEqual(partialSurf.data.initialFilterItems, ['project/build-cmd']);
    assert.equal(partialSurf.data.initialNotice, 'project/prefer-tabs no longer exists.');
    app.surfaces.cancel();

    // A second harvest patches the skill quietly and marks it unread again.
    mock.timers.tick(10_000);
    f.control.harvestAnswer = '<memory>[]</memory><skills>' + JSON.stringify([
      {op: 'patch', name: 'single-test', old: 'Run node --test on the file.', new: 'Run node --test dist/tests/<file>.test.js directly.'},
    ]) + '</skills>';
    await speak(app, 'Another lesson to harvest.');
    await app.anamnesis.runNow('dream').done;
    assert.deepEqual(harvestNotices(app), []);
    assert.deepEqual(app.notices.records()[0]!.parts.map(p => p.text).slice(1), ['1 skill']);
  } finally {mock.timers.reset(); await f.close();}
});

test('with the real screen: rounded cards, NEW! badge, mouse click opens & marks read, tab click, wheel, hover, inline delete confirmation', async () => {
  const f = await fixture();
  const input = new TerminalInput(), output = new TerminalScreen();
  output.columns = 92; output.rows = 30;
  let instance!: ReturnType<typeof render>;
  try {
    await useClassicStyle(f.home);
    await f.memory.save({name: 'prefers-tabs', description: 'The user wants tabs', type: 'feedback', content: 'Tabs everywhere.', learnedAt: '2026-12-05', learnedBy: 'logox'}, 'project');
    await f.memory.save({name: 'role', description: 'Staff engineer', type: 'user', content: 'Staff.', learnedAt: '2026-12-01', learnedBy: 'logox'}, 'user');
    await f.skills.apply([{op: 'create', actor: 'techne', category: 'testing', name: 'run-fast', description: 'Run one test file quickly', body: 'Use node --test.', category_description: 'Running tests'}], 'techne', 'sess-1');

    const app = await f.open();
    await act(async () => {instance = render(<App projectRoot={process.cwd()} stage sessionId={app.sessionId} store={app.store} surfaces={app.surfaces}
      onSubmit={app.submit} onCancel={() => {}} onClose={async () => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    const send = async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 15);}); await instance.waitUntilRenderFlush();};
    const screen = () => output.lines.join('\n');
    const find = (needle: string) => {const y = output.lines.findIndex(line => line.includes(needle)); assert.ok(y >= 0, needle + ' on screen:\n' + screen()); return {y, x: output.lines[y]!.indexOf(needle)};};
    const click = async (needle: string) => {const {x, y} = find(needle); await send(`\x1b[<0;${x + 1};${y + 1}M`); await send(`\x1b[<0;${x + 1};${y + 1}m`);};

    await act(async () => {await app.submit('/anamnesis');}); await instance.waitUntilRenderFlush();
    assert.match(screen(), /Overview +Memory/);
    assert.doesNotMatch(screen(), /❯ Overview/);
    assert.match(screen(), /^ *Library *$/m);
    assert.match(screen(), /Memory \(2 · 2 new\)/);
    assert.match(screen(), /Skills \(1 · 1 new\)/);

    await send('d'); assert.match(screen(), /^ *Library *$/m);
    await send('w'); await send('a'); assert.match(screen(), /❯ Overview/);
    await send('d'); assert.match(screen(), /❯ Memory/);
    await send('x'); await send('p'); await send('e');
    assert.doesNotMatch(screen(), /Delete project|❯ project/);
    await send('\r'); assert.match(screen(), /❯ project\/prefers-tabs/);
    await send('d'); assert.doesNotMatch(screen(), /Delete project|← Back/);
    await send('\x1b[A'); await send('\x1b[D'); await send('\x1b[B');
    assert.match(screen(), /^ *Library *$/m);

    // Clicking "Memory (2 · 2 new)" tab opens the Memory card list with rounded cards and NEW! badge.
    await click('Memory (2 · 2 new)');
    await waitFor(() => screen(), text => /╭─+ NEW! ─╮/.test(text) && /project\/prefers-tabs/.test(text), {label: 'memory cards'});
    assert.match(screen(), /The user wants tabs/);

    // Mouse click on a card opens its full text and marks it read!
    await click('The user wants tabs');
    await waitFor(() => screen(), text => /Tabs everywhere\./.test(text) && /← Back/.test(text) && /p Promote/.test(text), {label: 'opened memory detail'});
    // The external seed has no write history. This must not offer restore, even by shortcut.
    await click('v Revision');
    await waitFor(screen, text => /Read only/.test(text), {label: 'no project write'});
    assert.doesNotMatch(screen(), /r Restore/);
    await send('r'); await send('y'); await send('\x1b');
    assert.match(screen(), /e Edit/);
    // Pressing p inside detail view promotes the memory to user scope (detail stays open and flips to p Demote), then p demotes it back!
    await send('p');
    await waitFor(() => screen(), text => /Memory · user\/prefers-tabs/.test(text) && /p Demote/.test(text), {label: 'promoted memory in detail view'});
    assert.ok(existsSync(join(f.home, '.logox', 'memory', 'prefers-tabs.md')));
    await send('p');
    await waitFor(() => screen(), text => /Memory · project\/prefers-tabs/.test(text) && /p Promote/.test(text), {label: 'demoted memory in detail view'});
    assert.ok(existsSync(join(f.cwd, '.logox', 'memory', 'prefers-tabs.md')));
    // Esc returns to the card list; prefers-tabs is now read (no NEW! on first card, tab shows 1 new).
    await send('\x1b');
    await waitFor(() => screen(), text => /Memory \(2 · 1 new\)/.test(text) && /p Promote/.test(text), {label: 'prefers-tabs now read'});

    // Wheel down over the card list moves selection to the second card (`user/role`).
    const cardPos = find('project/prefers-tabs');
    await send(`\x1b[<65;${cardPos.x + 1};${cardPos.y + 1}M`);
    await waitFor(() => screen(), text => /❯ user\/role/.test(text), {label: 'wheel moved selection to second card'});
    // Wheel up returns selection to the first card (`project/prefers-tabs`).
    await send(`\x1b[<64;${cardPos.x + 1};${cardPos.y + 1}M`);
    await waitFor(() => screen(), text => /❯ project\/prefers-tabs/.test(text), {label: 'wheel moved selection back to first card'});

    // A project skill opens a pinned pair, not the complete history. Simulate a concurrent edit.
    const revision = mock.method(app.anamnesis, 'revision', async () => ({source: 'Harvest fork · techne\nSession fixture',
      previous: 'before', latest: 'after', token: 'pair', diff: '@@ -1 +1 @@\n-Run all tests.\n+Use node --test.'}));
    const restore = mock.method(app.anamnesis, 'restoreRevision', async () => ({ok: false, message: 'History changed.'}));
    // Click Skills tab -> shows rounded card with NEW! for run-fast; press p to promote to user scope.
    await click('Skills (1 · 1 new)');
    await waitFor(() => screen(), text => /run-fast/.test(text) && /techne\/testing · project · 2026-12-05 · 0 uses/.test(text), {label: 'skills tab'});
    await send('\r');
    assert.equal(revision.mock.callCount(), 0);
    await send('v');
    await waitFor(screen, text => /before → after/.test(text), {label: 'pinned skill revision'});
    assert.match(screen(), /Harvest fork · techne/);
    assert.match(screen(), /-Run all tests\.[\s\S]*\+Use node --test\./);
    await click('r Restore');
    assert.match(screen(), /Replace after with before\?/);
    await send('\r'); await send('\x1b');
    assert.equal(restore.mock.callCount(), 0);
    await send('r'); await click('y Confirm');
    assert.equal(restore.mock.callCount(), 1);
    assert.deepEqual(restore.mock.calls[0]!.arguments, [{kind: 'skill', name: 'run-fast', scope: 'project', filePath: anamnesisSurface(app).data.skills[0]!.filePath}, 'pair']);
    assert.match(screen(), /History changed\./);
    assert.doesNotMatch(screen(), /r Restore/);
    await click('Esc Back');
    assert.match(screen(), /e Edit/);
    restore.mock.mockImplementation(async () => {
      const path = anamnesisSurface(app).data.skills[0]!.filePath;
      await writeFile(path, (await readFile(path, 'utf8')).replace('Use node --test.', 'Run all tests.'));
      await app.anamnesis.reloadSkills();
      return {ok: true, message: 'Restored previous version.'};
    });
    await send('v'); await send('r'); await send('y');
    await waitFor(screen, text => /Restored previous version/.test(text), {label: 'restored revision'});
    await send('\x1b');
    assert.match(screen(), /Run all tests\./);
    assert.equal(restore.mock.callCount(), 2);
    await send('p');
    await waitFor(screen, text => /Scope: user/.test(text) && /p Demote/.test(text), {label: 'promoted to user'});
    assert.doesNotMatch(screen(), /v Revision/);
    await send('v'); assert.equal(revision.mock.callCount(), 2);
    await send('\x1b');

    // Click back to Memory tab, delete prefers-tabs with d -> confirm y.
    await click('Memory (2 · 1 new)');
    await waitFor(() => screen(), text => /project\/prefers-tabs/.test(text), {label: 'back on memory tab'});
    await send('x');
    await waitFor(() => screen(), text => /Delete project\/prefers-tabs\? This removes the file\./.test(text), {label: 'inline confirm'});
    await send('n');
    assert.ok(existsSync(join(f.cwd, '.logox', 'memory', 'prefers-tabs.md')), 'n cancels');
    await send('x'); await send('y');
    await waitFor(() => !existsSync(join(f.cwd, '.logox', 'memory', 'prefers-tabs.md')), done => done, {label: 'deleted file'});
    await waitFor(() => screen(), text => !/project\/prefers-tabs/.test(text) && /user\/role/.test(text), {label: 'removed from screen'});

    // Click Controls tab and toggle Recap when the cache expires.
    await click('Controls');
    await waitFor(() => screen(), text => /Recap when the cache expires/.test(text), {label: 'controls tab'});
    await click('Recap when the cache expires');
    await waitFor(() => screen(), text => /Recap when the cache expires\s+Off/.test(text), {label: 'toggled off'});
    await send('\x1b');
    await waitFor(() => screen(), text => !/Recap when the cache expires/.test(text), {label: 'closed'});
  } finally {
    await act(async () => {instance?.unmount();});
    await instance?.waitUntilExit(); input.destroy(); output.destroy(); await f.close();
  }
});
