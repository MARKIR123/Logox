import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Resources, ensureUserSkillsSeeded} from '../src/resources/manager.js';

test('Hierarchical Skills: loads built-in skills and assigns actor visibility by directory path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-skills-'));
  try {
    const resources = new Resources(root, {home: root});
    const snapshot = await resources.reload();

    const skillNames = snapshot.skills.map(s => s.name);
    // Logox workflow SOPs
    assert.ok(skillNames.includes('feature-assembly'));
    assert.ok(skillNames.includes('bugfix-rootcause'));
    assert.ok(skillNames.includes('task-decomposition-and-dispatch'));
    assert.ok(skillNames.includes('codebase-refactor'));
    assert.ok(skillNames.includes('deep-research'));

    // Kalon craft, styles, motion, icons & literature SOPs
    for (const name of ['design-brief-and-direction', 'visual-hierarchy-audit', 'palette-construction', 'typography-system',
      'swiss-minimal', 'flat', 'material-3', 'glassmorphism', 'neo-brutalism', 'motion-principles', 'micro-interactions',
      'icon-system', 'icon-libraries', 'text-polishing']) assert.ok(skillNames.includes(name), name);
    for (const retired of ['morandi-palette', 'semantic-palette', 'material-design', 'flat-design', 'paper-writing']) assert.ok(!skillNames.includes(retired), retired);

    // Techne engineering SOPs
    assert.ok(skillNames.includes('tdd-workflow'));
    assert.ok(skillNames.includes('root-cause-debugging'));
    assert.ok(skillNames.includes('safe-refactoring'));
    for (const name of ['change-impact-analysis', 'resource-lifecycle', 'dependency-and-build-triage', 'performance-investigation']) assert.ok(skillNames.includes(name), name);
    assert.ok(skillNames.includes('single-writer'));
    assert.ok(skillNames.includes('state-machine'));

    // Aletheia audit & academic SOPs
    assert.ok(skillNames.includes('literature-review'));
    for (const name of ['codebase-recon', 'security-review', 'integration-and-handoff-review']) assert.ok(skillNames.includes(name), name);
    for (const name of ['bento-grid', 'editorial', 'dark-dashboard', 'muted-japanese', 'retro-pixel', 'terminal-aesthetic', 'design-tokens',
      'responsive-layout-and-states', 'tui-layout-craft', 'transitions-and-choreography', 'loading-and-skeletons', 'motion-libraries']) assert.ok(skillNames.includes(name), name);
    for (const retired of ['defensive-coding', 'repo-audit']) assert.ok(!skillNames.includes(retired), retired);
    for (const name of ['verification-and-evidence', 'code-review-checklist', 'test-adequacy-review', 'reproduction-harness']) assert.ok(skillNames.includes(name), name);
    assert.ok(skillNames.includes('visual-qa'));

    // Public SOPs
    assert.ok(skillNames.includes('browser-screenshot'));
    assert.ok(skillNames.includes('skill-internalization'));

    // Check level classification
    const designPrinciples = snapshot.skills.find(s => s.name === 'design-principles');
    assert.equal(designPrinciples?.level, 'core');
    const flat = snapshot.skills.find(s => s.name === 'flat');
    assert.equal(flat?.level, 'domain');
    assert.equal(flat?.category, 'styles');

    // Check categories parsed from agent.md
    for (const category of ['craft', 'styles', 'motion', 'icons']) assert.ok(snapshot.categories.some(c => c.actor === 'kalon' && c.category === category), category);
    assert.ok(snapshot.categories.some(c => c.actor === 'techne' && c.category === 'engineering'));
    assert.ok(snapshot.categories.some(c => c.actor === 'aletheia' && c.category === 'inspection'));

    // Check visibility filtering
    const kalonSkills = resources.skillsFor({actorId: 'kalon'}).map(s => s.name);
    assert.ok(kalonSkills.includes('palette-construction'));
    assert.ok(kalonSkills.includes('browser-screenshot')); // public is visible to all
    assert.ok(!kalonSkills.includes('tdd-workflow')); // Techne-only skill is not listed; Kalon can still Read its file

    // Progressive Prompt Formatting: Kalon sees Core Principles and Domain Repositories, which list skill names but no domain file paths
    const kalonPrompt = resources.prompt({actorId: 'kalon'}).context;
    assert.ok(kalonPrompt.includes('### Core Principles'));
    assert.ok(kalonPrompt.includes('design-principles'));
    assert.ok(kalonPrompt.includes('browser-screenshot'));
    assert.ok(kalonPrompt.includes('skill-internalization'));
    assert.ok(kalonPrompt.includes('### Domain Repositories'));
    assert.ok(kalonPrompt.includes('styles/: Design style specifications'));
    assert.ok(kalonPrompt.includes('icons/: Icon systems'));
    assert.ok(kalonPrompt.includes('literature/: Narrative storytelling'));
    assert.ok(kalonPrompt.includes('Skill tool'));
    assert.ok(!kalonPrompt.includes('Glob and Read'));
    // Crucial: Domain SOP file paths MUST NOT be flattened into the system prompt (categories list skill names only)!
    assert.ok(!kalonPrompt.includes('glassmorphism.md'));
    assert.ok(!kalonPrompt.includes('palette-construction.md'));
    assert.ok(!kalonPrompt.includes('icon-libraries.md'));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('Hierarchical Skills: project-level skill overrides built-in skill with same name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-override-'));
  try {
    const customKalonDir = join(root, '.logox', 'skills', 'kalon', 'craft');
    await mkdir(customKalonDir, {recursive: true});
    await writeFile(
      join(customKalonDir, 'palette-construction.md'),
      '---\nname: palette-construction\ndescription: Custom project palette\n---\n# Project Palette Guidelines',
      'utf8',
    );

    const resources = new Resources(root, {home: root, boundary: root});
    const snapshot = await resources.reload();

    const palette = snapshot.skills.find(s => s.name === 'palette-construction')!;
    assert.ok(palette);
    assert.equal(palette.description, 'Custom project palette');
    assert.ok(palette.path.includes(join('.logox', 'skills', 'kalon', 'craft')));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('Only unchanged shipped browser skills are refreshed during seeding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-skill-migration-'));
  try {
    const builtin = join(root, 'builtin'), user = join(root, 'home', 'skills');
    await mkdir(join(builtin, 'public'), {recursive: true});
    await mkdir(join(user, 'public'), {recursive: true});
    const original = await readFile(new URL('../../tests/fixtures/browser-screenshot-v1.md', import.meta.url), 'utf8');
    const replacement = '---\nname: browser-screenshot\ndescription: Playwright browser verification\n---\nUse the local Playwright MCP session.\n';
    const target = join(user, 'public', 'browser-screenshot.md');
    await writeFile(join(builtin, 'public', 'browser-screenshot.md'), replacement);
    await writeFile(target, original.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
    await ensureUserSkillsSeeded(user, builtin);
    assert.equal((await readFile(target, 'utf8')).replace(/\r\n/g, '\n'), replacement.replace(/\r\n/g, '\n'));
    await writeFile(target, original + '\nUser-specific workflow.\n');
    await ensureUserSkillsSeeded(user, builtin);
    assert.equal(await readFile(target, 'utf8'), original + '\nUser-specific workflow.\n');
  } finally {await rm(root, {recursive: true, force: true});}
});

test('A retired shipped skill is removed from the user root only while unmodified', async () => {
  const {retiredBuiltinSkills} = await import('../src/resources/skill-defaults.js');
  const {createHash} = await import('node:crypto');
  const root = await mkdtemp(join(tmpdir(), 'logox-skill-retire-'));
  try {
    const builtin = join(root, 'builtin'), user = join(root, 'home', 'skills');
    await mkdir(builtin, {recursive: true});
    await mkdir(join(user, 'kalon', 'color'), {recursive: true});
    const rel = 'kalon/color/morandi-palette.md', shipped = 'shipped morandi\n', target = join(user, 'kalon', 'color', 'morandi-palette.md');
    const hash = createHash('sha256').update(shipped).digest('hex');
    (retiredBuiltinSkills as Record<string, string[]>)[rel] = [...(retiredBuiltinSkills[rel] ?? []), hash];
    await writeFile(target, shipped.replace(/\n/g, '\r\n'));
    await ensureUserSkillsSeeded(user, builtin);
    assert.equal(existsSync(target), false, 'an unmodified seeded copy is removed');
    await writeFile(target, shipped + 'My own notes.\n');
    await ensureUserSkillsSeeded(user, builtin);
    assert.equal(existsSync(target), true, 'an edited copy is the user\'s and stays');
  } finally {await rm(root, {recursive: true, force: true});}
});

test('Hierarchical Skills: non-destructively seeds builtin skills to ~/.logox/skills on first run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-seed-'));
  try {
    const userSkillsDir = join(root, '.logox', 'skills');
    assert.equal(existsSync(userSkillsDir), false);

    const resources = new Resources(root, {home: root});
    await resources.reload();

    // Verify seeded into user directory
    assert.ok(existsSync(join(userSkillsDir, 'kalon', 'agent.md')));
    assert.ok(existsSync(join(userSkillsDir, 'kalon', 'design-principles.md')));
    assert.ok(existsSync(join(userSkillsDir, 'public', 'skill-internalization.md')));

    // Modify a seeded file in user directory to test non-destructive behavior
    const testFile = join(userSkillsDir, 'kalon', 'design-principles.md');
    await writeFile(testFile, '---\nname: design-principles\ndescription: User customized principles\n---\n# Custom', 'utf8');

    // Reload again
    await resources.reload();

    // Verify it was NOT overwritten
    const content = await readFile(testFile, 'utf8');
    assert.ok(content.includes('User customized principles'));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

async function categoryFixture(count: number) {
  const root = await mkdtemp(join(tmpdir(), 'logox-category-listing-'));
  const dir = join(root, '.logox', 'skills', 'techne', 'eng');
  await mkdir(dir, {recursive: true});
  await writeFile(join(root, '.logox', 'skills', 'techne', 'agent.md'), '---\ncategories:\n  eng: Engineering methods\n---\n');
  for (let i = 0; i < count; i++) {
    const name = 'skill-' + String.fromCharCode(97 + i);
    await writeFile(join(dir, name + '.md'), '---\nname: ' + name + '\ndescription: ' + (name + ' does ').padEnd(200, 'x') + '\n---\nBody\n');
  }
  return root;
}
const section = (resources: Resources) => resources.promptSections({actorId: 'techne'}).skills.split('\n').filter(line => /^ {2}- |^- eng\//.test(line));

test('category listing: skills in a category are ordered by name without usage data', async () => {
  const root = await categoryFixture(3);
  try {
    const resources = new Resources(root, {home: root, boundary: root});
    await resources.reload();
    const lines = section(resources);
    assert.equal(lines[0], '- eng/: Engineering methods');
    assert.deepEqual(lines.slice(1).map(line => line.split(':')[0]), ['  - skill-a', '  - skill-b', '  - skill-c']);
    assert.ok(lines[1]!.length <= '  - skill-a: '.length + 100, 'description cut to about 100 characters');
  } finally {await rm(root, {recursive: true, force: true});}
});

test('category listing: more than five skills show the top four by usage, then last use, and a count of the rest', async () => {
  const root = await categoryFixture(7);
  try {
    let used: Record<string, {count: number; lastUsedAt: number}> = {'skill-g': {count: 5, lastUsedAt: 1}, 'skill-e': {count: 2, lastUsedAt: 9}, 'skill-d': {count: 2, lastUsedAt: 3}, 'skill-f': {count: 1, lastUsedAt: 1}};
    const resources = new Resources(root, {home: root, boundary: root});
    resources.usage = async () => used;
    await resources.reload();
    assert.deepEqual(section(resources).slice(1).map(line => line.split(':')[0]), ['  - skill-g', '  - skill-e', '  - skill-d', '  - skill-f', '  - +3 more']);
    // Frozen: new uses do not change the prompt until the next reload.
    const before = resources.promptSections({actorId: 'techne'}).skills;
    used = {...used, 'skill-a': {count: 50, lastUsedAt: 99}};
    assert.equal(resources.promptSections({actorId: 'techne'}).skills, before);
    await resources.reload();
    assert.notEqual(resources.promptSections({actorId: 'techne'}).skills, before);
    assert.equal(section(resources)[1]!.split(':')[0], '  - skill-a');
  } finally {await rm(root, {recursive: true, force: true});}
});

test('category listing: exactly five skills are all shown and a failing usage provider keeps the name order', async () => {
  const root = await categoryFixture(5);
  try {
    const resources = new Resources(root, {home: root, boundary: root});
    resources.usage = async () => {throw new Error('unreadable');};
    await resources.reload();
    const lines = section(resources);
    assert.equal(lines.length, 6);
    assert.ok(!lines.some(line => line.includes('more')));
    assert.equal(lines[1]!.split(':')[0], '  - skill-a');
  } finally {await rm(root, {recursive: true, force: true});}
});
