import type {MemoryRecord} from '../anamnesis/memory.js';
import {windowState} from '../application-status.js';
import {mcpRegistrations} from '../extensions/runtime.js';
import {getActorScratchpadDir} from '../kernel/scratchpad.js';
import {listPrograms} from '../resources/programs.js';
import {immutable} from '../runtime/contracts.js';
import {DIRECTOR_ID} from '../runtime/director-id.js';
import {programAssetId, skillAssetId, toolAssetId, type ActorTelemetryV1, type EvalReportSummaryV1,
  type ProgramVerificationV1, type SkillTelemetryV1, type TelemetrySummaryV1, type TelemetryWindowV1} from '../runtime/workbench-contracts.js';
import type {ProgramUsage} from '../store/program-usage.js';
import type {ToolRegistry} from '../tools/registry.js';
import type {CommandContextDeps} from './command-context.js';
import {skillScope} from './ensemble-model.js';
import {rate} from './workbench-format.js';

import type {Edition} from '../store/asset-history.js';
export type {Edition};

export interface WorkbenchProviders {
  history?: (assetId: string) => Promise<readonly Edition[]>;
  telemetry?: (window: TelemetryWindowV1, skills?: readonly WorkbenchSkill[],
    onRefresh?: (pending: Promise<TelemetrySummaryV1 | undefined>) => void) => Promise<TelemetrySummaryV1 | undefined>;
  evalReports?: () => Promise<readonly EvalReportSummaryV1[]>;
}
export interface WorkbenchSources extends WorkbenchProviders {
  previousWeekSummary?(summary: TelemetrySummaryV1): TelemetrySummaryV1 | undefined;
  cwd: string;
  homeDir: string;
  toolRegistry: ToolRegistry;
  memoryIndex(): readonly WorkbenchMemory[];
}

export interface WorkbenchMemory extends Pick<MemoryRecord, 'scope' | 'name'> {
  readonly type: MemoryRecord['type'] | 'decision';
  readonly reason?: string;
  readonly provenance?: string;
  readonly date?: string;
  readonly learnedBy?: string | undefined;
  readonly visibleScope?: string;
  readonly triggerScope?: string;
  readonly visibleActors?: readonly string[];
}

interface Asset {
  readonly assetId: string;
  readonly name: string;
  readonly current?: boolean;
  readonly public?: boolean;
  readonly category?: string;
}
interface Category {readonly category: string; readonly description: string}
export interface WorkbenchTool extends Asset {
  readonly description?: string;
  readonly visibleActors?: readonly string[];
}
export interface WorkbenchSkill extends Asset {
  readonly description?: string;
  readonly learnedBy?: string;
  readonly learnedAt?: string;
  readonly scope: SkillTelemetryV1['scope'];
  readonly revision?: string;
  readonly visibleActors: readonly string[];
  /** Whose skill it is: the first member its file or folder names. Others may be allowed to use it. */
  readonly owner?: string;
  readonly pinned?: boolean;
  readonly stale?: boolean;
  readonly triggerScope?: string;
}
export interface WorkbenchProgram extends Asset {
  readonly installed: boolean;
  readonly verification: ProgramVerificationV1;
}
export type WorkbenchRun = Readonly<Pick<ProgramUsage, 'name' | 'revision' | 'returned' | 'threw' | 'blocked' | 'workers' | 'acrossSessions' | 'lastRun'>>;
export interface ActorWorkbenchSnapshot {
  readonly categories?: readonly Category[];
  readonly actorId: string;
  readonly name: string;
  readonly role: string;
  readonly model: string;
  readonly state: string;
  readonly permissions: string;
  readonly project: string;
  readonly scratchpad: string;
  readonly rules: number;
  readonly script: boolean;
  readonly tools: readonly string[];
  readonly servers: readonly {readonly name: string; readonly state: string; readonly count?: number}[];
  readonly programs: readonly WorkbenchProgram[];
  readonly runs?: readonly WorkbenchRun[];
  readonly skills: readonly WorkbenchSkill[];
  readonly archived: number;
  readonly memory: readonly WorkbenchMemory[];
  readonly telemetry?: ActorTelemetryV1;
  readonly previousWeek?: ActorTelemetryV1;
  /** Recorded changes only, without the activity totals already shown in Pulse. */
  readonly changes?: readonly string[];
  readonly highlights: readonly string[];
}
export interface TeamWorkbenchSnapshot {
  readonly categories?: readonly Category[];
  readonly toolCategories?: readonly Category[];
  readonly actors: readonly ActorWorkbenchSnapshot[];
  readonly tools: readonly WorkbenchTool[];
  readonly programs: readonly WorkbenchProgram[];
  readonly partial: boolean;
  readonly skills: readonly WorkbenchSkill[];
  readonly memory: readonly WorkbenchMemory[];
  readonly telemetry?: TelemetrySummaryV1;
  readonly previousWeek?: TelemetrySummaryV1;
  readonly reports: readonly EvalReportSummaryV1[];
  readonly reportsUnavailable?: boolean;
}

/** Only data crosses the session boundary. Absence of a snapshot is the loading frame. */
export interface WorkbenchView {
  readonly actorId: string | null;
  readonly focusActorId?: string;
  readonly assetId?: string;
  readonly snapshot?: TeamWorkbenchSnapshot;
}

type Inputs = Pick<CommandContextDeps, 'actors' | 'session' | 'permissions' | 'store' | 'taskModels' | 'tools' | 'extensions'> & WorkbenchSources;

// Only a published surface claims its refresh. Detached queries stay plain data,
// even if the cache catches up before the initial directory scan finishes.
interface WorkbenchRefresh {
  pending: Promise<TelemetrySummaryV1 | undefined>;
  project(summary: TelemetrySummaryV1): TeamWorkbenchSnapshot;
}
const refreshes = new WeakMap<TeamWorkbenchSnapshot, WorkbenchRefresh>();
export function takeWorkbenchRefresh(snapshot: TeamWorkbenchSnapshot) {
  const refresh = refreshes.get(snapshot);
  refreshes.delete(snapshot);
  return refresh;
}

function highlights(runs: readonly WorkbenchRun[] | undefined, memory: readonly WorkbenchMemory[],
  actorId: string, since: number, summary?: TelemetrySummaryV1) {
  const telemetry = summary?.actors[actorId];
  const facts: string[] = [];
  const counts: string[] = [];
  for (const skill of Object.values(summary?.assets.skills ?? {})) {
    const sessions = skill.repeatSessions?.[actorId];
    if (sessions) facts.push(skill.name + ' · same version in ' + sessions + ' sessions');
  }
  for (const item of memory) {
    if (item.learnedBy === actorId && item.date && Date.parse(item.date) >= since) {
      facts.push((item.type === 'feedback' ? 'Feedback' : 'Learned') + ' · ' + item.name);
    }
  }
  for (const item of telemetry?.topPrograms ?? []) {
    const status = summary?.assets.programs[item.assetId]?.verification.status;
    if (status === 'verified') facts.push('Verified · ' + item.name);
    else if (status === 'changed_since_check') facts.push('Changed since check · ' + item.name);
    else if (item.count > 1) counts.push(item.name + ' ×' + item.count);
  }
  for (const run of runs ?? []) {
    if (run.lastRun >= since && run.acrossSessions) facts.push('Reused across sessions · ' + run.name);
  }
  if (telemetry) {
    const calls = telemetry.topLevelNonScriptCalls + telemetry.scriptSubCalls;
    const {inputTokens, cacheReadTokens} = telemetry.usage;
    const activity = [calls ? calls + (calls === 1 ? ' call' : ' calls') : '',
      inputTokens ? rate(cacheReadTokens / inputTokens) + ' cache hit' : ''].filter(Boolean);
    if (activity.length) counts.push(activity.join(' · '));
  }
  return {changes: [...new Set(facts)], highlights: [...new Set([...facts, ...counts])]};
}

/** One bounded read per open. Skills and MCP connections are scoped in memory, so
 * capture each owner's visibility and cached counts once, before yielding to I/O.
 * No stageStatus() here: it prices the entire session for every window. */
export async function workbenchSnapshot(deps: Inputs, scan = listPrograms): Promise<TeamWorkbenchSnapshot> {
  const {cwd, homeDir, session, actors, extensions: {mcp, resources}} = deps;
  const roster = [...actors.list()].sort((a, b) => Number(b.id === DIRECTOR_ID) - Number(a.id === DIRECTOR_ID));
  const registrations = mcpRegistrations(mcp), index = resources.snapshot(), rules = index.guidelines.length;
  const stale = resources.curator?.stale(), memory = structuredClone(deps.memoryIndex());
  const localTools = new Map<string, WorkbenchTool>(), localSkills = new Map<string, WorkbenchSkill>();
  const visible = new Map<string, string[]>(), since = Date.now() - 7 * 86400000;
  const inventory = mcp.inventoryByOwner(session, roster.map(actor => actor.id));
  const toolCategories = new Map<string, string>();
  const categories = resources.categoriesFor('public', index.skills.filter(s => s.public && s.category));
  const profiles = roster.map(actor => {
    const actorId = actor.id, identity = {sessionId: session, ownerId: actorId};
    const resolved = deps.toolRegistry.resolveForActor(actorId, registrations);
    const names = resolved.map(item => item.definition.name);
    for (const {definition, metadata} of resolved) {
      const {name} = definition;
      if (name === 'mcp') continue;
      const assetId = toolAssetId(name);
      const description = (metadata.description || definition.description).replace(/\s+/g, ' ').trim();
      const ids = visible.get(assetId) ?? [];
      if (!ids.length) {
        visible.set(assetId, ids);
        const category = metadata.category;
        const hint = deps.toolRegistry.categoryDescription(category);
        if (hint) toolCategories.set(category, hint);
        localTools.set(assetId, {assetId, name, description, visibleActors: ids, category, current: true,
          public: metadata.roles === 'all'});
      }
      ids.push(actorId);
    }
    const servers = names.includes('mcp') ? inventory.get(actorId)! : [];
    const visibility = {actorId, skills: actor.skills};
    const available = resources.skillsFor(visibility);
    for (const skill of available) {
      const scope = skill.source ?? skillScope(skill.path, cwd, homeDir).scope;
      const assetId = skillAssetId(scope, skill.name);
      let ids = visible.get(assetId);
      if (!ids) {
        ids = [];
        visible.set(assetId, ids);
        localSkills.set(assetId, {assetId, name: skill.name, scope, visibleActors: ids, description: skill.description,
          current: true, public: skill.public === true, category: skill.category ?? 'core',
          ...(!skill.public && skill.actors?.[0] ? {owner: skill.actors[0]} : {}),
          ...(skill.learnedBy ? {learnedBy: skill.learnedBy} : {}), ...(skill.learnedAt ? {learnedAt: skill.learnedAt} : {}),
          ...(skill.revision ? {revision: skill.revision} : {}),
          ...(skill.pinned ? {pinned: true} : {}), ...(stale ? {stale: stale.has(skill.name)} : {})});
      }
      ids.push(actorId);
    }
    let model = '—';
    try {model = deps.taskModels.selection(identity).model;} catch { /* No selection yet. */ }
    return {actorId, name: actor.name, role: actor.title, model, state: windowState(deps.store, actorId),
      permissions: deps.permissions.mode, project: cwd, scratchpad: getActorScratchpadDir(cwd, session, actorId),
      rules, tools: names, servers, categories: resources.categoriesFor(actorId, available.filter(s => s.category)), archived: resources.archivedFor(visibility).length,
      script: names.includes('Script') && names.includes('Read')};
  });
  // Registration may narrow an all-roles declaration. Trust the effective resolution for every member.
  for (const [id, tool] of localTools) if (tool.public && tool.visibleActors?.length !== roster.length) {
    localTools.set(id, {...tool, public: false});
  }
  let pending: Promise<TelemetrySummaryV1 | undefined> | undefined;
  const [files, history, summary, evaluations] = await Promise.all([
    scan(cwd), deps.tools.programs.list().catch(() => undefined),
    deps.telemetry?.({label: '7d'}, [...localSkills.values()], job => {pending = job;}).catch(() => undefined),
    deps.evalReports ? deps.evalReports().catch(() => undefined) : [],
  ]);
  const reports = structuredClone(evaluations);
  const initial = project(summary);
  if (pending) refreshes.set(initial, {pending, project});
  return initial;

  function project(source?: TelemetrySummaryV1): TeamWorkbenchSnapshot {
    const tools = new Map(localTools), skills = new Map(localSkills);
    const telemetry = structuredClone(source), previous = source && structuredClone(deps.previousWeekSummary?.(source));
    const assets = telemetry?.assets;
    const installed = new Set(files.names);
    const programNames = new Set([...files.names, ...(history?.map(item => item.name) ?? [])]);
    for (const {assetId, name} of Object.values(assets?.tools ?? {})) if (!tools.has(assetId)) tools.set(assetId, {assetId, name, current: false});
    for (const program of Object.values(assets?.programs ?? {})) programNames.add(program.name);
    for (const {assetId, name, scope, visibleActors, stale, triggerScope} of Object.values(assets?.skills ?? {})) {
      const local = skills.get(assetId);
      skills.set(assetId, {assetId, name, scope, visibleActors, stale, current: false, ...local, ...(triggerScope ? {triggerScope} : {})});
    }
    // A top reference can arrive before its asset shard. Keep the link usable
    // without treating an actor count as team-wide evidence.
    for (const stats of Object.values(telemetry?.actors ?? {})) {
      for (const {assetId, name} of stats.topTools) if (!tools.has(assetId)) tools.set(assetId, {assetId, name, current: false});
      for (const ref of stats.topPrograms) programNames.add(ref.name);
      for (const {assetId, name} of stats.topSkills) if (!skills.has(assetId)) {
        const scope = assetId.startsWith('skill:built-in:') ? 'built-in' : assetId.startsWith('skill:project:') ? 'project' : 'user';
        skills.set(assetId, {assetId, name, scope, visibleActors: [], current: false});
      }
    }
    const programs = Array.from(programNames, (name): WorkbenchProgram => {
      const assetId = programAssetId(name);
      return {assetId, name, installed: installed.has(name), verification: assets?.programs[assetId]?.verification ?? {status: 'unknown'}};
    });
    const catalog = [...skills.values()];
    const snapshots = profiles.map((profile): ActorWorkbenchSnapshot => {
      const id = profile.actorId, stats = telemetry?.actors[id];
      const runs = history?.filter(item => item.owner === id).map(({name, revision, returned, threw, blocked, workers, acrossSessions, lastRun}) =>
        ({name, revision, returned, threw, blocked, workers, acrossSessions, lastRun}));
      const used = new Set([...(runs?.map(run => programAssetId(run.name)) ?? []), ...(stats?.topPrograms.map(item => item.assetId) ?? [])]);
      const own = programs.filter(p => used.has(p.assetId) || p.name.startsWith(id + '/') || assets?.programs[p.assetId]?.byActor?.[id]);
      const knowledge = catalog.filter(item => item.current && item.visibleActors.includes(id));
      const records = memory.filter(item => !item.visibleActors || item.visibleActors.includes(id));
      const previousWeek = previous?.actors[id];
      return {...profile, programs: own, skills: knowledge, memory: records, ...(runs ? {runs} : {}), ...(stats ? {telemetry: stats} : {}),
        ...(stats && previousWeek ? {previousWeek} : {}),
        ...highlights(runs, records, id, since, telemetry)};
    });
    return immutable({actors: snapshots, categories, toolCategories: Array.from(toolCategories, ([category, description]) => ({category, description})),
      tools: [...tools.values()], skills: catalog, programs, partial: files.partial,
      memory, ...(telemetry ? {telemetry} : {}), ...(previous ? {previousWeek: previous} : {}), reports: reports ?? [], ...(!reports ? {reportsUnavailable: true} : {})});
  }
}
