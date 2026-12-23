/**
 * Skill operations of a harvest: the model may create a learned skill (always in the project library), patch one it learned earlier, or promote
 * an eligible project skill to the user library. The answer is data, not authority: every operation is validated here, frontmatter is written by
 * the runtime and never taken from the body, secrets are dropped, and a refusal is reported on the card instead of being retried. Files are written
 * atomically; nothing touches the running session's prompt (changes show up after the next `/reload` or app start). Layout:
 * `<root>/<actor>/<category>/<name>/SKILL.md`; project data holds private session provenance.
 */
import {existsSync} from 'node:fs';
import {lstat, mkdir, readFile, readdir, realpath, rm, rmdir, writeFile} from 'node:fs/promises';
import {basename, dirname, join, relative} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parse as parseYaml, parseDocument, stringify as stringifyYaml} from 'yaml';
import {z} from 'zod';
import {replaceFile} from '../store/replace-file.js';
import {skillRevision} from '../resources/skill-provenance.js';
import {collectSkillFiles, describeSkill} from '../resources/skill-archive.js';
import {isSkillEntry, readSkillPackage} from '../resources/skill-package.js';
import type {LearningSource} from '../store/asset-history.js';
import type {Snapshots} from '../tools/snapshots.js';
import {looksSecret} from './operations.js';

export const MAX_SKILL_OPERATIONS = 2;
export const MAX_SKILL_CREATES = 1;
export const MAX_SKILL_BODY_BYTES = 8 * 1024;
export const SKILL_ACTORS = ['logox', 'techne', 'kalon', 'aletheia', 'public'] as const;
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const packageName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
/** Folder names that say nothing about what is inside. */
const GENERIC_CATEGORIES: ReadonlySet<string> = new Set(['learned', 'misc', 'notes', 'general', 'other', 'others', 'stuff', 'tmp', 'temp', 'skills', 'new', 'various', 'common', 'untitled', 'default', 'legacy']);
const oneLine = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\r\n]/.test(value), 'One line only');
/** The runtime creates learned skills in the project. Only promotion can put one in the user library. */
const createSchema = z.object({
  op: z.literal('create'), actor: z.enum(SKILL_ACTORS),
  category: slug.refine(value => !GENERIC_CATEGORIES.has(value), 'A category must say what is inside'), name: packageName.refine(value => value !== 'legacy'),
  description: oneLine(200), body: z.string().min(1), category_description: oneLine(200).optional(),
});
const patchSchema = z.object({op: z.literal('patch'), name: slug, old: z.string().min(1).max(MAX_SKILL_BODY_BYTES), new: z.string().max(MAX_SKILL_BODY_BYTES)});
const promoteSchema = z.object({op: z.literal('promote'), name: slug});
const operationSchema = z.discriminatedUnion('op', [createSchema, patchSchema, promoteSchema]);
export type SkillOperation = z.infer<typeof operationSchema>;
export type SkillScope = 'user' | 'project';

const URL_PATTERN = /(?:https?|file):\/\/[^\s`"'()\[\]{}<>]+/gi;
const WINDOWS_ABS_PATH = /\b[A-Za-z]:[\\/][^\s`"'()\[\]{}<>,;]+/;
const UNIX_ABS_PATH = /(?<![:\w])\/(?:Users|home|var|opt|tmp|etc|mnt|srv|root|workspace|workspaces|projects|repos)\/[^\s`"'()\[\]{}<>,;]+/;
const HOME_REL_PATH = /(?:^|[\s(\[`"'])(~\/[^\s`"'()\[\]{}<>,;]+)/;
const DOT_REL_PATH = /(?:^|[\s(\[`"'])(\.\.?[\\/][A-Za-z0-9._@/-]+)/;
const REL_FILE_PATH = /(?<![:/\w.-])(\.?[A-Za-z0-9_-]+(?:[\\/][A-Za-z0-9._-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|toml|yaml|yml|md|mdx|html|htm|css|scss|less|svg|png|jpg|jpeg|webp|gif|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|sh|bash|zsh|ps1|bat|cmd|sql|graphql|proto|vue|svelte|astro|xml|ini|cfg|env|lock|txt|csv))\b/i;
const REPO_ROOT_DIR_PATH = /(?<![:/\w.-])((?:src|tests?|specs?|lib|app|apps|packages|pkg|components|pages|routes|scripts|docs|assets|public|dist|build|config|migrations|cmd|internal|\.logox|\.github)[\\/][A-Za-z0-9._-]+)/;
const BARE_FILE_TOKEN = /(?<![:/\w.-])([A-Za-z0-9][A-Za-z0-9._-]*\.(?:ts|tsx|js|jsx|mjs|cjs|html|htm|svg|css|scss|py|go|rs|java|md|json|toml|yaml|yml|sh|ps1))\b/gi;
const GENERIC_FILENAMES: ReadonlySet<string> = new Set(['package.json', 'tsconfig.json', 'readme.md', 'license', 'makefile', 'dockerfile', 'cargo.toml', 'pyproject.toml']);

/** Returns the first project-specific file or directory path named in `body`, or undefined when clean. */
export function findProjectPath(body: string, cwd?: string): string | undefined {
  const cleaned = body.replace(URL_PATTERN, ' ');
  if (cwd) {
    const normCwd = cwd.replaceAll('\\', '/').replace(/\/+$/, '');
    const normBody = cleaned.replaceAll('\\', '/');
    const found = process.platform === 'win32' ? normBody.toLowerCase().includes(normCwd.toLowerCase()) : normBody.includes(normCwd);
    if (normCwd && found) return cwd;
  }
  for (const pattern of [WINDOWS_ABS_PATH, UNIX_ABS_PATH, HOME_REL_PATH, DOT_REL_PATH, REL_FILE_PATH, REPO_ROOT_DIR_PATH]) {
    const match = pattern.exec(cleaned);
    if (match) return match[1] ?? match[0];
  }
  if (cwd) {
    for (const match of cleaned.matchAll(BARE_FILE_TOKEN)) {
      const token = match[1]!;
      if (GENERIC_FILENAMES.has(token.toLowerCase())) continue;
      if (existsSync(join(cwd, token))) return token;
    }
  }
  return undefined;
}


const FRONTMATTER = /^\s*---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
/** The body without a leading frontmatter block the model may have written. */
export const stripFrontmatter = (text: string): string => text.replace(FRONTMATTER, '').trim();
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
function fieldsOf(raw: string): {fields: Record<string, unknown>; body: string; head: string} {
  const match = FRONTMATTER.exec(raw);
  if (!match) return {fields: {}, body: raw, head: ''};
  let fields: Record<string, unknown> = {};
  try {
    const value: unknown = parseYaml(match[1]!);
    if (value && typeof value === 'object' && !Array.isArray(value)) fields = value as Record<string, unknown>;
  } catch {}
  return {fields, body: raw.slice(match[0].length), head: raw.slice(0, match[0].length)};
}

/** Valid operations (at most two total, at most one create, in the model's order) and why each other one was left out. */
export function validSkillOperations(raw: readonly unknown[]): {operations: SkillOperation[]; refused: string[]} {
  const operations: SkillOperation[] = [], refused: string[] = [];
  let creates = 0;
  for (const item of raw) {
    const label = item && typeof item === 'object' && 'name' in item ? String((item as {name: unknown}).name).slice(0, 64) : 'skill';
    const parsed = operationSchema.safeParse(item);
    if (!parsed.success) {refused.push(label + ': ' + (parsed.error.issues[0]?.message ?? 'invalid operation') + ' (' + parsed.error.issues[0]?.path.join('.') + ')'); continue;}
    const operation = parsed.data;
    if (operation.op === 'create') {
      const body = stripFrontmatter(operation.body);
      if (!body) {refused.push(operation.name + ': the body is empty'); continue;}
      if (bytes(body) > MAX_SKILL_BODY_BYTES) {refused.push(operation.name + ': the body is over 8 KiB'); continue;}
      if (looksSecret([operation.name, operation.description, body, operation.category_description ?? ''].join('\n'))) {refused.push(operation.name + ': looks like it holds a secret'); continue;}
      if (creates >= MAX_SKILL_CREATES) {refused.push(operation.name + ': at most ' + MAX_SKILL_CREATES + ' new skill may be created per harvest'); continue;}
      creates++;
      operations.push({...operation, body});
    } else if (operation.op === 'patch') {
      if (looksSecret(operation.new)) {refused.push(operation.name + ': looks like it holds a secret'); continue;}
      operations.push(operation);
    } else {
      operations.push(operation);
    }
  }
  if (operations.length > MAX_SKILL_OPERATIONS) refused.push('Only the first ' + MAX_SKILL_OPERATIONS + ' skill operations apply.');
  return {operations: operations.slice(0, MAX_SKILL_OPERATIONS), refused};
}

export interface SkillRoots {
  readonly user: string; readonly project: string; readonly builtin?: string | undefined; readonly cwd?: string | undefined;
  readonly dataDir?: string | undefined; readonly locks?: Pick<Snapshots, 'withLock'> | undefined;
}
/** Runtime-recorded reuse evidence for project learned skills (backed by `<project data>/skill-usage.json`). */
export interface SkillReuseStore {
  projectDeliveries(name: string, revision: string): Promise<readonly string[]>;
  recordSession?(name: string, sessionId: string): Promise<void>;
}
export interface SkillInfo {
  readonly name: string; readonly path: string; readonly origin: 'builtin' | SkillScope; readonly actor: string;
  readonly category?: string; readonly learned: boolean; readonly description: string;
  readonly learnedAt?: string; readonly learnedBy?: string;
}
/** A learned (`metadata.logox-origin: learned`) skill in the project or user library, with its body and metadata for review in `/anamnesis`. */
export interface LearnedSkillRecord {
  readonly revision?: string;
  readonly name: string; readonly path: string; readonly scope: SkillScope; readonly actor: string;
  readonly category?: string; readonly description: string; readonly body: string;
  readonly learnedAt?: string; readonly learnedBy?: string;
}
export type SkillChange =
  | {readonly kind: 'created'; readonly path: string; readonly scope: SkillScope; readonly actor: string; readonly category: string; readonly name: string; readonly text: string; readonly newCategory: boolean}
  | {readonly kind: 'patched'; readonly path: string; readonly scope: SkillScope; readonly actor: string; readonly category: string; readonly name: string; readonly before: string; readonly after: string}
  | {readonly kind: 'promoted'; readonly path: string; readonly from: string; readonly scope: 'user'; readonly actor: string; readonly category: string; readonly name: string; readonly text: string; readonly newCategory: boolean};
export interface SkillDemoted {
  readonly kind: 'demoted'; readonly path: string; readonly from: string; readonly scope: 'project';
  readonly actor: string; readonly category: string; readonly name: string; readonly text: string; readonly newCategory: boolean;
}
export interface SkillResult {readonly changes: readonly SkillChange[]; readonly refused: readonly string[]}

type SkillHistory = (change: SkillChange | SkillDemoted | {kind: 'restored'; name: string; path: string; actor: string; scope: 'project'},
  before: string | undefined, after: string, source?: LearningSource) => Promise<void>;
type Candidate = SkillInfo & {revision: string; body: string};
interface SkillReview {readonly text: string; readonly actor: string; readonly targets: ReadonlyMap<string, Candidate>}


async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), {recursive: true});
  const temp = path + '.' + randomUUID().slice(0, 8) + '.tmp';
  try {await writeFile(temp, text, 'utf8'); await replaceFile(temp, path);}
  catch (error) {await rm(temp, {force: true}).catch(() => {}); throw error;}
}

export class SkillStore {
  constructor(private readonly roots: SkillRoots, private readonly today: () => string = () => new Date().toISOString().slice(0, 10),
    private readonly reuse?: SkillReuseStore, private readonly history?: SkillHistory) {}
  private rootOf(origin: SkillScope | 'builtin'): string | undefined {return origin === 'user' ? this.roots.user : origin === 'project' ? this.roots.project : this.roots.builtin;}
  private projectCwd(): string | undefined {
    if (this.roots.cwd) return this.roots.cwd;
    return basename(this.roots.project).toLowerCase() === 'skills' && basename(dirname(this.roots.project)).toLowerCase() === '.logox'
      ? dirname(dirname(this.roots.project)) : undefined;
  }
  // A session never travels with the skill. Missing or stale evidence cannot authorize promotion.
  private async deliveredElsewhere(skill: Candidate): Promise<boolean> {
    if (!this.reuse || !this.roots.dataDir) return false;
    const file = join(this.roots.dataDir, 'skill-origins', skill.revision);
    const origin = await readFile(file, 'utf8').catch(() => '');
    return !!origin && (await this.reuse.projectDeliveries(skill.name, skill.revision)).some(id => id && id !== origin);
  }
  private async scan(archive = false): Promise<Candidate[]> {
    const found: Candidate[] = [], budget = {remaining: 64 * 1024 * 1024};
    for (const origin of ['builtin', 'user', 'project'] as const) {
      const base = this.rootOf(origin);
      if (!base || (archive && origin === 'builtin')) continue;
      const root = archive ? join(base, '.archive') : base;
      for (const path of await collectSkillFiles(root)) {
        if (basename(path).toLowerCase() === 'agent.md') continue;
        try {
          const pkg = await readSkillPackage(path, root, budget);
          const text = new TextDecoder('utf8', {fatal: true}).decode(pkg.entry);
          const {name, description, category, learnedAt, learnedBy} = describeSkill(root, path, {path, text});
          const {fields, body} = fieldsOf(text);
          const metadata = fields.metadata as Record<string, unknown> | undefined;
          const learned = isSkillEntry(path) && metadata?.['logox-origin'] === 'learned';
          found.push({name, path, origin, actor: relative(root, path).split(/[\\/]/)[0]!, ...(category ? {category} : {}),
            learned, description, body: body.trim(), revision: pkg.revision,
            ...(learnedAt ? {learnedAt} : {}), ...(learnedBy ? {learnedBy} : {})});
        } catch {continue;}
      }
    }
    return found;
  }
  async list(): Promise<SkillInfo[]> {
    return (await this.scan()).map(({body, revision, ...info}) => info);
  }
  async listArchivedLearned(): Promise<{readonly project: number; readonly user: number}> {
    const counts = {project: 0, user: 0};
    for (const skill of await this.scan(true)) if (skill.learned && skill.origin !== 'builtin') counts[skill.origin]++;
    return counts;
  }
  async listLearned(): Promise<LearnedSkillRecord[]> {
    const out: LearnedSkillRecord[] = [];
    for (const {learned, origin, ...skill} of await this.scan()) {
      if (learned && origin !== 'builtin') out.push({...skill, scope: origin});
    }
    return out.sort((a, b) => (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1) || a.name.localeCompare(b.name));
  }
  private async categoriesIn(actor: string, origins: readonly ('builtin' | SkillScope)[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    for (const origin of origins) {
      const root = this.rootOf(origin);
      if (!root) continue;
      try {
        const {fields} = fieldsOf(await readFile(join(root, actor, 'agent.md'), 'utf8'));
        const raw = fields['categories'];
        if (raw && typeof raw === 'object') for (const [name, description] of Object.entries(raw)) if (typeof description === 'string') result.set(name.toLowerCase(), description.trim());
      } catch {}
    }
    return result;
  }
  /** Categories an actor's `agent.md` files declare (every root), with their descriptions. */
  async categories(actor: string): Promise<Map<string, string>> {
    return this.categoriesIn(actor, ['builtin', 'user', 'project']);
  }
  /** Only single-entry packages can cross scopes. Never adopt a sibling directory or leave material behind. */
  private async checkedText(skill: Candidate): Promise<string> {
    const {path, actor, category, name} = skill;
    const root = this.rootOf(skill.origin)!;
    if (!category || !slug.safeParse(category).success || !SKILL_ACTORS.includes(actor as never) || !packageName.safeParse(name).success ||
        join(root, actor, category, name, 'SKILL.md') !== path) throw new Error('not a standard learned package');
    const pkg = await readSkillPackage(path, root);
    if (pkg.files.length !== 1 || (await readdir(dirname(path))).length !== 1) throw new Error('package has attachments; review the complete package manually');
    if (pkg.revision !== skill.revision) throw new Error('skill changed since review');
    const raw = pkg.entry.toString('utf8');
    if (Object.hasOwn(fieldsOf(raw).fields, 'actors')) throw new Error('package specifies its own audience; review it manually');
    return raw;
  }
  /** Render exactly the candidates retained for write-back. Never parse the rendered text for authority. */
  async reviewFor(actor: string): Promise<SkillReview> {
    const lines: string[] = [], entries: string[] = [], targets = new Map<string, Candidate>();
    for (const owner of actor === 'public' ? ['public'] : [actor, 'public']) {
      for (const [name, description] of await this.categories(owner)) lines.push('- ' + owner + '/' + name + ': ' + description);
    }
    const all = await this.scan();
    for (const skill of all) {
      if (!skill.learned || skill.origin === 'builtin' || (skill.actor !== actor && skill.actor !== 'public')) continue;
      if (all.some(other => other !== skill && other.name === skill.name)) continue;
      try {await this.checkedText(skill);} catch {continue;}
      targets.set(skill.name, skill);
      const promotable = skill.origin === 'project' && !findProjectPath(skill.body, this.projectCwd()) && await this.deliveredElsewhere(skill);
      entries.push('- ' + skill.name + ' (' + skill.origin + ', ' + skill.actor + '/' + skill.category + (promotable ? ', eligible to promote' : '') + '): ' + skill.description);
    }
    const text = 'Skill categories (actor/category: description):\n' + (lines.join('\n') || '(none)') + '\n\nLearned skills you may patch or promote (name, scope, actor/category):\n' +
      (entries.length ? entries.join('\n') : '(none)');
    return {text, targets, actor};
  }
  async describeFor(actor: string): Promise<string> {return (await this.reviewFor(actor)).text;}
  async apply(raw: readonly unknown[], learnedBy: string, sessionId?: string, review?: SkillReview, activityId?: string): Promise<SkillResult> {
    const source: LearningSource | undefined = sessionId ? {sessionId, actor: learnedBy, via: 'harvest', ...(activityId ? {activityId} : {})} : undefined;
    const {operations, refused} = validSkillOperations(raw), changes: SkillChange[] = [], refusals = [...refused];
    const actor = SKILL_ACTORS.includes(learnedBy as never) ? learnedBy : 'public';
    for (const operation of operations) {
      try {
        if (source && operation.op !== 'promote' && (operation.op === 'create' ? [operation.name, operation.description, operation.body, operation.category, operation.category_description] : [operation.new])
          .some(value => value?.includes(source.sessionId) || (source.activityId && value?.includes(source.activityId)))) throw new Error('contains private session information');
        if (operation.op === 'create') {
          if (operation.actor !== actor && operation.actor !== 'public') throw new Error('not your skill library');
          const created = await this.create(operation, actor, source);
          changes.push(created);
          continue;
        }
        const target = review?.targets.get(operation.name);
        if (!target || review?.actor !== actor || (target.actor !== 'public' && target.actor !== actor)) throw new Error('not listed for this harvest');
        const change = await this.modify(target, operation, source);
        changes.push(change);
      } catch (error) {refusals.push(operation.name + ': ' + (error instanceof Error ? error.message : String(error)));}
    }
    return {changes, refused: refusals};
  }
  private async create(operation: Extract<SkillOperation, {op: 'create'}>, learnedBy: string, source?: LearningSource): Promise<Extract<SkillChange, {kind: 'created'}>> {
    const {actor, category, name} = operation, scope = 'project';
    if ((await this.list()).some(skill => skill.name === name)) throw new Error('already exists; patch it instead of creating it again');
    const known = await this.categories(actor), isNew = !known.has(category);
    if (isNew && !operation.category_description) throw new Error('the category "' + category + '" does not exist yet, so category_description is required');
    const root = this.roots.project, path = join(root, actor, category, name, 'SKILL.md');
    const front = stringifyYaml({name, description: operation.description, metadata: {'logox-origin': 'learned', 'logox-learned-at': this.today(), 'logox-learned-by': learnedBy}}).trimEnd();
    const text = '---\n' + front + '\n---\n\n' + operation.body.trim() + '\n';
    await this.publish(root, actor, category, name, text, isNew ? operation.category_description : undefined);
    const change = {kind: 'created', path, scope, actor, category, name, text, newCategory: isNew} as const;
    await this.history?.(change, undefined, text, source);
    if (this.roots.dataDir && source) await writeAtomic(join(this.roots.dataDir, 'skill-origins', skillRevision(text)), source.sessionId);
    return change;
  }
  private async publish(root: string, actor: string, category: string, name: string, text: string, description?: string): Promise<string> {
    let parent = root;
    for (const component of ['.', actor, category]) {
      parent = join(parent, component);
      await mkdir(parent, {recursive: true});
      if (!(await lstat(parent)).isDirectory() || (await readdir(parent)).some(isSkillEntry)) throw new Error('unsafe destination or nested package');
    }
    const folder = join(parent, name), path = join(folder, 'SKILL.md');
    await mkdir(folder); // Exclusive. Never turn a pre-existing directory into package attachments.
    try {
      if (description) await this.registerCategory(root, actor, category, description);
      await writeAtomic(path, text);
      return path;
    } catch (error) {await rmdir(folder).catch(() => {}); throw error;}
  }
  /** Adds `<category>: <description>` under `categories:` of `<root>/<actor>/agent.md`, keeping every other key and comment. */
  private async registerCategory(root: string, actor: string, category: string, description: string): Promise<void> {
    const file = join(root, actor, 'agent.md');
    let raw = '';
    try {raw = await readFile(file, 'utf8');} catch {raw = '';}
    const crlf = raw.includes('\r\n'), block = (text: string) => crlf ? text.replace(/\r?\n/g, '\r\n') : text;
    const match = /^(---\r?\n)([\s\S]*?)(\r?\n---)(\r?\n|$)([\s\S]*)$/.exec(raw.replace(/^﻿/, ''));
    let text: string;
    if (!raw.trim()) text = '---\n' + stringifyYaml({categories: {[category]: description}}) + '---\n';
    else if (match) {
      const document = parseDocument(match[2]!, {uniqueKeys: true});
      if (document.errors.length) throw new Error('agent.md has invalid frontmatter; the category was not registered');
      const categories = document.get('categories', true);
      if (categories && typeof categories === 'object' && 'items' in categories) document.setIn(['categories', category], description);
      else document.set('categories', document.createNode({[category]: description}));
      text = match[1] + block(document.toString().trimEnd()) + match[3] + match[4] + match[5];
    } else text = block('---\n' + stringifyYaml({categories: {[category]: description}}) + '---\n\n') + raw;
    await writeAtomic(file, text);
  }
  private async withTarget<T>(target: Candidate, action: (raw: string) => Promise<T>): Promise<T> {
    const checked = async () => {
      const matches = (await this.scan()).filter(item => item.name === target.name);
      if (matches.length !== 1 || matches[0]?.path !== target.path || !matches[0].learned) throw new Error('skill moved, disappeared or is ambiguous');
      return action(await this.checkedText(target));
    };
    return this.roots.locks ? this.roots.locks.withLock(await realpath(target.path), checked) : checked();
  }
  /** Re-resolve the live, unique package. The supplied path and revision only constrain that lookup. */
  async restore(expected: {scope: 'project'; name: string; path: string; revision: string}, previous: Buffer): Promise<void> {
    const target = (await this.scan()).find(skill => skill.origin === 'project' && skill.name === expected.name);
    if (expected.scope !== 'project' || !target?.learned || expected.path !== target.path || expected.revision !== target.revision) {
      throw new Error('Project skill changed since preview');
    }
    const validate = (raw: string) => {
      const {fields, body} = fieldsOf(raw);
      const metadata = fields.metadata as Record<string, unknown> | undefined;
      if (fields.name !== target.name || !oneLine(200).safeParse(fields.description).success || metadata?.['logox-origin'] !== 'learned' ||
          Object.hasOwn(fields, 'actors') || !body.trim() || bytes(body.trim()) > MAX_SKILL_BODY_BYTES || bytes(raw) > 65536 ||
          raw.includes('\0') || looksSecret(raw)) throw new Error('Invalid learned skill content');
    };
    if (!previous.equals(Buffer.from(previous.toString('utf8')))) throw new Error('Invalid UTF-8 skill');
    const after = previous.toString('utf8');
    validate(after);
    await this.withTarget(target, async raw => {
      const {path, name, actor} = target;
      if ((basename(dirname(this.roots.project)) === '.logox' && !(await lstat(dirname(this.roots.project))).isDirectory()) ||
          await realpath(this.roots.project) === await realpath(this.roots.user).catch(() => undefined)) {
        throw new Error('Unsafe project skill folder');
      }
      validate(raw);
      await writeAtomic(path, after);
      await this.history?.({kind: 'restored', scope: 'project', path, name, actor}, raw, after);
    });
  }
  private async modify(target: Candidate, operation: Exclude<SkillOperation, {op: 'create'}>, source?: LearningSource): Promise<SkillChange> {
    if (operation.op === 'promote') {
      if (target.origin !== 'project' || !await this.deliveredElsewhere(target)) throw new Error('not eligible to promote yet (another session must load or read this project version in full)');
      return this.move(target, 'user');
    }
    return this.withTarget(target, async raw => {
      const {head, body} = fieldsOf(raw);
      const count = body.split(operation.old).length - 1;
      if (count !== 1) throw new Error('the text to replace occurs ' + count + ' times; it must occur exactly once');
      const replacement = body.replace(operation.old, () => operation.new);
      if (!replacement.trim() || bytes(replacement.trim()) > MAX_SKILL_BODY_BYTES) throw new Error('empty or oversized patched skill');
      const after = head + replacement;
      const {path, name, actor, category} = target;
      const change = {kind: 'patched' as const, path, scope: target.origin as SkillScope, actor, category: category!, name, before: operation.old, after: operation.new};
      await writeAtomic(path, after);
      await this.history?.(change, raw, after, target.origin === 'project' ? source : undefined);
      if (target.origin === 'project' && source) {
        if (this.roots.dataDir) {
          const origins = join(this.roots.dataDir, 'skill-origins');
          const original = await readFile(join(origins, target.revision), 'utf8').catch(() => '');
          if (original) await writeAtomic(join(origins, skillRevision(after)), original);
        }
        await this.reuse?.recordSession?.(name, source.sessionId);
      }
      return change;
    });
  }
  private move(target: Candidate, scope: 'user'): Promise<Extract<SkillChange, {kind: 'promoted'}>>;
  private move(target: Candidate, scope: 'project'): Promise<SkillDemoted>;
  private move(target: Candidate, scope: SkillScope): Promise<SkillChange | SkillDemoted> {
    return this.withTarget(target, async raw => {
      const {name, actor, path: from} = target, category = target.category!;
      if (scope === 'user') {
        const projectPath = findProjectPath(target.body, this.projectCwd());
        if (projectPath) throw new Error('cannot promote because the body names a project path (' + projectPath + ')');
      }
      const known = await this.categoriesIn(actor, ['builtin', scope]);
      const description = known.has(category) ? undefined : (await this.categoriesIn(actor, [target.origin])).get(category);
      const path = await this.publish(this.roots[scope], actor, category, name, raw, description);
      await this.checkedText(target);
      await rm(from);
      await rmdir(dirname(from));
      const shared = {name, actor, category, path, from, text: raw, newCategory: !!description};
      const change = scope === 'user' ? {...shared, kind: 'promoted', scope} as const : {...shared, kind: 'demoted', scope} as const;
      await this.history?.(change, raw, raw);
      return change;
    });
  }
  async promoteByUser(name: string): Promise<SkillChange | string> {
    const target = (await this.scan()).find(item => item.name === name && item.origin === 'project' && item.learned);
    if (!target) return name + ': no learned project skill with that name';
    try {return await this.move(target, 'user');} catch (error) {return name + ': ' + String(error);}
  }
  async demoteByUser(name: string): Promise<SkillDemoted | string> {
    const target = (await this.scan()).find(item => item.name === name && item.origin === 'user' && item.learned);
    if (!target) return name + ': no learned user skill with that name';
    try {return await this.move(target, 'project');} catch (error) {return name + ': ' + String(error);}
  }
}

/** The card text of a finished skill step: what was written, what was refused and when it shows up. */
export function skillsDetail(result: SkillResult): string {
  const sections: string[] = [];
  if (result.changes.length) sections.push(['Learned skills', ...result.changes.map(change => '• ' + change.name + ' (' + change.kind + ', ' + change.scope + ' ' + change.actor + '/' + change.category + ')'),
    'They appear in prompts after /reload or the next start.'].join('\n'));
  if (result.refused.length) sections.push(['Skill changes refused', ...result.refused.map(reason => '• ' + reason)].join('\n'));
  return sections.join('\n\n');
}
/** Markdown for the notice's page: a created or promoted skill in full, a patch as the region before and after. */
export function skillsPage(changes: readonly SkillChange[]): string {
  const quote = (text: string) => text.split(/\r?\n/).map(line => '> ' + line).join('\n');
  return changes.map(change => change.kind === 'created'
    ? '## Created · ' + change.actor + '/' + change.category + '/' + change.name + ' (' + change.scope + (change.newCategory ? ', new category' : '') + ')\n\n' + change.path + '\n\n' + quote(change.text)
    : change.kind === 'promoted'
      ? '## Promoted · ' + change.actor + '/' + change.category + '/' + change.name + ' (project → user' + (change.newCategory ? ', new category' : '') + ')\n\n' + change.from + ' → ' + change.path + '\n\n' + quote(change.text)
      : '## Patched · ' + change.actor + '/' + change.category + '/' + change.name + ' (' + change.scope + ')\n\n' + change.path + '\n\nBefore:\n\n' + quote(change.before) + '\n\nAfter:\n\n' + quote(change.after)).join('\n\n');
}
