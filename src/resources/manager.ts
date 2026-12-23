import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {lstat, open, readdir, realpath} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {commandCatalog} from '../commands.js';
import {parseDocument} from 'yaml';
import type {SkillCurator} from './skill-curator.js';
import {ARCHIVE_DIR, collectSkillFiles, describeSkill, metadata, forbiddenPath} from './skill-archive.js';
import {readSkillPackage, type SkillPackage} from './skill-package.js';
import {isPackageCopy, skillRevision} from './skill-provenance.js';
import {actorIdSchema} from '../actors/definitions.js';

export type ResourceKind = 'guidelines' | 'skills' | 'commands';
export interface ResourceIssue {readonly kind: ResourceKind; readonly path: string; readonly reason: string}
export interface TextResource {readonly path: string; readonly text: string; readonly revision?: string}
export interface SkillResource {
  readonly name: string;
  readonly description: string;
  readonly learnedBy?: string;
  readonly learnedAt?: string;
  readonly path: string;
  readonly source?: 'built-in' | 'user' | 'project';
  /** Skill root, not the directory of the entry. Used to check links on subsequent loads. */
  readonly root?: string;
  readonly entryRevision?: string;
  /** Full package identity at discovery, not proof of what a later read returned. */
  readonly revision?: string;
  readonly actors?: readonly string[];
  readonly public?: true;
  /** The frontmatter names `actors:`, so the file, not its folder, decides who sees the skill (`/skills` offers no share or unshare then). */
  readonly declaredActors?: true;
  readonly level?: 'core' | 'domain';
  readonly category?: string;
  /** `pinned: true` in the frontmatter: the curator never archives it. */
  readonly pinned?: true;
}
export interface DomainCategorySignpost {
  readonly actor: string;
  readonly category: string;
  readonly description: string;
}
export interface CommandResource {
  readonly name: string; readonly description: string; readonly path: string;
  readonly source: 'built-in' | 'user' | 'project'; readonly revision: string;
  readonly arguments?: string; readonly skill?: string; readonly template: string;
}
export interface ResourceSnapshot {
  readonly guidelines: readonly TextResource[];
  readonly skills: readonly SkillResource[];
  readonly categories: readonly DomainCategorySignpost[];
  readonly commands: readonly CommandResource[];
  readonly issues: readonly ResourceIssue[];
  /** Each skill's position by usage (0 is the most used) as of this load: frozen until the next reload so the prompt never changes mid-session. */
  readonly ranks: Readonly<Record<string, number>>;
  /** The skills the curator archived (user and project roots), found in `.archive/` folders as of this load; never listed in the prompt, searchable with `Skill`. */
  readonly archivedSkills: readonly SkillResource[];
}
export interface ResourcePromptSections {readonly guidelines: readonly TextResource[]; readonly skills: string}
export interface ResourceOptions {home?: string; boundary?: string}
export interface SkillVisibility {readonly actorId: string; readonly skills?: readonly string[]}
const maxBytes = 64 * 1024;
const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const forbidden = forbiddenPath;
/** The folder the shipped skills are read from: the built copy beside this module, else the source tree. */
export function builtinSkillsRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const dist = resolve(here, 'builtin-skills');
  if (existsSync(dist)) return dist;
  const bundled = resolve(here, '..', 'src', 'resources', 'builtin-skills');
  if (existsSync(bundled)) return bundled;
  return resolve(here, '..', '..', 'src', 'resources', 'builtin-skills');
}
async function ancestors(cwd: string, boundary?: string) {
  const canonicalCwd = await realpath(cwd).catch(() => resolve(cwd));
  const canonicalBoundary = boundary ? await realpath(boundary).catch(() => resolve(boundary)) : undefined;
  const directories: string[] = [];
  let current = canonicalCwd;
  for (;;) {
    directories.unshift(current);
    if (canonicalBoundary && key(current) === key(canonicalBoundary)) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return directories;
}
const SKILL_DISCOVERY_LINE = 'Find a domain skill with the Skill tool (action "search" by topic, then "load" by name); Read on a skill path works too.';
const LISTED_PER_CATEGORY = 5;
const ARCHIVED_SKILLS_LINE = '{count} archived skills — searchable with Skill search';
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
};
/** Position of every skill by usage count, then last use, then name; with no usage data, by name. */
async function usageRanks(skills: readonly SkillResource[], usage: Resources['usage']): Promise<Record<string, number>> {
  let used: Readonly<Record<string, {readonly count: number; readonly lastUsedAt: number}>> = {};
  try {used = await usage?.(skills) ?? {};} catch {}
  const order = [...skills].sort((a, b) => (used[b.name]?.count ?? 0) - (used[a.name]?.count ?? 0) ||
    (used[b.name]?.lastUsedAt ?? 0) - (used[a.name]?.lastUsedAt ?? 0) || a.name.localeCompare(b.name));
  return Object.fromEntries(order.map((skill, index) => [skill.name, index]));
}
/** The most used skills of one category as indented lines; more than five show the top four and a count of the rest. */
function categoryListing(skills: readonly SkillResource[], ranks: Readonly<Record<string, number>>): string[] {
  const ordered = [...skills].sort((a, b) => (ranks[a.name] ?? Infinity) - (ranks[b.name] ?? Infinity) || a.name.localeCompare(b.name));
  const shown = ordered.length > LISTED_PER_CATEGORY ? ordered.slice(0, LISTED_PER_CATEGORY - 1) : ordered;
  return [...shown.map(item => `  - ${item.name}: ${oneLine(item.description, 100)}`),
    ...(ordered.length > shown.length ? [`  - +${ordered.length - shown.length} more`] : [])];
}
export class Resources {
  onSkillScanned?: (skill: SkillResource, pkg: SkillPackage) => Promise<void>;
  private readonly assignments = new Map<string, Set<string>>();
  private readonly categoriesMap = new Map<string, Map<string, string>>();
  private value: ResourceSnapshot = Object.freeze({guidelines: [], skills: [], categories: [], commands: [], issues: [], ranks: {}, archivedSkills: []});
  /** Usage of the given skills by name, read during `reload()` to order each category's listing; a failure leaves the name order. */
  usage: ((skills: readonly SkillResource[]) => Promise<Readonly<Record<string, {readonly count: number; readonly lastUsedAt: number}>>>) | undefined;
  /** The curator that archives idle skills and restores them; wired by the project host (src/project-host.ts). */
  curator: SkillCurator | undefined;
  constructor(readonly cwd: string, readonly options: ResourceOptions = {}) {}
  snapshot(): ResourceSnapshot {return this.value;}
  /** Explicit assignment changes only this Resources instance; borrowing is supplied by one-off task input and never written to the assignment table. */
  assignSkill(name: string, actorId: string, assigned = true): void {
    actorIdSchema.parse(actorId);
    if (!this.value.skills.some(skill => skill.name === name)) throw new Error('Skill not found');
    const actors = this.assignments.get(name) ?? new Set<string>();
    if (assigned) actors.add(actorId); else actors.delete(actorId);
    if (actors.size) this.assignments.set(name, actors); else this.assignments.delete(name);
  }
  /** Skills the curator restored since the last load: usable and counted at once, but left out of the prompt until the next reload so the prompt prefix never changes mid-session. */
  private restored: readonly SkillResource[] = [];
  private byPath = new Map<string, SkillResource>();
  /** Direct Read may target a shadowed file. Attribute it by path, never by the winning name. */
  skillAt(path: string): SkillResource | undefined {
    return this.byPath.get(key(resolve(path)));
  }
  private visibleOf(skills: readonly SkillResource[], input: SkillVisibility): readonly SkillResource[] {
    actorIdSchema.parse(input.actorId);
    return Object.freeze(skills.filter(skill => {
      const explicit = input.skills?.includes(skill.name) || this.assignments.get(skill.name)?.has(input.actorId);
      return explicit || skill.public || skill.actors?.includes(input.actorId)
        || (isDirector(input.actorId) && skill.actors === undefined);
    }));
  }
  /** Every live skill: this load's plus those the curator restored since (`adopt`), which are live before the next reload. */
  liveSkills(): readonly SkillResource[] {
    return [...this.value.skills, ...this.restored.filter(item => !this.value.skills.some(skill => skill.name === item.name))];
  }
  skillsFor(input: SkillVisibility): readonly SkillResource[] {
    return this.visibleOf(this.liveSkills(), input);
  }
  /** The archived skills one actor would see if they were live. */
  archivedFor(input: SkillVisibility): readonly SkillResource[] {
    return this.visibleOf(this.archived(), input);
  }
  /** Every archived skill of this load that is still in the archive. */
  archived(): readonly SkillResource[] {
    return this.value.archivedSkills.filter(item => !this.restored.some(done => done.name === item.name));
  }
  /** Makes a skill the curator just moved back usable now; the prompt follows at the next reload. */
  adopt(skill: SkillResource): void {
    this.byPath.set(key(resolve(skill.path)), skill);
    this.restored = Object.freeze([...this.restored.filter(item => item.name !== skill.name), skill]);
  }
  categoriesFor(actorId: string, domainSkills?: readonly SkillResource[]): readonly DomainCategorySignpost[] {
    const result: DomainCategorySignpost[] = [];
    const seen = new Set<string>();

    const registered = this.categoriesMap.get(actorId);
    if (registered) {
      for (const [category, description] of registered) {
        if (!seen.has(category)) {
          seen.add(category);
          result.push(Object.freeze({actor: actorId, category, description}));
        }
      }
    }

    const publicRegistered = this.categoriesMap.get('public');
    if (publicRegistered) {
      for (const [category, description] of publicRegistered) {
        if (!seen.has(category)) {
          seen.add(category);
          result.push(Object.freeze({actor: 'public', category, description}));
        }
      }
    }

    if (domainSkills) {
      for (const skill of domainSkills) {
        if (skill.category && !seen.has(skill.category)) {
          seen.add(skill.category);
          let desc = registered?.get(skill.category) ?? publicRegistered?.get(skill.category);
          if (!desc) {
            for (const catMap of this.categoriesMap.values()) {
              if (catMap.has(skill.category)) {
                desc = catMap.get(skill.category);
                break;
              }
            }
          }
          desc = desc ?? `${skill.category} specialized workflows and domain SOPs`;
          result.push(Object.freeze({actor: actorId, category: skill.category, description: desc}));
        }
      }
    }

    return Object.freeze(result.sort((a, b) => a.category.localeCompare(b.category)));
  }
  promptSections(visibility: SkillVisibility = {actorId: DIRECTOR_ID}): ResourcePromptSections {
    const skills = this.visibleOf(this.value.skills, visibility);
    const coreSkills = skills.filter(item => item.level !== 'domain');
    const actorCategories = this.categoriesFor(visibility.actorId, skills.filter(item => item.level === 'domain'));
    const sections: string[] = [];
    if (coreSkills.length) sections.push([
      '### Core Principles',
      'Read the full instructions at the listed path when applicable.',
      ...coreSkills.map(item => `- ${item.name}: ${item.description} (path: ${item.path})`),
    ].join('\n'));
    if (actorCategories.length) sections.push([
      '### Domain Repositories',
      ...actorCategories.flatMap(cat => [`- ${cat.category}/: ${cat.description}`,
        ...categoryListing(skills.filter(item => item.level === 'domain' && item.category === cat.category), this.value.ranks)]),
      SKILL_DISCOVERY_LINE,
    ].join('\n'));
    const archivedCount = this.value.archivedSkills.length;
    if (archivedCount) sections.push(ARCHIVED_SKILLS_LINE.replace('{count}', String(archivedCount)));
    return {guidelines: this.value.guidelines, skills: sections.join('\n\n')};
  }
  prompt(visibility: SkillVisibility = {actorId: DIRECTOR_ID}): {context: string} {
    const sections = this.promptSections(visibility);
    return {context: [...sections.guidelines.map(item => 'Project Collaboration Guidelines: ' + item.path + '\n' + item.text),
      sections.skills].filter(Boolean).join('\n\n')};
  }
  /** Completion and help expose names, never command bodies or inaccessible skill bindings. */
  commandsFor(input: SkillVisibility) {
    const visible = new Set(this.skillsFor(input).map(skill => skill.name));
    return this.value.commands.filter(command => !command.skill || visible.has(command.skill))
      .map(({name, description, arguments: hint}) => ({name, description, usage: '/' + name + (hint ? ' ' + hint : '')}));
  }
  /** Bind only explicit slash submissions. Never re-interpret arbitrary history, a mention or a peer message. */
  command(text: string, input: SkillVisibility) {
    const match = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(text);
    const command = match && this.value.commands.find(item => item.name === match[1]!.toLowerCase());
    if (!command) return;
    const args = match[2] ?? '';
    const skill = command.skill ? this.skillsFor(input).find(item => item.name === command.skill) : undefined;
    const key = [command.source, command.revision, skill?.source, skill?.revision].join(':');
    return {command, args, skill, key, template: this.expand(command.name, args)};
  }
  expand(name: string, args: string): string | undefined {
    const command = this.value.commands.find(item => item.name === name.toLowerCase());
    if (!command || command.skill) return undefined;
    if (Buffer.byteLength(args) > 16 * 1024 || args.includes('\0')) throw new Error('Command arguments exceed 16 KiB or contain invalid characters');
    // Single-pass replacement; placeholders and characters such as $& inside arguments are not expanded again.
    const expanded = command.template.replace(/\{\{\s*args\s*\}\}|\$ARGUMENTS\b|\$args\b/gi, () => args.trim()).trim();
    if (!expanded || Buffer.byteLength(expanded) > maxBytes) throw new Error('Command expansion is empty or exceeds 64 KiB');
    return expanded;
  }
  async reload(): Promise<ResourceSnapshot> {
    const issues: ResourceIssue[] = [], seen = new Set<string>();
    const issue = (kind: ResourceKind, path: string, reason: string) => {issues.push(Object.freeze({kind, path, reason}));};
    const read = async (path: string, kind: ResourceKind): Promise<TextResource | undefined> => {
      try {
        if (forbidden(path)) throw new Error('legacy material is not loaded');
        const canonical = await realpath(path);
        if (forbidden(canonical)) throw new Error('legacy material is not loaded');
        if (seen.has(key(canonical))) return undefined;
        const handle = await open(canonical, 'r');
        let bytes: Buffer;
        try {
          if (!(await handle.stat()).isFile()) throw new Error('Not a regular file');
          const buffer = Buffer.alloc(maxBytes + 1);
          let count = 0;
          while (count < buffer.length) {
            const next = await handle.read(buffer, count, buffer.length - count, null);
            if (!next.bytesRead) break; count += next.bytesRead;
          }
          if (count > maxBytes) throw new Error('Exceeds 64 KiB; skipped entirely');
          bytes = buffer.subarray(0, count);
        } finally {await handle.close();}
        const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes).trim();
        if (!text) return undefined;
        seen.add(key(canonical));
        return Object.freeze({path: canonical, text, ...(kind !== 'guidelines' ? {revision: skillRevision(bytes)} : {})});
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issue(kind, path, error instanceof Error ? error.message : 'Read failed');
        return undefined;
      }
    };
    // Actor personas are maintained by actor profiles; user directories supply only manual guidelines, skills, and templates.
    const home = this.options.home ?? homedir();
    const userDirs = [join(home, '.logox')];
    const guidelines: TextResource[] = [];
    let total = 0;
    for (const directory of [join(home, '.logox'), ...await ancestors(this.cwd, this.options.boundary)]) {
      const isUser = directory === join(home, '.logox');
      for (const name of isUser ? ['AGENTS.md', 'CLAUDE.md'] : ['LOGOX.md', 'AGENTS.md', 'CLAUDE.md']) {
        let selected = false;
        const candidatePaths = isUser
          ? [join(home, '.logox', name)]
          : [join(directory, name), join(directory, '.logox', name)];
        for (const path of candidatePaths) {
          try {await lstat(path); selected = true;} catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {issue('guidelines', path, 'Cannot inspect guideline file'); selected = true;}
          }
          if (!selected) continue;
          const resource = await read(path, 'guidelines');
          if (resource) {
            const size = Buffer.byteLength(resource.text);
            if (total + size <= 128 * 1024) {guidelines.push(resource); total += size;}
            else issue('guidelines', path, 'Project guidelines exceed 128 KiB in total; skipped entirely');
          }
          break;
        }
        if (selected) break;
      }
    }
    const skills = new Map<string, SkillResource>(), commands = new Map<string, CommandResource>();
    const builtins = new Set<string>(commandCatalog.map(item => item.name));

    const builtinSkillsDir = builtinSkillsRoot();

    // Scan order: Builtin -> User global -> Project private (so project overrides user, user overrides builtin)
    const allowBuiltin = !this.options.boundary || builtinSkillsDir.toLowerCase().startsWith(this.options.boundary.toLowerCase());
    const userSkillsDir = join(home, '.logox', 'skills');
    const packaged = new Map<string, string>();
    const byPath = new Map<string, SkillResource>();
    const skillRoots = [...new Set([
      ...(allowBuiltin ? [builtinSkillsDir] : []),
      ...userDirs.map(d => join(d, 'skills')),
      join(this.cwd, '.logox', 'skills'),
    ])];
    const builtinCommandsDir = join(dirname(builtinSkillsDir), 'builtin-commands');
    const userCommandsDir = join(home, '.logox', 'commands');
    const commandRoots = [...new Set([...(allowBuiltin ? [builtinCommandsDir] : []), userCommandsDir, join(this.cwd, '.logox', 'commands')])];

    this.categoriesMap.clear();

    const winners = new Map<string, SkillPackage>();
    const budget = {remaining: 64 * 1024 * 1024};
    const report = (path: string, reason: string) => issue('skills', path, reason);
    const scan = async (root: string, path: string) => {
      try {
        if (forbidden(path)) throw new Error('legacy material is not loaded');
        const canonical = await realpath(path);
        if (forbidden(canonical)) throw new Error('legacy material is not loaded');
        if (seen.has(key(canonical))) return;
        const pkg = await readSkillPackage(path, root, budget);
        const text = new TextDecoder('utf-8', {fatal: true}).decode(pkg.entry).trim();
        if (!text) throw new Error('Empty skill entry');
        seen.add(key(canonical));
        return {path: canonical, text, pkg, revision: pkg.revision, entryRevision: pkg.entryRevision};
      } catch (error) {report(path, error instanceof Error ? error.message : 'Read failed'); return;}
    };

    // 1. Scan hierarchical skill tree (Path as Prompt / Semantic Signposts)
    for (const directory of skillRoots) {
      const source = directory === builtinSkillsDir ? 'built-in' : directory === userSkillsDir ? 'user' : 'project';
      for (const filePath of await collectSkillFiles(directory, report)) {
        const resource = await scan(directory, filePath);
        if (!resource) continue;
        const rel = relative(directory, filePath).replaceAll('\\', '/');
        if (source === 'built-in') packaged.set(rel, resource.revision!);
        if (source === 'user' && isPackageCopy(rel, resource.revision!, packaged)) continue;
        if (basename(filePath).toLowerCase() === 'agent.md') {
          try {
            const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(resource.text);
            if (header) {
              const document = parseDocument(header[1]!, {uniqueKeys: true});
              const fields: unknown = document.toJS({maxAliasCount: 0});
              if (fields && typeof fields === 'object' && Object.hasOwn(fields, 'categories')) {
                const rawCats = (fields as Record<string, unknown>).categories;
                if (rawCats && typeof rawCats === 'object') {
                  const actorSegment = rel.split('/')[0]?.toLowerCase();
                  if (actorSegment && ['kalon', 'techne', 'aletheia', 'logox', 'public'].includes(actorSegment)) {
                    let catMap = this.categoriesMap.get(actorSegment);
                    if (!catMap) {
                      catMap = new Map<string, string>();
                      this.categoriesMap.set(actorSegment, catMap);
                    }
                    for (const [catName, catDesc] of Object.entries(rawCats as Record<string, unknown>)) {
                      if (typeof catDesc === 'string') {
                        catMap.set(catName.toLowerCase(), catDesc.trim());
                      }
                    }
                  }
                }
              }
            }
          } catch {}
          continue;
        }
        try {
          const item = describeSkill(directory, filePath, resource);
          const skill = Object.freeze({...item, source, root: directory, revision: resource.revision, entryRevision: resource.entryRevision});
          if (this.onSkillScanned) winners.set(item.name, resource.pkg);
          skills.set(item.name, skill);
          byPath.set(key(skill.path), skill);
        } catch (error) {
          issue('skills', filePath, error instanceof Error ? error.message : 'Invalid skill actor declaration');
        }
      }
    }

    // Archived skills (the curator's `.archive/` folders): only listed for search and recovery, never loaded as skills.
    const archivedSkills = new Map<string, SkillResource>();
    for (const root of new Set([userSkillsDir, join(this.cwd, '.logox', 'skills')])) {
      const archive = join(root, ARCHIVE_DIR);
      for (const filePath of await collectSkillFiles(archive, report)) {
        if (basename(filePath).toLowerCase() === 'agent.md') continue;
        const resource = await scan(archive, filePath);
        if (!resource) continue;
        try {
          const source = root === userSkillsDir ? 'user' : 'project';
          const rel = relative(archive, filePath).replaceAll('\\', '/');
          if (source === 'user' && isPackageCopy(rel, resource.revision!, packaged)) continue;
          const item = describeSkill(archive, filePath, resource);
          // Keep an archived customization recoverable instead of masking it with the package.
          if (skills.get(item.name)?.source === 'built-in') skills.delete(item.name);
          archivedSkills.set(item.name, Object.freeze({...item, source, root, revision: resource.revision, entryRevision: resource.entryRevision}));
        } catch (error) {
          issue('skills', filePath, error instanceof Error ? error.message : 'Invalid archived skill');
        }
      }
    }

    // 2. Scan custom commands
    for (const directory of commandRoots) {
      let entries;
      try {
        entries = await readdir(directory, {withFileTypes: true});
      } catch (error) {
        continue;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 256)) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const path = join(directory, entry.name);
        const resource = await read(path, 'commands');
        if (!resource) continue;
        const meta = metadata(resource.text);
        const name = (meta.fields.name || entry.name.slice(0, -3)).toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
          issue('commands', path, 'Invalid name');
          continue;
        }
        if (builtins.has(name)) {
          issue('commands', path, 'Duplicates a built-in command; not loaded');
          continue;
        }
        if (meta.fields.disabled === 'true') {commands.delete(name); continue;}
        const skill = meta.fields.skill?.toLowerCase();
        if (skill !== undefined && (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(skill) || meta.body)) {
          issue('commands', path, 'Use either a skill name or a template body, not both');
          continue;
        }
        const source = directory === builtinCommandsDir ? 'built-in' : directory === userCommandsDir ? 'user' : 'project';
        commands.set(name, Object.freeze({name, description: meta.description || name, path: resource.path,
          source, revision: resource.revision!, template: meta.body, ...(skill ? {skill} : {}),
          ...(meta.fields.arguments ? {arguments: meta.fields.arguments} : {})}));
      }
    }
    const categoriesList: DomainCategorySignpost[] = [];
    for (const [actor, catMap] of this.categoriesMap) {
      for (const [category, description] of catMap) {
        categoriesList.push(Object.freeze({actor, category, description}));
      }
    }
    const loaded = Object.freeze([...skills.values()]);
    if (this.onSkillScanned) for (const skill of loaded) {
      const pkg = winners.get(skill.name);
      if (!pkg) continue;
      try {await this.onSkillScanned(skill, pkg);}
      catch (error) {report(skill.path, error instanceof Error ? error.message : 'Skill observation failed');}
    }
    this.value = Object.freeze({guidelines: Object.freeze(guidelines),
      skills: loaded, categories: Object.freeze(categoriesList), commands: Object.freeze([...commands.values()]), issues: Object.freeze(issues),
      ranks: Object.freeze(await usageRanks(loaded, this.usage)), archivedSkills: Object.freeze([...archivedSkills.values()])});
    this.byPath = byPath;
    this.restored = Object.freeze([]);
    return this.value;
  }
}
