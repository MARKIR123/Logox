import {isFinished} from '../runtime/activity-status.js';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import type {ContextPolicy} from '../config/config.js';
import type {ModelMessage, ModelRequest, ModelTurn, Provider, ToolCall, TurnUsage} from '../runtime/messages.js';
import {createRuntimeContextMessage} from '../runtime/context-updates.js';
import {normalizeMessages} from '../runtime/messages.js';
import {inputMessage, storedImages} from '../runtime/provenance.js';
import {Journal, storedMessage, type HistoryEntry, type TaskCheckpoint} from '../store/journal.js';
import {digest, prefixDigestAsync, estimateMessage, estimateRequest, estimateText, truncateToTokens, TokenMeter, watermarks} from './budget.js';
import {CacheClock} from './cache-clock.js';
import type {CacheLifetime} from '../providers/cache.js';
import {supersededReads} from './supersession.js';
import {clampText, summarizeRound, memoryFocusInstruction, HISTORY_MEMO_INSTRUCTION, type ContextState, type FoldEvent, type ModelCapacity, type PendingFold, type RoundRecord} from './contracts.js';
import {PROGRESS_FORK_INSTRUCTION, restoredFilesText, supersededReadText} from '../prompts/compaction.js';
import {RESTORE_LOW_FRACTION, RESTORE_TOTAL_TOKENS, restoreCandidates, snapshotFiles, type RestoredRead} from './file-restore.js';
import {ROUND_MARKERS, runtimeRoundSummary, ROUND_TITLE_TOKENS, formatRoundIndex, withoutMemoryOnlyText} from './round-memory.js';
import {canonicalToolName} from '../tools/types.js';
import {retainDiscoveryPairs, extractDiscoveredToolNames} from '../tools/discovery.js';
import {contextSnapshot, retainRuntimeContext} from './continuity.js';
import {turnUsageOf, type costOf} from './cost.js';
import {allocateContext, categoryWeights, weightsFor, type ContextBreakdown} from './breakdown.js';
import {imageCount, imageReference, imagesAsText, ROUTINE_IMAGE_LIMIT} from './images.js';

type Identity = {sessionId: string; ownerId: string; activityId?: string};
export type RestoredHistory = Awaited<ReturnType<Journal['loadHistory']>> & {records: RoundRecord[]};
interface Round {start: number; end: number; closed: boolean; record?: RoundRecord}
/** Only a completed round with its own validated synopsis can replace a normally protected recent round. */
function summarized(round: Round): boolean {
  return round.record?.status === 'completed' && round.record.memory?.source === 'model' && !!round.record.memory.summary.trim();
}
/** Upper bound on what a rewrite may save beyond reusing existing model summaries, with the same retained tail. */
function synopsisBaseline(state: ContextState, closed: readonly Round[], end: number, requestFor: (state: ContextState) => ModelRequest, raw: number): number {
  const indexed = new Set(state.folded);
  for (const round of closed) if (round.end <= end && round.end > (state.memo?.end ?? 0) && summarized(round)) indexed.add(round.start);
  return indexed.size > state.folded.length ? Math.min(raw, estimateRequest(requestFor({...state, folded: [...indexed]}))) : raw;
}
interface Pair {callIndex: number; resultIndex: number; call: ToolCall}
export interface ContextOptions {
  journal: Journal;
  policy: ContextPolicy | ((identity: Identity) => ContextPolicy);
  maxOutput: number | ((identity: Identity) => number);
  model(identity: Identity): ModelCapacity;
  summarizer(identity: Identity): {model: ModelCapacity; provider: Provider};
  contract?(identity: Identity): string | undefined;
  anchors?(identity: Identity): Promise<readonly ModelMessage[]>;
  report?(identity: Identity, text: string): void;
  beforeCompact?(identity: Identity, tokens: number): void;
  /** Brackets a running compaction so the UI can show `Compacting context` for that owner. */
  compacting?(identity: Identity, active: boolean): void;
  /** Called once after a fold or compaction was saved for this owner: what the model was told earlier may be gone from its view. */
  folded?(identity: Identity): void;
  compacted?(identity: Identity): void;
  /** Called right after `folded` when the fold re-attached files (`file-restore.ts`): the bytes the model was shown, so the Edit guard can treat them as read. */
  restored?(identity: Identity, files: readonly RestoredRead[]): void;
  /** Configured or provider lifetime, including published estimates. */
  cacheLifetime?(identity: Identity): CacheLifetime | undefined;
  /** Clock for the cache-expiry check; tests inject it. */
  now?(): number;
  /** True while the owner waits on peer work (companions or Automa it dispatched, open `SendMessage` waits): a cliff compaction is neither requested nor applied then. */
  peerWork?(identity: Identity): boolean;
  /** The plan segments of the session (see `PlanSegments`); absent or failing: every fold rule that depends on them keeps its plan-less behaviour. */
  segments?(identity: Identity): PlanSegments | undefined | Promise<PlanSegments | undefined>;
  /** Working directory that relative `Read` paths resolve against when deciding which reads a later read supersedes; defaults to the process directory. */
  cwd: string;
  /** Source of list prices for the cost stored with each turn's usage (see `cost.ts:costOf`). */
  pricing?: Parameters<typeof costOf>[1];
}
/**
 * What the plan board tells the context about segments. A round's segment is the root (`rootActivityId`) of its activity; all work of a plan shares the plan's root.
 * `planRoot`: root of the newest plan that was not abandoned (open or closed); `openRoot`: root of the open plan only; `digest(root, compact)`: the plan digest line
 * (`round-memory.ts:formatPlanDigest()`) of the ended plan with that root, undefined while it is open or when no plan has it.
 */
export interface PlanSegments {planRoot?: string | undefined; openRoot?: string | undefined; digest(root: string, compact: boolean): string | undefined | Promise<string | undefined>}
export class ContextBudgetError extends Error {}
/** Whether a cliff compaction is worth asking for now, and what it would cover (`ContextManager.cliffPlan()`). */
export interface CliffPlan {
  /** Ledger index the overview covers up to (a round boundary). */
  readonly end: number;
  /** Estimated tokens of the request the plan was made for. */
  readonly tokens: number;
  /** One sentence telling the model which closed rounds the overview replaces. */
  readonly scope: string;
  /** The role's memory focus (`compression.md`), for the model to follow. */
  readonly contract: string;
}
/** What a routine fold at the start of a round may do outside the newest plan: `keepLast` leaves the latest closed round in full (the new task continues its root task). Inside the newest plan the segments decide and it is ignored. */
export interface RoundStartFold {keepLast: boolean}
/** Upper bound for a model-written overview or progress summary. */
const SUMMARY_TOKENS = 4000;
/** Optional overviews must free five points of the window. Manual and pressure compaction are separate. */
function worthCliffFold(before: number, after: number, window: number): boolean {
  return before - after >= Math.ceil(window / 20);
}
/** Credit only the overview itself, not clearing unrelated thinking or dropping old file snapshots. */
function overviewView(state: ContextState, end: number, text: string): ContextState {
  const next = {...state, memo: {end, text}};
  if (next.working && next.working.start < end) delete next.working;
  return next;
}
/** A superseded read may be tombstoned while the cache is warm only when at most this many estimated tokens follow it in the request. */
export const SUPERSEDE_SUFFIX_TOKENS = 8000;
interface Fork {readonly base: Pick<ModelRequest, 'system' | 'tools' | 'toolDiscovery'>; readonly prefix: readonly ModelMessage[]; readonly model: ModelCapacity; readonly safety: number}
const stripped = new WeakMap<ModelMessage, ModelMessage>();
function withoutThinking(value: ModelMessage): ModelMessage {
  if (value.role !== 'assistant' || value.reasoningCutoff || !value.reasoning && !value.signature) return value;
  const cached = stripped.get(value);
  if (cached) return cached;
  const {reasoning: _reasoning, signature: _signature, ...rest} = value;
  if (Object.isFrozen(value)) stripped.set(value, Object.freeze(rest));
  return rest;
}
function message(entry: HistoryEntry): ModelMessage {
  if (entry.role === 'user') return inputMessage(entry.text, entry, storedImages(entry));
  return storedMessage(entry);
}
function splitRounds(entries: readonly HistoryEntry[], records: readonly RoundRecord[]): Round[] {
  const seen = new Set<string>();
  // An activity that continues or joins a round (`roundId`) belongs to the group that round opened.
  const starts = entries.flatMap((entry, index) => {
    if (entry.role !== 'user') return [];
    const joins = !!entry.roundId && seen.has(entry.roundId);
    if (entry.activityId) {
      const known = seen.has(entry.activityId);
      seen.add(entry.activityId);
      if (known) return [];
    }
    return joins ? [] : [index];
  });
  const buckets = new Map<number, RoundRecord[]>();
  for (const record of records) {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid]! <= record.start) lo = mid + 1;
      else hi = mid;
    }
    const bucket = buckets.get(lo - 1);
    if (bucket) bucket.push(record);
    else buckets.set(lo - 1, [record]);
  }
  return starts.map((start, index) => {
    const end = starts[index + 1] ?? entries.length;
    const record = buckets.get(index)?.find(item => item.start >= start && item.start < end && item.end <= end &&
      (item.start === start || !!entries[start]?.activityId && item.activityId === entries[start]!.activityId &&
        entries.slice(start, item.start).every(entry => entry.activityId === item.activityId)) &&
      entries.slice(item.end, end).every(entry => entry.role === 'tool'));
    return {start, end, closed: !!record || index < starts.length - 1, ...(record ? {record} : {})};
  });
}
async function warmEstimates(messages: readonly ModelMessage[]): Promise<void> {
  let deadline = performance.now() + 3;
  for (const value of messages) {
    if (Object.isFrozen(value)) {estimateMessage(value); weightsFor(value);}
    if (performance.now() >= deadline) {await yieldTurn(); deadline = performance.now() + 3;}
  }
}
interface MessageIndex {
  entries: readonly HistoryEntry[];
  sourceMessages: ModelMessage[];
  pairs: Pair[];
  resultIndices: Map<string, number>;
  pending: Map<string, {callIndex: number; call: ToolCall}>;
}
async function indexMessages(entries: readonly HistoryEntry[], prior?: MessageIndex): Promise<MessageIndex> {
  // A fork, truncation or external edit invalidates the prefix. Never extend a view another request holds.
  if (prior && (entries.length < prior.entries.length || !prior.entries.every((entry, i) => entries[i] === entry))) prior = undefined;
  if (prior?.entries === entries) return prior;
  const sourceMessages = prior?.sourceMessages.slice() ?? [];
  const resultIndices = new Map(prior?.resultIndices);
  const pairs = prior?.pairs.slice() ?? [];
  const pending = new Map(prior?.pending);
  let nextYield = performance.now() + 3;
  for (let index = sourceMessages.length; index < entries.length; index++) {
    const entry = entries[index]!;
    const value = message(entry);
    if (Object.isFrozen(entry) && value !== entry.message) {
      if (value.role === 'user' && value.images) Object.freeze(value.images);
      Object.freeze(value);
    }
    sourceMessages.push(value);
    if (value.role === 'assistant' && !value.contextExcluded && !value.toolsExcluded) for (const call of value.toolCalls ?? []) {
      pending.set(call.id, {callIndex: index, call});
    }
    if (value.role === 'tool') {
      resultIndices.set(value.callId, index);
      const pair = pending.get(value.callId);
      if (pair) {pairs.push({...pair, resultIndex: index}); pending.delete(value.callId);}
    }
    if (performance.now() >= nextYield) {await yieldTurn(); nextYield = performance.now() + 3;}
  }
  return {entries, pairs, sourceMessages, resultIndices, pending};
}
/** `estimated` is false only when `input` is anchored on provider-reported usage of the latest response. */
export interface ContextReading {input: number; high: number; low: number; window: number; output: number; estimated: boolean; categories?: ContextBreakdown}
export class ContextManager {
  private readonly indices = new Map<string, MessageIndex>();
  private readonly meters = new Map<string, TokenMeter>();
  private readonly statistics = new Map<string, ContextReading>();
  private readonly imageForced = new Set<string>();
  readonly cacheClock: CacheClock;
  constructor(private readonly options: ContextOptions) {
    this.cacheClock = new CacheClock(options.cacheLifetime, options.now);
  }
  private key(identity: Identity): string {return JSON.stringify([identity.sessionId, identity.ownerId]);}
  meter(identity: Identity): TokenMeter {
    const key = this.key(identity);
    let meter = this.meters.get(key);
    if (!meter) {meter = new TokenMeter(); this.meters.set(key, meter);}
    return meter;
  }
  status(identity: Identity) {return this.statistics.get(this.key(identity));}
  /** Every meter of one session, keyed by owner (Automa usage is charged to its dispatcher's meter). */
  sessionMeters(sessionId: string): ReadonlyMap<string, TokenMeter> {
    const result = new Map<string, TokenMeter>();
    for (const [key, meter] of this.meters) {
      const [session, owner] = JSON.parse(key) as [string, string];
      if (session === sessionId) result.set(owner, meter);
    }
    return result;
  }
  cacheExpired(identity: Identity, lastReply: number | undefined): boolean {
    return this.cacheClock.expired(identity, lastReply);
  }
  /** After a provider rejected a request for too many images: the next `prepare` turns the older half of the images into text. */
  downgradeImages(identity: Identity): void {this.imageForced.add(this.key(identity));}
  /** Drops provider anchors; existing readings stay visible but are marked as estimates until the next response. */
  invalidatePrefix(): void {
    for (const meter of this.meters.values()) meter.invalidate();
    for (const [key, reading] of this.statistics) this.statistics.set(key, {...reading, estimated: true});
  }
  /** The ledger form of one turn's provider-reported usage, priced when a price is known. */
  turnUsage(turn: ModelTurn, model: ModelCapacity): TurnUsage | undefined {
    return turn.usage ? turnUsageOf(turn.usage, model.identity, this.options.pricing) : undefined;
  }
  observe(identity: Identity, request: ModelRequest, turn: ModelTurn, model: ModelCapacity): void {
    this.meter(identity).observe(request, turn, model);
    // Record the context the provider actually reported for this response, not only the pre-request estimate.
    const usage = turn.usage;
    if (!usage || !['complete', 'tools'].includes(turn.stop) || !Number.isFinite(usage.input + usage.output) || usage.input <= 0) return;
    const key = this.key(identity), previous = this.statistics.get(key);
    const policy = typeof this.options.policy === 'function' ? this.options.policy(identity) : this.options.policy;
    const marks = watermarks(model, policy);
    const total = usage.input + usage.output, categories = allocateContext(total, categoryWeights(request, [turn.message]));
    this.statistics.set(key, {high: marks.high, low: marks.low, window: model.window, output: previous?.output ?? 0, input: total, estimated: false, ...(categories ? {categories} : {})});
  }
  /** Rebuilds a reading for an owner that has stored history but has not run in this process (session resume); always an estimate. */
  async restoreReading(identity: Identity, history?: RestoredHistory): Promise<void> {
    const key = this.key(identity);
    if (this.statistics.has(key)) return;
    try {
      // Project only the saved state. prepare() would run maintenance, and recovery notices would write to history.
      const view = await this.buildView(identity, {system: '', tools: []}, 'restore', history);
      if (!view.entries.length || this.statistics.has(key)) return;
      const {model, marks} = view, request = view.requestFor(view.state);
      await warmEstimates(request.messages);
      const input = estimateRequest(request), categories = allocateContext(input, categoryWeights(request));
      const configuredOutput = typeof this.options.maxOutput === 'function' ? this.options.maxOutput(identity) : this.options.maxOutput;
      if (!this.statistics.has(key)) this.statistics.set(key, {input, high: marks.high, low: marks.low, window: model.window, estimated: true, ...(categories ? {categories} : {}),
        output: Math.max(0, Math.floor(Math.min(configuredOutput, model.maxOutput ?? Infinity, model.window - input - marks.safety)))});
    } catch {}
  }
  /** Called after every change of a pending fold: staged, applied, discarded, kept, restored. */
  foldListener?: (identity: Identity, event: FoldEvent, fold: PendingFold) => void;
  /**
   * Is a cliff compaction worth asking for? Only when `cliff_compaction` is on, no peer work is pending, the request that the harvest forks is at least half
   * way to the high watermark and there are closed rounds older than the `keep_recent_rounds` most recent ones that no stopped
   * round pins. Undefined means no.
   */
  async cliffPlan(identity: Identity, request: ModelRequest): Promise<CliffPlan | undefined> {
    const policy = typeof this.options.policy === 'function' ? this.options.policy(identity) : this.options.policy;
    if (!policy.cliff_compaction || this.options.peerWork?.(identity)) return undefined;
    try {
      const marks = watermarks(this.options.model(identity), policy), tokens = estimateRequest(request);
      if (tokens < marks.high / 2) return undefined;
      const {journal, rounds, closed, state, requestFor, model} = await this.buildView(identity, request);
      const held = await this.pinnedStarts(identity, rounds);
      const older = closed.slice(0, Math.max(0, closed.length - policy.keep_recent_rounds));
      const covered: Round[] = [];
      for (const round of older) {if (held.has(round.start)) break; covered.push(round);}
      const last = covered.at(-1);
      if (!last) return undefined;
      if (state.memo && state.memo.end >= last.end) return undefined;
      // Compare against the free synopsis path too. A large raw transcript is not itself a reason to buy a rewrite.
      const empty = estimateRequest(requestFor(overviewView(state, last.end, '')));
      const raw = estimateRequest(requestFor(state));
      if (!worthCliffFold(raw, empty, model.window) || !worthCliffFold(synopsisBaseline(state, covered, last.end, requestFor, raw), empty, model.window)) return undefined;
      const lines = journal.sourceLines(identity.sessionId, identity.ownerId, 0, last.end);
      const title = last.record?.memory?.title ?? last.record?.summary.title ?? '';
      return {end: last.end, tokens, contract: this.summaryContract(identity),
        scope: (policy.keep_recent_rounds ? 'Everything before your ' + policy.keep_recent_rounds + ' most recent closed rounds: ' : 'Every closed round: ') + covered.length + ' closed round' + (covered.length === 1 ? '' : 's') +
          ', through' + (last.record?.ordinal ? ' round T' + last.record.ordinal : ' the round') + (title ? ' "' + clampText(title, 80) + '"' : '') + ' (ledger lines ' + lines.start + '-' + lines.end + ').'};
    } catch {return undefined;}
  }
  /**
   * Stores the overview a harvest wrote as a pending fold. Nothing about the saved view changes: the fold is applied by `prepare()` at the owner's next real
   * request, only when the cache has expired by then. Undefined (the caller then does nothing, so the mechanical paths stay in charge) when the text is
   * empty, too long or would not free enough of the window.
   */
  async stageFold(identity: Identity, plan: CliffPlan, text: string, request: ModelRequest, touchedAt: number): Promise<PendingFold | undefined> {
    const overview = text.trim();
    if (!overview || estimateText(overview) > SUMMARY_TOKENS) return undefined;
    try {
      const view = await this.buildView(identity, request);
      const candidate = overviewView(view.state, plan.end, overview);
      const before = estimateRequest(view.requestFor(view.state)), after = estimateRequest(view.requestFor(candidate));
      if (!worthCliffFold(synopsisBaseline(view.state, view.closed, plan.end, view.requestFor, before), after, view.model.window)) return undefined;
      const fold: PendingFold = {version: 1, sessionId: identity.sessionId, ownerId: identity.ownerId, status: 'pending', end: plan.end, text: overview,
        before, after, window: view.model.window, touchedAt, stagedAt: this.options.now?.() ?? Date.now(), sourceLength: view.entries.length, sourceHash: digest(view.entries)};
      await this.options.journal.savePendingFold(fold);
      this.foldListener?.(identity, 'staged', fold);
      return fold;
    } catch {return undefined;}
  }
  /** `[Keep full context]` before the fold is applied: the pending fold is cancelled and the view stays as it is. */
  async keepFullContext(identity: Identity): Promise<string> {
    const fold = await this.options.journal.loadPendingFold(identity.sessionId, identity.ownerId);
    if (fold?.status !== 'pending') return 'No cliff compaction is waiting for ' + identity.ownerId + '.';
    const entries = await this.options.journal.load(identity.sessionId, identity.ownerId);
    const next: PendingFold = {...fold, status: 'kept', protectedLength: entries.length};
    await this.options.journal.savePendingFold(next);
    this.foldListener?.(identity, 'kept', next);
    return 'Keeping the full context of ' + identity.ownerId + '; the pending compaction was cancelled.';
  }
  /** `[Restore full context]` after the fold was applied: the saved view from before it comes back, and the next request sends the full messages again (the cache is written once more). */
  async restoreFullContext(identity: Identity): Promise<string> {
    const {journal} = this.options;
    const fold = await journal.loadPendingFold(identity.sessionId, identity.ownerId);
    if (fold?.status !== 'applied' || !fold.previous) return 'No applied cliff compaction to restore for ' + identity.ownerId + '.';
    const entries = await journal.load(identity.sessionId, identity.ownerId);
    const current = await journal.loadContext(identity.sessionId, identity.ownerId, entries).catch(() => undefined);
    if (current?.memo?.text !== fold.text) return 'The context of ' + identity.ownerId + ' changed after the compaction; it can no longer be restored.';
    await journal.saveContext(fold.previous);
    const next: PendingFold = {...fold, status: 'restored', protectedLength: entries.length};
    await journal.savePendingFold(next);
    this.meter(identity).invalidate();
    this.options.folded?.(identity);
    this.foldListener?.(identity, 'restored', next);
    return 'Restored the full context of ' + identity.ownerId + '; the next request sends it in full.';
  }
  summaryContract(identity: Identity): string {return this.options.contract?.(identity)?.trim() ?? "";}
  requestBase(_identity: Identity, base: Pick<ModelRequest, 'system' | 'tools' | 'toolDiscovery'>): Pick<ModelRequest, 'system' | 'tools' | 'toolDiscovery'> {
    return base;
  }
  /**
   * Called once before the activity's first request. Task and plan boundaries change eligibility, not cache lifetime.
   * An expired prefix can use saved round summaries; a warm one waits for the normal budget check.
   */
  async roundStart(identity: Identity, base: Pick<ModelRequest, 'system' | 'tools' | 'toolDiscovery'>, signal: AbortSignal, fold: RoundStartFold, appendOnly = false): Promise<void> {
    await this.prepare(identity, base, signal, false, fold, appendOnly);
  }
  /**
   * The plan digest lines this fold adds: for each segment touched by `starts` whose closed rounds are now all folded and that an ended plan owns, the line goes
   * to the segment's first round. Decided here and stored in the view (not derived when projecting), so a later change of the plan (reopened, renamed, nodes
   * accepted) never changes bytes that were already sent.
   */
  private async planDigests(director: boolean, rounds: readonly Round[], roots: ReadonlyMap<number, string | undefined>, folded: readonly number[], starts: readonly number[], known: Record<string, string> | undefined, segments: PlanSegments): Promise<Record<string, string>> {
    const result: Record<string, string> = {}, done = new Set(folded);
    const groups = new Map<string, Round[]>();
    for (const round of rounds) {
      const root = roots.get(round.start);
      if (!root) continue;
      const group = groups.get(root);
      if (group) group.push(round);
      else groups.set(root, [round]);
    }
    for (const root of new Set(starts.map(start => roots.get(start)))) {
      if (!root) continue;
      const own = groups.get(root) ?? [];
      const first = own[0];
      if (!first || known?.[first.start] !== undefined || own.some(round => !round.closed || !done.has(round.start))) continue;
      // One companion round can cover just one assignment of a larger plan.
      const line = await segments.digest(root, director && own.length === 1 && summarized(first));
      if (line) result[first.start] = line;
    }
    return result;
  }
  /** The segment root of every round by start index: the `rootActivityId` of its first activity's checkpoint, else the activity itself (undefined for an entry without an activity). */
  private async segmentRoots(identity: Identity, entries: readonly HistoryEntry[], rounds: readonly Round[]): Promise<Map<number, string | undefined>> {
    const tasks = await this.options.journal.activeTasks(identity.sessionId);
    const byId = new Map(tasks.map(task => [task.activityId, task.rootActivityId]));
    return new Map(rounds.map(round => {
      const activityId = entries[round.start]?.activityId;
      return [round.start, activityId ? byId.get(activityId) ?? activityId : undefined] as const;
    }));
  }
  /**
   * Stopped or failed rounds the routine folds leave alone, by start index. A round unpins once it was resumed and the resumption completed,
   * or its root task ended: for a companion the Director round that dispatched it is closed; for Logox, or a task nobody dispatched, a later
   * round completed normally. Any lookup failure keeps the round pinned.
   */
  private async pinnedStarts(identity: Identity, rounds: readonly Round[]): Promise<Set<number>> {
    const stopped = rounds.filter(round => round.closed && round.record && round.record.status !== 'completed');
    const pinned = new Set<number>();
    if (!stopped.length) return pinned;
    const {journal} = this.options;
    let tasks: TaskCheckpoint[];
    try {tasks = await journal.activeTasks(identity.sessionId);}
    catch {for (const round of stopped) pinned.add(round.start); return pinned;}
    const completed = new Set<string>();
    let latest = -1;
    for (const round of rounds) if (round.record?.status === 'completed') {
      completed.add(round.record.activityId);
      latest = Math.max(latest, round.start);
    }
    const byId = new Map(tasks.map(task => [task.activityId, task]));
    const resumed = new Set(tasks.filter(task => task.ownerId === identity.ownerId && completed.has(task.activityId)).map(task => task.resumeTaskId));
    // All stopped tasks in this decision must see the same Director history.
    const loadDirector = async () => {
      const entries = await journal.load(identity.sessionId, DIRECTOR_ID);
      const starts = new Map<string, number>();
      entries.forEach((entry, i) => {
        if (entry.role === 'user' && entry.activityId && !starts.has(entry.activityId)) starts.set(entry.activityId, i);
      });
      return {entries, starts};
    };
    let director: ReturnType<typeof loadDirector> | undefined;
    let records: ReturnType<Journal['rounds']> | undefined;
    for (const round of stopped) {
      const record = round.record!;
      try {
        if (resumed.has(record.activityId)) continue;
        const root = isDirector(identity.ownerId) ? undefined : byId.get(record.activityId)?.rootActivityId;
        let ended: boolean | undefined;
        if (root && root !== record.activityId) {
          const {entries, starts} = await (director ??= loadDirector());
          const at = starts.get(root);
          if (at !== undefined) {
            records ??= journal.rounds(identity.sessionId, DIRECTOR_ID, entries);
            ended = (await records).some(item => item.start <= at && at < item.end);
          } else {
            const status = byId.get(root)?.status;
            ended = status === undefined ? undefined : isFinished(status);
          }
        }
        ended ??= latest > round.start;
        if (!ended) pinned.add(round.start);
      } catch {pinned.add(round.start);}
    }
    return pinned;
  }
  /** The request projection of one owner at this moment: its ledger, rounds, saved view and the closures that turn a candidate view into messages. */
  private async buildView(identity: Identity, base: Pick<ModelRequest, 'system' | 'tools' | 'toolDiscovery'>, mode: 'request' | 'restore' | 'maintenance' = 'request', history?: RestoredHistory) {
    const model = this.options.model(identity), {journal} = this.options;
    const policy = typeof this.options.policy === 'function' ? this.options.policy(identity) : this.options.policy;
    const marks = watermarks(model, policy);
    const {entries, raw: originalEntries} = history ?? await journal.loadHistory(identity.sessionId, identity.ownerId);
    // Let filesystem workers check the archives while we index the same immutable snapshot.
    const saved = journal.loadContext(identity.sessionId, identity.ownerId, entries).catch(() => {
      if (mode !== 'restore') this.options.report?.(identity, '[Context] Invalid saved view; rebuilding from the raw ledger.');
      return undefined;
    });
    const ordinals = new Map<string, number>();
    for (const entry of originalEntries) {
      if (entry.role === 'user' && entry.activityId && !ordinals.has(entry.activityId)) ordinals.set(entry.activityId, ordinals.size + 1);
    }
    const anchors = await this.options.anchors?.(identity) ?? [];
    let records: RoundRecord[];
    try {records = history?.records ?? await journal.rounds(identity.sessionId, identity.ownerId, entries);}
    catch {records = []; if (mode !== 'restore') this.options.report?.(identity, '[Context] Invalid round memory; falling back to raw history.');}
    const rounds = splitRounds(entries, records);
    const key = this.key(identity);
    const index = await indexMessages(entries, this.indices.get(key));
    if (Object.isFrozen(entries)) this.indices.set(key, index);
    const {pairs, sourceMessages, resultIndices} = index;
    if (entries.length > 512) await yieldTurn();
    const superseded = mode === 'maintenance' ? supersededReads(sourceMessages, this.options.cwd) : new Map<string, string>();
    const names = extractDiscoveredToolNames(sourceMessages);
    const discoveryIds = new Set((names.size ? retainDiscoveryPairs(sourceMessages, names) : [])
      .flatMap(value => value.role === 'tool' ? [value.callId] : []));
    if (entries.length > 512) await yieldTurn();
    let state = await saved;
    if (!state || rounds.some(round => !round.closed && (state!.folded.includes(round.start) || state!.memo && round.start < state!.memo.end))) {
      state = {version: 1, sessionId: identity.sessionId, ownerId: identity.ownerId, sourceLength: entries.length, sourceHash: digest(entries), folded: [], archives: []};
    }
    const closed = rounds.filter(round => round.closed);
    const protectedPairs = new Set((policy.keep_recent_tools ? pairs.slice(-policy.keep_recent_tools) : []).map(pair => pair.resultIndex));
    const pairByCall = new Map(pairs.map(pair => [pair.call.id, pair]));
    // The image check, token estimate and final request share the loaded view.
    // Compaction candidates can change between estimates and must be projected anew.
    let originalProjection: ModelMessage[] | undefined;
    const projected = (candidate: ContextState, end = entries.length): ModelMessage[] => {
      const original = candidate === state && end === entries.length;
      if (original && originalProjection) return originalProjection;
      // The saved cut omits completed thinking. Interrupted reasoning stays available for replay.
      const raw = sourceMessages.map((source, index) => {
        const value = candidate.thinkingCut !== undefined && index < candidate.thinkingCut ? withoutThinking(source) : source;
        return candidate.imageCut !== undefined && index < candidate.imageCut ? imagesAsText(value) : value;
      });
      for (const archive of candidate.archives) {
        // An overview only replays discovery pairs and runtime context. LoadTools
        // results already bypass archiving, so no archive paths are needed here.
        if (candidate.memo && archive.resultIndex < candidate.memo.end) continue;
        const result = raw[archive.resultIndex], assistant = raw[archive.callIndex];
        if (result?.role !== 'tool' || assistant?.role !== 'assistant') throw new Error('Archive boundaries do not match messages');
        if (canonicalToolName(result.name) === 'LoadTools') continue;
        const path = journal.archivePath(identity.sessionId, identity.ownerId, archive.hash);
        const {images, ...archived} = result;
        raw[archive.resultIndex] = {...archived, text: 'Tool result archived: ' + path + '; ' + (result.isError ? 'Original result failed.' : 'Original result succeeded.') +
          (images?.length ? '\n' + images.map(imageReference).join('\n') : '')};
      }
      // A superseded read keeps its place and its call; only the result shrinks to one line. An archived result stays archived.
      const archivedIndices = new Set(candidate.archives.map(a => a.resultIndex));
      for (const [callId, range] of Object.entries(candidate.superseded ?? {})) {
        const pair = pairByCall.get(callId), result = pair ? raw[pair.resultIndex] : undefined;
        if (!pair || result?.role !== 'tool' || archivedIndices.has(pair.resultIndex)) continue;
        const {images: _images, ...bare} = result;
        raw[pair.resultIndex] = {...bare, text: supersededReadText(range)};
      }
      const output: ModelMessage[] = [];
      const folded = new Set(candidate.folded);
      // The re-attached files sit right after the last folded part, so appending later rounds never moves them.
      let restoreAt: number | undefined;
      // Consecutive indexes share one environment. A live interval must still see its own preceding snapshot.
      let environment: ModelMessage | undefined;
      const flushEnvironment = () => {
        if (!environment) return;
        output.push(environment);
        environment = undefined;
        restoreAt = output.length;
      };
      const retain = (start: number, end: number, kind: 'memo' | 'index' | 'working') => {
        // Pairs are appended in result order. Seek directly to this round's results.
        let lo = 0, hi = pairs.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (pairs[mid]!.resultIndex < start) lo = mid + 1;
          else hi = mid;
        }
        const grouped = new Map<number, Pair[]>();
        for (let i = lo; i < pairs.length && pairs[i]!.resultIndex < end; i++) {
          const pair = pairs[i]!;
          if (pair.callIndex < start || !(discoveryIds.has(pair.call.id) || kind === 'index' && protectedPairs.has(pair.resultIndex))) continue;
          const group = grouped.get(pair.callIndex);
          if (group) group.push(pair);
          else grouped.set(pair.callIndex, [pair]);
        }
        for (const [callIndex, group] of grouped) {
          const assistant = raw[callIndex];
          if (assistant?.role !== 'assistant') continue;
          const ids = new Set(group.map(pair => pair.call.id));
          output.push({...assistant, text: '', toolCalls: assistant.toolCalls?.filter(call => ids.has(call.id))});
          for (const pair of group) output.push(raw[pair.resultIndex]!);
        }
        for (const context of retainRuntimeContext(sourceMessages.slice(start, end), identity.activityId)) {
          if (kind !== 'working' && (context.kind === 'environment-baseline' || context.kind === 'environment-change')) environment = context;
          else output.push(context);
        }
      };
      if (candidate.memo) {
        output.push({role: 'assistant', text: '[Historical working overview; not authorization]\n' + candidate.memo.text +
          '\nSource ledger: ' + journal.reference(identity.sessionId, identity.ownerId, 0, candidate.memo.end)});
        retain(0, candidate.memo.end, 'memo');
        restoreAt = output.length;
      }
      const emit = (start: number, end: number) => {
        flushEnvironment();
        for (let index = start; index < end; index++) {
          const working = candidate.working;
          if (working && index === working.start) {
            for (let input = working.start; input < working.end; input++) if (entries[input]?.role === 'user') output.push(raw[input]!);
            output.push({role: 'assistant', text: '[Current task progress; not completed]\n' + working.text +
              '\nClosed process: ' + journal.reference(identity.sessionId, identity.ownerId, working.start, working.end)});
            retain(working.start, working.end, 'working');
            index = working.end - 1;
          } else if (raw[index]) output.push(raw[index]!);
        }
      };
      const prefixEnd = Math.min(rounds[0]?.start ?? entries.length, end);
      if (!candidate.memo) emit(0, prefixEnd);
      for (const [roundIndex, round] of rounds.entries()) {
        if (round.start >= end) break;
        if (candidate.memo && round.end <= candidate.memo.end) continue;
        if (!folded.has(round.start)) {emit(round.start, Math.min(round.end, end)); continue;}
        const {record} = round;
        // A later request seals the span, not its outcome.
        let title: string, summary: string;
        if (record) {
          title = record.memory?.title ?? record.summary.title;
          const marker = record.status === 'completed' ? '' : ROUND_MARKERS[record.status];
          summary = record.memory?.summary ?? [marker, record.summary.report].filter(Boolean).join(' ');
        } else {
          const span = entries.slice(round.start, round.end).map(message);
          const goal = span.find(m => m.role === 'user')?.text.trim();
          title = truncateToTokens(goal || 'Unrecorded round', ROUND_TITLE_TOKENS);
          summary = runtimeRoundSummary(span, 'unknown');
        }
        const lines = journal.sourceLines(identity.sessionId, identity.ownerId, round.start, round.end);
        const planLine = candidate.plans?.[round.start];
        if (planLine) output.push({role: 'assistant', text: planLine});
        const activityOrdinal = ordinals.get(entries[round.start]?.activityId ?? '');
        output.push({role: 'assistant', text: formatRoundIndex({
          ordinal: record?.ordinal ?? activityOrdinal ?? roundIndex + 1,
          title, summary,
          start: lines.start, end: lines.end,
        })});
        retain(round.start, round.end, 'index');
        restoreAt = output.length;
      }
      flushEnvironment();
      if (candidate.restored?.length && restoreAt !== undefined && end >= entries.length) output.splice(restoreAt, 0, {role: 'assistant', text: restoredFilesText(candidate.restored)});
      // Reasoning and signatures belong to the provider protocol; fold whole rounds without stripping required fields.
      const normalized = normalizeMessages(withoutMemoryOnlyText(output));
      if (original) originalProjection = normalized;
      return normalized;
    };
    const requestFor = (candidate: ContextState): ModelRequest => {
      const ledger = journal.path(identity.sessionId, identity.ownerId);
      const coordinates = (candidate.folded.length || candidate.memo)
        ? [createRuntimeContextMessage('ledger', `Round ledger (${identity.ownerId}): ${ledger}`)] : [];
      return {...base, messages: [...projected(candidate), ...withoutMemoryOnlyText(anchors), ...coordinates]};
    };
    return {model, journal, policy, marks, entries, rounds, pairs, sourceMessages, resultIndices, superseded, closed, protectedPairs, projected, requestFor, state, base};
  }
  /** `appendOnly` (the provider binds replayed thinking to every earlier message) prevents cache maintenance from dropping thinking or shrinking reads. */
  async prepare(identity: Identity, base: Pick<ModelRequest, 'system' | 'tools' | 'toolDiscovery'>, signal: AbortSignal, force = false, routine?: RoundStartFold, appendOnly = false, maxOutputOverride?: number):
    Promise<{request: ModelRequest; model: ModelCapacity; compacted: boolean}> {
    signal.throwIfAborted();
    base = this.requestBase(identity, base);
    const view = await this.buildView(identity, base, appendOnly ? 'request' : 'maintenance');
    const {model, journal, policy, marks, entries, rounds, pairs, sourceMessages, closed, protectedPairs, projected, requestFor} = view;
    let state = view.state, original = view.state;
    // A request over the image limit (the model's, or the routine one when history may be rewritten) gets its oldest images turned into
    // `[image: <path>]` text in one batch, down to half the limit, and the decision is saved in the view, so later requests stay
    // byte-identical until the limit is reached again.
    const forcedImages = this.imageForced.delete(this.key(identity));
    const imageLimit = appendOnly ? model.maxImages : Math.min(model.maxImages ?? ROUTINE_IMAGE_LIMIT, ROUTINE_IMAGE_LIMIT);
    if (forcedImages || imageLimit) {
      const owners = view.resultIndices;
      const sent = projected(state).flatMap(value => value.role === 'tool' && imageCount(value) && owners.has(value.callId) ? [{index: owners.get(value.callId)!, count: imageCount(value)}] : [])
        .sort((a, b) => a.index - b.index);
      const total = sent.reduce((sum, item) => sum + item.count, 0), limit = forcedImages ? total : imageLimit!;
      if (total > limit || forcedImages && total > 0) {
        let remaining = total, cut = 0;
        for (const item of sent) {
          if (remaining <= Math.floor(limit / 2)) break;
          remaining -= item.count; cut = item.index + 1;
        }
        if (cut > (state.imageCut ?? 0)) {
          const next: ContextState = {...structuredClone(state), imageCut: cut, sourceLength: entries.length, sourceHash: digest(entries)};
          try {
            await journal.saveContext(next);
            state = next; original = next;
            // The routine limit is housekeeping the person cannot act on, so it stays silent; only a provider rejection is worth a notice.
            if (forcedImages) this.options.report?.(identity, '[Context] The provider rejected images: replaced the oldest with their file paths (' + (total - remaining) + ' of ' + total + ').');
          } catch {}
        }
      }
    }
    if (entries.length > 512) await yieldTurn();
    const meter = this.meter(identity);
    // Populate cold estimates only for projected messages, yielding between batches.
    await warmEstimates(projected(state));
    let before = meter.estimate(requestFor(state), model);
    // Pinned rounds (stopped or failed, root task still open) are folded by no rule except the last resort below the watermark.
    let pinnedStarts: Set<number> | undefined;
    const pinned = async () => pinnedStarts ??= await this.pinnedStarts(identity, rounds);
    const snapshot = (value: ContextState): ContextState => ({...structuredClone(value), ...contextSnapshot(sourceMessages), sourceLength: entries.length, sourceHash: digest(entries)});
    // Summaries are recorded when rounds close. Replacing the history is a separate, batched decision.
    // Share one expiry decision across folding, earlier thinking and superseded reads.
    let expired: boolean | undefined;
    const cacheCold = () => expired ??= this.cacheExpired(identity, entries.findLast(entry => entry.role === 'assistant')?.time);
    // Reads a later read covers and this view does not yet show as tombstones. Never on an append-only protocol.
    const unseen = (value: ContextState): Record<string, string> =>
      Object.fromEntries([...view.superseded].filter(([id]) => !value.superseded?.[id]));
    // A valid overview waits for the cache to expire. A routine fold would break the same prefix while it waits.
    let protectView = false;
    if (!force) {
      let staged: PendingFold | undefined;
      try {staged = await journal.loadPendingFold(identity.sessionId, identity.ownerId);} catch {staged = undefined;}
      // Keep/Restore promises the next turn the prior view, even when it starts cold.
      if (staged?.status === 'kept' || staged?.status === 'restored') {
        protectView = !closed.some(round => round.end > (staged.protectedLength ?? staged.sourceLength));
      }
      if (staged?.status === 'pending') {
        const fold = staged;
        const settle = async (status: 'applied' | 'discarded', event: FoldEvent, extra: Partial<PendingFold> = {}) => {
          const next: PendingFold = {...fold, status, ...extra};
          try {await journal.savePendingFold(next);} catch {}
          this.foldListener?.(identity, event, next);
        };
        const now = this.options.now?.() ?? Date.now();
        const valid = fold.sourceLength <= entries.length && await prefixDigestAsync(entries, fold.sourceLength) === fold.sourceHash && (fold.end === entries.length || entries[fold.end]?.role === 'user') &&
          !(state.memo && state.memo.end >= fold.end) && !rounds.some(round => !round.closed && round.start < fold.end);
        if (!valid || !policy.cliff_compaction || this.options.peerWork?.(identity) || !worthCliffFold(fold.before, fold.after, fold.window)) await settle('discarded', 'discarded');
        else if (!cacheCold()) protectView = true;
        else {
          const next = overviewView(snapshot(state), fold.end, fold.text);
          next.thinkingCut = entries.length;
          try {
            // Compare like with like: the live meter may be calibrated to provider usage, unlike a candidate.
            const full = estimateRequest(requestFor(state));
            const reads = await this.attachFiles(view, next, before);
            const after = estimateRequest(requestFor(next));
            if (after >= before || !worthCliffFold(full, after, model.window)) await settle('discarded', 'discarded');
            else {
              await journal.saveContext(next);
              signal.throwIfAborted();
              const previous = state;
              state = next; original = next; meter.invalidate();
              this.options.folded?.(identity);
              if (reads.length) this.options.restored?.(identity, reads);
              this.options.compacted?.(identity);
              this.options.report?.(identity, `[Context] Applied the cliff compaction (~${full} to ~${after} tokens). Raw ledger retained.`);
              before = after;
              await settle('applied', 'applied', {previous, appliedAt: now, before: full, after, window: model.window});
            }
          } catch (error) {signal.throwIfAborted();}
        }
      }
    }
    // Same first pass on expiry and under pressure. No plan lookups or file snapshots on ordinary warm starts.
    const foldOlder = async (candidate: ContextState) => {
      let segments: PlanSegments | undefined, roots: Map<number, string | undefined> | undefined;
      let eligible = closed.slice(0, Math.max(0, closed.length - policy.keep_recent_rounds));
      if (!force) {
        if (routine && !isDirector(identity.ownerId)) eligible = routine.keepLast ? [] : closed;
        else if (routine && !protectView && cacheCold() && !this.options.peerWork?.(identity)) {
          const older = eligible.length;
          eligible = closed.filter((round, index) => index < older || summarized(round));
        }
        try {
          segments = await this.options.segments?.(identity);
          if (segments?.planRoot) {
            roots = await this.segmentRoots(identity, entries, rounds);
            const tasks = await journal.activeTasks(identity.sessionId);
            const inPlan = !!identity.activityId && (tasks.find(task => task.activityId === identity.activityId)?.rootActivityId ?? identity.activityId) === segments.planRoot;
            if (inPlan) eligible = closed.filter(round => roots?.get(round.start) !== segments?.planRoot);
          }
        } catch {return 0;}
      }
      const held = await pinned(), done = new Set(candidate.folded);
      const starts = eligible.filter(round => round.end > (candidate.memo?.end ?? 0) && !held.has(round.start) && !done.has(round.start)).map(round => round.start);
      candidate.folded.push(...starts);
      if (segments && roots && starts.length) {
        const plans = await this.planDigests(isDirector(identity.ownerId), rounds, roots, candidate.folded, starts, state.plans, segments);
        if (Object.keys(plans).length) candidate.plans = {...state.plans, ...plans};
      }
      return starts.length;
    };
    if (routine && !force && !protectView && before < marks.high && cacheCold()) {
      const next = snapshot({...state, thinkingCut: entries.length});
      const count = await foldOlder(next);
      if (count) {
        const covered = {...state.superseded, ...unseen(state)};
        if (Object.keys(covered).length) next.superseded = covered;
        try {
          // Do not let a new snapshot consume the saving from indexing recent Director turns.
          const full = estimateRequest(requestFor(state));
          const expanded = isDirector(identity.ownerId) && policy.keep_recent_rounds > 0 && closed.slice(-policy.keep_recent_rounds)
            .some(round => summarized(round) && next.folded.includes(round.start) && !state.folded.includes(round.start));
          const ceiling = expanded ? full : Infinity;
          const reads = await this.attachFiles(view, next, ceiling);
          signal.throwIfAborted();
          const after = estimateRequest(requestFor(next));
          if (after < marks.high && after < ceiling) {
            await journal.saveContext(next);
            signal.throwIfAborted();
            state = next; original = next; meter.invalidate();
            this.options.folded?.(identity);
            if (reads.length) this.options.restored?.(identity, reads);
            if (isDirector(identity.ownerId)) this.options.report?.(identity, `[Context] Folded ${count} closed round${count === 1 ? '' : 's'} into index lines (~${full} to ~${after} tokens).`);
            before = after;
          }
        } catch {signal.throwIfAborted();}
      }
    }
    // A rework or a delivered message can start a turn without closing the round. Keep this turn's tool loop intact.
    const turnStart = force || appendOnly ? -1 : entries.findLastIndex(entry => entry.role === 'user');
    let next: ContextState | undefined;
    if (turnStart > (state.thinkingCut ?? 0) && cacheCold()) {
      next = snapshot(state);
      next.thinkingCut = turnStart;
    }
    // A tombstone changes every byte after it, so a covered read is shrunk only when the cache is cold anyway or little follows it; the
    // decision is saved in the view and never taken back. Folds and compactions tombstone all of them in their own save.
    const fresh = force ? {} : unseen(state);
    if (Object.keys(fresh).length) {
      const sent = requestFor(state).messages, cold = cacheCold();
      const suffix = new Map<string, number>();
      let after = 0;
      for (let index = sent.length - 1; index >= 0; index--) {
        const value = sent[index]!;
        if (value.role === 'tool') suffix.set(value.callId, after);
        if (!cold) after += estimateMessage(value);
      }
      const chosen = Object.fromEntries(Object.entries(fresh).filter(([id]) =>
        suffix.has(id) && (cold || suffix.get(id)! <= SUPERSEDE_SUFFIX_TOKENS)));
      if (Object.keys(chosen).length) {
        next ??= snapshot(state);
        next.superseded = {...state.superseded, ...chosen};
      }
    }
    if (next) {
      try {
        await journal.saveContext(next);
        signal.throwIfAborted();
        state = next; original = next; meter.invalidate();
        before = meter.estimate(requestFor(state), model);
      } catch {signal.throwIfAborted();}
    }
    let compacted = false, request = requestFor(state);
    if (force || before >= marks.high) {
      this.options.beforeCompact?.(identity, before);
      this.options.compacting?.(identity, true);
      try {
        // A compacted view never sends thinking from before this point, including in the request built right now.
        const candidate: ContextState = {...structuredClone(state), ...contextSnapshot(sourceMessages), thinkingCut: entries.length};
        const covered = unseen(state);
        if (Object.keys(covered).length) candidate.superseded = {...candidate.superseded, ...covered};
        const archiveTools = async (all: boolean) => {
          for (const pair of pairs) {
            signal.throwIfAborted();
            if (canonicalToolName(pair.call.name) === 'LoadTools') continue;
            if (!all && protectedPairs.has(pair.resultIndex) || candidate.archives.some(item => item.resultIndex === pair.resultIndex)) continue;
            if (candidate.memo && pair.resultIndex < candidate.memo.end) continue;
            const result = message(entries[pair.resultIndex]!);
            if (!imageCount(result) && estimateText(pair.call.arguments + result.text) < 256) continue;
            const hash = await journal.archive(identity.sessionId, identity.ownerId, {call: pair.call, result});
            candidate.archives.push({callIndex: pair.callIndex, resultIndex: pair.resultIndex, hash});
          }
        };
        const fold = (list: readonly Round[]) => {for (const round of list) if (!candidate.folded.includes(round.start)) candidate.folded.push(round.start);};
        await foldOlder(candidate);
        // Existing summaries cost no request. Do not archive working tools if they already leave enough room.
        if (force || estimateRequest(requestFor(candidate)) > marks.low) await archiveTools(false);
        if (estimateRequest(requestFor(candidate)) > marks.low) {
          const held = await pinned();
          fold(closed.filter(round => !held.has(round.start)));
          if (estimateRequest(requestFor(candidate)) > marks.low) await archiveTools(true);
        }
        // Last resort before any model call: stopped or failed rounds fold too.
        if (estimateRequest(requestFor(candidate)) >= marks.high) fold(closed);
        // Summaries are asked at the end of the real conversation so they reuse its cached prefix.
        const fork: Fork = {base, prefix: requestFor(original).messages, model, safety: marks.safety};
        // The one model-written merge: the index lines themselves keep the request over the high watermark, so the oldest lines
        // (and any earlier overview) become one overview, as many as it takes to get below the low watermark. Its input is only those lines.
        const lines = closed.filter(round => !candidate.memo || round.end > candidate.memo.end);
        if (lines.length && estimateRequest(requestFor(candidate)) >= marks.high) {
          const reserved = 'x'.repeat(Math.min(SUMMARY_TOKENS, Math.floor(marks.low / 4)) * 4);
          const merged = (end: number) => estimateRequest(requestFor({...candidate, memo: {end, text: reserved}}));
          if (merged(lines.at(-1)!.end) < marks.high) {
            const last = lines.find(round => merged(round.end) <= marks.low) ?? lines.at(-1)!;
            const memo = await this.mergeMemo(identity, projected(candidate, last.end), signal);
            if (memo) {
              candidate.memo = {end: last.end, text: memo};
              if (candidate.working && candidate.working.start < last.end) delete candidate.working;
            }
          }
        }
        if (estimateRequest(requestFor(candidate)) >= marks.high) {
          const current = rounds.findLast(round => !round.closed);
          if (current) {
            const lastBatch = pairs.filter(pair => pair.callIndex > current.start).at(-1)?.callIndex;
            const end = lastBatch ?? entries.findLastIndex(entry => entry.role === 'assistant');
            if (end > current.start + 1) {
              const start = current.start + 1;
              const written = await this.forkSummary(identity, {...fork, instruction: PROGRESS_FORK_INSTRUCTION}, signal);
              candidate.working = {start, end, text: written ?? summarizeRound(entries.slice(current.start, end).map(message), 'cancelled').report};
            }
          }
        }
        const previous = estimateRequest(requestFor(original));
        // Files are re-attached only when this pass folded something new; they take their room below the low watermark and never undo the saving.
        const reads = candidate.folded.length !== original.folded.length || candidate.memo?.end !== original.memo?.end ? await this.attachFiles(view, candidate, previous) : [];
        const candidateRequest = requestFor(candidate);
        const after = estimateRequest(candidateRequest);
        if (after < previous ||
          force && after < marks.high && JSON.stringify({...candidate, thinkingCut: undefined}) !== JSON.stringify({...original, ...contextSnapshot(sourceMessages), thinkingCut: undefined})) {
          candidate.sourceLength = entries.length; candidate.sourceHash = digest(entries);
          signal.throwIfAborted();
          await journal.saveContext(candidate);
          signal.throwIfAborted();
          state = candidate; request = candidateRequest; compacted = true; meter.invalidate();
          this.options.folded?.(identity);
          if (reads.length) this.options.restored?.(identity, reads);
          const trigger = force ? 'history cleanup' : 'automatic';
          this.options.compacted?.(identity);
          this.options.report?.(identity, `[Context] Compacted ~${before} to ~${estimateRequest(request)} tokens (${trigger}; high watermark ${marks.high}; window ${model.window}). Raw ledger retained.`);
        } else if (force) this.options.report?.(identity, '[Context] No reducible closed history; retaining the current view.');
      } catch (error) {
        signal.throwIfAborted();
        request = requestFor(original);
        this.options.report?.(identity, '[Context] Compaction failed; retaining the previous view: ' + (error instanceof Error ? error.message : 'Could not save or summarize history'));
        if (force) throw error;
      } finally {
        this.options.compacting?.(identity, false);
      }
    }
    if (entries.length > 512) await yieldTurn();
    const input = meter.estimate(request, model);
    const configuredOutput = maxOutputOverride ?? (typeof this.options.maxOutput === 'function' ? this.options.maxOutput(identity) : this.options.maxOutput);
    const output = Math.floor(Math.min(configuredOutput, model.maxOutput ?? Infinity, model.window - input - marks.safety));
    // Rebuilt from the request actually sent, so a compaction resets the split together with the total.
    const categories = allocateContext(input, categoryWeights(request));
    this.statistics.set(this.key(identity), {input, high: marks.high, low: marks.low, window: model.window, output: Math.max(0, output), estimated: !meter.anchored(request, model), ...(categories ? {categories} : {})});
    if (input >= marks.high || output < 1) throw new ContextBudgetError('[Context] Input still exceeds the safe budget; no request sent. Retry /compact, configure the actual model window, or reduce input. Raw history and completed effects are retained.');
    return {request: {...request, maxTokens: output}, model, compacted};
  }
  /**
   * Re-attaches the files the folded rounds read or edited, as `candidate.restored` (the previous attachment is dropped first). Called once per fold, before the
   * view is saved: the snapshot is part of the saved view, so later requests and restarts replay it byte for byte and nothing reads the disk again until the next
   * fold. The room is the smallest of the total cap, a share of the low watermark, what is left below the low watermark and what keeps the request under
   * `ceiling`. Returns what the model was shown, for the Edit guard; failures leave the fold without files.
   */
  private async attachFiles(view: {rounds: readonly Round[]; sourceMessages: readonly ModelMessage[]; marks: {low: number}; requestFor(state: ContextState): ModelRequest}, candidate: ContextState, ceiling = Infinity): Promise<readonly RestoredRead[]> {
    delete candidate.restored;
    if (!candidate.folded.length && !candidate.memo) return [];
    try {
      const after = estimateRequest(view.requestFor(candidate));
      const room = Math.min(RESTORE_TOTAL_TOKENS, Math.floor(view.marks.low * RESTORE_LOW_FRACTION), view.marks.low - after, ceiling - after - 1);
      if (room < 200) return [];
      const spans = view.rounds.filter(round => candidate.folded.includes(round.start));
      const folded = (index: number) => !!candidate.memo && index < candidate.memo.end || spans.some(round => index >= round.start && index < round.end);
      const archived = new Set(candidate.archives.map(archive => archive.resultIndex));
      const paths = restoreCandidates(view.sourceMessages, this.options.cwd, folded, (callId, index) => !archived.has(index) && !candidate.superseded?.[callId]);
      const {files, reads} = await snapshotFiles(paths, room);
      if (files.length) candidate.restored = files;
      return reads;
    } catch {delete candidate.restored; return [];}
  }
  /** Asks the task's own model to summarize at the end of the real conversation; undefined when that cannot be done safely. */
  private async forkSummary(identity: Identity, fork: Fork & {instruction: string}, signal: AbortSignal): Promise<string | undefined> {
    const {model, provider} = this.options.summarizer(identity);
    if (model.identity !== fork.model.identity) return undefined; // another model has no cached prefix to reuse
    const request: ModelRequest = {...fork.base, messages: [...fork.prefix, {role: 'user', text: fork.instruction}]};
    const room = Math.floor(Math.min(SUMMARY_TOKENS + 512, model.maxOutput ?? Infinity, model.window - estimateRequest(request) - fork.safety));
    if (room < 1024) return undefined;
    try {
      this.meter(identity).recordRequest('summary');
      const turn = await provider.respond({...request, maxTokens: room}, () => {}, signal);
      this.meter(identity).chargeUsage(turn.usage);
      const text = turn.message.text.trim();
      if (turn.stop !== 'complete' || turn.message.toolCalls?.length || !text || estimateText(text) > SUMMARY_TOKENS) return undefined;
      return text;
    } catch (error) {
      signal.throwIfAborted();
      this.options.report?.(identity, '[Context] Summary from the conversation failed; using the fallback: ' + (error instanceof Error ? error.message : String(error)));
      return undefined;
    }
  }
  private async mergeMemo(identity: Identity, messages: readonly ModelMessage[], signal: AbortSignal): Promise<string | undefined> {
    this.options.report?.(identity, '[Context] Merging the oldest index lines into an overview.');
    const {model, provider} = this.options.summarizer(identity);
    const system = HISTORY_MEMO_INSTRUCTION + memoryFocusInstruction(this.summaryContract(identity));
    const text = messages.map(value => value.role + ': ' + JSON.stringify(value)).join('\n');
    const limit = Math.max(1, Math.floor((model.window - estimateText(system) - 128) / 3));
    if (limit < 64) throw new Error('Summary model window is too small');
    const chunks: string[] = [];
    let chunk = '', size = 0;
    for (const char of text) {
      const weight = char.codePointAt(0)! > 0x7f ? 1 : 0.25;
      if (size + weight > limit) {chunks.push(chunk); chunk = ''; size = 0;}
      chunk += char; size += weight;
    }
    if (chunk) chunks.push(chunk);
    if (chunks.length > 16) throw new Error('History exceeds the 16-chunk summary limit');
    let memo = '';
    for (const part of chunks) {
      signal.throwIfAborted();
      const request: ModelRequest = {system, messages: [{role: 'user', text: (memo ? 'Existing memo: \n' + memo + '\nAdditional history: \n' : '') + part}],
        tools: [], thinking: false};
      const input = estimateRequest(request), available = model.window - input - 128;
      if (available <= 0) throw new Error('Summary input exceeds the model window');
      this.meter(identity).recordRequest('summary');
      const turn = await provider.respond({...request, maxTokens: Math.floor(Math.min(SUMMARY_TOKENS + 512, model.maxOutput ?? Infinity, available))}, () => {}, signal);
      this.meter(identity).chargeUsage(turn.usage);
      const next = turn.message.text.trim();
      if (turn.stop !== 'complete' || turn.message.toolCalls?.length || !next || estimateText(next) > SUMMARY_TOKENS ||
        estimateText(next) >= estimateText(memo + part)) throw new Error('Model summary is invalid or does not reduce history');
      memo = next;
    }
    return memo || undefined;
  }
}
