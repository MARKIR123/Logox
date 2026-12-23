import {lstat, mkdir, realpath, readFile, readdir, rm, stat, writeFile, rename} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {parse as parseYaml, stringify as stringifyYaml} from 'yaml';
import {z} from 'zod';
import {normalizeForHash} from '../config/project-data.js';
import type {LearningSource} from '../store/asset-history.js';
import type {Snapshots} from '../tools/snapshots.js';

export const memoryTypeSchema = z.enum(['user', 'feedback', 'project', 'reference']);
export type MemoryType = z.infer<typeof memoryTypeSchema>;
export const memoryScopeSchema = z.enum(['project', 'user']);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;
/** A record name is its file name without `.md`: a short slug, so it can never leave the folder. */
export const memoryNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const oneLine = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\r\n]/.test(value), 'One line only');

export const memoryRecordSchema = z.strictObject({
  name: memoryNameSchema,
  description: oneLine(200),
  type: memoryTypeSchema,
  content: z.string().trim().min(1).max(8000),
  scope: memoryScopeSchema.default('project'),
  filePath: z.string().optional(),
  learnedAt: z.string().optional(),
  learnedBy: z.string().optional(),
  reason: oneLine(500).optional(),
  provenance: oneLine(500).optional(),
  recordedAt: z.string().datetime({offset: true}).optional(),
  visibleScope: oneLine(200).optional(),
});

export type MemoryRecord = z.infer<typeof memoryRecordSchema>;
/** What a caller supplies to `save`: the scope is a separate argument and the path is the store's business. */
export type MemoryDraft = Pick<MemoryRecord, 'name' | 'description' | 'type' | 'content'> & Partial<Pick<MemoryRecord, 'learnedAt' | 'learnedBy' | 'reason' | 'provenance' | 'recordedAt' | 'visibleScope'>>;
/** Result of a user-initiated promote or demote between project and user memory. */
export interface MemoryMoved {
  readonly kind: 'promoted' | 'demoted';
  readonly name: string;
  readonly from: MemoryScope;
  readonly to: MemoryScope;
  readonly path: string;
}

const frontmatterSchema = z.object({
  name: z.string().optional(),
  description: z.string(),
  metadata: z.object({type: memoryTypeSchema}).optional(),
  type: memoryTypeSchema.optional(),
  learned_at: z.string().optional(),
  learned_by: z.string().optional(),
  reason: memoryRecordSchema.shape.reason, provenance: memoryRecordSchema.shape.provenance,
  recorded_at: memoryRecordSchema.shape.recordedAt, visible_scope: memoryRecordSchema.shape.visibleScope,
});

const teamFrontmatter = frontmatterSchema.extend({
  name: memoryNameSchema, metadata: z.strictObject({type: z.literal('project')}),
  type: z.literal('project').optional(), scope: z.literal('project').optional(), visible_scope: z.literal('team').optional(),
}).strict();

export function serializeMemoryFile(record: MemoryDraft): string {
  const frontmatter = {
    name: record.name,
    description: record.description,
    metadata: {type: record.type},
    ...(record.reason ? {reason: record.reason} : {}),
    ...(record.provenance ? {provenance: record.provenance} : {}),
    ...(record.recordedAt ? {recorded_at: record.recordedAt} : {}),
    ...(record.visibleScope ? {visible_scope: record.visibleScope} : {}),
    ...(record.learnedAt ? {learned_at: record.learnedAt} : {}),
    ...(record.learnedBy ? {learned_by: record.learnedBy} : {}),
  };
  return `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${record.content.trim()}\n`;
}

/** The frontmatter and body of one file, or undefined when it is not a record. The caller supplies the name (the file's own). */
export function parseMemoryFile(raw: string, teamSource?: {name: string}): Omit<MemoryDraft, 'name'> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/^﻿/, '').trim());
  if (!match) return undefined;
  try {
    // Handwritten notes may infer their name and type; automatic board publication must not.
    const parsed = teamSource ? teamFrontmatter.parse(parseYaml(match[1]!, {maxAliasCount: 0})) : frontmatterSchema.parse(parseYaml(match[1]!));
    if (teamSource && parsed.name !== teamSource.name) return undefined;
    // A record written by hand may carry a long or wrapped description; it is clipped, never refused.
    const description = parsed.description.replace(/\s+/g, ' ').trim().slice(0, 200);
    return {
      description,
      type: parsed.metadata?.type ?? parsed.type ?? 'project',
      content: match[2]?.trim() ?? '',
      ...(parsed.learned_at ? {learnedAt: parsed.learned_at} : {}),
      ...(parsed.reason ? {reason: parsed.reason} : {}),
      ...(parsed.provenance ? {provenance: parsed.provenance} : {}),
      ...(parsed.recorded_at ? {recordedAt: parsed.recorded_at} : {}),
      ...(parsed.visible_scope ? {visibleScope: parsed.visible_scope} : {}),
      ...(parsed.learned_by ? {learnedBy: parsed.learned_by} : {}),
    };
  } catch {
    return undefined;
  }
}

const validRecord = (record: MemoryDraft, scope: MemoryScope): MemoryRecord => memoryRecordSchema.parse({
  name: record.name, description: record.description, type: record.type, content: record.content, scope,
  reason: record.reason, provenance: record.provenance, recordedAt: record.recordedAt, visibleScope: record.visibleScope,
  ...(record.learnedAt ? {learnedAt: record.learnedAt} : {}),
  ...(record.learnedBy ? {learnedBy: record.learnedBy} : {}),
});

const bySlot = (a: MemoryRecord, b: MemoryRecord) => (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export interface MemorySnapshot {
  readonly records: readonly MemoryRecord[];
  readonly revisions: ReadonlyMap<string, string>;
}
export interface MemoryGuard {readonly snapshot: MemorySnapshot; readonly written: ReadonlySet<string>; readonly source?: LearningSource | undefined}
type MemoryHistory = (name: string, before: Buffer | null, after: Buffer | null, source?: LearningSource) => Promise<void>;
/** A guarded write refused because the record changed since the snapshot (or the actor wrote it itself): the newer version wins. */
export class MemoryConflictError extends Error {}
/** What a record file holds after a write whose receipt was lost: exactly that draft, still the snapshot's version, something else, or unknown. */
export type MemoryReadBack = 'persisted' | 'unchanged' | 'changed' | 'unreadable';
const revision = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** The revision a snapshot would record for this file now: `null` when it is missing, `undefined` when it cannot be read. */
export const fileRevision = (path: string): Promise<string | null | undefined> =>
  readFile(path).then(revision, (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : undefined);

export class MemoryStore {
  readonly projectDir: string;
  readonly userDir: string;

  constructor(projectDir: string, userDir: string = homedir(), private readonly locks?: Pick<Snapshots, 'withLock'>,
    private readonly history?: MemoryHistory) {
    this.projectDir = projectDir;
    this.userDir = userDir;
  }

  dirFor(scope: MemoryScope): string {
    return scope === 'project' ? join(this.projectDir, '.logox', 'memory') : join(this.userDir, '.logox', 'memory');
  }

  indexPathFor(scope: MemoryScope): string {
    return join(this.dirFor(scope), 'MEMORY.md');
  }

  /** Capture the exact bytes parsed for this request, not a second read after the model responds. */
  async snapshot(): Promise<MemorySnapshot> {
    const revisions = new Map<string, string>();
    return {records: await this.scan(undefined, revisions), revisions};
  }

  /** Records sorted by scope (project first) and name, so the order never depends on the file system. A file that is not a valid record is skipped. */
  async list(scope?: MemoryScope): Promise<readonly MemoryRecord[]> {
    return this.scan(scope);
  }

  private async scan(scope?: MemoryScope, revisions?: Map<string, string>): Promise<readonly MemoryRecord[]> {
    const scopes: MemoryScope[] = scope ? [scope] : ['project', 'user'];
    const results: MemoryRecord[] = [];
    const seenDirs = new Set<string>();
    for (const s of scopes) {
      const dir = this.dirFor(s);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      let files: string[];
      try {files = await readdir(dir);} catch {continue;}
      for (const file of files) {
        if (!file.endsWith('.md') || file === 'MEMORY.md') continue;
        const fullPath = join(dir, file);
        try {
          const bytes = await readFile(fullPath);
          const parsed = parseMemoryFile(bytes.toString('utf8'));
          if (!parsed) continue;
          const learnedAt = parsed.learnedAt ?? (await stat(fullPath)).mtime.toISOString().slice(0, 10);
          const record = memoryRecordSchema.safeParse({...parsed, learnedAt, name: file.slice(0, -3), scope: s, filePath: fullPath});
          if (record.success) {
            results.push(record.data);
            revisions?.set(fullPath, revision(bytes));
          }
        } catch {}
      }
    }
    return results.sort(bySlot);
  }

  /** Commit only against the version used to compose the request. Missing is not the same as unreadable. */
  private async commit(path: string, guard: MemoryGuard | undefined, change: () => Promise<void>, after: Buffer | null): Promise<void> {
    if (!guard) return change();
    const canonical = join(await realpath(dirname(path)), basename(path));
    if (guard.written.has(normalizeForHash(path)) || guard.written.has(normalizeForHash(canonical))) throw new MemoryConflictError('Already written');
    const checked = async () => {
      const current = await readFile(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if ((current && revision(current)) !== guard.snapshot.revisions.get(path)) throw new MemoryConflictError('Memory changed');
      const project = dirname(path) === this.dirFor('project') && normalizeForHash(this.dirFor('project')) !== normalizeForHash(this.dirFor('user'));
      if (project) await this.checkProjectPath(path, Boolean(current));
      await change();
      if (project && guard.source) await this.history?.(basename(path, '.md'), current ?? null, after, guard.source);
    };
    return this.locks ? this.locks.withLock(canonical, checked) : checked();
  }

  private async checkProjectPath(path: string, existing: boolean): Promise<void> {
    const dir = this.dirFor('project');
    if (!(await lstat(dirname(dir))).isDirectory() || !(await lstat(dir)).isDirectory() ||
        normalizeForHash(await realpath(dir)) === normalizeForHash(await realpath(this.dirFor('user')).catch(() => this.dirFor('user')))) {
      throw new MemoryConflictError('Unsafe project memory folder');
    }
    if (existing) {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw new MemoryConflictError('Unsafe memory file');
    }
  }

  /** Restore only an existing project record, verbatim. A preview path is a comparison, never a write target. */
  async restore(expected: {scope: 'project'; name: string; path: string; revision: string}, previous: Buffer): Promise<void> {
    const {name} = expected;
    if (expected.scope !== 'project' || !memoryNameSchema.safeParse(name).success || name === 'memory') throw new Error('Invalid project memory');
    const path = join(this.dirFor('project'), name + '.md');
    if (expected.path !== path) throw new MemoryConflictError('Memory moved');
    const validate = (bytes: Buffer) => {
      if (bytes.length > 65536) throw new Error('Oversized memory record');
      const raw = new TextDecoder('utf8', {fatal: true}).decode(bytes);
      const parsed = parseMemoryFile(raw);
      const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw.trim());
      const fields = header && parseYaml(header[1]!, {maxAliasCount: 0});
      if (!parsed || fields?.name !== name || parsed.type === 'user' || (fields.scope !== undefined && fields.scope !== 'project') || raw.includes('\0')) {
        throw new Error('Invalid project memory content');
      }
      validRecord({...parsed, name}, 'project');
    };
    validate(previous);
    const checked = async () => {
      await this.checkProjectPath(path, true);
      const current = await readFile(path);
      if (revision(current) !== expected.revision) throw new MemoryConflictError('Memory changed since preview');
      validate(current);
      await this.atomicWrite(path, previous);
      await this.history?.(name, current, previous);
    };
    if (this.locks) await this.locks.withLock(await realpath(path), checked);
    else await checked();
    await this.rebuildIndex('project').catch(() => {}); // The authoritative file was already restored.
  }

  /** Validates the record, then writes its file and the derived index. Throws on an invalid record. */
  async save(record: MemoryDraft, scope: MemoryScope = 'project', guard?: MemoryGuard): Promise<string> {
    const valid = validRecord(record, scope);
    const dir = this.dirFor(valid.scope);
    await mkdir(dir, {recursive: true});
    const targetFile = join(dir, `${valid.name}.md`);
    await this.atomicWrite(targetFile, serializeMemoryFile(valid), guard);
    await this.rebuildIndex(valid.scope);
    return targetFile;
  }

  /**
   * Reads the record file back after a save that threw: `persisted` when it holds exactly the bytes `save` writes for this draft (the index is rebuilt
   * then), `unchanged` when it still holds the snapshot's version (or is still missing), `changed` for any other version, `unreadable` when it cannot be read.
   */
  async readBack(record: MemoryDraft, scope: MemoryScope, snapshot: MemorySnapshot): Promise<MemoryReadBack> {
    let valid: MemoryRecord;
    try {valid = validRecord(record, scope);} catch {return 'unchanged';}
    const path = join(this.dirFor(valid.scope), `${valid.name}.md`);
    let bytes: Buffer | undefined;
    try {bytes = await readFile(path);} catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unreadable';
    }
    if (bytes && bytes.toString('utf8') === serializeMemoryFile(valid)) {
      await this.rebuildIndex(valid.scope).catch(() => {});
      return 'persisted';
    }
    return (bytes ? revision(bytes) : undefined) === snapshot.revisions.get(path) ? 'unchanged' : 'changed';
  }

  /** True when the record existed and was removed; with a guard, a record changed since the snapshot throws `MemoryConflictError`. */
  async delete(name: string, scope: MemoryScope = 'project', guard?: MemoryGuard): Promise<boolean> {
    if (!memoryNameSchema.safeParse(name).success) return false;
    const targetFile = join(this.dirFor(scope), `${name}.md`);
    try {
      if (!(await stat(targetFile)).isFile()) return false;
      await this.commit(targetFile, guard, () => rm(targetFile), null);
    } catch (error) {
      if (error instanceof MemoryConflictError) throw error;
      return false;
    }
    await this.rebuildIndex(scope).catch(() => {});
    return true;
  }

  /** User-initiated promotion from `/anamnesis`: moves a project memory record to user memory. The user's say-so is the gate. */
  promoteByUser(name: string): Promise<MemoryMoved | string> {
    return this.moveByUser(name, 'project', 'user');
  }

  /** User-initiated demotion from `/anamnesis`: moves a user memory record back into this project's memory. */
  demoteByUser(name: string): Promise<MemoryMoved | string> {
    return this.moveByUser(name, 'user', 'project');
  }

  private async moveByUser(name: string, from: MemoryScope, to: MemoryScope): Promise<MemoryMoved | string> {
    const kind = to === 'user' ? 'promoted' : 'demoted';
    if (!memoryNameSchema.safeParse(name).success) return `${name}: invalid memory record name`;
    const fromDir = this.dirFor(from), toDir = this.dirFor(to);
    if (fromDir === toDir) return `${name}: project and user memory folders are the same`;
    const source = join(fromDir, `${name}.md`), dest = join(toDir, `${name}.md`);
    let raw: string;
    try {
      if (!(await stat(source)).isFile()) return `${name}: no ${from} memory record with that name`;
      raw = await readFile(source, 'utf8');
    } catch {
      const inTarget = await stat(dest).then(info => info.isFile(), () => false);
      if (inTarget) return `${name}: already at ${to} scope`;
      return `${name}: no ${from} memory record with that name`;
    }
    if (!parseMemoryFile(raw)) return `${name}: invalid memory record file`;
    const existsDest = await stat(dest).then(() => true, () => false);
    if (existsDest) return `${name}: a ${to} memory record with that name already exists`;
    await mkdir(toDir, {recursive: true});
    await this.atomicWrite(dest, raw);
    await rm(source, {force: true});
    await this.rebuildIndex(from).catch(() => {});
    await this.rebuildIndex(to).catch(() => {});
    return {kind, name, from, to, path: dest};
  }

  async rebuildIndex(scope: MemoryScope): Promise<void> {
    const list = await this.list(scope);
    const lines = list.map(m => `- [${m.name}](${m.name}.md) — ${m.description}`);
    await this.atomicWrite(this.indexPathFor(scope), lines.length > 0 ? `${lines.join('\n')}\n` : '');
  }

  private async atomicWrite(path: string, content: string | Buffer, guard?: MemoryGuard): Promise<void> {
    await mkdir(dirname(path), {recursive: true});
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, content, 'utf8');
      await this.commit(path, guard, () => rename(temp, path), guard ? Buffer.from(content) : null);
    } finally {
      await rm(temp, {force: true}).catch(() => {});
    }
  }
}
