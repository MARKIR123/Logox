import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Resources, builtinSkillsRoot} from '../src/resources/manager.js';
import {isPackageCopy} from '../src/resources/skill-provenance.js';

test('a product revision only identifies a redundant copy at its original, still-shipped location', () => {
  const path = 'public/skill-internalization.md';
  const shipped = new Map([[path, 'current'], ['public/other.md', 'current']]);
  // Published source at 95526467, with checkout-specific line endings.
  for (const hash of ['bbeebd41005327b34304be47cda5a73d0e8f12aa4aaf484bca14f79c3f9ffad4',
    '84a7353dd2b655e234331255541c69e12ab6d9c6e3a59f4781047e0071aba38d']) {
    assert.equal(isPackageCopy(path, hash, shipped), true);
    assert.equal(isPackageCopy('public/other.md', hash, shipped), false);
    assert.equal(isPackageCopy(path, hash, new Map()), false);
  }
});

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
    assert.ok(resources.promptSections({actorId: 'specialist'}).skills.includes('- extend-logox:'));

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

test('installed references follow the build unless a user or project provides an override', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-reference-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = join(root, 'home'), cwd = join(root, 'project');
  await mkdir(cwd);
  const resources = new Resources(cwd, {home});
  const guide = async () => (await resources.reload()).skills.find(skill => skill.name === 'extend-logox');
  assert.ok((await guide())?.path.endsWith(join('builtin-skills', 'public', 'extend-logox.reference.md')));
  for (const [dir, label] of [[home, 'User'], [cwd, 'Project']] as const) {
    const folder = join(dir, '.logox', 'skills', 'public');
    await mkdir(folder, {recursive: true});
    await writeFile(join(folder, 'extend-logox.md'), '# ' + label);
    assert.equal((await guide())?.description, label);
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

test('package defaults never populate the home; a local edit stays personal and a project can override it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-defaults-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = join(root, 'home'), cwd = join(root, 'project');
  await mkdir(cwd);
  const resources = new Resources(cwd, {home});
  const lookup = async () => (await resources.reload()).skills.find(s => s.name === 'skill-internalization')!;
  const product = await lookup();
  assert.equal(product.source, 'built-in');
  assert.match(product.revision!, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(home), false);
  const user = join(home, '.logox', 'skills', 'public');
  await mkdir(user, {recursive: true});
  const file = join(user, 'skill-internalization.md');
  const copy = await readFile(join(builtinSkillsRoot(), 'public', 'skill-internalization.md'), 'utf8');
  await writeFile(file, copy);
  assert.equal((await lookup()).source, 'built-in');
  await writeFile(file, copy + 'My addition');
  const mine = await lookup();
  assert.equal(mine.source, 'user');
  assert.notEqual(mine.revision, product.revision);
  const project = join(cwd, '.logox', 'skills', 'public');
  await mkdir(project, {recursive: true});
  await writeFile(join(project, 'skill-internalization.md'), copy);
  assert.equal((await lookup()).source, 'project');
  assert.equal(resources.skillAt(product.path)?.source, 'built-in');
  assert.equal(resources.skillAt(mine.path)?.source, 'user');
  assert.equal(await readFile(file, 'utf8'), copy + 'My addition');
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
