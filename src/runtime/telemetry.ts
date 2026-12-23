import {createHash} from 'node:crypto';
import {z} from 'zod';
import {estimateText, type UsageRecord} from '../context/budget.js';
import {costOf} from '../context/cost.js';
import type {HistoryEntry, TaskCheckpoint} from '../store/journal.js';
import {programRunSchema, type ProgramVerificationFact, type SettledProgramRun} from '../store/program-usage.js';
import type {SkillUsageFile, SkillScope} from '../resources/skill-usage.js';
import {canonicalToolName} from '../tools/types.js';
import {toolCallSchema, type ToolCall} from './messages.js';
import {immutable, type Step} from './contracts.js';
import type {SystemEvent} from './system-events.js';
import {
  LATENCY_HISTOGRAM_BOUNDS_V1 as bounds, programAssetId, skillAssetId, toolAssetId,
  type ActorTelemetryV1, type AssetRefCountV1, type LatencyHistogramV1, type ProgramTelemetryV1,
  type CapabilityDayV1, type ProgramVerificationV1, type SkillTelemetryV1, type TelemetryDailyPointV1, type TelemetrySummaryV1, type TelemetryWindowV1,
  type ToolTelemetryV1, type ToolDayV1, type ToolTraceV1, type UsageSummaryV1,
} from './workbench-contracts.js';

type Mutable<T> = {-readonly [K in keyof T]: T[K]};
export type Prices = Parameters<typeof costOf>[1];
export type SkillInfo = Pick<SkillTelemetryV1, 'name' | 'scope' | 'visibleActors' | 'triggerScope' | 'stale' | 'provenance'>;
export interface TelemetryQuery {
  sessionId: string;
  window?: TelemetryWindowV1;
  now: number;
  skills?: readonly SkillInfo[];
  currentRevisions?: Readonly<Record<string, string>>;
}

const count = z.number().nonnegative();
const counts = z.record(z.string(), count);
const bins = z.array(count).length(bounds.length + 1);
const outcomes = z.object({succeeded: count, failed: count, denied: count, unexecuted: count, skipped: count, timeout: count});
const programCounts = z.object({returned: count, threw: count, blocked: count, viaAutoma: count});
const totals = z.object({
  inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count,
  unpricedCalls: count, reasoningTokens: count.optional(),
  costs: z.array(z.object({currency: z.string(), estimated: count, partialCount: count, zeroCostCount: count})),
});
const actorStats = z.object({
  usage: totals.optional(), scriptBlocks: count.optional(), singleCallStreakCount: count.optional(), longestSingleCallStreak: count.optional(),
  replayedReasoningTokens: count.optional(), modelWaitMs: count.optional(), toolMs: count.optional(), compactions: count.optional(),
  offloads: count.optional(), rapidSameFileRereads: count.optional(), undoCount: count.optional(), userInterrupts: count.optional(),
  prosocheInterventions: count.optional(), reworkCount: count.optional(),
});
const recentLimit = 6;
const revision = z.string().regex(/^[0-9a-f]{64}$/).optional();
const trace = z.object({
  revision,
  time: count, outcome: outcomes.keyof(), child: z.boolean(), worker: z.boolean().optional(),
  elapsedMs: count.optional(), resultTokens: count.optional(), callId: z.string().max(256).optional(), activityId: z.string().max(256).optional(),
});
const toolStats = z.object({topLevelNonScriptCalls: count, scriptSubCalls: count, outcomes, latency: bins,
  samples: count, total: count, recent: z.array(trace).max(recentLimit)});
const daySchema = z.object({
  actors: z.record(z.string(), actorStats),
  tools: z.record(z.string(), z.record(z.string(), toolStats)),
  programs: z.record(z.string(), z.object({name: z.string(), revision: z.string(), stats: programCounts, byActor: counts, latency: bins})),
  skills: z.record(z.string(), z.object({name: z.string(), scope: z.enum(['built-in', 'user', 'project']), activations: count, lastUsed: count, byActor: counts,
    unattributed: counts.optional(), byRevision: counts.optional(), unknownRevision: count.optional(), byActorRevision: z.record(z.string(), counts).optional()})),
  dispatchSucceeded: count.optional(), dispatchFailed: count.optional(),
});
type Day = z.infer<typeof daySchema>;
type Usage = z.infer<typeof totals>;
type Stats = z.infer<typeof actorStats>;
const blankDay = (): Day => ({actors: {}, tools: {}, programs: {}, skills: {}});
const emptyUsage = (): Usage => ({inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costs: [], unpricedCalls: 0});
const emptyBins = (): number[] => Array(bounds.length + 1).fill(0);
const emptyOutcomes = () => ({succeeded: 0, failed: 0, denied: 0, unexecuted: 0, skipped: 0, timeout: 0});
const emptyProgram = () => ({returned: 0, threw: 0, blocked: 0, viaAutoma: 0});
const dayMs = 86_400_000;
const dayOf = (time: number) => Math.floor(time / dayMs);

// A JSONL cursor resumes with these few state variables, never with a copy of an argument, prompt or result.
export const shardSchema = z.object({
  days: z.record(z.string(), daySchema),
  previous: z.object({role: z.string(), time: count.optional()}).optional(), streak: count.default(0),
  lastRead: z.object({digest: z.string(), time: count}).optional(),
});
export type TelemetryShard = z.infer<typeof shardSchema>;
export type SessionShards = {sessionId: string; sources: readonly TelemetryShard[]; missingFields?: readonly string[]};
const blankShard = (): TelemetryShard => ({days: {}, streak: 0});
function getDay(shard: TelemetryShard, time?: number): Day {
  return shard.days[time === undefined ? 'unknown' : dayOf(time)] ??= blankDay();
}
function actor(day: Day, id: string): Stats {
  if (!Object.hasOwn(day.actors, id)) Object.defineProperty(day.actors, id, {value: {}, enumerable: true, configurable: true});
  return day.actors[id]!;
}
function inc(map: Record<string, number>, key: string, n = 1) {
  if (Object.hasOwn(map, key)) map[key] = map[key]! + n;
  else Object.defineProperty(map, key, {value: n, writable: true, enumerable: true, configurable: true});
}
function addBins(target: number[], source: readonly number[]) {
  source.forEach((value, i) => {target[i] = target[i]! + value;});
}
function sample(target: number[], ms: number) {
  const i = bounds.findIndex(limit => ms <= limit);
  const index = i < 0 ? bounds.length : i;
  target[index] = target[index]! + 1;
}
function histogram(values: number[]): LatencyHistogramV1 {
  const sampleCount = values.reduce((a, b) => a + b, 0);
  const percentile = (p: number) => {
    let rank = Math.ceil(p * sampleCount);
    for (const [i, n] of values.entries()) if ((rank -= n) <= 0) return bounds[i] ?? bounds.at(-1)!;
    throw new Error('Invalid histogram');
  };
  // The overflow bucket is right-censored at the last finite bound.
  return {boundsVersion: 1, counts: values, sampleCount, ...(sampleCount ? {p50Ms: percentile(.5), p95Ms: percentile(.95)} : {})};
}
export function mergeLatency(items: readonly LatencyHistogramV1[]): LatencyHistogramV1 {
  const values = emptyBins();
  for (const item of items) {
    if (item.boundsVersion !== 1 || item.counts.length !== values.length) throw new Error('Incompatible histogram bounds');
    addBins(values, item.counts);
  }
  return histogram(values);
}

function bucket(usage: Usage, currency: string) {
  let item = usage.costs.find(c => c.currency === currency);
  if (!item) {
    item = {currency, estimated: 0, partialCount: 0, zeroCostCount: 0};
    usage.costs.push(item);
  }
  return item;
}
function addUsage(into: Usage, part: Usage) {
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'unpricedCalls'] as const) into[key] += part[key];
  if (part.reasoningTokens !== undefined) into.reasoningTokens = (into.reasoningTokens ?? 0) + part.reasoningTokens;
  for (const cost of part.costs) {
    const target = bucket(into, cost.currency);
    target.estimated += cost.estimated;
    target.zeroCostCount += cost.zeroCostCount;
    target.partialCount += cost.partialCount;
  }
}
function finishUsage({reasoningTokens, ...usage}: Usage): UsageSummaryV1 {
  return {...usage, ...(reasoningTokens !== undefined ? {reasoningTokens} : {}),
    ...(usage.inputTokens ? {cacheHitRate: usage.cacheReadTokens / usage.inputTokens} : {})};
}

/** The only token ingress. Auxiliary requests are billable but do not carry the actor's preceding reasoning. */
export function usageShard(owner: string, records: readonly UsageRecord[], prices: Prices): TelemetryShard {
  const shard = blankShard();
  let carried = 0, lastInput = 0, reasoningSeen = false;
  for (const row of records) {
    const stats = actor(getDay(shard, row.time), owner);
    const usage = stats.usage ??= emptyUsage();
    usage.inputTokens += row.input;
    usage.outputTokens += row.output;
    usage.cacheReadTokens += row.cacheRead;
    usage.cacheWriteTokens += row.cacheWrite;
    if (row.reasoning !== undefined) usage.reasoningTokens = (usage.reasoningTokens ?? 0) + row.reasoning;
    const cost = costOf([row], prices);
    if (!cost?.currency) usage.unpricedCalls++;
    else {
      const b = bucket(usage, cost.currency);
      b.estimated += cost.amount;
      if (cost.partial) b.partialCount++;
      if (cost.amount === 0) b.zeroCostCount++;
    }
    if (row.category !== 'task') continue;
    if (row.input < lastInput * .8) carried = 0;
    lastInput = row.input;
    reasoningSeen ||= row.reasoning !== undefined;
    if (reasoningSeen) stats.replayedReasoningTokens = (stats.replayedReasoningTokens ?? 0) + Math.min(carried, row.input);
    carried += row.reasoning ?? 0;
  }
  return shard;
}

type Result = Pick<Step, 'state' | 'disposition' | 'toolRevision'> & {elapsedMs?: number | undefined; unexecuted?: boolean | undefined};
export function toolCallAssetId(call: ToolCall, child = false): string | undefined {
  const canonical = canonicalToolName(call.name) ?? call.name;
  if (canonical === 'Script') return;
  let assetId = '';
  if (canonical === 'mcp') {
    let args;
    try {args = JSON.parse(call.arguments);} catch {}
    const server = typeof args?.server === 'string' && args.server || '$catalog';
    const tool = args?.action === 'list' ? '$list' : args?.action === 'servers' ? '$servers' : typeof args?.tool === 'string' && args.tool || '$unknown';
    assetId = toolAssetId(canonical, server, tool);
  } else {
    // Only Script child tool names use server/method shorthand. Program
    // loads are Read calls with separate programRuns. Never parse their paths.
    const remote = child && /^([a-z0-9_][\w-]*)\/([a-z0-9_][\w-]*)$/i.exec(canonical);
    assetId = remote ? toolAssetId('mcp', remote[1], remote[2]) : toolAssetId(canonical);
  }
  return assetId;
}

function recordCall(day: Day, owner: string, call: ToolCall, result: Result, child: boolean,
  entry: {time?: number | undefined; text?: string | undefined; activityId?: string | undefined}, callId?: string) {
  const id = toolCallAssetId(call, child);
  const stats = actor(day, owner);
  if (!id) {stats.scriptBlocks = (stats.scriptBlocks ?? 0) + 1; return;}
  const actors = day.tools[id] ??= {};
  if (!Object.hasOwn(actors, owner)) Object.defineProperty(actors, owner, {enumerable: true, value: {
    topLevelNonScriptCalls: 0, scriptSubCalls: 0, outcomes: emptyOutcomes(), latency: emptyBins(), samples: 0, total: 0, recent: [],
  }});
  const t = actors[owner]!;
  if (child) t.scriptSubCalls++; else t.topLevelNonScriptCalls++;
  if (result.state === 'running' || result.state === 'queued' || result.state === 'waiting') return;
  const d = result.disposition;
  const key = d === 'denied' || d === 'skipped' || d === 'timeout' ? d : result.unexecuted || result.state === 'cancelled' ? 'unexecuted'
    : result.state === 'failed' || d === 'error' ? 'failed' : 'succeeded';
  t.outcomes[key]++;
  if (result.elapsedMs !== undefined && key !== 'unexecuted' && key !== 'skipped') sample(t.latency, result.elapsedMs);
  // Child receipts are previews, not text sent to the model. Never apportion a Script's output among them.
  const tokens = !child && entry.text !== undefined && (key === 'succeeded' || key === 'failed' || key === 'timeout')
    ? estimateText(entry.text) : undefined;
  if (tokens !== undefined) {t.samples++; t.total += tokens;}
  if (entry.time === undefined) return;
  t.recent.unshift({time: entry.time, child, outcome: key, ...(result.toolRevision ? {revision: result.toolRevision} : {}),
    ...(result.elapsedMs !== undefined ? {elapsedMs: result.elapsedMs} : {}), ...(tokens !== undefined ? {resultTokens: tokens} : {}),
    ...(callId === undefined ? {worker: true} : callId.length <= 256 ? {callId} : {}),
    ...(entry.activityId && entry.activityId.length <= 256 ? {activityId: entry.activityId} : {})});
  t.recent.sort((a, b) => b.time - a.time).splice(recentLimit);
}
function programs(day: Day, runs: readonly SettledProgramRun[] = []) {
  for (const run of runs) {
    const {name, revision} = run;
    const p = day.programs[name + ':' + revision] ??= {name, revision, stats: emptyProgram(), byActor: {}, latency: emptyBins()};
    p.stats[run.outcome]++;
    if (run.worker) p.stats.viaAutoma++;
    inc(p.byActor, run.actorId);
    sample(p.latency, run.durationMs);
  }
}
function observe(shard: TelemetryShard, entry: HistoryEntry) {
  const {ownerId, role, time, step, message} = entry;
  const day = getDay(shard, time), a = actor(day, ownerId);
  if (entry.notice?.kind === 'prosoche') a.prosocheInterventions = (a.prosocheInterventions ?? 0) + 1;
  if (message?.role === 'assistant') {
    const prev = shard.previous;
    if (prev && prev.role !== 'assistant' && prev.time !== undefined && time !== undefined) {
      const gap = time - prev.time;
      if (gap >= 0 && gap <= 600_000) a.modelWaitMs = (a.modelWaitMs ?? 0) + gap;
    }
    shard.streak = message.toolCalls?.length === 1 ? shard.streak + 1 : 0;
    a.singleCallStreakCount = (a.singleCallStreakCount ?? 0) + Number(shard.streak === 3);
    a.longestSingleCallStreak = Math.max(a.longestSingleCallStreak ?? 0, shard.streak);
  }
  shard.previous = {role, time};
  if (message?.role !== 'tool') return;
  const call = step?.call ?? {id: message.callId, name: message.name, arguments: ''};
  recordCall(day, ownerId, call, {state: step?.state ?? (message.isError ? 'failed' : 'completed'),
    toolRevision: step?.toolRevision, disposition: step?.disposition, elapsedMs: step?.elapsedMs, unexecuted: message.unexecuted}, false, entry, message.callId);
  if (!step) return;
  a.toolMs = (a.toolMs ?? 0) + step.elapsedMs;
  for (const sub of step.script ?? []) recordCall(day, ownerId, sub.call, sub, true, entry, message.callId);
  programs(day, step.programRuns);
  if (canonicalToolName(call.name) === 'Read' && step.state === 'completed' && time !== undefined) {
    let path;
    try {path = JSON.parse(call.arguments)?.file_path;} catch {}
    if (typeof path !== 'string') return;
    const digest = createHash('sha256').update(path).digest('hex');
    const prev = shard.lastRead;
    if (prev?.digest === digest && time >= prev.time && time - prev.time <= 60_000) a.rapidSameFileRereads = (a.rapidSameFileRereads ?? 0) + 1;
    shard.lastRead = {digest, time};
  }
}

/** Extend one owner's source without mutating the last committed shard. */
export function journalShard(entries: Iterable<HistoryEntry>, previous?: TelemetryShard): TelemetryShard {
  const shard = previous ? structuredClone(previous) : blankShard();
  for (const entry of entries) observe(shard, entry);
  return shard;
}
export const workerFactSchema = z.object({
  toolRevision: revision,
  principal: z.string(), time: count, event: z.string(), text: z.string().optional(), state: z.string().optional(), call: toolCallSchema.optional(),
  isError: z.boolean().optional(), unexecuted: z.boolean().optional(), disposition: z.enum(['denied', 'error', 'skipped', 'timeout']).optional(),
  elapsedMs: count.optional(), programRuns: z.array(programRunSchema).optional(),
});
export function workerShard(entries: Iterable<z.infer<typeof workerFactSchema>>, previous?: TelemetryShard): TelemetryShard {
  const shard = previous ? structuredClone(previous) : blankShard();
  for (const row of entries) {
    if ((row.event === 'end' || row.event === 'interrupted') && row.state) dispatch(getDay(shard, row.time), row.state === 'done');
    if (!row.call || row.event !== 'tool' && row.event !== 'script-child') continue;
    const day = getDay(shard, row.time);
    recordCall(day, row.principal, row.call, {state: row.isError ? 'failed' : 'completed', disposition: row.disposition,
      toolRevision: row.toolRevision, elapsedMs: row.elapsedMs, unexecuted: row.unexecuted}, row.event === 'script-child', row);
    programs(day, row.programRuns);
  }
  return shard;
}
function dispatch(day: Day, ok: boolean) {
  day.dispatchSucceeded = (day.dispatchSucceeded ?? 0) + Number(ok);
  day.dispatchFailed = (day.dispatchFailed ?? 0) + Number(!ok);
}
export function taskShard(rows: readonly TaskCheckpoint[]): TelemetryShard {
  const shard = blankShard();
  for (const row of rows) {
    const day = getDay(shard, row.stoppedAt ?? row.time);
    const a = actor(day, row.ownerId);
    if (row.actorDispatch && ['completed', 'failed', 'cancelled'].includes(row.status)) dispatch(day, row.status === 'completed');
    if (row.stopReason === 'cancelled_by_user' || row.stopReason === 'interrupted') a.userInterrupts = (a.userInterrupts ?? 0) + 1;
  }
  return shard;
}
export function eventShard(rows: readonly SystemEvent[]): TelemetryShard {
  const shard = blankShard();
  for (const row of rows) {
    if (!row.action || row.action === 'feedback') continue; // Feedback has no counter in v1.1.
    const key = ({compaction: 'compactions', offload: 'offloads', undo: 'undoCount', rework: 'reworkCount'} as const)[row.action];
    const a = actor(getDay(shard, row.time), row.ownerId);
    a[key] = (a[key] ?? 0) + 1;
  }
  return shard;
}
function actorVersions(skill: Day['skills'][string], actorId: string) {
  const versions = skill.byActorRevision ??= {};
  if (!Object.hasOwn(versions, actorId)) Object.defineProperty(versions, actorId, {value: {}, enumerable: true});
  return versions[actorId]!;
}

export function skillShards(storage: SkillScope, file: SkillUsageFile, include: (time: number) => boolean = () => true): Map<string, TelemetryShard> {
  const shards = new Map<string, TelemetryShard>();
  for (const row of Object.values(file.activations)) {
    if (!include(row.time)) continue;
    const shard = shards.get(row.sessionId) ?? blankShard();
    shards.set(row.sessionId, shard);
    const scope = row.source ?? storage;
    const t: Day['skills'][string] = getDay(shard, row.time).skills[skillAssetId(scope, row.name)] ??= {name: row.name, scope, activations: 0, lastUsed: 0, byActor: {}};
    t.activations++;
    // Both installed and personal skills use the user file. A legacy row alone cannot distinguish them.
    if (!row.source && storage === 'user') inc(t.unattributed ??= {}, row.actorId ?? '');
    for (const revision of new Set(row.revisions?.length ? row.revisions : ['unknown'])) {
      if (revision === 'unknown') t.unknownRevision = (t.unknownRevision ?? 0) + 1;
      else inc(t.byRevision ??= {}, revision);
      if (row.actorId) inc(actorVersions(t, row.actorId), revision);
    }
    t.lastUsed = Math.max(t.lastUsed, row.time);
    if (row.actorId) inc(t.byActor, row.actorId);
  }
  return shards;
}

export function verificationFor(fact?: ProgramVerificationFact, currentRevision?: string): ProgramVerificationV1 {
  const current = currentRevision ? {currentRevision} : {};
  if (!fact) return {...current, status: currentRevision ? 'unverified' : 'unknown'};
  const {revision, passed, evidenceRef, checkDigest, verifiedAt, by} = fact;
  return {...current, status: !passed ? 'unverified' : !currentRevision ? 'unknown' : currentRevision !== revision ? 'changed_since_check' : 'verified',
    ...(passed ? {verifiedRevision: revision} : {}), evidenceRef, checkDigest, verifiedAt, verifiedBy: by};
}

function plus<T extends Record<string, number>>(into: T, source: T) {
  for (const [key, value] of Object.entries(source)) inc(into, key, value);
}
function combine(target: Day, source: Day) {
  if (source.dispatchSucceeded !== undefined) {
    target.dispatchSucceeded = (target.dispatchSucceeded ?? 0) + source.dispatchSucceeded;
    target.dispatchFailed = (target.dispatchFailed ?? 0) + source.dispatchFailed!;
  }
  for (const [id, stats] of Object.entries(source.actors)) {
    const a = actor(target, id);
    for (const key of Object.keys(stats) as (keyof Stats)[]) {
      if (key === 'usage') addUsage(a.usage ??= emptyUsage(), stats.usage!);
      else if (key === 'longestSingleCallStreak') a[key] = Math.max(a[key] ?? 0, stats[key]!);
      else a[key] = (a[key] ?? 0) + stats[key]!;
    }
  }

  for (const [id, item] of Object.entries(source.programs)) {
    const p = target.programs[id];
    if (!p) {target.programs[id] = structuredClone(item); continue;}
    plus(p.stats, item.stats);
    plus(p.byActor, item.byActor);
    addBins(p.latency, item.latency);
  }
  for (const [id, item] of Object.entries(source.skills)) {
    const s = target.skills[id];
    if (!s) {target.skills[id] = structuredClone(item); continue;}
    s.activations += item.activations;
    s.lastUsed = Math.max(s.lastUsed, item.lastUsed);
    plus(s.byActor, item.byActor);
    if (item.byRevision) plus(s.byRevision ??= {}, item.byRevision);
    if (item.unknownRevision) s.unknownRevision = (s.unknownRevision ?? 0) + item.unknownRevision;
    for (const [id, versions] of Object.entries(item.byActorRevision ?? {})) plus(actorVersions(s, id), versions);
  }
}

function refs(items: readonly {assetId: string; name: string; byActor?: Readonly<Record<string, number>>}[], actorId: string): AssetRefCountV1[] {
  return items.flatMap(({assetId, name, byActor}) => {
    const n = byActor && Object.hasOwn(byActor, actorId) && byActor[actorId];
    return n ? [{assetId, name, count: n}] : [];
  }).sort((a, b) => b.count - a.count || a.assetId.localeCompare(b.assetId));
}

function programAssets(day: Day, sessions: Map<string, Set<string>>, facts: readonly ProgramVerificationFact[], query: TelemetryQuery) {
  const latest = new Map<string, ProgramVerificationFact>();
  for (const fact of facts) {
    const previous = latest.get(fact.name);
    if (!previous || Date.parse(previous.verifiedAt) <= Date.parse(fact.verifiedAt)) latest.set(fact.name, fact);
  }
  const grouped = new Map<string, Day['programs'][string][]>();
  for (const p of Object.values(day.programs)) {
    const list = grouped.get(p.name) ?? [];
    list.push(p);
    grouped.set(p.name, list);
  }
  const assets: Record<string, ProgramTelemetryV1> = {};
  for (const name of new Set([...grouped.keys(), ...latest.keys(), ...Object.keys(query.currentRevisions ?? {})])) {
    const assetId = programAssetId(name);
    const byActor = {}, values = emptyBins(), total = emptyProgram();
    const revisions = (grouped.get(name) ?? []).map(({stats, revision, byActor: owners, latency}) => {
      plus(total, stats);
      plus(byActor, owners);
      addBins(values, latency);
      return {...stats, revision, sessionCount: sessions.get(name + ':' + revision)!.size};
    });
    const current = query.currentRevisions && Object.hasOwn(query.currentRevisions, name) ? query.currentRevisions[name] : undefined;
    assets[assetId] = {assetId, name, ...total, sessionCount: sessions.get(name)?.size ?? 0, revisions,
      ...(revisions.length ? {byActor, latency: histogram(values)} : {}), verification: verificationFor(latest.get(name), current)};
  }
  return assets;
}

/** Calendar windows include today (UTC). A date-only custom end includes that entire day. */
export function telemetryRange(window: TelemetryWindowV1, now: number) {
  if (window.label === '7d' || window.label === '30d') {
    const end = (dayOf(now) + 1) * dayMs;
    return {from: end - (window.label === '7d' ? 7 : 30) * dayMs, to: end - 1};
  }
  const from = window.from ? Date.parse(window.from) : -Infinity;
  const to = window.to ? Date.parse(window.to) + (window.to.length === 10 ? dayMs - 1 : 0) : Infinity;
  if (!(from <= to)) throw new Error('Invalid telemetry window');
  return {from, to};
}

/** Sorted UTC points. Count measured activity through today, breaking ties in favour of the latest day. */
export function summarizeDailyActivity(daily: readonly TelemetryDailyPointV1[], nowUtcDay: number) {
  let activeDays = 0, longestStreak = 0, streak = 0;
  let last: number | undefined, busiestDay: TelemetryDailyPointV1 | undefined;
  for (const point of daily) {
    if (point.day > nowUtcDay) break;
    if (!point.calls && !point.tokens) continue;
    activeDays++;
    streak = last === point.day - 1 ? streak + 1 : 1;
    longestStreak = Math.max(longestStreak, streak);
    last = point.day;
    if (!busiestDay || point.calls >= busiestDay.calls) busiestDay = point;
  }
  return {activeDays, currentStreak: last === nowUtcDay ? streak : 0, longestStreak, busiestDay};
}

/** Sub-day queries can supply the rest of the same source reads for the calendar only. */
type Activity = Map<number, {calls: number; tokens: number; sessions: Set<string>}>;
function pointFor(series: Activity, index: number, sessionId: string) {
  let point = series.get(index);
  if (!point) series.set(index, point = {calls: 0, tokens: 0, sessions: new Set()});
  point.sessions.add(sessionId);
  return point;
}
function dailyActivity(series?: Activity) {
  return Array.from(series ?? [], ([day, {calls, tokens, sessions}]) => ({day, calls, tokens, sessions: sessions.size}))
    .sort((a, b) => a.day - b.day);
}

// Both views reduce the same actor buckets. Merge sums and sample counts before taking a mean.
function toolTotals() {
  return {topLevelNonScriptCalls: 0, scriptSubCalls: 0, outcomes: emptyOutcomes(), latency: emptyBins(),
    byActor: {} as Record<string, number>, total: 0, samples: 0, daily: new Map<number, Mutable<ToolDayV1>>(), recent: [] as ToolTraceV1[]};
}
type ToolTotals = Record<string, ReturnType<typeof toolTotals>>;
function addTool(tools: ToolTotals, id: string, part: z.infer<typeof toolStats>, actorId: string, sessionId: string, day: number) {
  const t = tools[id] ??= toolTotals();
  const calls = part.topLevelNonScriptCalls + part.scriptSubCalls;
  t.topLevelNonScriptCalls += part.topLevelNonScriptCalls;
  t.scriptSubCalls += part.scriptSubCalls;
  inc(t.byActor, actorId, calls);
  plus(t.outcomes, part.outcomes);
  addBins(t.latency, part.latency);
  t.total += part.total;
  t.samples += part.samples;
  if (!Number.isFinite(day)) return;
  const point = t.daily.get(day) ?? {day, calls: 0, samples: 0, failed: 0, timeout: 0};
  point.calls += calls;
  point.failed += part.outcomes.failed;
  point.timeout += part.outcomes.timeout;
  point.samples += part.outcomes.succeeded + part.outcomes.failed + part.outcomes.timeout;
  t.daily.set(day, point);
  for (const trace of part.recent) t.recent.push({...trace, actorId, sessionId});
  t.recent.sort((a, b) => b.time - a.time).splice(recentLimit);
}
function finishTools(totals: ToolTotals) {
  const tools: Record<string, ToolTelemetryV1> = {};
  for (const [assetId, {latency, total, samples, daily, ...item}] of Object.entries(totals)) {
    tools[assetId] = {assetId, name: assetId.slice(5), ...item, latency: histogram(latency),
      daily: [...daily.values()].sort((a, b) => a.day - b.day), resultTokens: {total, samples, ...(samples ? {mean: total / samples} : {})}};
  }
  return tools;
}

function capabilityDay(rows: Map<string, Mutable<CapabilityDayV1>>, day: number, part: Day, missing: Set<string>) {
  function add(assetId: string, actorId: string, count: number, errors = 0, revisions?: Record<string, number>) {
    if (!count) return;
    const key = JSON.stringify([day, assetId, actorId]);
    const item = rows.get(key) ?? {day, assetId, ...(actorId ? {actorId} : {}), count: 0, errors: 0};
    item.count += count;
    item.errors += errors;
    if (revisions) {
      const counts = {...item.revisions};
      for (const [revision, n] of Object.entries(revisions)) inc(counts, revision, n);
      item.revisions = counts;
    }
    rows.set(key, item);
  }
  for (const [id, actors] of Object.entries(part.tools)) for (const [owner, tool] of Object.entries(actors)) {
    add(id, owner, tool.topLevelNonScriptCalls + tool.scriptSubCalls, tool.outcomes.failed + tool.outcomes.timeout);
  }
  for (const [id, skill] of Object.entries(part.skills)) {
    let anonymous = skill.activations;
    if (skill.unattributed) missing.add('skills.source');
    for (const [owner, count] of Object.entries(skill.byActor)) {
      anonymous -= count;
      const unknown = skill.unattributed?.[owner] ?? 0;
      add(id, owner, count - unknown, 0, unknown ? undefined : skill.byActorRevision?.[owner]);
    }
    if (anonymous) {
      missing.add('skills.byActor');
      add(id, '', anonymous - (skill.unattributed?.[''] ?? 0));
    }
  }
}

export function aggregateTelemetry(sessions: readonly SessionShards[], query: TelemetryQuery,
  facts: readonly ProgramVerificationFact[] = [], sessionsStaleOrPending = 0,
  calendarOnly: readonly SessionShards[] = []): TelemetrySummaryV1 {
  const window = query.window ?? {label: 'session'};
  const {from, to} = telemetryRange(window, query.now);
  const capabilityDays = new Map<string, Mutable<CapabilityDayV1>>();
  const today = dayOf(query.now);
  const day = blankDay(), included = new Set<string>(), missing = new Set<string>();
  const programSessions = new Map<string, Set<string>>();
  const skillSessions = new Map<string, Set<string>>();
  const repeats = new Map<string, Record<string, number>>();
  const activity: Activity = new Map(), actorDays = new Map<string, Activity>();
  const teamTools: ToolTotals = {}, actorTools = new Map<string, ToolTotals>();
  for (const [batch, onlyDays] of [[sessions, false], [calendarOnly, true]] as const) for (const {sessionId, sources, missingFields} of batch) {
    if (window.label === 'session' && sessionId !== query.sessionId) continue;
    for (const field of missingFields ?? []) missing.add(field);
    for (const shard of sources) for (const [stamp, part] of Object.entries(shard.days)) {
      if (stamp === 'unknown') {
        missing.add('time');
        if (onlyDays || Number.isFinite(from) || Number.isFinite(to)) continue;
      } else {
        // A session can contribute many sources to one day. Only KPI totals use the window.
        const index = Number(stamp);
        if (!Number.isSafeInteger(index)) {missing.add('time'); continue;}
        if (window.label === '7d' && index >= today - 97 && index <= today) capabilityDay(capabilityDays, index, part, missing);
        const point = pointFor(activity, index, sessionId);
        for (const actors of Object.values(part.tools)) for (const t of Object.values(actors)) point.calls += t.topLevelNonScriptCalls + t.scriptSubCalls;
        for (const {usage} of Object.values(part.actors)) if (usage) point.tokens += usage.inputTokens + usage.outputTokens;
        if (onlyDays || index < dayOf(from) || index > dayOf(to)) continue;
      }
      included.add(sessionId);
      combine(day, part);
      const index = Number(stamp);
      if (Number.isFinite(index)) for (const [owner, {usage}] of Object.entries(part.actors)) {
        if (!actorDays.has(owner)) actorDays.set(owner, new Map());
        const point = pointFor(actorDays.get(owner)!, index, sessionId);
        if (usage) point.tokens += usage.inputTokens + usage.outputTokens;
      }
      for (const [id, owners] of Object.entries(part.tools)) for (const [owner, tool] of Object.entries(owners)) {
        if (!actorTools.has(owner)) actorTools.set(owner, {});
        addTool(teamTools, id, tool, owner, sessionId, index);
        addTool(actorTools.get(owner)!, id, tool, owner, sessionId, index);
        const point = actorDays.get(owner)?.get(index);
        if (point) point.calls += tool.topLevelNonScriptCalls + tool.scriptSubCalls;
      }
      // Use the actual (actor, revision) pair. Separate byActor and byRevision totals cannot establish reuse.
      for (const [id, skill] of Object.entries(part.skills)) {
        for (const [owner, versions] of Object.entries(skill.byActorRevision ?? {})) for (const revision of Object.keys(versions)) {
          if (revision === 'unknown') continue;
          const key = JSON.stringify([id, revision, owner]);
          const seen = skillSessions.get(key) ?? new Set<string>();
          skillSessions.set(key, seen);
          if (seen.add(sessionId).size < 2) continue;
          const counts = repeats.get(id) ?? Object.create(null);
          counts[owner] = Math.max(counts[owner] ?? 0, seen.size);
          repeats.set(id, counts);
        }
      }
      for (const [key, p] of Object.entries(part.programs)) {
        for (const id of [key, p.name]) {
          const set = programSessions.get(id) ?? new Set<string>();
          set.add(sessionId);
          programSessions.set(id, set);
        }
      }
    }
  }
  const tools = finishTools(teamTools), skills: Record<string, SkillTelemetryV1> = {};
  const programs = programAssets(day, programSessions, facts, query);
  let totalTopLevelNonScriptCalls = 0, totalScriptSubCalls = 0;
  for (const item of Object.values(tools)) {
    totalTopLevelNonScriptCalls += item.topLevelNonScriptCalls;
    totalScriptSubCalls += item.scriptSubCalls;
  }
  for (const info of query.skills ?? []) {
    const assetId = skillAssetId(info.scope, info.name);
    const {name, scope, visibleActors, stale, provenance, triggerScope} = info;
    skills[assetId] = {assetId, name, scope, visibleActors: [...visibleActors], stale,
      ...(triggerScope ? {triggerScope} : {}), ...(provenance ? {provenance: {...provenance}} : {})};
  }
  for (const [assetId, {name, scope, byActor, byRevision, unknownRevision, byActorRevision, activations, lastUsed}] of Object.entries(day.skills)) {
    const repeatSessions = repeats.get(assetId);
    skills[assetId] = {visibleActors: [], stale: false, ...skills[assetId], assetId, name, scope, activations,
      ...(repeatSessions ? {repeatSessions} : {}), ...(byActorRevision ? {byActorRevision} : {}),
      ...(unknownRevision ? {unknownRevision} : {}),
      ...(byRevision ? {byRevision} : {}), lastUsedAt: new Date(lastUsed).toISOString(), ...(Object.keys(byActor).length ? {byActor} : {})};
    if (!Object.keys(byActor).length) missing.add('skills.byActor');
    for (const id of Object.keys(byActor)) actor(day, id);
  }
  for (const p of Object.values(programs)) for (const id of Object.keys(p.byActor ?? {})) actor(day, id);
  const actors: Record<string, ActorTelemetryV1> = Object.create(null);
  const usage = emptyUsage();
  let prosoche: number | undefined;
  for (const [actorId, {usage: used, scriptBlocks, ...stats}] of Object.entries(day.actors)) {
    if (used) {
      addUsage(usage, used);
      if (used.reasoningTokens === undefined) missing.add('usage.reasoningTokens');
    } else missing.add('usage');
    if (stats.prosocheInterventions !== undefined) prosoche = (prosoche ?? 0) + stats.prosocheInterventions;
    const personal = finishTools(actorTools.get(actorId) ?? {});
    const topTools = refs(Object.values(personal), actorId);
    let n = 0, sub = 0;
    for (const item of Object.values(personal)) {
      n += item.topLevelNonScriptCalls + item.scriptSubCalls;
      sub += item.scriptSubCalls;
    }
    const result: Mutable<ActorTelemetryV1> = {actorId, scriptBlocks: scriptBlocks ?? 0, usage: finishUsage(used ?? emptyUsage()),
      topLevelNonScriptCalls: n - sub, scriptSubCalls: sub, ...(n ? {scriptCoverageRate: sub / n} : {}),
      daily: dailyActivity(actorDays.get(actorId)), tools: personal, topTools, topPrograms: refs(Object.values(programs), actorId), topSkills: refs(Object.values(skills), actorId)};
    for (const key of Object.keys(stats) as (keyof typeof stats)[]) result[key] = stats[key]!;
    actors[actorId] = result;
  }
  const daily = dailyActivity(activity);
  return immutable<TelemetrySummaryV1>({schemaVersion: 1, generatedAt: new Date(query.now).toISOString(), window: {...window}, daily, actors,
    ...(window.label === '7d' ? {capabilityDays: [...capabilityDays.values()]} : {}), assets: {tools, skills, programs},
    coverage: {sessionsIncluded: included.size, sessionsStaleOrPending, missingFields: [...missing].sort()},
    team: {usage: finishUsage(usage), totalTopLevelNonScriptCalls, totalScriptSubCalls,
      ...(prosoche !== undefined ? {prosocheInterventions: prosoche} : {}),
      ...(day.dispatchSucceeded !== undefined ? {dispatchSucceeded: day.dispatchSucceeded, dispatchFailed: day.dispatchFailed!} : {})}});
}
