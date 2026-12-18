import {RecordArray, parseRecords} from './record-array.js';
import {isDirector} from '../runtime/director-id.js';
import {appendFile, mkdir, readFile, stat} from 'node:fs/promises';
import {createReadStream, stat as statFile} from 'node:fs';
import {fileInfo, freezeTree, Ledger, RecentFiles, stamp, type ArchiveStamp, type HistoryView} from './journal-cache.js';
import {reportText} from '../runtime/envelope.js';
import {createHash, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {z} from 'zod';
import {modelMessageSchema, turnUsageSchema, type ModelMessage} from '../runtime/messages.js';
import {attachmentsSchema, taskOriginSchema, stepSchema} from '../runtime/contracts.js';
import {inputKindSchema, runtimeNoticeSchema} from '../runtime/provenance.js';
import {deliverySchema, type Delivery} from '../runtime/delivery.js';
import {systemEventSchema, type SystemEvent} from '../runtime/system-events.js';
import {readNoticeSchema, type ReadNotice} from '../runtime/notices.js';
import {contextStateSchema, deliberateStopLabel, isActionLine, pendingFoldSchema, roundSchema, stripLeadingActionLines, summarizeRound, type ContextState, type PendingFold, type RoundRecord, type RoundStatus, type RoundSummary} from '../context/contracts.js';
import {estimateMessage, historySnapshotAsync, prefixDigestAsync} from '../context/budget.js';
import {contextSnapshot} from '../context/continuity.js';
import {runtimeRoundSummary, synopsisRoundMemory, type RoundMemory} from '../context/round-memory.js';
import {parseSynopsis} from '../context/synopsis.js';
import {atomicWrite} from '../tools/snapshots.js';

export const entrySchema = z.strictObject({
  version: z.literal(1), sessionId: z.string(), ownerId: z.string(),
  role: z.enum(['user', 'assistant', 'tool', 'context']), text: z.string(),
  time: z.number().optional(), message: modelMessageSchema.optional(), activityId: z.string().optional(), source: z.string().optional(),
  attachments: attachmentsSchema, inputKind: inputKindSchema.optional(), notice: runtimeNoticeSchema.optional(), step: stepSchema.optional(), deliveryIds: z.array(z.string()).optional(),
  usage: turnUsageSchema.optional(),
  /** On an activity's first user entry: the activity id that opened the round this activity continues (a Director round that stayed open) or joins (a companion aside absorbed into its last round). Absent when the activity starts its own round. */
  roundId: z.string().optional(),
}).refine(entry => (entry.role !== 'context' || entry.message?.role === 'context') &&
  (!entry.message || entry.message.role === entry.role && entry.message.text === entry.text), 'History message or role does not match.');
export type HistoryEntry = z.infer<typeof entrySchema>;
export function storedMessage(entry: HistoryEntry): ModelMessage {
  if (entry.message) return entry.message;
  if (entry.role === 'context') throw new Error('Runtime history requires its typed context message.');
  return {role: entry.role === 'tool' ? 'user' : entry.role, text: entry.text};
}
const heldInputSchema = z.strictObject({attachments: attachmentsSchema, id: z.string().min(1), sessionId: z.string(), ownerId: z.string(), windowId: z.string(), text: z.string(), time: z.number()});
export type HeldInput = z.infer<typeof heldInputSchema>;
const branchSchema = z.strictObject({version: z.literal(1), id: z.string().regex(/^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/), sessionId: z.string(),
  hidden: z.record(z.string(), z.array(z.number().int().nonnegative())), excludedTasks: z.array(z.string()).default([])});
export const taskSchema = z.strictObject({activityId: z.string(), ownerId: z.string(), prompt: z.string(), source: z.string(),
  status: z.enum(['queued', 'running', 'waiting_input', 'paused', 'completed', 'failed', 'cancelled']), time: z.number(),
  stoppedAt: z.number().optional(),
  ...taskOriginSchema.shape,
  handoff: deliverySchema.optional(),
  error: z.string().max(2048).optional()});
export const collaborationSchema = z.strictObject({
  id: z.string().uuid(), sessionId: z.string(), activityId: z.string(), requester: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  target: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), reason: z.string().min(1).max(2000),
  relatedActivities: z.array(z.string()).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'closed', 'interrupted']),
  messages: z.array(z.strictObject({from: z.string(), text: z.string().min(1).max(2000), activityId: z.string()})).max(6),
});
export type CollaborationRecord = z.infer<typeof collaborationSchema>;
export type TaskCheckpoint = z.infer<typeof taskSchema>;
const pendingSchema = z.strictObject({sessionId: z.string(), target: z.string(), activities: z.array(z.string())})
  .refine(value => value.activities.includes(value.target), 'Rewind range does not include the target');
/**
 * How a finished activity is written. `round` (default) closes the round it belongs to over the whole range it spans; `absorb` extends the
 * closed round its user entry names (`roundId`) and keeps that record's memory; `reply` writes a short `[reply]` record for a teammate-started
 * activity, titled from `title` when given.
 */
export interface RoundPlacement {kind: 'round' | 'reply' | 'absorb'; title?: string | undefined}
export interface HistoryStore {
  load(sessionId: string, ownerId: string): Promise<readonly HistoryEntry[]>;
  append(entry: HistoryEntry): Promise<void>;
  finish?(sessionId: string, ownerId: string, activityId: string, status: RoundStatus): Promise<RoundSummary>;
  finishRecord?(sessionId: string, ownerId: string, activityId: string, status: RoundStatus, placement?: RoundPlacement): Promise<RoundRecord>;
  /** The round a new Director activity continues: the one opened earlier whose last activity ended while dispatched work was still open. */
  openRound?(sessionId: string, ownerId: string): Promise<string | undefined>;
  /** The actor's latest closed round, when nothing but tool results follow it. */
  lastRound?(sessionId: string, ownerId: string): Promise<RoundRecord | undefined>;
  checkpoint?(sessionId: string, task: TaskCheckpoint): Promise<void>;
  /** Hides every persisted trace of a recalled activity (branch-hides any ledger entries, removes its checkpoint and system events). */
  excludeActivity?(sessionId: string, ownerId: string, activityId: string): Promise<void>;
  activeTasks?(sessionId: string): Promise<TaskCheckpoint[]>;
  loadDeliveries?(sessionId: string): Promise<readonly Delivery[]>;
  saveDeliveries?(sessionId: string, deliveries: readonly Delivery[]): Promise<void>;
}
function historyDigest(entries: readonly HistoryEntry[], start: number, end: number): Promise<string> {
  return prefixDigestAsync(start ? entries.slice(start, end) : entries, end - start);
}

async function serialize(tails: Map<string, Promise<void>>, key: string, write: () => Promise<void>): Promise<void> {
  const operation = (tails.get(key) ?? Promise.resolve()).then(write);
  const tail = operation.catch(() => {});
  tails.set(key, tail);
  try {await operation;}
  finally {if (tails.get(key) === tail) tails.delete(key);}
}

export class Journal implements HistoryStore {
  private readonly taskRecords = new RecordArray(taskSchema);
  private readonly eventRecords = new RecordArray(systemEventSchema);
  private readonly lineMaps = new Map<string, number[]>();
  private readonly ledgers = new RecentFiles<Ledger>();
  private readonly loading = new Map<string, Promise<Ledger | undefined>>();
  private readonly appendTails = new Map<string, Promise<void>>();
  private readonly archiveTails = new Map<string, Promise<void>>();
  private readonly verifiedArchives = new RecentFiles<{stamp: string; call: unknown; result: unknown}>(4096);
  private readonly paths = new RecentFiles<string>();
  private readonly branches = new RecentFiles<{version: string; value: z.infer<typeof branchSchema>}>();
  private checkpointTail: Promise<void> = Promise.resolve();
  private systemTail: Promise<void> = Promise.resolve();
  constructor(private readonly directory: string) {}
  path(sessionId: string, ownerId: string): string {
    const id = JSON.stringify([sessionId, ownerId]), cached = this.paths.get(id);
    if (cached) return cached;
    const file = join(this.directory, createHash('sha256').update(id).digest('hex') + '.jsonl');
    this.paths.set(id, file);
    return file;
  }
  reference(sessionId: string, ownerId: string, start: number, end: number): string {
    const indices = this.lineMaps.get(this.path(sessionId, ownerId));
    const lines = indices?.slice(start, end) ?? Array.from({length: end - start}, (_, index) => start + index);
    const ranges: Array<{start: number; end: number}> = [];
    for (const index of lines) {
      const last = ranges.at(-1);
      if (last && last.end + 1 === index) last.end = index;
      else ranges.push({start: index, end: index});
    }
    return this.path(sessionId, ownerId) + ' (raw lines ' + ranges.map(range => range.start === range.end ? String(range.start + 1) : (range.start + 1) + '–' + (range.end + 1)).join(', ') + '; read only these valid lines)';
  }
  sourceLines(sessionId: string, ownerId: string, start: number, end: number): {start: number; end: number} {
    const indices = this.lineMaps.get(this.path(sessionId, ownerId));
    const first = indices?.[start] ?? start, last = indices?.[end - 1] ?? end - 1;
    if (start < 0 || end <= start || first > last) throw new Error('Invalid round source range.');
    return {start: first + 1, end: last + 1};
  }
  async inspect(sessionId: string, ownerId: string): Promise<{entries: readonly HistoryEntry[]; issue?: string}> {
    const text = await this.read(this.path(sessionId, ownerId));
    if (text === undefined) return {entries: []};
    const entries: HistoryEntry[] = [], lines = text.split('\n');
    let issue: string | undefined, nextYield = performance.now() + 3;
    for (let index = 0; index < lines.length - 1; index++) {
      if (performance.now() >= nextYield) {await yieldTurn(); nextYield = performance.now() + 3;}
      try {
        const entry = entrySchema.parse(JSON.parse(lines[index]!));
        if (entry.sessionId !== sessionId || entry.ownerId !== ownerId) throw new Error('Identity mismatch');
        entries.push(entry);
      } catch {issue = 'Line ' + (index + 1) + ' is corrupt; only the preceding complete prefix is recoverable'; break;}
    }
    if (!issue && lines.at(-1) !== '') issue = 'Last line was not fully committed; only the preceding complete prefix is recoverable';
    const branch = await this.branch(sessionId), hidden = new Set(branch.hidden[ownerId] ?? []);
    return {entries: entries.filter((_, index) => !hidden.has(index)), ...(issue ? {issue} : {})};
  }
  async loadRaw(sessionId: string, ownerId: string): Promise<readonly HistoryEntry[]> {
    return (await this.ledger(sessionId, ownerId)).raw;
  }
  private async ledger(sessionId: string, ownerId: string): Promise<Ledger> {
    const file = this.path(sessionId, ownerId);
    for (;;) {
      const info = fileInfo(file), version = stamp(info), cached = this.ledgers.get(file);
      if (cached?.version === version) return cached;
      let pending = this.loading.get(file);
      if (!pending) {
        pending = this.readLedger(file, sessionId, ownerId, version, Number(info?.size ?? 0))
          .finally(() => this.loading.delete(file));
        this.loading.set(file, pending);
      }
      const ledger = await pending;
      if (ledger && ledger.version === stamp(file)) return ledger;
    }
  }
  private async readLedger(file: string, sessionId: string, ownerId: string, version: string, size: number): Promise<Ledger | undefined> {
    const entries: HistoryEntry[] = [];
    // Decode bounded chunks so even the initial UTF-8 conversion and line split yield.
    const tailParts: string[] = [];
    let nextYield = performance.now() + 3;
    try {
      if (version) for await (const chunk of createReadStream(file, {encoding: 'utf8', highWaterMark: 256 * 1024})) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const firstNewline = text.indexOf('\n');
        if (firstNewline === -1) {
          if (text) tailParts.push(text);
          continue;
        }
        const firstLine = tailParts.length ? tailParts.join('') + text.slice(0, firstNewline) : text.slice(0, firstNewline);
        tailParts.length = 0;
        const rest = text.slice(firstNewline + 1).split('\n');
        const nextTail = rest.pop()!;
        if (nextTail) tailParts.push(nextTail);
        for (const line of [firstLine, ...rest]) {
          if (!line.trim()) throw new Error('Ledger contains blank lines; raw line numbers cannot be guaranteed');
          let entry: HistoryEntry;
          try {
            entry = entrySchema.parse(JSON.parse(line));
            if (entry.sessionId !== sessionId || entry.ownerId !== ownerId) throw new Error('Actor ledger identity mismatch');
          } catch {throw new Error('Ledger record corrupt: ' + file + ', line ' + (entries.length + 1) + '; original left unmodified');}
          entries.push(freezeTree(entry));
          // Prime estimates during the yielding scan, before a synchronous first request.
          if (entry.message) estimateMessage(entry.message);
          if (performance.now() >= nextYield) {await yieldTurn(); nextYield = performance.now() + 3;}
        }
      }
      if (tailParts.length) throw new Error('Ledger last line was not fully committed; check backups before restoring');
    } catch (error) {
      if (stamp(file) !== version) return undefined;
      throw error;
    }
    const ledger = new Ledger(version, size, await historySnapshotAsync(entries));
    if (version !== stamp(file)) return undefined;
    this.ledgers.set(file, ledger);
    return ledger;
  }
  private branchPath(sessionId: string): string {return this.path(sessionId, '$session') + '.branch.json';}
  private async branch(sessionId: string, version = stamp(this.branchPath(sessionId))) {
    const file = this.branchPath(sessionId), cached = this.branches.get(file);
    if (cached?.version === version) return cached.value;
    const raw = version ? await this.read(file) : undefined;
    const branch = raw === undefined ? {version: 1 as const, id: '', sessionId, hidden: {} as Record<string, number[]>, excludedTasks: [] as string[]} : branchSchema.parse(JSON.parse(raw));
    if (branch.sessionId !== sessionId) throw new Error('Branch identity mismatch');
    this.branches.set(file, {version, value: branch});
    return branch;
  }
  async load(sessionId: string, ownerId: string): Promise<readonly HistoryEntry[]> {
    return (await this.loadHistory(sessionId, ownerId)).entries;
  }
  /** Activity ordinals follow the raw ledger; replay and context use its active branch. Read both from one generation. */
  async loadHistory(sessionId: string, ownerId: string): Promise<Pick<HistoryView, 'entries' | 'raw'>> {
    const ledger = await this.ledger(sessionId, ownerId);
    const version = stamp(this.branchPath(sessionId));
    if (ledger.view?.branch === version) return ledger.view;
    const branch = await this.branch(sessionId, version);
    const view = await ledger.projectAsync(version, branch.hidden[ownerId] ?? []);
    const file = this.path(sessionId, ownerId);
    if (ledger.version !== stamp(file) || version !== stamp(this.branchPath(sessionId))) return this.loadHistory(sessionId, ownerId);
    if (view.indices) this.lineMaps.set(file, view.indices);
    else this.lineMaps.delete(file);
    return view;
  }
  private currentView(sessionId: string, ownerId: string): HistoryView | undefined {
    const file = this.path(sessionId, ownerId), ledger = this.ledgers.get(file);
    if (ledger?.view && ledger.version === stamp(file) && ledger.view.branch === stamp(this.branchPath(sessionId))) return ledger.view;
  }
  private async statePath(sessionId: string, ownerId: string, kind: string): Promise<string> {
    const branch = await this.branch(sessionId);
    return this.path(sessionId, ownerId) + (branch.id ? '.' + branch.id : '') + '.' + kind + '.json';
  }
  async fork(sessionId: string, owners: readonly string[], activities?: readonly string[]): Promise<void> {
    const previous = await this.branch(sessionId), id = randomUUID();
    const hidden = structuredClone(previous.hidden);
    const retained: Array<{owner: string; rounds: RoundRecord[]; context: ContextState | undefined}> = [];
    for (const owner of owners) {
      const raw = await this.loadRaw(sessionId, owner), before = await this.load(sessionId, owner);
      const removed = new Set(hidden[owner] ?? []);
      raw.forEach((entry, index) => {if (!activities || entry.activityId && activities.includes(entry.activityId)) removed.add(index);});
      hidden[owner] = [...removed].sort((a, b) => a - b);
      const after = raw.filter((_, index) => !removed.has(index));
      let rounds: RoundRecord[] = [], context: ContextState | undefined;
      try {
        for (const round of await this.rounds(sessionId, owner, before)) {
          if (round.end <= after.length && await historyDigest(after, round.start, round.end) === round.sourceHash) rounds.push(round);
        }
      } catch {}
      try {
        const state = await this.loadContext(sessionId, owner, before);
        if (state && state.sourceLength <= after.length && await prefixDigestAsync(after, state.sourceLength) === state.sourceHash) context = state;
      } catch {}
      retained.push({owner, rounds, context});
    }
    const collaborations = activities ? (await this.collaborations(sessionId)).filter(record => !activities.includes(record.activityId) && !record.messages.some(message => activities.includes(message.activityId)) && !record.relatedActivities?.some(activity => activities.includes(activity))) : [];
    const deliveries = activities ? (await this.loadDeliveries(sessionId)).filter(item =>
      ![item.sourceActivityId, item.rootActivityId, item.targetActivityId, item.recipientActivityId].some(activity => activity && activities.includes(activity))) : [];
    await atomicWrite(this.path(sessionId, '$deliveries') + '.' + id + '.queue.json', Buffer.from(JSON.stringify(deliveries)));
    await atomicWrite(this.path(sessionId, '$collaboration') + '.' + id + '.records.json', Buffer.from(JSON.stringify(collaborations)));
    // Write candidate files first; a single final replace changes every actor's effective branch.
    for (const {owner, rounds, context} of retained) {
      const prefix = this.path(sessionId, owner) + '.' + id;
      await atomicWrite(prefix + '.rounds.json', Buffer.from(JSON.stringify(rounds)));
      if (context) await atomicWrite(prefix + '.context.json', Buffer.from(JSON.stringify(context)));
    }
    const excludedTasks = [...new Set([...previous.excludedTasks, ...activities ?? (await this.tasks(sessionId)).map(task => task.activityId)])];
    await atomicWrite(this.branchPath(sessionId), Buffer.from(JSON.stringify({version: 1, id, sessionId, hidden, excludedTasks})));
  }
  async pending(sessionId: string): Promise<z.infer<typeof pendingSchema> | undefined> {
    const raw = await this.read(this.path(sessionId, '$session') + '.pending.json');
    if (raw === undefined) return undefined;
    const value = pendingSchema.nullable().parse(JSON.parse(raw));
    if (value && value.sessionId !== sessionId) throw new Error('Rewind operation identity mismatch');
    return value ?? undefined;
  }
  async savePending(sessionId: string, value: {target: string; activities: readonly string[]} | null): Promise<void> {
    await atomicWrite(this.path(sessionId, '$session') + '.pending.json', Buffer.from(JSON.stringify(value ? {sessionId, ...value} : null)));
  }
  checkpoint(sessionId: string, task: TaskCheckpoint): Promise<void> {
    const operation = this.checkpointTail.then(async () => {
      const file = this.path(sessionId, '$session') + '.tasks.json';
      const tasks = await this.taskRecords.read(file), parsed = taskSchema.parse(task);
      const existing = tasks.find(item => item.activityId === task.activityId);
      const next = existing ? tasks.map(item => item.activityId === task.activityId
        ? {...parsed, ...(parsed.handoff ?? existing.handoff ? {handoff: parsed.handoff ?? existing.handoff} : {}), time: existing.time} : item)
        : [...tasks, {...parsed, time: Math.max(parsed.time, ...tasks.map(item => item.time + 1))}];
      const bytes = await this.taskRecords.write(file, next);
      try {
        const treeDir = join(this.directory, sessionId);
        await mkdir(treeDir, {recursive: true});
        await atomicWrite(join(treeDir, 'tasks.json'), bytes);
        const readme = `# Session: ${sessionId}\n\n- **Director Log**: \`director.jsonl\` (Logox main conversation)\n- **Tasks Ledger**: \`tasks.json\` (All dispatched subagent tasks)\n- **System Events**: \`events.json\` (Environment updates and notices)\n- **Delivery Queue**: \`deliveries.json\` (Pending messages and consumption receipts)\n- **Subagents**: \`subagents/<actor>.jsonl\` (Techne, Kalon, Aletheia)\n`;
        await atomicWrite(join(treeDir, 'README.md'), Buffer.from(readme));
      } catch {}
    });
    this.checkpointTail = operation.catch(() => {});
    return operation;
  }
  async stageHandoff(sessionId: string, activityId: string, handoff: Delivery): Promise<void> {
    if (handoff.sessionId !== sessionId || handoff.sourceActivityId !== activityId) throw new Error('Handoff producer identity does not match.');
    const task = (await this.activeTasks(sessionId)).find(item => item.activityId === activityId);
    if (task) await this.checkpoint(sessionId, {...task, handoff});
  }
  async flush(): Promise<void> {await Promise.all([this.checkpointTail, this.systemTail]);}
  excludeActivity(sessionId: string, ownerId: string, activityId: string): Promise<void> {
    const operation = Promise.all([this.checkpointTail, this.systemTail]).then(async () => {
      // Preserve append-only raw ledgers by hiding any entries for the recalled activity on a fresh branch,
      // and also drop its records from the mutable tasks.json and events.json mirrors so restore has zero trace.
      const tasksFile = this.path(sessionId, '$session') + '.tasks.json';
      const rawTasks = await this.read(tasksFile);
      if (rawTasks !== undefined) {
        const tasks = z.array(taskSchema).parse(JSON.parse(rawTasks));
        const kept = tasks.filter(item => item.activityId !== activityId);
        if (kept.length !== tasks.length) {
          await atomicWrite(tasksFile, Buffer.from(JSON.stringify(kept)));
          try {
            const treeDir = join(this.directory, sessionId);
            await mkdir(treeDir, {recursive: true});
            await atomicWrite(join(treeDir, 'tasks.json'), Buffer.from(JSON.stringify(kept, null, 2)));
          } catch {}
        }
      }
      const eventsFile = this.path(sessionId, '$system') + '.events.json';
      const rawEvents = await this.read(eventsFile);
      if (rawEvents !== undefined) {
        const events = z.array(systemEventSchema).parse(JSON.parse(rawEvents));
        const kept = events.filter(item => item.activityId !== activityId);
        if (kept.length !== events.length) {
          await atomicWrite(eventsFile, Buffer.from(JSON.stringify(kept)));
          try {
            const treeDir = join(this.directory, sessionId);
            await mkdir(treeDir, {recursive: true});
            await atomicWrite(join(treeDir, 'events.json'), Buffer.from(JSON.stringify(kept, null, 2)));
          } catch {}
        }
      }
      const rawLedger = await this.loadRaw(sessionId, ownerId).catch(() => []);
      if (rawLedger.some(entry => entry.activityId === activityId)) {
        await this.fork(sessionId, [ownerId], [activityId]);
      }
    });
    const settled = operation.catch(() => {});
    this.checkpointTail = settled;
    this.systemTail = settled;
    return operation;
  }
  appendSystem(event: SystemEvent): Promise<void> {
    return this.appendSystems(event.sessionId, [event]);
  }
  appendSystems(sessionId: string, batch: readonly SystemEvent[]): Promise<void> {
    const parsed = batch.map(event => systemEventSchema.parse(event));
    const pending = this.systemTail.then(async () => {
      const file = this.path(sessionId, '$system') + '.events.json';
      const events = await this.eventRecords.read(file);
      const ids = new Set<string>();
      if (events.some(item => item.sessionId !== sessionId)) throw new Error('System record session identity mismatch');
      const next = [...events];
      for (const item of events) ids.add(item.id);
      for (const item of parsed) {
        if (item.sessionId !== sessionId) throw new Error('System record session identity mismatch');
        if (!ids.has(item.id)) next.push(item);
        ids.add(item.id);
      }
      if (next.length === events.length) return;
      const bytes = await this.eventRecords.write(file, next);
      try {
        const treeDir = join(this.directory, sessionId);
        await mkdir(treeDir, {recursive: true});
        await atomicWrite(join(treeDir, 'events.json'), bytes);
      } catch {}
    });
    this.systemTail = pending.catch(() => {});
    return pending;
  }
  async systemEvents(sessionId: string): Promise<readonly SystemEvent[]> {
    await this.systemTail;
    const events = await this.eventRecords.read(this.path(sessionId, '$system') + '.events.json');
    if (events.some(event => event.sessionId !== sessionId)) throw new Error('System record session identity mismatch');
    const branch = await this.branch(sessionId), excluded = new Set(branch.excludedTasks);
    return events.filter(event => !event.activityId || !excluded.has(event.activityId));
  }
  async tasks(sessionId: string): Promise<TaskCheckpoint[]> {
    return (await this.taskRecords.read(this.path(sessionId, '$session') + '.tasks.json')).map(task => ({...task}));
  }
  async activeTasks(sessionId: string): Promise<TaskCheckpoint[]> {
    const branch = await this.branch(sessionId);
    return (await this.tasks(sessionId)).filter(task => !branch.excludedTasks.includes(task.activityId));
  }
  async loadDeliveries(sessionId: string): Promise<readonly Delivery[]> {
    const raw = await this.read(await this.statePath(sessionId, '$deliveries', 'queue'));
    const records = raw === undefined ? [] : await parseRecords(deliverySchema, JSON.parse(raw));
    if (records.some(item => item.sessionId !== sessionId)) throw new Error('Delivery queue session identity does not match.');
    const excluded = new Set((await this.branch(sessionId)).excludedTasks);
    return records.filter(item => ![item.sourceActivityId, item.rootActivityId, item.targetActivityId, item.recipientActivityId].some(activity => activity && excluded.has(activity)));
  }
  async saveDeliveries(sessionId: string, deliveries: readonly Delivery[]): Promise<void> {
    const parsed = await parseRecords(deliverySchema, deliveries);
    if (parsed.some(item => item.sessionId !== sessionId)) throw new Error('Delivery queue session identity does not match.');
    const bytes = Buffer.from(JSON.stringify(parsed));
    await atomicWrite(await this.statePath(sessionId, '$deliveries', 'queue'), bytes);
    try {
      const treeDir = join(this.directory, sessionId);
      await mkdir(treeDir, {recursive: true});
      await atomicWrite(join(treeDir, 'deliveries.json'), bytes);
    } catch {}
  }
  /** Human messages held for a busy target (`pending.json` in the session tree); empty when the file is missing. */
  async loadHeld(sessionId: string): Promise<HeldInput[]> {
    const raw = await this.read(join(this.directory, sessionId, 'pending.json'));
    const items = raw === undefined ? [] : z.array(heldInputSchema).parse(JSON.parse(raw));
    if (items.some(item => item.sessionId !== sessionId)) throw new Error('Held input session identity does not match.');
    return items;
  }
  async saveHeld(sessionId: string, items: readonly HeldInput[]): Promise<void> {
    const file = join(this.directory, sessionId, 'pending.json'), parsed = z.array(heldInputSchema).parse(items);
    if (parsed.some(item => item.sessionId !== sessionId)) throw new Error('Held input session identity does not match.');
    if (!parsed.length && await this.read(file) === undefined) return;
    await mkdir(join(this.directory, sessionId), {recursive: true});
    await atomicWrite(file, Buffer.from(JSON.stringify(parsed, null, 2)));
  }
  /** Read notices of the session (`notices.json` in the session tree: what stays in the footer until dismissed); empty when the file is missing. */
  async loadNotices(sessionId: string): Promise<ReadNotice[]> {
    const raw = await this.read(join(this.directory, sessionId, 'notices.json'));
    const items = raw === undefined ? [] : z.array(readNoticeSchema).parse(JSON.parse(raw));
    if (items.some(item => item.sessionId !== sessionId)) throw new Error('Notice session identity does not match.');
    return items;
  }
  async saveNotices(sessionId: string, items: readonly ReadNotice[]): Promise<void> {
    const file = join(this.directory, sessionId, 'notices.json'), parsed = z.array(readNoticeSchema).parse(items);
    if (parsed.some(item => item.sessionId !== sessionId)) throw new Error('Notice session identity does not match.');
    if (!parsed.length && await this.read(file) === undefined) return;
    await mkdir(join(this.directory, sessionId), {recursive: true});
    await atomicWrite(file, Buffer.from(JSON.stringify(parsed, null, 2)));
  }
  async collaborations(sessionId: string): Promise<CollaborationRecord[]> {
    const raw = await this.read(await this.statePath(sessionId, '$collaboration', 'records'));
    if (raw === undefined) return [];
    const records = z.array(collaborationSchema).parse(JSON.parse(raw)), branch = await this.branch(sessionId);
    if (records.some(record => record.sessionId !== sessionId || record.requester === record.target ||
      record.messages.some(message => ![record.requester, record.target].includes(message.from)))) throw new Error('Invalid collaboration record identity');
    return records.filter(record => !branch.excludedTasks.includes(record.activityId) && !record.messages.some(message => branch.excludedTasks.includes(message.activityId)) && !record.relatedActivities?.some(activity => branch.excludedTasks.includes(activity)));
  }
  async saveCollaborations(sessionId: string, records: readonly CollaborationRecord[]): Promise<void> {
    const parsed = z.array(collaborationSchema).parse(records);
    if (parsed.some(record => record.sessionId !== sessionId)) throw new Error('Invalid collaboration session identity');
    await atomicWrite(await this.statePath(sessionId, '$collaboration', 'records'), Buffer.from(JSON.stringify(parsed)));
  }
  async append(raw: HistoryEntry): Promise<void> {
    const entry = entrySchema.parse({...raw, time: raw.time ?? Date.now()});
    const file = this.path(entry.sessionId, entry.ownerId);
    return serialize(this.appendTails, file, () => this.appendEntry(file, entry));
  }
  private async appendEntry(file: string, entry: HistoryEntry): Promise<void> {
    await mkdir(this.directory, {recursive: true});
    const ledger = await this.ledger(entry.sessionId, entry.ownerId);
    const line = JSON.stringify(entry) + '\n';
    await appendFile(file, line, 'utf8');
    try {
      const after = fileInfo(file);
      const size = ledger.size + Buffer.byteLength(line);
      // A concurrent writer may have appended too. Never associate our single entry with its longer file.
      if (after && Number(after.size) === size) {
        const next = ledger.append(stamp(after), size, freezeTree(JSON.parse(line) as HistoryEntry));
        this.ledgers.set(file, next);
        if (next.view?.indices) this.lineMaps.set(file, next.view.indices);
      }
    } catch { /* The write committed. A later load will validate the changed file. */ }
    try {
      const directorOwned = isDirector(entry.ownerId);
      const treeDir = directorOwned
        ? join(this.directory, entry.sessionId)
        : join(this.directory, entry.sessionId, 'subagents');
      await mkdir(treeDir, {recursive: true});
      const treeFile = directorOwned
        ? join(treeDir, 'director.jsonl')
        : join(treeDir, `${entry.ownerId}.jsonl`);
      await appendFile(treeFile, line, 'utf8');
    } catch {}
  }
  private async read(file: string): Promise<string | undefined> {
    try {return await readFile(file, 'utf8');}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error;}
  }
  async rounds(sessionId: string, ownerId: string, entries: readonly HistoryEntry[]): Promise<RoundRecord[]> {
    const file = await this.statePath(sessionId, ownerId, 'rounds'), version = stamp(file);
    const view = this.currentView(sessionId, ownerId);
    if (view?.entries === entries && view.rounds?.stamp === version) return view.rounds.records;
    const raw = version ? await this.read(file) : undefined;
    if (raw === undefined) return [];
    const records = await parseRecords(roundSchema, JSON.parse(raw));
    const valid: RoundRecord[] = [];
    let deadline = performance.now() + 3;
    for (const record of records) {
      if (performance.now() >= deadline) {await yieldTurn(); deadline = performance.now() + 3;}
      if (record.end <= entries.length && record.start < record.end && entries[record.start]?.activityId === record.activityId &&
        await historyDigest(entries, record.start, record.end) === record.sourceHash) valid.push(record);
    }
    if (view?.entries === entries && valid.length === records.length) view.rounds = {stamp: version, records: freezeTree(valid)};
    return valid;
  }
  async finish(sessionId: string, ownerId: string, activityId: string, status: RoundStatus): Promise<RoundSummary> {
    return (await this.finishRecord(sessionId, ownerId, activityId, status)).summary;
  }
  async openRound(sessionId: string, ownerId: string): Promise<string | undefined> {
    const entries = await this.load(sessionId, ownerId);
    const last = entries.findLast(entry => entry.role === 'user' && entry.activityId);
    if (!last) return undefined;
    const key = last.roundId ?? last.activityId!;
    if (!entries.some(entry => entry.role === 'user' && entry.activityId === key)) return undefined;
    return (await this.rounds(sessionId, ownerId, entries)).some(record => record.activityId === key) ? undefined : key;
  }
  async lastRound(sessionId: string, ownerId: string): Promise<RoundRecord | undefined> {
    const entries = await this.load(sessionId, ownerId);
    const last = (await this.rounds(sessionId, ownerId, entries)).at(-1);
    return last && entries.slice(last.end).every(entry => entry.role === 'tool') ? last : undefined;
  }
  async finishRecord(sessionId: string, ownerId: string, activityId: string, status: RoundStatus, placement: RoundPlacement = {kind: 'round'}): Promise<RoundRecord> {
    const entries = await this.load(sessionId, ownerId);
    const own = entries.findIndex(entry => entry.activityId === activityId && entry.role === 'user');
    if (own < 0) throw new Error('Round input was not recorded.');
    const end = entries.findLastIndex(entry => entry.activityId === activityId) + 1;
    const joined = entries[own]!.roundId;
    const existing = await this.rounds(sessionId, ownerId, entries);
    // An absorbed activity extends the record it joined and keeps its memory; if that record is gone it is written as a reply instead.
    const absorbed = placement.kind === 'absorb' && joined ? existing.find(record => record.activityId === joined) : undefined;
    if (absorbed) {
      const extended: RoundRecord = {...absorbed, end, sourceHash: await historyDigest(entries, absorbed.start, end), sourceLines: this.sourceLines(sessionId, ownerId, absorbed.start, end)};
      roundSchema.parse(extended);
      return this.saveRounds(sessionId, ownerId, entries, [...existing.filter(record => record.activityId !== absorbed.activityId), extended], extended);
    }
    const reply = placement.kind !== 'round';
    // A Director activity that continued an open round closes it over the whole range, from the first entry of the round's first activity.
    const roundId = !reply && joined && entries.some(entry => entry.role === 'user' && entry.activityId === joined) ? joined : activityId;
    const start = roundId === activityId ? own : entries.findIndex(entry => entry.activityId === roundId && entry.role === 'user');
    const messages: ModelMessage[] = entries.slice(start, end).map(storedMessage);
    // The delivered text: the last assistant reply with something to say, without a synopsis ending it; a reply that is only a synopsis delivers nothing itself.
    const replies = messages.filter(message => message.role === 'assistant' && !message.contextExcluded && !message.memoryOnly && !message.textToolCall);
    const answerOf = (message: ModelMessage) => parseSynopsis(message.text).answer;
    const closing = replies.findLast(message => message.text.trim());
    const delivering = closing && answerOf(closing).trim() ? closing
      : replies.findLast(message => message !== closing && answerOf(message).trim());
    const answer = stripLeadingActionLines(delivering ? answerOf(delivering) : '');
    const dispatch = !isDirector(ownerId) && entries[start]?.inputKind === 'director';
    const final = dispatch ? reportText(answer) : answer;
    const summaryFromMessages = summarizeRound(final === answer ? messages : messages.map(message =>
      message === delivering ? {...message, text: final} : message), status);
    // The round's memory is the last synopsis written in it: ending the closing reply, or the closing follow-up's (`memoryOnly`) when that reply had none.
    const written = messages.findLast(message => message.role === 'assistant' && !message.contextExcluded && !message.textToolCall && synopsisRoundMemory(message.text));
    const accepted = status === 'completed' && !reply && written ? synopsisRoundMemory(written.text, summaryFromMessages.title) : undefined;
    const replyTitle = placement.title?.trim() || (summaryFromMessages.source === 'model' ? summaryFromMessages.title : summaryFromMessages.title && summaryFromMessages.title !== 'Completed' ? summaryFromMessages.title : 'Reply');
    const memory: RoundMemory = accepted ?? {
      title: reply && status === 'completed' ? replyTitle : status === 'completed' ? 'Round completed without structured memory' : status === 'cancelled' ? deliberateStopLabel(messages) ?? 'Execution cancelled' : 'Execution failed',
      summary: runtimeRoundSummary(messages, status, reply),
      source: 'runtime',
    };
    // The synopsis title names the round; only a parenthetical aside falls back to the text-derived one.
    const modelTitle = accepted?.title.trim();
    const summary: RoundSummary = accepted ? {title: modelTitle && !isActionLine(modelTitle) ? modelTitle : summaryFromMessages.title, report: final.slice(0, 2000) || 'Round completed.', source: 'model'} : summaryFromMessages;
    // A record rewritten for the same round keeps its ordinal; a new round takes the next number after the highest one saved and after every round the ledger opened before it.
    const raw = await this.loadRaw(sessionId, ownerId);
    const rawStart = this.lineMaps.get(this.path(sessionId, ownerId))?.[start] ?? start;
    const earlier = new Set(raw.slice(0, rawStart).flatMap(entry => entry.role === 'user' && (entry.roundId ?? entry.activityId) ? [(entry.roundId ?? entry.activityId)!] : []));
    const prior = existing.find(record => record.activityId === roundId);
    const ordinal = prior?.ordinal ?? Math.max(earlier.size, ...existing.map(record => record.ordinal ?? 0)) + 1;
    const sourceLines = this.sourceLines(sessionId, ownerId, start, end);
    const delivery = dispatch && final.trim()
      ? {title: summary.title, text: final} : undefined;
    const record: RoundRecord = {activityId: roundId, start, end, sourceHash: await historyDigest(entries, start, end), status, summary,
      ordinal, memory, sourceLines, ...(delivery ? {delivery} : {})};
    roundSchema.parse(record);
    return this.saveRounds(sessionId, ownerId, entries, [...existing.filter(item => item.activityId !== roundId), record], record);
  }
  private async saveRounds(sessionId: string, ownerId: string, entries: readonly HistoryEntry[], records: RoundRecord[], saved: RoundRecord): Promise<RoundRecord> {
    records.sort((a, b) => a.start - b.start);
    const file = await this.statePath(sessionId, ownerId, 'rounds');
    await atomicWrite(file, Buffer.from(JSON.stringify(records)));
    const view = this.currentView(sessionId, ownerId);
    if (view?.entries === entries) {
      freezeTree(saved);
      Object.freeze(records);
      view.rounds = {stamp: stamp(file), records};
    }
    try {
      const directorOwned = isDirector(ownerId);
      const treeDir = directorOwned
        ? join(this.directory, sessionId)
        : join(this.directory, sessionId, 'subagents');
      await mkdir(treeDir, {recursive: true});
      const roundsFile = directorOwned
        ? join(treeDir, 'director.rounds.json')
        : join(treeDir, `${ownerId}.rounds.json`);
      await atomicWrite(roundsFile, Buffer.from(JSON.stringify(records, null, 2)));
    } catch {}
    return saved;
  }
  async loadContext(sessionId: string, ownerId: string, entries: readonly HistoryEntry[]): Promise<ContextState | undefined> {
    const file = await this.statePath(sessionId, ownerId, 'context'), version = stamp(file);
    if (!version) return undefined;
    const view = this.currentView(sessionId, ownerId);
    // Editing an existing archive need not touch its directory's timestamp.
    if (view?.entries === entries && view.context?.stamp === version) {
      const cached = view.context;
      if (await this.archivesUnchanged(cached.archives)) return cached.state;
      const archives = await this.verifyArchives(cached.state, entries);
      if (!archives) return undefined;
      cached.archives = archives;
      return cached.state;
    }
    const raw = await this.read(file);
    if (raw === undefined) return undefined;
    const state = contextStateSchema.parse(JSON.parse(raw));
    if (state.sessionId !== sessionId || state.ownerId !== ownerId) return undefined;
    const archives = await this.validateContext(state, entries);
    if (!archives) return undefined;
    if (view?.entries === entries) view.context = {stamp: version, state: freezeTree(state), archives};
    return state;
  }
  private async validateContext(state: ContextState, entries: readonly HistoryEntry[]): Promise<ArchiveStamp[] | undefined> {
    if (state.sourceLength > entries.length || await prefixDigestAsync(entries, state.sourceLength) !== state.sourceHash) return undefined;
    const messages: ModelMessage[] = [];
    let nextYield = performance.now() + 3;
    for (let i = 0; i < state.sourceLength; i++) {
      const value = storedMessage(entries[i]!);
      if (value.role === 'context' || value.role === 'tool' && value.name === 'LoadTools') messages.push(value);
      if (performance.now() >= nextYield) {await yieldTurn(); nextYield = performance.now() + 3;}
    }
    const snapshot = contextSnapshot(messages);
    for (const key of ['discoveredTools', 'environmentBaseline', 'environmentCurrent'] as const) {
      if (state[key] !== undefined && JSON.stringify(state[key]) !== JSON.stringify(snapshot[key])) return undefined;
    }
    const inRange = (index: number) => index >= 0 && index < state.sourceLength;
    if (state.folded.some(index => !inRange(index) || entries[index]?.role !== 'user') ||
      state.memo && (state.memo.end > state.sourceLength || state.memo.end < state.sourceLength && entries[state.memo.end]?.role !== 'user') ||
      state.working && (state.working.start >= state.working.end || state.working.end > state.sourceLength || state.memo && state.working.start < state.memo.end || entries.slice(state.working.start, state.working.end).some(entry => entry.role === 'user'))) return undefined;
    return this.verifyArchives(state, entries);
  }
  // Only the same validated, immutable view can take this path. A single completion
  // per batch avoids thousands of promises on each turn. A miss needs full validation.
  private async archivesUnchanged(archives: readonly ArchiveStamp[]): Promise<boolean> {
    for (let start = 0; start < archives.length; start += 1024) {
      const end = Math.min(start + 1024, archives.length);
      const unchanged = await new Promise<boolean>(resolve => {
        let remaining = end - start, valid = true;
        for (let i = start; i < end; i++) {
          const known = archives[i]!;
          statFile(known.file, {bigint: true}, (error, info) => {
            if (error || known.stamp !== stamp(info)) valid = false;
            if (!--remaining) resolve(valid);
          });
        }
      });
      if (!unchanged) return false;
    }
    return true;
  }
  private async verifyArchives(state: ContextState, entries: readonly HistoryEntry[]): Promise<ArchiveStamp[] | undefined> {
    const {sessionId, ownerId, archives} = state;
    const checked: ArchiveStamp[] = [];
    let nextYield = performance.now() + 3;
    // Bound outstanding I/O while letting the filesystem workers overlap independent stats.
    const batch = 64;
    for (let start = 0; start < archives.length; start += batch) {
      if (performance.now() >= nextYield) {await yieldTurn(); nextYield = performance.now() + 3;}
      const valid = await Promise.all(archives.slice(start, start + batch).map(async archive => {
        const assistant = entries[archive.callIndex]?.message, result = entries[archive.resultIndex]?.message;
        if (archive.resultIndex >= state.sourceLength || archive.callIndex >= archive.resultIndex ||
          assistant?.role !== 'assistant' || result?.role !== 'tool') return false;
        const call = assistant.toolCalls?.find(call => call.id === result.callId);
        if (!call) return false;
        const file = this.archivePath(sessionId, ownerId, archive.hash);
        let version: string;
        try {version = stamp(await stat(file, {bigint: true}));}
        catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;}
        const known = this.verifiedArchives.get(file);
        const frozen = Object.isFrozen(call) && Object.isFrozen(result);
        checked.push({file, stamp: version});
        if (known?.stamp === version) {
          if (frozen && known.call === call && known.result === result) return true;
          if (JSON.stringify({call: known.call, result: known.result}) !== JSON.stringify({call, result})) return false;
        } else {
          const content = await this.read(file);
          if (content === undefined || content !== JSON.stringify({call, result}) ||
            createHash('sha256').update(content).digest('hex') !== archive.hash || stamp(file) !== version) return false;
        }
        if (frozen) this.verifiedArchives.set(file, {stamp: version, call, result});
        return true;
      }));
      if (valid.includes(false)) return undefined;
    }
    return checked;
  }
  /** The cliff compaction staged for one owner (any status), or undefined when none was staged or the file is unreadable. */
  async loadPendingFold(sessionId: string, ownerId: string): Promise<PendingFold | undefined> {
    const raw = await this.read(await this.statePath(sessionId, ownerId, 'fold'));
    if (raw === undefined) return undefined;
    try {
      const fold = pendingFoldSchema.parse(JSON.parse(raw));
      return fold.sessionId === sessionId && fold.ownerId === ownerId ? fold : undefined;
    } catch {return undefined;}
  }
  async savePendingFold(fold: PendingFold): Promise<void> {
    pendingFoldSchema.parse(fold);
    await atomicWrite(await this.statePath(fold.sessionId, fold.ownerId, 'fold'), Buffer.from(JSON.stringify(fold)));
  }
  async saveContext(state: ContextState): Promise<void> {
    const parsed = contextStateSchema.parse(state), {sessionId, ownerId} = parsed;
    const file = await this.statePath(sessionId, ownerId, 'context');
    const view = this.currentView(sessionId, ownerId);
    const archives = view && await this.validateContext(parsed, view.entries);
    await atomicWrite(file, Buffer.from(JSON.stringify(parsed)));
    if (view && archives) view.context = {stamp: stamp(file), state: freezeTree(parsed), archives};
  }
  archivePath(sessionId: string, ownerId: string, hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid tool archive identity');
    return join(this.path(sessionId, ownerId) + '.tools', hash + '.json');
  }
  async archive(sessionId: string, ownerId: string, value: unknown): Promise<string> {
    const text = JSON.stringify(value), hash = createHash('sha256').update(text).digest('hex');
    const file = this.archivePath(sessionId, ownerId, hash), directory = this.path(sessionId, ownerId) + '.tools';
    await serialize(this.archiveTails, directory, async () => {
      const existing = await this.read(file);
      if (existing !== undefined && existing !== text) throw new Error('Tool archive content verification failed');
      if (existing === undefined) await atomicWrite(file, Buffer.from(text));
    });
    return hash;
  }
}
