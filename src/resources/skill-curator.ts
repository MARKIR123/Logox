/**
 * The skill curator: skills nobody uses for a long time are moved out of the way instead of crowding the prompt, and are never deleted.
 * Idle time counts active days (days with a session, `SkillUsage.recordDay`), not calendar days: after `STALE_ACTIVE_DAYS` without a use a
 * skill is stale (shown as such in `/skills` only), after `ARCHIVE_ACTIVE_DAYS` it moves to `<skill root>/.archive/<same relative path>`.
 * A skill that was never used starts its clock the day it is first seen; pinned, package-owned and command-bound skills are exempt from
 * automatic archiving (never from the person's own retirement or restore).
 */
import {relative, isAbsolute} from 'node:path';
import type {Resources, SkillResource} from './manager.js';
import {archiveSkillFile, moveSkillScope, PERSONAL_FOLDERS, restoreSkillFile, SHARED_FOLDER, splitArchived} from './skill-archive.js';
import {activeDaysSince, dayOf, type SkillScope, type SkillUsage} from './skill-usage.js';

/** Active days without a use before a skill is marked stale. */
export const STALE_ACTIVE_DAYS = 14;
/** Further active days (after stale) before a stale skill is archived. */
export const STALE_TO_ARCHIVE_ACTIVE_DAYS = 16;
/** Active days without a use before a skill is archived (14 + 16). */
export const ARCHIVE_ACTIVE_DAYS = STALE_ACTIVE_DAYS + STALE_TO_ARCHIVE_ACTIVE_DAYS;
/** The restore count at which the person is advised to pin the skill. */
export const PIN_SUGGESTION_RESTORES = 2;

export interface CuratorRun {
  /** Names archived by this run. */
  readonly archived: readonly string[];
  /** Names that are stale (idle for `STALE_ACTIVE_DAYS` or more, not yet archived). */
  readonly stale: readonly string[];
  /** Names whose idle clock started in this run. */
  readonly seen: readonly string[];
  /** Archive moves that failed (never fatal). */
  readonly failed: readonly string[];
}
export interface SkillRestored {readonly skill: SkillResource; readonly restores: number; readonly pinSuggested: boolean}
export interface SkillCuratorOptions {
  readonly usage: SkillUsage;
  readonly resources: Resources;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

const inside = (root: string, path: string) => {const rel = relative(root, path); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);};
const later = (a: string | undefined, b: string | undefined) => a === undefined ? b : b === undefined ? a : a > b ? a : b;

export class SkillCurator {
  private readonly now: () => number;
  private staleNames: ReadonlySet<string> = new Set();
  /** `<scope>:<name>` of the skills the person retired, as of the last run, retire or restore. */
  private retiredKeys: ReadonlySet<string> = new Set();
  /** Called after every restore; the application turns the pin suggestion into a notice. */
  onRestored: ((info: SkillRestored) => void) | undefined;
  constructor(private readonly options: SkillCuratorOptions) {this.now = options.now ?? Date.now;}

  /** Skills marked stale as of the last run (and still live): shown in `/skills`, nowhere else. */
  stale(): ReadonlySet<string> {return this.staleNames;}

  /** True when the person retired this archived skill in `/skills`: only an explicit restore brings it back. */
  isRetired(scope: SkillScope, name: string): boolean {return this.retiredKeys.has(scope + ':' + name);}
  private noteRetired(scope: SkillScope, name: string, retired: boolean): void {
    const next = new Set(this.retiredKeys);
    if (retired) next.add(scope + ':' + name); else next.delete(scope + ':' + name);
    this.retiredKeys = next;
  }
  private async scopeOf(path: string): Promise<{readonly scope: SkillScope; readonly root: string} | undefined> {
    const roots = await this.options.usage.roots();
    return inside(roots.user, path) ? {scope: 'user', root: roots.user} : inside(roots.project, path) ? {scope: 'project', root: roots.project} : undefined;
  }

  /** Archived skills as of the last reload, minus those restored since. */
  archived(): readonly SkillResource[] {return this.options.resources.archived();}

  /**
   * Once per session start, after `recordDay`: starts the idle clock of newly seen skills, marks stale ones and archives the ones idle for
   * `ARCHIVE_ACTIVE_DAYS`. Reloads the resources when something moved, so the session's prompt starts without the archived skills.
   */
  async run(): Promise<CuratorRun> {
    const {usage, resources} = this.options;
    const [roots, stored] = await Promise.all([usage.roots(), usage.usage()]);
    const today = dayOf(this.now());
    const scopeOf = (path: string): SkillScope | undefined => inside(roots.user, path) ? 'user' : inside(roots.project, path) ? 'project' : undefined;
    const seen: Record<SkillScope, string[]> = {user: [], project: []};
    const toArchive: {skill: SkillResource; scope: SkillScope; root: string}[] = [], stale: string[] = [];
    // A live command names its skill (`skill:` in `.logox/commands/`) and resolves it by name, so archiving the skill would silently drop
    // the command from help and completion. The binding guards automatic archiving only: the idle clock runs on, and the person's
    // explicit retirement or restore is untouched.
    const snapshot = resources.snapshot();
    const bound = new Set(snapshot.commands.flatMap(command => command.skill ? [command.skill] : []));
    for (const skill of snapshot.skills) {
      const scope = scopeOf(skill.path);
      if (!scope || skill.pinned) continue;
      const entry = stored[scope][skill.name];
      const since = later(entry?.lastUsedDay, stored.seen[scope][skill.name]);
      if (since === undefined) {seen[scope].push(skill.name); continue;}
      const idle = activeDaysSince(stored.activeDays, since);
      if (idle >= ARCHIVE_ACTIVE_DAYS && !bound.has(skill.name)) toArchive.push({skill, scope, root: roots[scope]});
      else if (idle >= STALE_ACTIVE_DAYS) stale.push(skill.name);
    }
    for (const scope of ['user', 'project'] as const) {
      if (!seen[scope].length) continue;
      await usage.update(scope, current => ({...current, seen: {...current.seen, ...Object.fromEntries(seen[scope].map(name => [name, today]))}}));
    }
    const archived: string[] = [], failed: string[] = [];
    for (const {skill, scope, root} of toArchive) {
      try {
        await archiveSkillFile(root, skill.path);
        await usage.update(scope, current => ({...current, archive: {...current.archive,
          [skill.name]: {archivedAt: this.now(), restores: current.archive[skill.name]?.restores ?? 0}}}));
        archived.push(skill.name);
      } catch (error) {
        failed.push(skill.name);
        try {this.options.onError?.(error);} catch {}
      }
    }
    this.staleNames = new Set(stale);
    this.retiredKeys = new Set((['user', 'project'] as const).flatMap(scope =>
      Object.entries(stored.archive[scope]).filter(([, record]) => record.retiredAt !== undefined).map(([name]) => scope + ':' + name)));
    if (archived.length) await resources.reload();
    return Object.freeze({archived, stale, seen: [...seen.user, ...seen.project], failed});
  }

  /**
   * Moves one live skill into `<root>/.archive/` so it can be restored later (used when the user removes a learned skill in `/anamnesis`).
   * Accepts an explicit `filePath` so a skill created mid-session before `/reload` can also be archived; reloads resources afterwards.
   */
  async archive(name: string, filePath?: string): Promise<{readonly name: string; readonly scope: SkillScope; readonly path: string}> {
    const {usage, resources} = this.options;
    const wanted = name.trim().toLowerCase();
    const targetPath = filePath ?? resources.snapshot().skills.find(item => item.name === wanted)?.path;
    if (!targetPath) throw new Error('No live skill named ' + name);
    const roots = await usage.roots();
    const scope: SkillScope | undefined = inside(roots.user, targetPath) ? 'user' : inside(roots.project, targetPath) ? 'project' : undefined;
    if (!scope) throw new Error('Skill is outside the user and project skill roots: ' + targetPath);
    const archivedPath = await archiveSkillFile(roots[scope], targetPath);
    await usage.update(scope, current => ({...current, archive: {...current.archive,
      [wanted]: {archivedAt: this.now(), restores: current.archive[wanted]?.restores ?? 0}}}));
    await resources.reload();
    return {name: wanted, scope, path: archivedPath};
  }

  /**
   * The person retires a live skill in `/skills`: it moves into `<root>/.archive/` like an idle one, and its record carries `retiredAt`, so
   * neither the Skill tool nor `/<name>` restores it; only `restore(name, {explicit: true})` does. `path` names the exact skill file.
   */
  async retire(name: string, path: string): Promise<{readonly name: string; readonly scope: SkillScope; readonly path: string}> {
    const {usage, resources} = this.options;
    const wanted = name.trim().toLowerCase();
    // `liveSkills`, not the load's snapshot: a skill restored this session is live and manageable at once.
    const live = resources.liveSkills().find(item => item.name === wanted);
    if (!live || relative(live.path, path) !== '') throw new Error('No live skill named ' + name + ' at ' + path);
    const where = await this.scopeOf(path);
    if (!where) throw new Error('Only user and project skills can be retired; built-in skills stay');
    const archivedPath = await archiveSkillFile(where.root, path);
    const at = this.now();
    await usage.update(where.scope, current => ({...current, archive: {...current.archive,
      [wanted]: {archivedAt: at, restores: current.archive[wanted]?.restores ?? 0, retiredAt: at}}}));
    this.noteRetired(where.scope, wanted, true);
    await resources.reload();
    return {name: wanted, scope: where.scope, path: archivedPath};
  }

  /**
   * Moves a live project skill between one actor's folder and `public/` (`to` is `public` to share it with every actor, or the actor ID to
   * make it that actor's own again). Only the project skill root takes part: user and built-in skills, skills whose frontmatter names
   * `actors:`, links and existing targets are refused (`moveSkillScope`). Reloads resources so every actor sees the change at once.
   */
  async move(name: string, path: string, to: string): Promise<{readonly name: string; readonly path: string}> {
    const {usage, resources} = this.options;
    const wanted = name.trim().toLowerCase();
    if (to !== SHARED_FOLDER && !PERSONAL_FOLDERS.includes(to)) throw new Error('Skills can only be personal to logox, kalon, techne or aletheia');
    // `liveSkills`, not the load's snapshot: a skill restored this session is live and manageable at once.
    const live = resources.liveSkills().find(item => item.name === wanted);
    if (!live || relative(live.path, path) !== '') throw new Error('No live skill named ' + name + ' at ' + path);
    const roots = await usage.roots();
    if (!inside(roots.project, path)) throw new Error('Only project skills can be shared or made personal; user and built-in skills stay where they are');
    const moved = await moveSkillScope(roots.project, path, to);
    await resources.reload();
    return {name: wanted, path: moved};
  }

  /**
   * Moves an archived skill back, resets its idle clock and counts the restore. The skill is usable at once; the prompt lists it again
   * after the next reload. Throws when no such archived skill exists or something already stands at its place.
   */
  async restore(name: string, options: {readonly explicit?: boolean} = {}): Promise<SkillResource> {
    const {usage, resources} = this.options;
    const wanted = name.trim().toLowerCase();
    const found = resources.archived().find(item => item.name === wanted);
    if (!found) throw new Error('No archived skill named ' + name);
    if (resources.snapshot().skills.some(item => item.name === wanted)) throw new Error('A live skill named ' + wanted + ' already exists');
    const root = splitArchived(found.path)?.root, roots = await usage.roots();
    const scope: SkillScope = root !== undefined && relative(roots.user, root) === '' ? 'user' : 'project';
    // A retired skill stays retired until the person restores it in `/skills`: a Skill load or `/<name>` never brings it back.
    if (!options.explicit) {
      const record = (await usage.usage()).archive[scope][wanted];
      if (record?.retiredAt !== undefined || this.isRetired(scope, wanted)) throw new RetiredSkillError(wanted);
    }
    const path = await restoreSkillFile(found.path);
    const restored: SkillResource = Object.freeze({...found, path});
    let restores = 0;
    const day = dayOf(this.now());
    await usage.update(scope, current => {
      restores = (current.archive[wanted]?.restores ?? 0) + 1;
      return {...current, seen: {...current.seen, [wanted]: day}, archive: {...current.archive, [wanted]: {restores}}};
    });
    this.noteRetired(scope, wanted, false);
    resources.adopt(restored);
    const info: SkillRestored = {skill: restored, restores, pinSuggested: restores >= PIN_SUGGESTION_RESTORES};
    try {this.onRestored?.(info);} catch {}
    return restored;
  }
}

/** Raised when something other than the person's explicit `/skills` restore tries to bring back a skill they retired. */
export class RetiredSkillError extends Error {
  constructor(readonly skill: string) {super('Skill ' + skill + ' is retired; restore it from /skills');}
}
