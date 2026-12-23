import {mkdir, realpath} from 'node:fs/promises';
import {basename, dirname, join, resolve, relative, isAbsolute} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import {skillRevision} from './skill-provenance.js';
import type {SkillResource} from './manager.js';
import {describeSkill, forbiddenPath} from './skill-archive.js';
import {insideSkillPackage, isSkillEntry, readSkillPackage, type SkillPackage} from './skill-package.js';

const entrySchema = z.strictObject({count: z.number().int().nonnegative(), lastUsedAt: z.number().nonnegative(), lastUsedDay: z.string()});
/**
 * The curator's record of a skill: when it was archived (absent while it is live), how many times it was restored, and `retiredAt` when the
 * person retired it in `/skills` (only an explicit `/skills` restore brings such a skill back; cleared by that restore).
 */
const archiveSchema = z.strictObject({archivedAt: z.number().nonnegative().optional(), restores: z.number().int().nonnegative(), retiredAt: z.number().nonnegative().optional()});
/** `seen` is the day a skill's idle clock started (first seen, or last restored); `archive` is the curator's record; `sessions` records distinct session IDs that loaded or patched a skill. Older files without them read as empty. */
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const activation = z.strictObject({sessionId: z.string(), activityId: z.string(), actorId: z.string().min(1).optional(),
  name: z.string().min(1), time: z.number().nonnegative(), source: z.enum(['built-in', 'user', 'project']).optional(),
  revisions: z.array(z.union([z.literal('unknown'), revisionSchema])).optional(),
  completeRevisions: z.array(revisionSchema).optional()});
export const usageSchema = z.strictObject({activations: z.record(z.string(), activation).default({}), version: z.literal(1), activeDays: z.array(z.string()).default([]), skills: z.record(z.string(), entrySchema).default({}),
  builtIn: z.record(z.string(), entrySchema).optional(),
  seen: z.record(z.string(), z.string()).default({}), archive: z.record(z.string(), archiveSchema).default({}),
  sessions: z.record(z.string(), z.array(z.string())).default({})});
export type SkillArchiveRecord = z.infer<typeof archiveSchema>;
export type SkillUsageEntry = z.infer<typeof entrySchema>;
export type SkillUsageFile = z.infer<typeof usageSchema>;
export type SkillScope = 'user' | 'project';
/** The activity doing a read: a skill counts once per `[sessionId, activityId, actorId, skill]`. */
export interface SkillReadContext {readonly sessionId: string; readonly activityId: string; readonly actorId?: string}
export interface SkillUsageOptions {
  readonly home: string;
  readonly cwd: string;
  /** The project data folder (`projectDataDir()`): project skill counts live here, never in the project. */
  readonly dataDir: string;
  readonly resources: {skillAt(path: string): SkillResource | undefined; onSkillScanned?: (skill: SkillResource, pkg: SkillPackage) => Promise<void>};
  readonly now?: () => number;
  /** Receives a failed write; the tool call never sees it. */
  readonly onError?: (error: unknown) => void;
}
type Source = NonNullable<SkillResource['source']>;
function sourceOf(skill: SkillResource, dirs: {user: string; project: string}): Source {
  return skill.source ?? (!inside(dirs.user, skill.path) && inside(dirs.project, skill.path) ? 'project' : 'user');
}
const keepDays = 400;
const keepSessions = 20;
const emptyUsage = (): SkillUsageFile => ({version: 1, activations: {}, activeDays: [], skills: {}, seen: {}, archive: {}, sessions: {}});
const inside = (root: string, path: string) => {const rel = relative(root, path); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);};
const withDay = (days: readonly string[], day: string) => [...new Set([...days, day])].sort().slice(-keepDays);
const withSession = (sessions: readonly string[] | undefined, sessionId: string) => sessionId ? [...new Set([...(sessions ?? []), sessionId])].slice(-keepSessions) : [...(sessions ?? [])];
/** The local calendar day (`YYYY-MM-DD`) of an epoch-ms time. */
export function dayOf(time: number): string {
  const date = new Date(time);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}
/** How many distinct recorded active days fall strictly after `day`. */
export function activeDaysSince(activeDays: readonly string[], day: string): number {
  return new Set(activeDays.filter(item => item > day)).size;
}

/** Counts skill uses (a successful `Read` of a skill file, once per activity) and the days Logox was active. Writes are fire-and-forget. */
export class SkillUsage {
  private readonly now: () => number;
  private readonly userFile: StateFile<SkillUsageFile>;
  private readonly projectFile: StateFile<SkillUsageFile>;
  private readonly counted = new Set<string>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly counting = new Set<Promise<void>>();
  private dirs: Promise<{user: string; project: string}> | undefined;
  constructor(private readonly options: SkillUsageOptions) {
    this.now = options.now ?? Date.now;
    this.userFile = new StateFile(join(options.home, '.logox', 'skills', '.usage.json'), usageSchema);
    this.projectFile = new StateFile(join(options.dataDir, 'skill-usage.json'), usageSchema);
  }
  private fail(error: unknown): void {try {this.options.onError?.(error);} catch {}}
  /** Writes to one file run one after another, so concurrent records in this process never lose an update. */
  private enqueue(file: StateFile<SkillUsageFile>, change: (current: SkillUsageFile) => SkillUsageFile): void {
    const next = (this.chains.get(file.path) ?? Promise.resolve()).then(async () => {
      await mkdir(dirname(file.path), {recursive: true});
      await file.update(current => change(current ?? emptyUsage()));
    }).catch(error => this.fail(error));
    this.chains.set(file.path, next);
    void next.then(() => {if (this.chains.get(file.path) === next) this.chains.delete(file.path);});
  }
  /** The canonical user and project skill roots (`~/.logox/skills`, `<project>/.logox/skills`). */
  roots(): Promise<{user: string; project: string}> {return this.scopes();}
  /** Changes one scope's stored file (the curator's seen days and archive records) and resolves once it is written. */
  async update(scope: SkillScope, change: (current: SkillUsageFile) => SkillUsageFile): Promise<void> {
    this.enqueue(scope === 'user' ? this.userFile : this.projectFile, change);
    await this.idle();
  }
  private scopes(): Promise<{user: string; project: string}> {
    const real = (path: string) => realpath(path).catch(() => resolve(path));
    return this.dirs ??= Promise.all([real(this.options.home), real(this.options.cwd)]).then(([home, cwd]) =>
      ({user: join(home, '.logox', 'skills'), project: join(cwd, '.logox', 'skills')}));
  }
  /** Records that Logox was active today (a session started). */
  recordDay(): void {
    const day = dayOf(this.now());
    this.enqueue(this.userFile, current => ({...current, activeDays: withDay(current.activeDays, day)}));
  }
  /** Called with the canonical path of a file a `Read` returned successfully; counts it when it is a skill, once per activity. */
  read(path: string, context: SkillReadContext, evidence: string | Buffer = 'unknown', loaded?: SkillResource,
    complete = loaded !== undefined && typeof evidence === 'string'): void {
    // Skill and method loads supply the resolved resource and digest. Read supplies bytes and the actual page extent.
    const task: Promise<void> = this.count(path, context, evidence, complete, loaded).catch(error => this.fail(error)).then(() => {this.counting.delete(task);});
    this.counting.add(task);
  }
  private async resolveSkill(path: string, dirs: {user: string; project: string}, evidence: string | Buffer, loaded?: SkillResource) {
    if (loaded && typeof evidence === 'string') return {name: loaded.name, source: sourceOf(loaded, dirs), revision: evidence};
    const at = Buffer.isBuffer(evidence) ? path : await realpath(path).catch(() => resolve(path));
    const file = basename(at);
    if (!file.toLowerCase().endsWith('.md') || file.toLowerCase() === 'agent.md') return;
    const known = loaded ?? this.options.resources.skillAt(at);
    const source = known ? sourceOf(known, dirs) : inside(dirs.user, at) ? 'user' : inside(dirs.project, at) ? 'project' : undefined;
    const root = known?.root ?? (source && source !== 'built-in' ? dirs[source] : undefined);
    if (!source || !root || !inside(root, at)) return;
    const segments = relative(root, at).split(/[\\/]/);
    if (segments.some(part => part.startsWith('.') || forbiddenPath(part)) || await insideSkillPackage(at, root)) return;
    if (known && typeof evidence === 'string') return {name: known.name, source, revision: evidence};
    let pkg: SkillPackage;
    if (Buffer.isBuffer(evidence) && !isSkillEntry(at)) {
      if (evidence.length > 65536) return;
      const revision = skillRevision(evidence);
      pkg = {entry: evidence, files: [{path: file, bytes: evidence}], revision, entryRevision: revision};
    } else {
      pkg = await readSkillPackage(at, root);
      // The observer is asynchronous. Never pair a later entry with a Read of earlier bytes.
      if (Buffer.isBuffer(evidence) && !pkg.entry.equals(evidence)) return;
    }
    const text = new TextDecoder('utf8', {fatal: true}).decode(pkg.entry).trim();
    if (!text) return;
    const item = describeSkill(root, at, {path: at, text});
    const revision = typeof evidence === 'string' ? evidence : pkg.revision;
    if (Buffer.isBuffer(evidence) && this.options.resources.onSkillScanned) {
      try {await this.options.resources.onSkillScanned({...item, root, source, revision, entryRevision: pkg.entryRevision}, pkg);}
      catch (error) {this.fail(error);}
    }
    return {name: item.name, source, revision};
  }
  private async count(path: string, context: SkillReadContext, evidence: string | Buffer, complete: boolean, loaded?: SkillResource): Promise<void> {
    const skill = await this.resolveSkill(path, await this.scopes(), evidence, loaded);
    if (!skill) return;
    const {name, source, revision} = skill;
    const id = JSON.stringify([context.sessionId, context.activityId, context.actorId, source, name]);
    const delivered = complete && source === 'project' && revision !== 'unknown';
    const key = id + revision + (delivered ? ':complete' : '');
    if (this.counted.has(key)) return;
    this.counted.add(key);
    const time = this.now(), day = dayOf(time);
    this.enqueue(source === 'project' ? this.projectFile : this.userFile, current => {
      const prior = current.activations[id];
      if (prior) {
        // A modified skill read again is evidence for both versions, not another activity.
        const revisions = prior.revisions ?? ['unknown'];
        if (!revisions.includes(revision)) prior.revisions = [...revisions, revision];
        if (delivered && !prior.completeRevisions?.includes(revision)) (prior.completeRevisions ??= []).push(revision);
        return current;
      }
      current.activations[id] = {sessionId: context.sessionId, activityId: context.activityId, name, time, source, revisions: [revision], ...(delivered ? {completeRevisions: [revision]} : {}),
        ...(context.actorId ? {actorId: context.actorId} : {})};
      if (source !== 'project') current.activeDays = withDay(current.activeDays, day);
      const totals = source === 'built-in' ? (current.builtIn ??= {}) : current.skills;
      totals[name] = {count: (totals[name]?.count ?? 0) + 1, lastUsedAt: time, lastUsedDay: day};
      // Only editable skills participate in the curator's reuse history.
      if (source !== 'built-in') current.sessions[name] = withSession(current.sessions[name], context.sessionId);
      return current;
    });
    if (source === 'project') this.recordDay();
  }
  /** Resolves once every write queued so far has finished. */
  async idle(): Promise<void> {
    while (this.counting.size || this.chains.size) await Promise.all([...this.counting, ...this.chains.values()]);
  }
  /** The stored entry of each given skill that was ever used (keyed by name), taken from the scope its file belongs to; waits for queued writes. */
  async entriesFor(skills: readonly SkillResource[]): Promise<Readonly<Record<string, SkillUsageEntry>>> {
    const [stored, dirs] = await Promise.all([this.usage(), this.scopes()]);
    const result: Record<string, SkillUsageEntry> = {};
    for (const skill of skills) {
      const entry = stored[sourceOf(skill, dirs)][skill.name];
      if (entry) result[skill.name] = entry;
    }
    return result;
  }
  /** Records that a skill was reused (loaded or patched) in `sessionId` and resolves once written. */
  async recordSession(scope: SkillScope, name: string, sessionId: string): Promise<void> {
    if (!sessionId) return;
    await this.update(scope, current => ({...current, sessions: {...current.sessions, [name]: withSession(current.sessions[name], sessionId)}}));
  }
  /** Distinct session IDs recorded as having loaded or patched `name` in `scope`. */
  async sessionsFor(scope: SkillScope, name: string): Promise<readonly string[]> {
    return (await this.usage()).sessions[scope][name] ?? [];
  }
  /** A full delivery of these bytes, not evidence that the recipient followed the method. */
  async projectDeliveries(name: string, revision: string): Promise<readonly string[]> {
    await this.idle();
    const rows = Object.values((await this.projectFile.read())?.activations ?? {});
    return [...new Set(rows.filter(row => row.source === 'project' && row.name === name && row.sessionId &&
      row.completeRevisions?.includes(revision)).map(row => row.sessionId))];
  }
  /** Both scopes as stored; only the user file carries the active days. */
  async usage(): Promise<{'built-in': Readonly<Record<string, SkillUsageEntry>>; activeDays: readonly string[]; user: Readonly<Record<string, SkillUsageEntry>>; project: Readonly<Record<string, SkillUsageEntry>>;
    seen: Readonly<Record<SkillScope, Readonly<Record<string, string>>>>; archive: Readonly<Record<SkillScope, Readonly<Record<string, SkillArchiveRecord>>>>;
    sessions: Readonly<Record<SkillScope, Readonly<Record<string, readonly string[]>>>>}> {
    await this.idle();
    const [user, project] = await Promise.all([this.userFile.read(), this.projectFile.read()]);
    return {'built-in': user?.builtIn ?? {}, activeDays: user?.activeDays ?? [], user: user?.skills ?? {}, project: project?.skills ?? {},
      seen: {user: user?.seen ?? {}, project: project?.seen ?? {}}, archive: {user: user?.archive ?? {}, project: project?.archive ?? {}},
      sessions: {user: user?.sessions ?? {}, project: project?.sessions ?? {}}};
  }
}
