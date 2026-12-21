import {createHash, randomUUID} from 'node:crypto';
import {lstat, open, readFile, readdir, realpath, rm, writeFile, type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {ledgerSchema, usageFileName} from '../context/usage.js';
import {usageSchema, type SkillScope} from '../resources/skill-usage.js';
import {immutable} from '../runtime/contracts.js';
import {DIRECTOR_ID} from '../runtime/director-id.js';
import {systemEventSchema} from '../runtime/system-events.js';
import {
  aggregateTelemetry, eventShard, journalShard, shardSchema, skillShards, taskShard, telemetryRange, usageShard, workerFactSchema, workerShard,
  type Prices, type SessionShards, type TelemetryQuery, type TelemetryShard,
} from '../runtime/telemetry.js';
import type {TelemetrySummaryV1} from '../runtime/workbench-contracts.js';
import {decodeText} from '../tools/file-encoding.js';
import {entrySchema, taskSchema} from './journal.js';
import {programDigest, ProgramVerifications, type ProgramVerificationFact} from './program-usage.js';
import {withFileLock} from './file-lock.js';
import {replaceFile} from './replace-file.js';

export interface TelemetryOptions extends Omit<TelemetryQuery, 'now'> {
  /** Project data folder, not the editable project. */
  dataDir: string;
  home: string;
  /** Canonical workspace for checking program digests during background refresh only. */
  cwd?: string;
  config?: Prices;
  ownerIds?: readonly string[];
  now?: number;
}

const cursorSchema = z.object({
  identity: z.string(), size: z.number(), stamp: z.string(), bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(), anchor: z.string(),
});
const sourceSchema = z.object({digest: z.string().optional(), cursor: cursorSchema.optional(), shard: shardSchema});
// Actor × tool counts, text estimates and bounded trace coordinates replace team-only bins.
const cacheVersion = 3;
const cacheSchema = z.object({schemaVersion: z.literal(cacheVersion), boundsVersion: z.literal(1), sessionId: z.string(),
  sources: z.record(z.string(), z.unknown())});
type Source = z.infer<typeof sourceSchema>;
type Cursor = z.infer<typeof cursorSchema>;
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
async function content(path: string) {
  try {return await readFile(path, 'utf8');}
  catch (error) {if (!missing(error)) throw error;}
}
async function directories(path: string) {
  try {return await readdir(path, {withFileTypes: true});}
  catch (error) {if (missing(error)) return []; throw error;}
}

/** Check both ends of the committed prefix (including in-place truncate followed by regrowth). */
async function anchor(file: FileHandle, bytes: number) {
  const n = Math.min(2048, bytes);
  const data = Buffer.alloc(n * 2);
  await file.read(data, 0, n, 0);
  await file.read(data, n, n, bytes - n);
  return sha(data);
}

async function tail(path: string, previous: Source | undefined, session: string, project: ProjectRows, owner?: string): Promise<Source | undefined> {
  let file;
  try {file = await open(path, 'r');}
  catch (error) {if (missing(error)) return; throw error;}
  try {
    const info = await file.stat({bigint: true});
    const size = Number(info.size), stamp = info.mtimeNs + ':' + info.ctimeNs;
    const identity = [info.dev, info.ino, info.birthtimeNs].join(':');
    let cursor = previous?.cursor;
    if (cursor?.identity !== identity || size < cursor.size || cursor.bytes > size ||
        size === cursor.size && cursor.stamp !== stamp || cursor.anchor !== await anchor(file, cursor.bytes)) cursor = undefined;
    if (cursor && size === cursor.size) return previous;
    let bytes = cursor?.bytes ?? 0, lines = cursor?.lines ?? 0;
    let shard = cursor ? previous?.shard : undefined;
    let rest = Buffer.alloc(0);
    const chunk = Buffer.alloc(256 * 1024);
    for (let at = bytes; at < size;) {
      const {bytesRead} = await file.read(chunk, 0, Math.min(chunk.length, size - at), at);
      if (!bytesRead) throw new Error('Ledger changed during telemetry refresh');
      at += bytesRead;
      const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      const end = data.lastIndexOf(10) + 1;
      rest = data.subarray(end);
      if (!end) continue;
      const rows = data.toString('utf8', 0, end - 1).split('\n');
      if (owner) {
        const entries = rows.map(line => entrySchema.parse(JSON.parse(line)));
        if (entries.some(row => row.sessionId !== session || row.ownerId !== owner)) throw new Error('Ledger identity mismatch');
        shard = project(entries, journalShard, shard);
      } else shard = project(rows.map(line => workerFactSchema.parse(JSON.parse(line))), workerShard, shard);
      bytes += end;
      lines += rows.length;
    }
    const next: Cursor = {identity, size, stamp, bytes, lines, anchor: await anchor(file, bytes)};
    return {cursor: next, shard: shard ?? journalShard([])};
  } finally {await file.close();}
}

async function savedSources(path: string, sessionId: string) {
  const raw = await content(path);
  const sources = new Map<string, Source>();
  if (!raw) return sources;
  try {
    const cache = cacheSchema.parse(JSON.parse(raw));
    if (cache.sessionId === sessionId) for (const [name, value] of Object.entries(cache.sources)) {
      const source = sourceSchema.safeParse(value);
      if (source.success) sources.set(name, source.data);
    }
  } catch { /* Disposable cache. A torn or incompatible file has no committed cursors. */ }
  return sources;
}

async function publish(path: string, sessionId: string, sources: Map<string, Source>) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    const cache = {schemaVersion: cacheVersion, boundsVersion: 1, sessionId, sources: Object.fromEntries(sources)};
    await writeFile(temp, JSON.stringify(cache), {flag: 'wx', mode: 0o600});
    await replaceFile(temp, path);
  } finally {await rm(temp, {force: true}).catch(() => {});}
}

type Include = (time?: number) => boolean;
const allTimes: Include = () => true;
/** Partial UTC days need the source timestamps. Never overwrite daily shards with a clipped projection. */
function timeFilter(query: TelemetryQuery): Include {
  if (query.window?.label !== 'custom') return allTimes;
  const {from, to} = telemetryRange(query.window, query.now);
  if ((!Number.isFinite(from) || from % 86_400_000 === 0) && (!Number.isFinite(to) || (to + 1) % 86_400_000 === 0)) return allTimes;
  return time => time !== undefined && time >= from && time <= to;
}

// Only sub-day queries clip raw rows. Keep their excluded activity in memory for this refresh.
function projectRows(include: Include, rest: TelemetryShard[]) {
  return <T extends {time?: number | undefined}>(rows: T[], reduce: (items: T[], previous?: TelemetryShard) => TelemetryShard,
    previous?: TelemetryShard, time = (item: T) => item.time) => {
    if (include === allTimes) return reduce(rows, previous);
    const inside: T[] = [], outside: T[] = [];
    for (const item of rows) (include(time(item)) ? inside : outside).push(item);
    if (outside.length) rest.push(reduce(outside));
    return reduce(inside, previous);
  };
}
type ProjectRows = ReturnType<typeof projectRows>;

async function sharedSkills(options: TelemetryOptions, include: Include, otherSkills: Map<string, TelemetryShard[]>) {
  const bySession = new Map<string, Map<SkillScope, Source>>();
  for (const scope of ['user', 'project'] as const) {
    const path = scope === 'user' ? join(options.home, '.logox', 'skills', '.usage.json') : join(options.dataDir, 'skill-usage.json');
    const raw = await content(path);
    if (!raw) continue;
    // Read each shared file once. Activity identity is already deduplicated under SkillUsage's write lock.
    const file = usageSchema.parse(JSON.parse(raw));
    if (include !== allTimes) for (const [id, shard] of skillShards(scope, file, time => !include(time))) {
      const other = otherSkills.get(id) ?? [];
      other.push(shard);
      otherSkills.set(id, other);
    }
    for (const [session, shard] of skillShards(scope, file, include)) {
      const files = bySession.get(session) ?? new Map<SkillScope, Source>();
      files.set(scope, {digest: sha(JSON.stringify(shard)), shard});
      bySession.set(session, files);
    }
  }
  return bySession;
}

async function refreshSession(options: TelemetryOptions, sessionId: string, skills: Map<SkillScope, Source> | undefined, include: Include, rest: TelemetryShard[]) {
  const state = join(options.dataDir, 'state'), directory = join(state, 'sessions', sessionId);
  const path = join(directory, 'telemetry.json');
  // Lock outside the session directory: a concurrent trash operation must never resurrect it.
  return withFileLock(join(state, 'telemetry-locks', sha(sessionId)), async () => {
    const previous = include === allTimes ? await savedSources(path, sessionId) : new Map<string, Source>(), sources = new Map<string, Source>();
    let stale = false;
    const missingFields = new Set<string>();
    const project = projectRows(include, rest);
    const update = async (key: string, build: (old?: Source) => Promise<Source | undefined>) => {
      const old = previous.get(key);
      const checkpoint = rest.length;
      try {
        const value = await build(old);
        if (value) sources.set(key, value);
        if (value?.cursor && value.cursor.bytes < value.cursor.size) {
          // An unterminated tail may stay on disk after a crash.
          stale = true;
          missingFields.add('journal');
        }
      } catch {
        rest.length = checkpoint;
        // A failed ledger read is settled for this pass. Preserve the last
        // committed cursor for retry, and continue to independent usage files.
        if (key.endsWith('.jsonl')) missingFields.add('journal');
        else stale = true;
        if (old) sources.set(key, old);
      }
    };
    const whole = async (key: string, file: string, reduce: (raw: unknown) => TelemetryShard, salt = '') => {
      await update(key, async old => {
        const raw = await content(file);
        if (raw === undefined) return;
        const digest = sha(raw + salt);
        return old?.digest === digest ? old : {digest, shard: reduce(JSON.parse(raw))};
      });
    };
    await whole('tasks.json', join(directory, 'tasks.json'), raw => project(taskSchema.array().parse(raw), taskShard, undefined, task => task.stoppedAt ?? task.time));
    await whole('events.json', join(directory, 'events.json'), raw => project(systemEventSchema.array().parse(raw), eventShard));
    const owners = new Set([DIRECTOR_ID, ...options.ownerIds ?? []]);
    const agents = join(directory, 'subagents');
    for (const file of await directories(agents)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      if (file.name === 'automa.jsonl') await update('subagents/automa.jsonl', old => tail(join(agents, file.name), old, sessionId, project));
      else owners.add(file.name.slice(0, -6));
    }
    for (const [scope, value] of skills ?? []) {
      const key = 'skills/' + scope;
      await update(key, async old => old?.digest === value.digest ? old : value);
    }
    for (const source of sources.values()) for (const day of Object.values(source.shard.days)) {
      for (const owner of Object.keys(day.actors)) owners.add(owner);
      for (const skill of Object.values(day.skills)) for (const owner of Object.keys(skill.byActor)) owners.add(owner);
    }
    const config = options.config ?? {models: {}};
    const prices = sha(JSON.stringify([config.models, config.catalogs]));
    for (const owner of [...owners].sort()) {
      if (!/^[a-z][a-z0-9_-]*$/.test(owner) || owner === 'automa') continue;
      const key = owner === DIRECTOR_ID ? 'director.jsonl' : 'subagents/' + owner + '.jsonl';
      await update(key, old => tail(join(directory, key), old, sessionId, project, owner));
      const name = usageFileName(sessionId, owner);
      await whole('usage/' + name, join(state, 'usage', name), raw => project(ledgerSchema.parse(raw), rows => usageShard(owner, rows, config)), prices);
    }
    if (!skills) for (const [key, value] of previous) if (key.startsWith('skills/')) sources.set(key, value);
    if (include === allTimes && (previous.size !== sources.size || [...sources].some(([key, value]) => previous.get(key) !== value))) {
      await publish(path, sessionId, sources);
    }
    return {sessionId, stale, missingFields: [...missingFields], sources: [...sources.values()].map(source => source.shard)};
  });
}

interface Snapshot {
  summary: TelemetrySummaryV1;
  refreshing?: Promise<TelemetrySummaryV1>;
}
const MAX_TELEMETRY_SNAPSHOTS = 64;
const snapshots = new Map<string, Snapshot>();
// A comparison belongs to one completed snapshot, never to a partial checkpoint.
// Keep it out of the v1 wire format and release it with the cached summary.
const previousWeeks = new WeakMap<TelemetrySummaryV1, TelemetrySummaryV1>();
export function previousWeekSummary(summary: TelemetrySummaryV1) {return previousWeeks.get(summary);}

function snapshot(options: TelemetryOptions) {
  const {dataDir, home, sessionId, window, ownerIds, now, currentRevisions, skills, config} = options;
  const key = JSON.stringify([dataDir, home, options.cwd, sessionId, window, ownerIds, now, currentRevisions, skills, config?.models, config?.catalogs]);
  let value = snapshots.get(key);
  if (!value) {
    value = {summary: aggregateTelemetry([], {...options, now: now ?? Date.now()}, [], 1)};
    if (snapshots.size >= MAX_TELEMETRY_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
  } else snapshots.delete(key);
  snapshots.set(key, value);
  return value;
}

/** Only checked names need a comparison. Match Script's decoded Read lines, never run a program. */
async function checkedRevisions(cwd: string, facts: readonly ProgramVerificationFact[]) {
  const revisions: Record<string, string> = Object.create(null);
  for (const name of new Set(facts.map(fact => fact.name))) {
    const path = join(cwd, '.logox', 'programs', name + '.js');
    try {
      const info = await lstat(path);
      // A complete Read fits 256 KiB of UTF-8, with room here for UTF-16 on disk.
      if (!info.isFile() || info.size > 512 * 1024 || await realpath(path) !== path) continue;
      revisions[name] = programDigest(decodeText(await readFile(path)).text.replaceAll('\r\n', '\n'));
    } catch { /* Missing or unreadable source has no known current revision. */ }
  }
  return revisions;
}

async function rebuild(options: TelemetryOptions, view: Snapshot) {
  const query = {...options, now: options.now ?? Date.now()};
  const root = join(options.dataDir, 'state', 'sessions');
  const ids = (await directories(root)).filter(f => f.isDirectory() && ((options.window?.label ?? 'session') !== 'session' || f.name === options.sessionId))
    .map(f => f.name).sort((a, b) => a === options.sessionId ? -1 : b === options.sessionId ? 1 : a.localeCompare(b));
  const include = timeFilter(query);
  const otherSkills = new Map<string, TelemetryShard[]>();
  const [skills, checks] = await Promise.allSettled([sharedSkills(options, include, otherSkills), new ProgramVerifications(options.dataDir).list()]);
  const facts = checks.status === 'fulfilled' ? checks.value : [];
  if (options.cwd && !query.currentRevisions) query.currentRevisions = await checkedRevisions(options.cwd, facts);
  const sessions: SessionShards[] = [], calendarOnly: SessionShards[] = [];
  let pending = ids.length;
  // Pass whole session shards at every checkpoint. The KPI range must never trim the activity calendar.
  const project = () => aggregateTelemetry(sessions, query, facts, pending, calendarOnly);
  const cold = !view.summary.coverage.sessionsIncluded;
  if (cold) view.summary = project();
  for (const id of ids) {
    try {
      const rest = skills.status === 'fulfilled' ? otherSkills.get(id) ?? [] : [];
      const shard = await refreshSession(options, id, skills.status === 'fulfilled' ? skills.value.get(id) ?? new Map() : undefined, include, rest);
      sessions.push(shard);
      if (rest.length) calendarOnly.push({sessionId: id, sources: rest});
      if (!shard.stale && skills.status === 'fulfilled' && checks.status === 'fulfilled') pending--;
    } catch {
      sessions.push({sessionId: id, sources: [], missingFields: ['session']});
      pending--;
    }
    // Publish the active session first. Geometric checkpoints bound total reduction work.
    if (cold && !(sessions.length & (sessions.length - 1))) view.summary = project();
  }
  const summary = project();
  if (query.window?.label === '7d' && !pending && summary.coverage.sessionsIncluded && !sessions.some(s => s.missingFields?.length)) {
    const prior = aggregateTelemetry(sessions, {sessionId: query.sessionId, window: query.window, now: query.now - 7 * 86_400_000});
    if (prior.coverage.sessionsIncluded && !prior.coverage.missingFields.includes('time')) previousWeeks.set(summary, prior);
  }
  return view.summary = summary;
}

/** Explicit completion barrier for background maintenance, tests and a requested refresh. */
export function refreshTelemetrySummary(options: TelemetryOptions): Promise<TelemetrySummaryV1> {
  const view = snapshot(options);
  return view.refreshing ??= new Promise<void>(resolve => setImmediate(resolve))
    .then(() => rebuild(options, view)).finally(() => {delete view.refreshing;});
}

/** No history I/O on the query path. Repeated opens share one background catch-up. */
export function readTelemetrySummary(options: TelemetryOptions, jobs?: Set<Promise<unknown>>): TelemetrySummaryV1 {
  const view = snapshot(options);
  if (!view.refreshing) {
    const job = refreshTelemetrySummary(options).catch(() => {
      const coverage = view.summary.coverage;
      view.summary = immutable({...view.summary, coverage: {...coverage, sessionsStaleOrPending: Math.max(1, coverage.sessionsIncluded)}});
    });
    if (jobs) {
      jobs.add(job);
      void job.then(() => jobs.delete(job));
    }
  }
  return view.summary;
}
