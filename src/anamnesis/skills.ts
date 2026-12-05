/**
 * Skill operations of a harvest: the model may create a learned skill (always in the project library), patch one it learned earlier, or promote
 * an eligible project skill to the user library. The answer is data, not authority: every operation is validated here, frontmatter is written by
 * the runtime and never taken from the body, secrets are dropped, and a refusal is reported on the card instead of being retried. Files are written
 * atomically; nothing touches the running session's prompt (changes show up after the next `/reload` or app start). Layout:
 * `<root>/<actor>/<category>/<name>.md`, roots `~/.logox/skills` (user) and `<project>/.logox/skills` (project).
 */
import {existsSync} from 'node:fs';
import {mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, join, relative} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parse as parseYaml, parseDocument, stringify as stringifyYaml} from 'yaml';
import {z} from 'zod';
import {replaceFile} from '../store/replace-file.js';
import {looksSecret} from './operations.js';

export const MAX_SKILL_OPERATIONS = 2;
export const MAX_SKILL_CREATES = 1;
export const MAX_SKILL_BODY_BYTES = 8 * 1024;
export const SKILL_ACTORS = ['logox', 'techne', 'kalon', 'aletheia', 'public'] as const;
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
/** Folder names that say nothing about what is inside. */
const GENERIC_CATEGORIES: ReadonlySet<string> = new Set(['learned', 'misc', 'notes', 'general', 'other', 'others', 'stuff', 'tmp', 'temp', 'skills', 'new', 'various', 'common', 'untitled', 'default']);
const oneLine = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\r\n]/.test(value), 'One line only');
/** `scope` is intentionally omitted: non-strict `z.object` leniently ignores it from older answers while the runtime always creates at project scope. */
const createSchema = z.object({
  op: z.literal('create'), actor: z.enum(SKILL_ACTORS),
  category: slug.refine(value => !GENERIC_CATEGORIES.has(value), 'A category must say what is inside'), name: slug,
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

function hasReuseEvidence(learnedSession: string | undefined, learnedAt: string | undefined, today: string, sessions: readonly string[]): boolean {
  if (learnedSession) return sessions.some(id => id !== learnedSession);
  if (sessions.length >= 2) return true;
  return sessions.length === 1 && Boolean(learnedAt && learnedAt < today);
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

export interface SkillRoots {readonly user: string; readonly project: string; /** Shipped skills: their names are taken too. */ readonly builtin?: string | undefined; /** Project working directory, used to detect project paths when promoting. */ readonly cwd?: string | undefined}
/** Runtime-recorded reuse evidence for project learned skills (backed by `<project data>/skill-usage.json`). */
export interface SkillReuseStore {
  sessions(name: string): Promise<readonly string[]>;
  recordSession?(name: string, sessionId: string): Promise<void>;
}
export interface SkillInfo {
  readonly name: string; readonly path: string; readonly origin: 'builtin' | SkillScope; readonly actor: string;
  readonly category?: string; readonly learned: boolean; readonly description: string;
  readonly learnedAt?: string; readonly learnedBy?: string;
}
/** A learned (`origin: learned`) skill in the project or user library, with its body and metadata for review in `/anamnesis`. */
export interface LearnedSkillRecord {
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

async function walk(dir: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  let entries;
  try {entries = await readdir(dir, {withFileTypes: true});} catch {return [];}
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.')) out.push(...await walk(path, depth + 1));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(path);
  }
  return out;
}
async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), {recursive: true});
  const temp = path + '.' + randomUUID().slice(0, 8) + '.tmp';
  try {await writeFile(temp, text, 'utf8'); await replaceFile(temp, path);}
  catch (error) {await rm(temp, {force: true}).catch(() => {}); throw error;}
}

export class SkillStore {
  private readonly patchedSessions = new Map<string, Set<string>>();
  constructor(private readonly roots: SkillRoots, private readonly today: () => string = () => new Date().toISOString().slice(0, 10), private readonly reuse?: SkillReuseStore) {}
  private rootOf(origin: SkillScope | 'builtin'): string | undefined {return origin === 'user' ? this.roots.user : origin === 'project' ? this.roots.project : this.roots.builtin;}
  private projectCwd(): string | undefined {
    if (this.roots.cwd) return this.roots.cwd;
    return basename(this.roots.project).toLowerCase() === 'skills' && basename(dirname(this.roots.project)).toLowerCase() === '.logox'
      ? dirname(dirname(this.roots.project)) : undefined;
  }
  private async reuseSessions(name: string): Promise<string[]> {
    const stored = this.reuse ? await this.reuse.sessions(name) : [];
    return [...new Set([...stored, ...(this.patchedSessions.get(name) ?? [])])];
  }
  private async recordReuse(name: string, sessionId: string): Promise<void> {
    if (!sessionId) return;
    const set = this.patchedSessions.get(name) ?? new Set<string>();
    set.add(sessionId);
    this.patchedSessions.set(name, set);
    await this.reuse?.recordSession?.(name, sessionId);
  }
  /** Every skill file of the three roots (agent.md files are signposts, not skills). */
  async list(): Promise<SkillInfo[]> {
    const found: SkillInfo[] = [];
    for (const origin of ['builtin', 'user', 'project'] as const) {
      const root = this.rootOf(origin);
      if (!root) continue;
      for (const path of await walk(root)) {
        if (basename(path).toLowerCase() === 'agent.md') continue;
        let raw: string;
        try {raw = await readFile(path, 'utf8');} catch {continue;}
        const {fields} = fieldsOf(raw), parts = relative(root, path).replaceAll('\\', '/').split('/');
        const name = String(fields['name'] ?? (basename(path).toLowerCase() === 'skill.md' ? parts.at(-2) : basename(path, '.md'))).toLowerCase();
        const learnedAt = typeof fields['learned_at'] === 'string' ? fields['learned_at'] : undefined;
        const learnedBy = typeof fields['learned_by'] === 'string' ? fields['learned_by'] : undefined;
        found.push({name, path, origin, actor: parts[0] ?? '', ...(parts.length > 2 ? {category: parts[1]!.toLowerCase()} : {}), learned: fields['origin'] === 'learned', description: String(fields['description'] ?? name), ...(learnedAt ? {learnedAt} : {}), ...(learnedBy ? {learnedBy} : {})});
      }
    }
    return found;
  }
  /** Learned skills (`origin: learned`) sitting in `<root>/.archive/` across project and user roots. */
  async listArchivedLearned(): Promise<{readonly project: number; readonly user: number}> {
    const counts = {project: 0, user: 0};
    for (const scope of ['project', 'user'] as const) {
      const root = this.rootOf(scope);
      if (!root) continue;
      for (const path of await walk(join(root, '.archive'))) {
        if (basename(path).toLowerCase() === 'agent.md') continue;
        let raw: string;
        try {raw = await readFile(path, 'utf8');} catch {continue;}
        if (fieldsOf(raw).fields['origin'] === 'learned') counts[scope]++;
      }
    }
    return counts;
  }
  /** Learned skills only (`origin: learned`, project and user roots, never built-ins or hand-written skills), sorted project first then by name. */
  async listLearned(): Promise<LearnedSkillRecord[]> {
    const out: LearnedSkillRecord[] = [];
    for (const scope of ['project', 'user'] as const) {
      const root = this.rootOf(scope);
      if (!root) continue;
      for (const path of await walk(root)) {
        if (basename(path).toLowerCase() === 'agent.md') continue;
        let raw: string;
        try {raw = await readFile(path, 'utf8');} catch {continue;}
        const {fields, body} = fieldsOf(raw);
        if (fields['origin'] !== 'learned') continue;
        const parts = relative(root, path).replaceAll('\\', '/').split('/');
        const name = String(fields['name'] ?? (basename(path).toLowerCase() === 'skill.md' ? parts.at(-2) : basename(path, '.md'))).toLowerCase();
        const learnedAt = typeof fields['learned_at'] === 'string' ? fields['learned_at'] : undefined;
        const learnedBy = typeof fields['learned_by'] === 'string' ? fields['learned_by'] : undefined;
        const firstLine = body.split(/\r?\n/).find(line => line.trim())?.replace(/^#+\s*/, '').trim() ?? '';
        const description = typeof fields['description'] === 'string' && fields['description'].trim() ? fields['description'].trim() : (firstLine || name);
        out.push({name, path, scope, actor: parts[0] ?? '', ...(parts.length > 2 ? {category: parts[1]!.toLowerCase()} : {}), description, body: body.trim(), ...(learnedAt ? {learnedAt} : {}), ...(learnedBy ? {learnedBy} : {})});
      }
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
  private async canPromote(skill: SkillInfo, all: readonly SkillInfo[]): Promise<boolean> {
    if (skill.origin !== 'project' || !skill.learned || !skill.category || !SKILL_ACTORS.includes(skill.actor as never)) return false;
    if (all.some(other => other.name === skill.name && other.origin !== 'project')) return false;
    let raw: string;
    try {raw = await readFile(skill.path, 'utf8');} catch {return false;}
    const parsed = fieldsOf(raw);
    if (parsed.fields['origin'] !== 'learned') return false;
    const learnedSession = typeof parsed.fields['learned_session'] === 'string' ? parsed.fields['learned_session'] : undefined;
    const learnedAt = typeof parsed.fields['learned_at'] === 'string' ? parsed.fields['learned_at'] : undefined;
    if (!hasReuseEvidence(learnedSession, learnedAt, this.today(), await this.reuseSessions(skill.name))) return false;
    return !findProjectPath(parsed.body, this.projectCwd());
  }
  /** What the model needs to place, patch and promote skills: the categories of its actor (and `public`) and the learned skills it may patch or promote. */
  async describeFor(actor: string): Promise<string> {
    const lines: string[] = [];
    for (const owner of actor === 'public' ? ['public'] : [actor, 'public']) {
      for (const [name, description] of await this.categories(owner)) lines.push('- ' + owner + '/' + name + ': ' + description);
    }
    const all = await this.list();
    const learned = all.filter(skill => skill.learned && skill.origin !== 'builtin' && (skill.actor === actor || skill.actor === 'public'));
    const entries = await Promise.all(learned.map(async skill => {
      const promotable = await this.canPromote(skill, all);
      return '- ' + skill.name + ' (' + skill.origin + ', ' + skill.actor + '/' + (skill.category ?? '') + (promotable ? ', eligible to promote' : '') + '): ' + skill.description;
    }));
    return 'Skill categories (actor/category: description):\n' + (lines.join('\n') || '(none)') + '\n\nLearned skills you may patch or promote (name, scope, actor/category):\n' +
      (entries.length ? entries.join('\n') : '(none)');
  }
  async apply(raw: readonly unknown[], learnedBy: string, sessionId?: string): Promise<SkillResult> {
    const {operations, refused} = validSkillOperations(raw), changes: SkillChange[] = [], refusals = [...refused];
    for (const operation of operations) {
      try {
        const outcome = operation.op === 'create' ? await this.create(operation, learnedBy, sessionId)
          : operation.op === 'patch' ? await this.patch(operation, sessionId)
            : await this.promote(operation);
        if (typeof outcome === 'string') refusals.push(outcome); else changes.push(outcome);
      } catch (error) {refusals.push(operation.name + ': ' + (error instanceof Error ? error.message : String(error)));}
    }
    return {changes, refused: refusals};
  }
  private async create(operation: Extract<SkillOperation, {op: 'create'}>, learnedBy: string, sessionId?: string): Promise<SkillChange | string> {
    const {actor, category, name} = operation, scope: SkillScope = 'project';
    if ((await this.list()).some(skill => skill.name === name)) return name + ': already exists; patch it instead of creating it again';
    const known = await this.categories(actor), isNew = !known.has(category);
    if (isNew && !operation.category_description) return name + ': the category "' + category + '" does not exist yet, so category_description is required';
    const root = this.roots.project, path = join(root, actor, category, name + '.md');
    const front = stringifyYaml({name, description: operation.description, origin: 'learned', learned_at: this.today(), learned_by: learnedBy, ...(sessionId ? {learned_session: sessionId} : {})}).trimEnd();
    const text = '---\n' + front + '\n---\n\n' + operation.body.trim() + '\n';
    await writeAtomic(path, text);
    if (isNew) await this.registerCategory(root, actor, category, operation.category_description!);
    return {kind: 'created', path, scope, actor, category, name, text, newCategory: isNew};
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
  private async patch(operation: Extract<SkillOperation, {op: 'patch'}>, sessionId?: string): Promise<SkillChange | string> {
    const matches = (await this.list()).filter(skill => skill.name === operation.name && skill.origin !== 'builtin');
    const target = matches.find(skill => skill.origin === 'project') ?? matches[0];
    if (!target) return operation.name + ': no such skill to patch (only learned skills in the user or project folder can be patched)';
    if (!target.learned) return operation.name + ': only skills that were learned can be patched';
    const parsed = fieldsOf(await readFile(target.path, 'utf8'));
    if (parsed.fields['origin'] !== 'learned') return operation.name + ': only skills that were learned can be patched';
    const count = parsed.body.split(operation.old).length - 1;
    if (count !== 1) return operation.name + ': the text to replace occurs ' + count + ' times; it must occur exactly once';
    const body = parsed.body.replace(operation.old, () => operation.new);
    if (bytes(body) > MAX_SKILL_BODY_BYTES) return operation.name + ': the patched skill would be over 8 KiB';
    await writeAtomic(target.path, parsed.head + body);
    if (target.origin === 'project' && sessionId) await this.recordReuse(operation.name, sessionId);
    const parts = relative(this.rootOf(target.origin as SkillScope)!, target.path).replaceAll('\\', '/').split('/');
    return {kind: 'patched', path: target.path, scope: target.origin as SkillScope, actor: parts[0] ?? '', category: parts[1] ?? '', name: operation.name, before: operation.old, after: operation.new};
  }
  private promote(operation: Extract<SkillOperation, {op: 'promote'}>): Promise<SkillChange | string> {
    return this.promoteInternal(operation.name, {requireReuse: true});
  }
  /** User-initiated promotion from `/anamnesis`: bypasses the harvest reuse-evidence gate, but still refuses a body naming project paths. */
  promoteByUser(name: string): Promise<SkillChange | string> {
    return this.promoteInternal(name, {requireReuse: false});
  }
  private async promoteInternal(name: string, options: {requireReuse: boolean}): Promise<SkillChange | string> {
    const all = await this.list();
    const target = all.find(skill => skill.name === name && skill.origin === 'project');
    if (!target) {
      if (all.some(skill => skill.name === name && skill.origin === 'user')) return name + ': already at user scope';
      if (all.some(skill => skill.name === name && skill.origin === 'builtin')) return name + ': built-in skills cannot be promoted';
      return name + ': no learned project skill with that name';
    }
    if (!target.learned) return name + ': only learned project skills can be promoted';
    const raw = await readFile(target.path, 'utf8'), parsed = fieldsOf(raw);
    if (parsed.fields['origin'] !== 'learned') return name + ': only learned project skills can be promoted';
    if (all.some(skill => skill.name === name && skill.origin !== 'project')) return name + ': a user or built-in skill with that name already exists';
    if (options.requireReuse) {
      const learnedSession = typeof parsed.fields['learned_session'] === 'string' ? parsed.fields['learned_session'] : undefined;
      const learnedAt = typeof parsed.fields['learned_at'] === 'string' ? parsed.fields['learned_at'] : undefined;
      const sessions = await this.reuseSessions(name);
      if (!hasReuseEvidence(learnedSession, learnedAt, this.today(), sessions)) {
        return name + ': not eligible to promote yet (must be loaded or patched in a different session first)';
      }
    }
    const projectPath = findProjectPath(parsed.body, this.projectCwd());
    if (projectPath) return name + ': cannot promote because the body names a project path (' + projectPath + ')';
    const {actor, category} = target;
    if (!category || !SKILL_ACTORS.includes(actor as never)) return name + ': cannot promote a skill without a valid actor and category';
    const dest = join(this.roots.user, actor, category, basename(target.path));
    if (existsSync(dest)) return name + ': target already exists in the user library';
    const userKnown = await this.categoriesIn(actor, ['builtin', 'user']);
    let newCategory = false;
    if (!userKnown.has(category)) {
      const desc = (await this.categoriesIn(actor, ['project'])).get(category);
      if (desc) {await this.registerCategory(this.roots.user, actor, category, desc); newCategory = true;}
    }
    await writeAtomic(dest, raw);
    await rm(target.path);
    return {kind: 'promoted', path: dest, from: target.path, scope: 'user', actor, category, name, text: raw, newCategory};
  }
  /** User-initiated demotion from `/anamnesis`: moves a learned user-root skill back into this project's library. */
  async demoteByUser(name: string): Promise<SkillDemoted | string> {
    const all = await this.list();
    const target = all.find(skill => skill.name === name && skill.origin === 'user');
    if (!target) {
      if (all.some(skill => skill.name === name && skill.origin === 'project')) return name + ': already at project scope';
      if (all.some(skill => skill.name === name && skill.origin === 'builtin')) return name + ': built-in skills cannot be demoted';
      return name + ': no learned user skill with that name';
    }
    if (!target.learned) return name + ': only learned user skills can be demoted';
    const raw = await readFile(target.path, 'utf8'), parsed = fieldsOf(raw);
    if (parsed.fields['origin'] !== 'learned') return name + ': only learned user skills can be demoted';
    if (all.some(skill => skill.name === name && skill.origin === 'project')) return name + ': a project skill with that name already exists';
    const {actor, category} = target;
    if (!category || !SKILL_ACTORS.includes(actor as never)) return name + ': cannot demote a skill without a valid actor and category';
    const dest = join(this.roots.project, actor, category, basename(target.path));
    if (existsSync(dest)) return name + ': target already exists in the project library';
    const projectKnown = await this.categoriesIn(actor, ['builtin', 'project']);
    let newCategory = false;
    if (!projectKnown.has(category)) {
      const desc = (await this.categoriesIn(actor, ['user'])).get(category);
      if (desc) {await this.registerCategory(this.roots.project, actor, category, desc); newCategory = true;}
    }
    await writeAtomic(dest, raw);
    await rm(target.path);
    return {kind: 'demoted', path: dest, from: target.path, scope: 'project', actor, category, name, text: raw, newCategory};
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
