/**
 * Anamnesis wiring of one session: the memory store and its static prompt section, the watermarks beside the journals, the model it runs on,
 * the two automatic switches (user preference over config), the usage it is charged to, and the idle service with its interval.
 * `application.ts` calls `createAnamnesis` once and exposes `api` to commands and the `/anamnesis` page; `lifecycle` is what the container drives.
 */
import {dirname, join} from 'node:path';
import {z} from 'zod';
import type {ActorCatalog} from '../actors/catalog.js';
import type {ActorModel} from '../actors/definitions.js';
import {ANAMNESIS_ID, anamnesisModel, bindAnamnesisModel, resolveModel, type AnamnesisModel} from '../anamnesis/model.js';
import {MemoryStore, type MemoryRecord, type MemoryScope} from '../anamnesis/memory.js';
import {type HarvestParts, type HarvestReport, type HarvestSource} from '../anamnesis/harvest.js';
import {computeAnamnesisOverview, readProjectNotices, readProjectUsageRecords} from '../anamnesis/overview.js';
import {LearnedReadState, memoryReadKey, skillReadKey} from '../anamnesis/read-state.js';
import {SkillStore, type LearnedSkillRecord} from '../anamnesis/skills.js';
import type {AnamnesisOverview} from '../runtime/anamnesis-view.js';
import type {NoticeInput, ReadNotice} from '../runtime/notices.js';
import {builtinSkillsRoot, type Resources} from '../resources/manager.js';
import type {SkillUsage} from '../resources/skill-usage.js';
import {AnamnesisRunner} from '../anamnesis/runner.js';
import {Anamnesis, type RunKind, type RunResult} from '../anamnesis/service.js';
import {WatermarkStore} from '../anamnesis/watermark.js';
import type {Config} from '../config/config.js';
import {StateFile} from '../config/model-preferences.js';
import type {CliffPlan, ContextManager} from '../context/manager.js';
import {HarvestTiming, type HarvestRun} from '../kernel/harvest-timing.js';
import type {KeepAliveTarget, KeepAliveWho} from '../kernel/cache-keepalive.js';
import {memorySection} from '../prompts/memory.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {Provider} from '../runtime/messages.js';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {HistoryEntry, Journal} from '../store/journal.js';
import {MemoryRecall} from '../anamnesis/recall.js';

/** Harvests that finish within this long of each other share one notice. */
export const NOTICE_COALESCE_MS = 3000;
/** Test and embedding hooks. */
export interface AnamnesisAppOptions {
  wall?: () => number;
  /** A headless run: no automatic harvest (a manual `runNow` still works). */
  disabled?: boolean;
  /** `YYYY-MM-DD` shown to the dream as today. */
  today?: () => string;
  /** Per-request memory recall in place of the listed records (`anamnesis/recall.ts`); on in the interactive app, off by default for embedders and tests. */
  recall?: boolean;
}
export interface AnamnesisSettings {recap: boolean; dream: boolean}
const settingsSchema = z.strictObject({version: z.literal(1), recap: z.boolean().optional(), dream: z.boolean().optional()});

export interface AnamnesisAppDeps {
  renameTitle?: import('../anamnesis/service.js').RenameTitle | undefined;
  session: string; cwd: string; homeDir: string; stateDir: string;
  /** Project data directory (`~/.logox/projects/<key>/`), where `anamnesis-read.json` lives; defaults to `dirname(stateDir)`. */
  dataDir?: string | undefined;
  config: Config;
  store: RuntimeStore; journal: Journal; actors: ActorCatalog; registry: ProviderRegistry;
  /** The application's provider override (tests); requests go through it. */
  provider?: Provider | undefined;
  /** The foreground works: tasks, compaction, reload or a model save. */
  busy(): boolean;
  settled(who: KeepAliveWho): boolean;
  configureMeter(ownerId: string): Promise<void>;
  contexts: ContextManager;
  /** Posts a persistent read notice (the harvest's `Harvested 23:39 · recap · 2 memories`); the board exists after this module is built, so it is only called later. */
  postNotice(input: NoticeInput): void;
  /** Dismisses one persistent read notice (used to clear a harvest notice once all items it introduced are read). */
  dismissNotice?(id: string): void;
  /** Live read notices of the current session (for harvest notice auto-clear and Overview figures). */
  sessionNotices?(): readonly ReadNotice[];
  /** Project skill usage store: supplies reuse evidence and use counts for learned skills. */
  skillUsage?: SkillUsage | undefined;
  /** Project resources & curator: reloads skills after edit/promote/demote and archives learned skills on delete. */
  resources?: Resources | undefined;
  options?: AnamnesisAppOptions | undefined;
}
const clock = (at: number): string => {const date = new Date(at); return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');};

export async function createAnamnesis(deps: AnamnesisAppDeps) {
  const {session, cwd, homeDir, stateDir, config, store, journal, actors, registry, contexts} = deps, options = deps.options ?? {};
  const dataDir = deps.dataDir ?? dirname(stateDir);
  const memory = new MemoryStore(cwd, homeDir);
  const readState = new LearnedReadState(dataDir, options.wall);
  const watermarks = new WatermarkStore(join(stateDir, 'sessions', session));
  const preferenceFile = new StateFile(join(homeDir, '.logox', 'anamnesis.json'), settingsSchema);
  let preferences: z.infer<typeof settingsSchema> | undefined;
  try {preferences = await preferenceFile.read();} catch {preferences = undefined;}
  const settings = (): AnamnesisSettings => ({recap: preferences?.recap ?? config.anamnesis.recap, dream: preferences?.dream ?? config.anamnesis.dream,
  });

  // With recall (and a usable Anamnesis model) the section lists no records and never changes: records arrive per request (`recall.ts`).
  // Without it the section is read at session start, on /reload and after a user edit (`refreshMemory`, which every actor then sees), and kept
  // per actor: each actor's copy changes only when its own prompt cache has expired (`memoryPromptFor`), so a warm cache is never broken.
  const folders = {project: memory.dirFor('project'), user: memory.dirFor('user')};
  const recallSection = memorySection({projectMemoryDir: folders.project, userMemoryDir: folders.user, records: [], recall: true});
  let section = '', recallReady = false;
  const shown = new Map<string, string>();
  type IndexEntry = import('../commands/workbench-model.js').WorkbenchMemory;
  let memoryIndex: IndexEntry[] = [];
  const rebuild = async () => {
    let records: readonly MemoryRecord[] = [];
    try {records = await memory.list();} catch {records = [];}
    // Index only public metadata. Never pass memory bodies or file paths to command pages.
    memoryIndex = records.map(record => {
      const {scope, type, name, learnedAt, learnedBy, reason, provenance, recordedAt, visibleScope} = record;
      const date = recordedAt ?? learnedAt;
      return {scope, type, name, ...(learnedBy ? {learnedBy} : {}), ...(date ? {date} : {}),
        ...(reason ? {reason} : {}), ...(provenance ? {provenance} : {}),
        ...(visibleScope ? {visibleScope} : {})};
    });
    section = memorySection({projectMemoryDir: folders.project, userMemoryDir: folders.user, records});
  };
  const refreshMemory = async () => {
    await rebuild(); shown.clear();
    recallReady = options.recall === true && await resolveModel(registry, actors.modelStorage, deps.provider).then(() => true, () => false);
  };
  await refreshMemory();
  const recall = new MemoryRecall({memory, model: () => resolveModel(registry, actors.modelStorage, deps.provider),
    charge: async (usage, identity) => {
      await deps.configureMeter(ANAMNESIS_ID);
      contexts.meter({sessionId: session, ownerId: ANAMNESIS_ID}).chargeUsage(usage, identity, 'anamnesis');
    }});

  // Usage lands on the meter of the owner `anamnesis` (restored from the usage ledger like any other owner), so `/usage` lists it.
  void deps.configureMeter(ANAMNESIS_ID).catch(() => {});
  const skills = new SkillStore(
    {user: join(homeDir, '.logox', 'skills'), project: join(cwd, '.logox', 'skills'), builtin: builtinSkillsRoot(), cwd},
    options.today,
    deps.skillUsage ? {
      sessions: name => deps.skillUsage!.sessionsFor('project', name),
      recordSession: (name, sessionId) => deps.skillUsage!.recordSession('project', name, sessionId),
    } : undefined,
  );
  const runner = new AnamnesisRunner({
    sessionId: session, cwd, journal, memory, watermarks,
    owners: async () => [DIRECTOR_ID, ...actors.list().map(actor => actor.id), ...(await journal.activeTasks(session)).map(task => task.ownerId)],
    model: () => resolveModel(registry, actors.modelStorage, deps.provider),
    charge: async (usage, identity) => {
      await deps.configureMeter(ANAMNESIS_ID);
      contexts.meter({sessionId: session, ownerId: ANAMNESIS_ID}).chargeUsage(usage, identity, 'anamnesis');
    },
    // A harvest rides the harvested actor's own request, so its tokens belong to that actor's meter, in a category of their own.
    cacheClock: contexts.cacheClock,
    chargeHarvest: async (usage, identity, ownerId) => {
      await deps.configureMeter(ownerId);
      contexts.meter({sessionId: session, ownerId}).chargeUsage(usage, identity, 'harvest');
    },
    skills,
    stageFold: async (ownerId, plan, text, request, touchedAt) => {
      const staged = await contexts.stageFold({sessionId: session, ownerId}, plan, text, request, touchedAt);
      return staged && {before: staged.before, after: staged.after, window: staged.window};
    },
    ...(options.today ? {today: options.today} : {}),
  });
  // The harvest of one actor's last request (see `anamnesis/harvest.ts`): `harvest` owns its timing, `service` its runs and cards.
  const harvest: HarvestTiming = new HarvestTiming({
    clock: contexts.cacheClock, settled: deps.settled,
    start: (who, target) => startHarvest(who, target),
  });
  const nameOf = (ownerId: string) => actors.find(ownerId)?.name ?? ownerId;
  // Harvests that finish close together share one notice (replaced by id): `Harvested 23:39 · Logox, Techne · recap · 3 memories · 1 skill · compacted 52% → 21%  [Keep full context]`.
  type FoldStatus = 'pending' | 'applied' | 'kept' | 'discarded' | 'restored';
  interface Finished {report: HarvestReport; runId: string; fold?: {status: FoldStatus; before: number; after: number; window: number}}
  interface Group {id: string; last: number; items: Finished[]}
  let group: Group | undefined;
  /** The harvest that staged the latest cliff compaction of each actor: its notice follows the fold's fate. */
  const folds = new Map<string, {item: Finished; group: Group}>();
  const render = (current: Group, at: number): void => {
    const items = current.items, names = [...new Set(items.map(item => item.report.ownerName))], many = names.length > 1;
    const changes = items.flatMap(item => item.report.changes), learned = items.flatMap(item => item.report.skills);
    const memoryIds = [...new Set(changes.map(change => change.scope + '/' + change.name))];
    const skillIds = [...new Set(learned.map(change => change.name.toLowerCase()))];
    const memoryCounts = {
      created: changes.filter(change => change.kind === 'created').length,
      updated: changes.filter(change => change.kind === 'updated').length,
      deleted: changes.filter(change => change.kind === 'deleted').length,
    };
    const skillCounts = {
      created: learned.filter(change => change.kind === 'created').length,
      patched: learned.filter(change => change.kind === 'patched').length,
      promoted: learned.filter(change => change.kind === 'promoted').length,
    };
    const recap = items.find(item => item.report.recap);
    const count = (n: number, one: string, more: string) => n + ' ' + (n === 1 ? one : more);
    const folded = items.filter(item => item.fold), several = folded.length > 1;
    const percent = (tokens: number, window: number) => Math.round(tokens / window * 100) + '%';
    const foldParts = folded.flatMap(item => {
      const fold = item.fold!, who = several ? ' (' + item.report.ownerName + ')' : '', label = (several ? item.report.ownerName + ' ' : '') + 'compacted ' + percent(fold.before, fold.window) + ' → ' + percent(fold.after, fold.window);
      const button = (text: string, op: 'keep' | 'restore') => ({text: text + who, button: true as const, action: {kind: 'command' as const, name: 'fold', args: op + ' ' + item.report.owner}});
      if (fold.status === 'pending') return [{text: label}, button('Keep full context', 'keep')];
      if (fold.status === 'applied') return [{text: label}, button('Restore full context', 'restore')];
      return [{text: (several ? item.report.ownerName + ': ' : '') + (fold.status === 'kept' ? 'full context kept' : fold.status === 'restored' ? 'full context restored' : 'compaction not applied')}];
    });
    deps.postNotice({kind: 'read', tone: 'info', id: current.id, parts: [
      {text: 'Harvested ' + clock(at)},
      ...(many || items.some(item => !isDirector(item.report.owner)) ? [{text: names.join(', ')}] : []),
      ...(recap ? [{text: 'recap', action: {kind: 'jump-activity' as const, activityId: recap.runId}}] : []),
      ...(memoryIds.length ? [{text: count(memoryIds.length, 'memory', 'memories'), action: {kind: 'open-anamnesis' as const, tab: 'memory' as const, items: memoryIds, counts: memoryCounts}}] : []),
      ...(skillIds.length ? [{text: count(skillIds.length, 'skill', 'skills'), action: {kind: 'open-anamnesis' as const, tab: 'skills' as const, items: skillIds, counts: skillCounts}}] : []),
      ...foldParts]});
  };
  const maybeClearHarvestNotices = async (): Promise<void> => {
    const active = (deps.sessionNotices?.() ?? []).filter(notice => notice.id.startsWith('harvest:'));
    if (!active.length) return;
    const [seen, memories, learned] = await Promise.all([readState.readSet(), memory.list(), skills.listLearned()]);
    const liveMemories = new Set(memories.map(record => record.scope + '/' + record.name));
    const liveSkills = new Set(learned.map(skill => skill.name.toLowerCase()));
    for (const notice of active) {
      let tracked = 0, hasUnread = false;
      for (const part of notice.parts) {
        if (part.action?.kind !== 'open-anamnesis') continue;
        const introduced = part.action.counts
          ? (part.action.tab === 'memory'
            ? (part.action.counts.created ?? 0) + (part.action.counts.updated ?? 0)
            : (part.action.counts.created ?? 0) + (part.action.counts.patched ?? 0) + (part.action.counts.promoted ?? 0))
          : part.action.items.length;
        if (introduced <= 0) continue;
        tracked += introduced;
        for (const id of part.action.items) {
          if (part.action.tab === 'memory') {
            const slash = id.indexOf('/');
            if (slash <= 0 || !liveMemories.has(id)) continue;
            const scope = id.slice(0, slash) as MemoryScope, name = id.slice(slash + 1);
            if (!seen.has(memoryReadKey(scope, name))) {hasUnread = true; break;}
          } else {
            const lower = id.toLowerCase();
            if (!liveSkills.has(lower)) continue;
            if (!seen.has(skillReadKey(lower))) {hasUnread = true; break;}
          }
        }
        if (hasUnread) break;
      }
      if (tracked > 0 && !hasUnread) deps.dismissNotice?.(notice.id);
    }
  };
  const announce = (finished: Finished, startedAt: number): void => {
    const {report} = finished;
    if (!report.recap && !report.changes.length && !report.skills.length && !report.fold) return;
    if (!group || report.at - group.last > NOTICE_COALESCE_MS) group = {id: 'harvest:' + session + ':' + startedAt, last: report.at, items: []};
    if (report.fold) finished.fold = {status: 'pending', ...report.fold};
    group.items.push(finished); group.last = report.at;
    if (finished.fold) folds.set(report.owner, {item: finished, group});
    // Any harvest that created, updated, patched or promoted items marks them unread (queued behind `readState.idle()`) before posting the single harvest notice.
    const learnedMemories = report.changes.filter(change => change.kind === 'created' || change.kind === 'updated');
    const learnedSkills = report.skills;
    if (learnedMemories.length || learnedSkills.length) {
      const unreadKeys = [
        ...learnedMemories.map(change => memoryReadKey(change.scope, change.name)),
        ...learnedSkills.map(change => skillReadKey(change.name)),
      ];
      void readState.markUnread(unreadKeys).catch(() => {});
    }
    render(group, report.at);
  };
  // The context manager tells what became of a staged compaction; the notice that offered it changes its button.
  contexts.foldListener = (identity, event) => {
    const entry = folds.get(identity.ownerId);
    if (!entry?.item.fold || event === 'staged') return;
    entry.item.fold.status = event;
    render(entry.group, entry.item.report.at);
  };
  /** One harvest or manual fork in flight as the timing sees it: `finished` also posts the notice. */
  const follow = (started: {runId: string; done: Promise<RunResult>}, startedAt: number): HarvestRun => ({
    cancel: () => service.cancel(started.runId),
    finished: started.done.then(result => {
      if (result.status !== 'completed') return false;
      if (result.outcome.harvest) announce({report: result.outcome.harvest, runId: started.runId}, startedAt);
      return true;
    }, () => false),
  });
  const sourceOf = (target: KeepAliveTarget, parts: HarvestParts, owner: string, fold?: CliffPlan, activityId?: string): HarvestSource | undefined =>
    target.reply && !target.reply.toolCalls?.length ? {request: target.request, reply: target.reply, provider: target.provider, model: target.model, parts, owner, ownerName: nameOf(owner), ...(activityId ? {activityId} : {}), ...(fold ? {fold} : {})} : undefined;
  async function startHarvest(who: KeepAliveWho, target: KeepAliveTarget): Promise<HarvestRun | undefined> {
    const current = settings();
    if (options.disabled || (!current.recap && !current.dream)) return undefined;
    const parts = await runner.harvestParts({recap: current.recap, memory: current.dream}, who.ownerId);
    // The overview of the older closed rounds rides along when the setting is on, the context is large enough and no peer work is pending (never otherwise).
    const fold = parts.recap || parts.memory ? await contexts.cliffPlan({sessionId: session, ownerId: who.ownerId}, target.request) : undefined;
    const source = parts.recap || parts.memory ? sourceOf(target, fold ? {...parts, compaction: true} : parts, who.ownerId, fold, who.activityId) : undefined;
    const started = source && service.startHarvest(source);
    return started ? follow(started, target.startedAt) : undefined;
  }
  const service = new Anamnesis(session, store, runner, deps.busy, {renameTitle: deps.renameTitle, ...(options.wall ? {wall: options.wall} : {})});

  const api = {
    applyTitle: (runId: string) => service.applyTitle(runId),
    /** Starts a run now; throws while tasks run. `done` settles with the outcome and never rejects. While the Director's cache is warm it forks its request, otherwise it reads the transcript. */
    runNow(kind: RunKind): {runId: string; done: Promise<RunResult>} {
      const warm = harvest.warm(session, DIRECTOR_ID);
      const dream = kind === 'dream', source = warm && sourceOf(warm.target, {recap: kind === 'recap', memory: dream, skills: dream}, DIRECTOR_ID, undefined, warm.who.activityId);
      if (!warm || !source) return service.runNow(kind);
      const started = service.runNow(kind, source);
      harvest.follow(warm.who, follow(started, warm.target.startedAt));
      return started;
    },
    /** The kind running now, if any. */
    running: (): RunKind | undefined => service.running(),
    /** Every record of both folders, project first, then by name. */
    memories: (): Promise<readonly MemoryRecord[]> => memory.list(),
    /** Learned skills only (`origin: learned`, project and user roots), project first then by name. */
    learnedSkills: (): Promise<readonly LearnedSkillRecord[]> => skills.listLearned(),
    /** Use counts per scope (`skill-usage.json` for project, `.usage.json` for user). */
    async skillUseCounts(): Promise<{readonly project: Readonly<Record<string, number>>; readonly user: Readonly<Record<string, number>>}> {
      if (!deps.skillUsage) return {project: {}, user: {}};
      const stored = await deps.skillUsage.usage();
      const counts = (entries: Readonly<Record<string, {readonly count: number}>>) =>
        Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.count]));
      return {project: counts(stored.project), user: counts(stored.user)};
    },
    /** Read state keys stored in `<project data>/anamnesis-read.json`. */
    readSet: (): Promise<ReadonlySet<string>> => readState.readSet(),
    /** Path of the project-local read-state file (never in the project tree). */
    readStatePath: readState.path,
    /** Marks a memory (`<scope>/<name>`) or learned skill (`<name>`) read and clears any harvest notice whose items are all read. */
    async markRead(kind: 'memory' | 'skill', id: string): Promise<void> {
      if (kind === 'memory') {
        const slash = id.indexOf('/');
        if (slash <= 0) return;
        const scope = id.slice(0, slash) as MemoryScope, name = id.slice(slash + 1);
        await readState.markRead(memoryReadKey(scope, name));
      } else {
        await readState.markRead(skillReadKey(id.toLowerCase()));
      }
      await maybeClearHarvestNotices();
    },
    /** Deletes one record file; false when it did not exist. Rebuilds the prompt section so edits/deletes take effect. */
    async forget(scope: MemoryScope, name: string): Promise<boolean> {
      const removed = await memory.delete(name, scope);
      if (removed) {
        await readState.markUnread([memoryReadKey(scope, name)]).catch(() => {});
        await maybeClearHarvestNotices();
      }
      return removed;
    },
    /** Archives a learned skill via the curator so it can be restored later from `/skills` or `Skill` search. */
    async archiveSkill(name: string, filePath?: string): Promise<{readonly name: string; readonly scope: 'user' | 'project'; readonly path: string}> {
      const curator = deps.resources?.curator;
      if (!curator) throw new Error('Skill archive is not available.');
      const archived = await curator.archive(name, filePath);
      await readState.markUnread([skillReadKey(archived.name)]).catch(() => {});
      await maybeClearHarvestNotices();
      return archived;
    },
    /** User-initiated promote (project → user): moves a project memory record into user memory and reloads the cached prompt section. */
    async promoteMemory(name: string): Promise<{readonly ok: boolean; readonly message: string}> {
      const outcome = await memory.promoteByUser(name);
      if (typeof outcome === 'string') return {ok: false, message: outcome};
      const seen = await readState.readSet();
      if (seen.has(memoryReadKey('project', outcome.name))) {
        await readState.markRead(memoryReadKey('user', outcome.name)).catch(() => {});
        await readState.markUnread([memoryReadKey('project', outcome.name)]).catch(() => {});
      }
      await refreshMemory();
      await maybeClearHarvestNotices();
      return {ok: true, message: 'Promoted ' + outcome.name + ' to user memory.'};
    },
    /** User-initiated demote (user → project): moves a user memory record back into this project's memory and reloads the cached prompt section. */
    async demoteMemory(name: string): Promise<{readonly ok: boolean; readonly message: string}> {
      const outcome = await memory.demoteByUser(name);
      if (typeof outcome === 'string') return {ok: false, message: outcome};
      const seen = await readState.readSet();
      if (seen.has(memoryReadKey('user', outcome.name))) {
        await readState.markRead(memoryReadKey('project', outcome.name)).catch(() => {});
        await readState.markUnread([memoryReadKey('user', outcome.name)]).catch(() => {});
      }
      await refreshMemory();
      await maybeClearHarvestNotices();
      return {ok: true, message: 'Demoted ' + outcome.name + ' to project memory.'};
    },
    /** User-initiated promote (project → user): bypasses harvest reuse gate, still refuses bodies naming project paths. */
    async promoteSkill(name: string): Promise<{readonly ok: boolean; readonly message: string}> {
      const outcome = await skills.promoteByUser(name);
      if (typeof outcome === 'string') return {ok: false, message: outcome};
      await deps.resources?.reload().catch(() => {});
      return {ok: true, message: 'Promoted ' + outcome.name + ' to user skills.'};
    },
    /** User-initiated demote (user → project): moves a learned user skill back into this project's library. */
    async demoteSkill(name: string): Promise<{readonly ok: boolean; readonly message: string}> {
      const outcome = await skills.demoteByUser(name);
      if (typeof outcome === 'string') return {ok: false, message: outcome};
      await deps.resources?.reload().catch(() => {});
      return {ok: true, message: 'Demoted ' + outcome.name + ' to project skills.'};
    },
    /** Reloads memory indexes and cached prompt section after an external edit. */
    async reloadMemory(): Promise<void> {
      await memory.rebuildIndex('project').catch(() => {});
      await memory.rebuildIndex('user').catch(() => {});
      await refreshMemory();
    },
    /** Reloads skills in `Resources` after an external edit. */
    async reloadSkills(): Promise<void> {
      await deps.resources?.reload();
    },
    /** Derives the project-level Anamnesis Overview figures from existing stores, usage ledgers and notices. */
    async overview(): Promise<AnamnesisOverview> {
      const [memories, learnedSkills, archivedLearned, readKeys, storedUsage, projectUsage, notices] = await Promise.all([
        memory.list(),
        skills.listLearned(),
        skills.listArchivedLearned(),
        readState.readSet(),
        deps.skillUsage ? deps.skillUsage.usage() : Promise.resolve({activeDays: [], user: {}, project: {}, seen: {user: {}, project: {}}, archive: {user: {}, project: {}}, sessions: {user: {}, project: {}}}),
        readProjectUsageRecords(stateDir),
        readProjectNotices(stateDir, session, deps.sessionNotices?.() ?? []),
      ]);
      const sessionUsage = [...contexts.sessionMeters(session).values()].flatMap(meter => meter.usageRecords());
      const activities = store.getSnapshot().activities.filter(item => item.sessionId === session && item.kind === 'anamnesis');
      return computeAnamnesisOverview({
        memories,
        skills: learnedSkills,
        archivedLearned,
        readKeys,
        skillUsage: {project: storedUsage.project, user: storedUsage.user, sessions: storedUsage.sessions},
        sessionUsage,
        projectUsage,
        notices,
        activities,
        config,
      });
    },
    /** The two memory folders (absolute). */
    folders: (): {project: string; user: string} => ({...folders}),
    /** The binding of Anamnesis, or the Director's selection (`inherited: true`). */
    anamnesisModel: (): AnamnesisModel => anamnesisModel(registry, actors.modelStorage),
    /** Binds a model, or with `undefined` goes back to following the Director. The next transcript run uses it (a harvest uses the harvested actor's own model). */
    setAnamnesisModel: (binding: ActorModel | undefined): Promise<void> => bindAnamnesisModel(actors.modelStorage, binding),
    /** The two switches (user preference over `[anamnesis]` config): they gate the parts of an automatic harvest. */
    settings,
    /** Persists one switch in `~/.logox/anamnesis.json`; it never affects `runNow`. */
    async setAuto(kind: RunKind, enabled: boolean): Promise<void> {
      await preferenceFile.update(current => ({...current, version: 1 as const, [kind]: enabled}));
      preferences = {...preferences, version: 1, [kind]: enabled};
    },
  };
  const lifecycle = {
    /** A keystroke: nothing happens (only a sent message interrupts a run). */
    noteDraft: () => service.noteDraft(),
    foregroundSubmitted: () => service.foregroundSubmitted(),
    /** The latest memory section (session start, /reload, user edits). */
    memoryIndex: () => memoryIndex,
    memoryPrompt: () => section,
    /** The memory section for one actor's request: the fixed recall section, or a per-actor listing re-read only once its prompt cache expired. */
    async memoryPromptFor(ownerId: string, cacheExpired: boolean): Promise<string> {
      if (recallReady) return recallSection;
      if (shown.has(ownerId) && cacheExpired) await rebuild();
      if (!shown.has(ownerId) || cacheExpired) shown.set(ownerId, section);
      return shown.get(ownerId)!;
    },
    refreshMemory,
    /** Each actor has a timer at its own cache cliff. */
    harvest,
    /** The `memory-recall` context for this request of `ownerId`, when a selection for its current query has settled (see `recall.ts`). */
    recall: (ownerId: string, entries: readonly HistoryEntry[], boardPaths?: readonly string[]) => recallReady ? recall.next(ownerId, entries, boardPaths) : undefined,
    async close() {
      recall.dispose();
      harvest.dispose();
      await service.close();
    },
  };
  return {api, lifecycle};
}
export type AnamnesisApi = Awaited<ReturnType<typeof createAnamnesis>>['api'];
