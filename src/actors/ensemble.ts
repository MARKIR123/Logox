import {isFinished, isQueuedOrPaused, isWorking} from '../runtime/activity-status.js';
import {formatPeerEnvelope, formatReportEnvelope, peerEnvelopeSummary, reportText} from '../runtime/envelope.js';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import type {JobGrant} from '../tools/orchestration/AutomaTool/grant.js';
import type {ParentTurn} from '../tools/orchestration/AutomaTool/fork.js';
import {formatFailureDetail} from '../providers/http.js';
import type {ToolResult} from '../tools/types.js';
import type {AutomaSwarm} from '../runtime/contracts.js';
import {randomUUID} from 'node:crypto';
import {RuntimeStore} from '../runtime/store.js';
import {immutable, type InteractionInput, type InteractionOutcome, type Step, type TaskOriginData} from '../runtime/contracts.js';
import {repairToolResults, type ImageBlock, type ToolCall, type ModelMessage, type TurnUsage} from '../runtime/messages.js';
import {loadReferencedImages} from '../context/images.js';
import {summarizeRound, type RoundRecord, type RoundSummary, type RoundStatus} from '../context/contracts.js';
import {withoutMemoryOnlyText, type TaskDelivery} from '../context/round-memory.js';
import {storedMessage, type HistoryEntry, type HistoryStore, type RoundPlacement, type TaskCheckpoint} from '../store/journal.js';
import {inputKind, type InputKind, type RuntimeNotice} from '../runtime/provenance.js';
import {roundEffect} from '../runtime/round-scope.js';
import {DeliveryQueue} from './delivery-queue.js';
import {checkpointOrigin, type RestartDependencies} from './restart.js';
import type {DeliveryKind} from '../runtime/delivery.js';
import {UserCancelledError} from '../kernel/agent.js';
import {killActiveProcess, killActivityProcesses, closeBackgroundJobs} from '../tools/process.js';
import {createRuntimeContextMessage, type RuntimeContextMessage} from '../runtime/context-updates.js';
import {DIRECTOR_STOP_DEFAULT_REASON, USER_INTERRUPT_MARKER, directorStopMarker, userInterruptMarkerWithWorking} from '../prompts/runtime/interruption.js';
import {diagnosticOf, stopReasonFor, type StopCause, type StopReasonCode} from '../runtime/stop-reason.js';
import {RESUMED_AFTER_STOP, resumePausedPrompt} from '../tools/orchestration/ActorTool/prompt.js';

import {builtinActors} from './builtins.js';
import {parseSynopsis} from '../context/synopsis.js';

// Fallback roles share the shipped profile colors with builtinActors. Runtime
// prefers the loaded catalog; keep this compatibility shape without card surfaces.
function builtinColor(id: string): string {
  const actor = builtinActors.find(actor => actor.id === id);
  if (!actor) throw new Error('Missing shipped actor: ' + id);
  return actor.color;
}
export const cast = immutable({
  logox: {symbol: '◈', name: 'Logox', title: 'Director', color: builtinColor('logox')},
  aletheia: {symbol: '◎', name: 'Aletheia', title: 'Scout', color: builtinColor('aletheia')},
  techne: {symbol: '⊞', name: 'Techne', title: 'Builder', color: builtinColor('techne')},
  kalon: {symbol: '✧', name: 'Kalon', title: 'Aesthete', color: builtinColor('kalon')},
});
export type ActorId = keyof typeof cast;
export type StopReason = StopCause;

/** The ledger marker for a deliberate stop, or nothing for shutdown and crash recovery (their wording lives in runtime recovery texts). */
export function stopNotice(reason: StopReason | undefined, detail: string | undefined, activityId: string): RuntimeContextMessage | undefined {
  // For a user stop the detail, when present, is the comma-separated names of companions that keep working.
  if (reason === 'user') return createRuntimeContextMessage('interruption', detail ? userInterruptMarkerWithWorking(detail.split(', ')) : USER_INTERRUPT_MARKER, {activityId, slot: 'interruption', by: 'user'});
  if (reason === 'director_cancel') return createRuntimeContextMessage('interruption', directorStopMarker(detail?.trim() || DIRECTOR_STOP_DEFAULT_REASON), {activityId, slot: 'interruption', by: 'director'});
  return undefined;
}
export interface TaskOrigin extends Omit<TaskOriginData, 'authorization' | 'stopReason' | 'diagnostic'> {
  authorization?: readonly string[] | undefined;
  priority?: boolean;
}
export interface TaskResult<Id extends string = string> extends TaskOrigin {
  sessionId: string; ownerId: Id; activityId: string; source: string;
  summary: RoundSummary; delivery?: TaskDelivery; status: RoundStatus; error?: unknown; stopReason?: StopReason;
  /** How the work ended, in the one outcome vocabulary (`../runtime/stop-reason.ts`), and the short error line when an error ended it. */
  stop?: StopReasonCode; diagnostic?: string;
}
export interface ActorContext<Id extends string = string> extends TaskOrigin {
  readonly source?: string;
  /** Set when a stateless worker acts for this actor: permissions stay the principal's, reads never count as the principal's own. */
  readonly via?: {readonly label: string; readonly workerId: string; readonly grant: JobGrant; /** A fork: a copy of the principal, not a worker with a brief. */ readonly fork?: boolean};
  /** Set by the kernel while it runs a turn's tool calls: the request that turn was sent as, so `Automa` can fork from it (`fork.ts`). Absent in a worker's context. */
  readonly parentTurn?: ParentTurn;
  /** Stops an unattended run once a tool loop reaches its limit. Interactive contexts omit it. */
  onRepeatLimit?(reason: string): void;
  readonly callId?: string;
  onOffload?(): void;
  startTool?(): void;
  reportScript?(calls: NonNullable<Step['script']>): void;
  /** The active kernel's validation and dispatch, including its MCP extension. */
  scriptTool?(call: ToolCall, context: ActorContext): Promise<ToolResult>;
  readonly inScript?: boolean;
  /** Only the internal use() loader sets this on its ordinary Read child. */
  readonly scriptProgram?: boolean;
  reportSwarm?(swarm: AutomaSwarm): void;
  /** The `auto` approval model decided the running call (set by the kernel per call; absent in a worker's context). */
  autoReviewed?(verdict: {readonly decision: 'approved' | 'denied'; readonly reason: string}): void;
  reportBriefCheck?(status: Step['briefCheck']): void;
  wait?(reason: string): () => void;
  drainInbox?(): readonly ModelMessage[] | Promise<readonly ModelMessage[]>;
  /** Whether the last inbox drain delivered new human or Director input. */
  inboundUserOrDirector?(): boolean;
  humanInputs?(): readonly string[];
  hasPendingInbox?(): boolean;
  /** A targeted human Steer has been admitted but not yet read at a step boundary. */
  steerPending?(): boolean;
  /** Change notification only; check hasPendingInbox for this recipient before yielding. */
  subscribeInbox?(listener: () => void): () => void;
  inboundRecovery?(): TaskOrigin['recovery'];
  closeInbox?(): Promise<readonly ModelMessage[]>;
  readonly sessionId: string;
  readonly activityId: string;
  readonly ownerId: Id;
  readonly history: readonly HistoryEntry[];
  /** Images the prompt of this run references (human input only); the kernel sends them with the prompt. */
  readonly promptImages?: readonly ImageBlock[];
  readonly reviewMessages?: () => readonly ModelMessage[];
  readonly signal: AbortSignal;
  /** Why this run is being stopped, once it is (`user` for Esc / Ctrl+C, `director_cancel` for CancelActor). */
  readonly stopReason?: () => StopReason | undefined;
  report(stage: string, detail: string): void;
  say(text: string): void;
  record(message: ModelMessage, step?: Step, usage?: TurnUsage): Promise<void>;
  ask(input: Omit<Extract<InteractionInput, {kind: 'question'}>, 'sessionId' | 'activityId' | 'ownerId'>, operation?: AbortSignal): Promise<InteractionOutcome>;
  permission(input: Omit<Extract<InteractionInput, {kind: 'permission'}>, 'sessionId' | 'activityId' | 'ownerId'>, operation?: AbortSignal): Promise<boolean>;
  /** Like `permission`, but returns the user's full answer (grant scope, denial note). Absent in minimal contexts; callers fall back to `permission`. */
  askPermission?(input: Omit<Extract<InteractionInput, {kind: 'permission'}>, 'sessionId' | 'activityId' | 'ownerId'>, operation?: AbortSignal): Promise<PermissionAnswer>;
}
export interface PermissionAnswer {readonly decision: 'allow_once' | 'allow_session' | 'allow_project' | 'deny'; readonly note?: string}
export type ActorExecutor<Id extends string = ActorId> = (prompt: string, context: ActorContext<Id>) => Promise<void>;
export interface EnsembleOptions<Id extends string = ActorId> {
  concurrency?: 'serial' | 'actor';
  deliveries?: DeliveryQueue;
  settled?(activityId: string, status: RoundStatus): Promise<void>;
  member?(ownerId: string): {name: string; title: string} | undefined;
  /** Bind the execution context at dispatch; enter it only when this task acquires its slot. */
  captureScope?(human: boolean): (owner: string, run: () => Promise<void>) => Promise<void>;
  taskStart?(context: ActorContext<Id>): Promise<void>;
  /**
   * Runs once the activity's input is recorded and before its first model request, only for activities that open a round (a Director
   * dispatch, a human task) or, for Logox, continue one; never for a teammate-started aside. `keepLast` is true when the new task has the same
   * root task as the actor's latest closed round (used outside the newest plan; inside it the fold goes by plan segment).
   */
  roundStart?(context: ActorContext<Id>, info: {keepLast: boolean}): Promise<void>;
  directAnchor?(result: {sessionId: string; ownerId: Id; activityId: string; status: RoundStatus}): Promise<void>;
  handoff?(result: TaskResult<Id>): Promise<void>;
  closeWarning?(message: string): void;
}
export interface TaskHandle {readonly activityId: string; readonly done: Promise<void>; cancel(): void}
interface Task<Id extends string> {ownerId: Id; prompt: string}
interface QueuedTask<Id extends string> extends Task<Id> {
  scope?: ReturnType<NonNullable<EnsembleOptions<Id>['captureScope']>> | undefined;
  activityId: string; source: string; origin: TaskOrigin; controller: AbortController;
  receivedAt: number;
  stoppedAt?: number;
  ready: Promise<void>; done: Promise<void>; resolve(): void; stopReason?: StopReason; stopDetail?: string;
  /** How the task ended, set once when it settles; written to the checkpoint and the activity. */
  stop?: StopReasonCode; diagnostic?: string;
  /** Final status and full report once the task has ended; read by tasks that run `after` it. */
  outcome?: {status: RoundStatus; title: string; text: string};
  /** A dependency failed or was stopped: the task is being cancelled and never runs. */
  doomed?: boolean;
  /** The user recalled this input within the recall window before visible output: erase it completely from live and persisted views. */
  recalled?: boolean;
  dependenciesReleased?: boolean;
  /** The reports of the tasks this one waited for, entered into its history after the brief as messages from their authors (`releaseDependencies`). */
  dependencyReports?: readonly {readonly from: string; readonly text: string}[];
  resume?: 'task' | 'batch';
}
/** A teammate-message activity's title: the message summary from its `[Message from X · summary]` header, else the task title. */
function asideTitle(prompt: string, origin: TaskOrigin): string | undefined {
  return peerEnvelopeSummary(prompt) || origin.taskTitle?.trim() || undefined;
}
const DEPENDENCY_REPORT_LIMIT = 8000;
export class EnsembleRuntime<Id extends string> {
  private readonly queue: QueuedTask<Id>[] = [];
  private readonly tasks = new Map<string, QueuedTask<Id>>();
  private readonly finished = new Map<string, {ownerId: string; status: RoundStatus; title: string; text: string}>();
  private readonly activeSlots = new Map<Id, Promise<void>>();
  /** Blockers a restart interrupted (activity id to owner); they count as unfinished until the Director resumes them. */
  private readonly interrupted = new Map<string, string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly pendingWrites = new Map<Promise<void>, boolean>();
  readonly deliveries: DeliveryQueue;
  private readonly inboxes = new Map<string, {pending: Set<Promise<void>>; sealed: boolean}>();
  private closed = false;
  constructor(readonly sessionId: string, readonly store: RuntimeStore, private readonly history: HistoryStore,
    private readonly execute: ActorExecutor<NoInfer<Id>>, private readonly options: EnsembleOptions<Id> = {}) {
    this.deliveries = options.deliveries ?? new DeliveryQueue(sessionId, history);
  }

  dispatchBatch(tasks: readonly Task<Id>[]): readonly TaskHandle[] {
    const grouped = new Map<Id, string[]>();
    for (const task of tasks) {
      const prompts = grouped.get(task.ownerId) ?? [];
      prompts.push(task.prompt);
      grouped.set(task.ownerId, prompts);
    }
    return [...grouped].map(([ownerId, prompts]) => this.dispatch(ownerId, prompts.join('\n\n')));
  }

  dispatch(ownerId: Id, prompt: string, source: string = DIRECTOR_ID, origin: TaskOrigin = {}): TaskHandle {
    if (this.closed) throw new Error('Ensemble is closed');
    const member = this.options.member ? this.options.member(ownerId) : Object.hasOwn(cast, ownerId) ? cast[ownerId as ActorId] : undefined;
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(ownerId) || !member || !prompt.trim() || !/^(?:direct|[a-z][a-z0-9_-]{0,63})$/.test(source)) throw new Error('Invalid actor or task');
    const host = origin.inputKind === 'collaboration' && !origin.resumeTaskId ? this.queuedHost(ownerId) : undefined;
    if (host) return this.foldIntoQueued(host, prompt, source);
    const activityId = randomUUID();
    origin = {...origin, rootActivityId: origin.rootActivityId ?? activityId, inputKind: inputKind({ownerId, source, ...origin})};
    this.store.activities.create({
      sessionId: this.sessionId, activityId, ownerId, kind: isDirector(ownerId) ? 'director' : 'actor',
      title: origin.taskTitle ?? (member.name + ' · ' + member.title),
      status: 'queued', stage: this.waitingStage(origin.after) ?? 'Waiting to enter', detail: prompt,
      ...this.identityOrigin(origin),
    });
    if (!(isDirector(ownerId) && origin.inputKind === 'actor')) this.store.message(this.sessionId, ownerId, 'user', prompt, {activityId, source, inputKind: origin.inputKind ?? 'unknown', attachments: origin.attachments});
    const task = this.enqueue(ownerId, prompt, activityId, source, origin, task => this.checkpoint(task, 'queued'));
    // Work waiting on the task being resumed (interrupted by a restart, or ended failed or stopped) now waits on its continuation, so a resumed batch keeps its dependents instead of cancelling them.
    if (origin.resumeTaskId) {
      const restarted = this.interrupted.delete(origin.resumeTaskId);
      if (restarted || (this.finished.get(origin.resumeTaskId)?.status ?? 'completed') !== 'completed') this.remapAfter(origin.resumeTaskId, activityId);
    }
    return {activityId, done: task.done, cancel: () => {this.cancel(activityId);}};
  }
  /** Registers a task and queues it behind everything of equal or higher priority; `prepare` writes its initial checkpoint. */
  private enqueue(ownerId: Id, prompt: string, activityId: string, source: string, origin: TaskOrigin, prepare: (task: QueuedTask<Id>) => Promise<void>): QueuedTask<Id> {
    const controller = new AbortController();
    this.controllers.set(activityId, controller);
    let resolve!: () => void;
    const done = new Promise<void>(finish => {resolve = finish;});
    const task: QueuedTask<Id> = {ownerId, prompt, activityId, source, origin, controller, resolve, done, receivedAt: Date.now(), ready: Promise.resolve(),
      scope: this.options.captureScope?.(origin.inputKind === 'human')};
    // A restored paused task remains idle while its checkpoint is flushed.
    const status = this.store.activities.get(this.sessionId, activityId)?.status;
    task.ready = this.trackWrite(prepare(task), status !== 'paused');
    void task.ready.catch(() => {});
    this.tasks.set(activityId, task);
    const priority = (item: QueuedTask<Id>) => item.origin.inputKind === 'human' ? 0 : item.origin.priority ? 1 : item.origin.coordinationWake ? 3 : 2;
    const nextIndex = this.queue.findIndex(item => priority(item) > priority(task));
    if (nextIndex >= 0) this.queue.splice(nextIndex, 0, task); else this.queue.push(task);
    queueMicrotask(() => this.pump());
    return task;
  }
  /** Recreates Director dispatches that never started before a restart as paused members of their batches; nothing runs until the batch is resumed. */
  restoreQueued(checkpoints: readonly TaskCheckpoint[], dependencies: RestartDependencies): void {
    if (this.closed) throw new Error('Ensemble is closed');
    for (const [id, ownerId] of dependencies.interrupted) this.interrupted.set(id, ownerId);
    for (const [id, ended] of dependencies.ended) this.finished.set(id, ended);
    for (const checkpoint of checkpoints) {
      const {activityId, ownerId, prompt, source, time} = checkpoint, origin = checkpointOrigin(checkpoint);
      const member = this.options.member ? this.options.member(ownerId as Id) : Object.hasOwn(cast, ownerId) ? cast[ownerId as ActorId] : undefined;
      if (!member || !origin.batchId || this.tasks.has(activityId)) continue;
      if (!this.store.activities.get(this.sessionId, activityId)) {
        this.store.activities.create({sessionId: this.sessionId, activityId, ownerId, kind: 'actor', title: origin.taskTitle ?? (member.name + ' · ' + member.title),
          status: 'paused', stage: 'Waiting for further instructions', detail: prompt, ...this.identityOrigin(origin)});
        this.store.message(this.sessionId, ownerId, 'user', prompt, {activityId, source, inputKind: 'director', time});
      }
      this.enqueue(ownerId as Id, prompt, activityId, source, origin, async task => {
        await this.checkpoint(task, 'paused');
      });
    }
  }
  /** A resumed blocker has a new activity: queued tasks that waited for the interrupted one now wait for it. */
  private remapAfter(previous: string, next: string): void {
    for (const task of this.queue) {
      if (!task.origin.after?.includes(previous)) continue;
      task.origin = {...task.origin, after: task.origin.after.map(id => id === previous ? next : id)};
      this.store.activities.update(this.sessionId, task.activityId, {after: [...task.origin.after!]});
      task.ready = this.trackWrite(task.ready.then(() => this.checkpoint(task, this.store.activities.get(this.sessionId, task.activityId)?.status === 'paused' ? 'paused' : 'queued')));
      void task.ready.catch(() => {});
    }
  }
  /** A Director-dispatched task of `ownerId` that has not started yet (held by `after`, a paused batch or a busy actor). */
  private queuedHost(ownerId: string): QueuedTask<Id> | undefined {
    return this.queue.find(task => task.ownerId === ownerId && task.origin.inputKind === 'director' && !task.doomed && !task.controller.signal.aborted);
  }
  /** A peer message for an actor whose dispatched task has not started joins that task instead of opening a second card that would run first and hold the actor's slot. */
  private foldIntoQueued(host: QueuedTask<Id>, text: string, source: string): TaskHandle {
    host.prompt = host.prompt + '\n\n' + text;
    this.store.message(this.sessionId, host.ownerId, 'user', text, {activityId: host.activityId, source, inputKind: 'collaboration'});
    host.ready = this.trackWrite(host.ready.then(() => this.checkpoint(host, this.store.activities.get(this.sessionId, host.activityId)?.status === 'paused' ? 'paused' : 'queued')));
    void host.ready.catch(() => {});
    return {activityId: host.activityId, done: host.done, cancel: () => {}};
  }
  isBusy(): boolean {return [...this.controllers.keys()].some(id => this.store.activities.get(this.sessionId, id)?.status !== 'paused') || [...this.pendingWrites.values()].some(Boolean);}
  queuedInputs(ownerId?: string) {
    return this.queue.filter(task => task.origin.inputKind === 'human' && (!ownerId || task.ownerId === ownerId))
      .map(task => ({activityId: task.activityId, ownerId: task.ownerId, text: task.prompt}));
  }

  getActiveTask(ownerId: string): QueuedTask<Id> | undefined {
    return [...this.tasks.values()].find(task => {
      if (task.ownerId !== ownerId) return false;
      const status = this.store.activities.get(this.sessionId, task.activityId)?.status;
      return status !== undefined && isWorking(status);
    });
  }
  canReceiveMessage(ownerId: string): boolean {
    const active = this.getActiveTask(ownerId);
    const inbox = active && this.inboxes.get(active.activityId);
    return !!active && !!inbox && !inbox.sealed && !active.controller.signal.aborted;
  }

  async injectTaskMessage(targetOwnerId: string, message: string, source = DIRECTOR_ID, summary?: string, mode: 'interrupt' | 'queue' = 'queue',
    delivery: {reply?: boolean; activityId?: string; attachments?: TaskOriginData['attachments']; inputKind?: InputKind; kind?: DeliveryKind; notice?: RuntimeNotice | undefined} = {}): Promise<boolean> {
    const active = this.getActiveTask(targetOwnerId);
    const inbox = active && this.inboxes.get(active.activityId);
    if (!active || !inbox || inbox.sealed || active.controller.signal.aborted ||
      delivery.activityId && delivery.activityId !== active.activityId) return false;
    const human = delivery.inputKind === 'human';
    const kind = human ? 'human_steer' : delivery.kind ?? 'collaboration';
    const input = human ? 'human' : mode === 'interrupt' ? 'collaboration_interrupt' : 'collaboration';
    // Automa keeps its result envelope for the model even though the timeline displays a notice.
    const fullText = human || (delivery.notice && delivery.notice.kind !== 'automa') ? message : formatPeerEnvelope({kind: delivery.reply ? 'reply' : 'message', from: source, summary}, message);
    const write = this.trackWrite((async () => {
      await this.deliveries.enqueue({ownerId: targetOwnerId, targetActivityId: active.activityId,
        source, kind, inputKind: input, text: fullText, attachments: human ? delivery.attachments : undefined, time: Date.now(), ...(delivery.notice ? {notice: delivery.notice} : {})});
      this.store.message(this.sessionId, targetOwnerId as Id, 'user', fullText, {
        activityId: active.activityId, source, inputKind: input, attachments: human ? delivery.attachments : undefined, ...(delivery.notice ? {notice: delivery.notice} : {}),
      });
      if (mode === 'interrupt' && !human && !active.controller.signal.aborted) {
        killActivityProcesses(active.activityId, `Interrupted by ${source}: ${summary || message.slice(0, 80)}`, 'system', this.sessionId);
      }
    })());
    inbox.pending.add(write);
    try {await write;} finally {inbox.pending.delete(write);}
    return true;
  }

  cancelTool(actorId: string, toolId?: string, reason = 'Cancelled by Director'): {success: boolean; message: string} {
    const active = this.getActiveTask(actorId);
    if (!active) return {success: false, message: `No active running task found for actor '${actorId}'.`};
    const targetId = toolId || active.activityId;
    const killed = toolId ? killActiveProcess(toolId, reason, 'director', this.sessionId) : killActivityProcesses(active.activityId, reason, 'director', this.sessionId) > 0;
    if (killed) {
      return {success: true, message: `Successfully cancelled tool process for ${actorId} (target: ${targetId}): ${reason}`};
    }
    return {success: true, message: `Tool cancellation signal delivered to ${actorId}. Tool may have already completed.`};
  }

  cancelActor(actorId: string, scope: 'tool' | 'activity', toolId?: string, reason = 'Cancelled by Director', activityId?: string): {success: boolean; message: string} {
    if (scope === 'tool') {
      return this.cancelTool(actorId, toolId, reason);
    }
    const target = activityId === undefined
      ? this.getActiveTask(actorId) ?? [...this.tasks.values()].find(task => {
        if (task.ownerId !== actorId) return false;
        const status = this.store.activities.get(this.sessionId, task.activityId)?.status;
        return status !== undefined && isQueuedOrPaused(status);
      })
      : this.tasks.get(activityId);
    if (target?.ownerId !== actorId) {
      return {success: false, message: `No matching running, queued or paused activity found for actor '${actorId}'.`};
    }
    const cancelled = this.cancel(target.activityId, 'director_cancel', reason);
    return {
      success: cancelled,
      message: cancelled
        ? `Successfully cancelled activity ${target.activityId} for actor '${actorId}': ${reason}`
        : `Activity ${target.activityId} was already finalized.`,
    };
  }
  cancel(activityId: string, reason: StopReason = 'user', detail?: string, options?: {recall?: boolean}): boolean {
    const task = this.tasks.get(activityId);
    // Recall purges the live record before its exclusion finishes. Shutdown still
    // waits for that work, but must not cancel the same task a second time.
    if (!task || task.recalled) return false;
    const status = this.store.activities.get(this.sessionId, activityId)?.status;
    if (status !== undefined && isFinished(status)) return false;
    if (reason === 'user' || reason === 'director_cancel') task.stoppedAt ??= Date.now();
    task.stopReason = reason;
    if (detail) task.stopDetail = detail;
    if (options?.recall) {
      task.recalled = true;
      this.store.purgeActivity(this.sessionId, activityId);
    } else {
      this.store.activities.update(this.sessionId, activityId, {stopReason: stopReasonFor({status: 'cancelled', cause: reason})});
    }
    task.controller.abort();
    const index = this.queue.indexOf(task);
    if (index >= 0) {
      this.queue.splice(index, 1);
      this.controllers.delete(activityId);
      if (task.recalled) {
        void this.trackWrite(task.ready.catch(() => {}).then(async () => {
          await this.history.excludeActivity?.(this.sessionId, task.ownerId, activityId);
        }).finally(() => {
          this.tasks.delete(activityId);
          this.pump();
        })).catch(() => {});
        task.resolve();
        return true;
      }
      task.stop = stopReasonFor({status: 'cancelled', cause: reason});
      this.store.activities.update(this.sessionId, activityId, {status: 'cancelled', stage: 'Interrupted', stopReason: task.stop, detail: (reason === 'user' ? undefined : detail) ?? 'Queued task cancelled'});
      void this.trackWrite(task.ready.catch(() => {}).then(async () => {
        // A task that never started keeps its queued checkpoint on shutdown, so the next session can restore it.
        if (reason !== 'shutdown') await this.checkpoint(task, 'cancelled');
        await this.options.handoff?.({sessionId: this.sessionId, ownerId: task.ownerId, activityId, source: task.source,
          ...task.origin, status: 'cancelled', stopReason: reason, stop: task.stop!, summary: {title: 'Queued task cancelled', report: 'The task had not started.', source: 'local'}});
        await this.options.settled?.(activityId, 'cancelled');
      }).finally(() => {
        // Keep the prerequisite open until its cancellation handoff has paused dependent work.
        this.finished.set(activityId, {ownerId: task.ownerId, status: 'cancelled', title: 'Queued task cancelled', text: (reason === 'user' ? undefined : detail) ?? 'The task had not started.'});
        this.tasks.delete(activityId);
        this.pump();
      })).catch(() => {this.store.message(this.sessionId, task.ownerId, 'notice', 'Failed to save queued-cancel checkpoint; the task will not run automatically after restart', {activityId});});
      task.resolve();
    }
    return true;
  }
  pauseBatch(batchId: string): void {
    for (const task of this.queue.filter(task => task.origin.batchId === batchId)) {
      if (this.store.activities.get(this.sessionId, task.activityId)?.status !== 'queued' || task.doomed) continue;
      this.store.activities.update(this.sessionId, task.activityId, {status: 'paused', stage: 'Waiting for further instructions'});
      task.ready = this.trackWrite(task.ready.then(() => this.checkpoint(task, 'paused')));
      void task.ready.catch(() => {});
    }
  }
  resumePaused(activityId: string, request: string): boolean {
    const task = this.queue.find(task => task.activityId === activityId);
    if (!task || task.doomed || this.store.activities.get(this.sessionId, activityId)?.status !== 'paused') return false;
    task.prompt = resumePausedPrompt(task.prompt, request);
    this.requeuePaused(task, 'task');
    this.pump();
    return true;
  }
  resumeBatch(batchId: string): void {
    for (const task of this.queue.filter(task => task.origin.batchId === batchId)) {
      if (this.store.activities.get(this.sessionId, task.activityId)?.status !== 'paused' || task.doomed) continue;
      const lost = task.origin.after?.find(id => this.interrupted.has(id));
      if (lost) {
        task.doomed = true; task.dependenciesReleased = true;
        queueMicrotask(() => {this.cancel(task.activityId, 'director_cancel', `Not started: the task it waited for (${this.interrupted.get(lost)}, ${lost}) was interrupted by a restart.`);});
        continue;
      }
      this.requeuePaused(task, 'batch');
    }
    this.pump();
  }
  private requeuePaused(task: QueuedTask<Id>, resume: 'task' | 'batch'): void {
    task.resume = resume;
    this.store.activities.update(this.sessionId, task.activityId, {status: 'queued', stage: this.waitingStage(task.origin.after) ?? 'Waiting to enter'});
    task.ready = this.trackWrite(task.ready.then(() => this.checkpoint(task, 'queued')));
    void task.ready.catch(() => {});
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const task of [...this.tasks.values()]) this.cancel(task.activityId, 'shutdown');
    await Promise.allSettled([...this.activeSlots.values()]);
    // Session close is where background jobs die with their session (they outlive the activities that started them).
    try {
      await closeBackgroundJobs(this.sessionId);
    } catch (error) {
      this.options.closeWarning?.(error instanceof Error ? error.message : String(error));
    } finally {
      await Promise.allSettled([...this.pendingWrites.keys()]);
    }
  }
  private identityOrigin(origin: TaskOrigin) {
    const {parentActivityId, rootActivityId, batchId, resumeTaskId, taskTitle} = origin;
    return {...(parentActivityId ? {parentActivityId} : {}), ...(rootActivityId ? {rootActivityId} : {}), ...(batchId ? {batchId} : {}),
      ...(resumeTaskId ? {resumeTaskId} : {}),
      ...(taskTitle ? {taskTitle} : {}),
      ...(origin.ownedFiles?.length ? {ownedFiles: [...origin.ownedFiles]} : {}),
      ...(origin.acceptance?.length ? {acceptance: [...origin.acceptance]} : {}),
      ...(origin.after?.length ? {after: [...origin.after]} : {}),
      ...(origin.actorDispatch ? {actorDispatch: origin.actorDispatch} : {}),
      ...(origin.planNode ? {planNode: origin.planNode} : {}),
      ...(origin.expectMinutes ? {expectMinutes: origin.expectMinutes} : {}),
      ...(origin.grantExecution ? {grantExecution: true} : {}),
      ...(origin.fingerprint ? {fingerprint: origin.fingerprint} : {}),
      ...(origin.dispatchDepth !== undefined ? {dispatchDepth: origin.dispatchDepth} : {}),
      ...(origin.coordinationWake ? {coordinationWake: true} : {}),
      ...(origin.continueAct ? {continueAct: true} : {}),
      ...(origin.recovery ? {recovery: {key: origin.recovery.key, attempt: origin.recovery.attempt,
        ...(origin.recovery.actorTask ? {actorTask: origin.recovery.actorTask} : {}),
        ...(origin.recovery.exhausted !== undefined ? {exhausted: origin.recovery.exhausted} : {})}} : {}),
      ...(origin.commandKey ? {commandKey: origin.commandKey} : {}),
      ...(origin.attachments?.length ? {attachments: origin.attachments} : {}),
      ...(origin.inputKind ? {inputKind: origin.inputKind} : {}), ...(origin.authorization ? {authorization: [...origin.authorization]} : {})};
  }
  private checkpoint(task: QueuedTask<Id>, status: 'queued' | 'paused' | 'running' | 'waiting_input' | RoundStatus, error?: string): Promise<void> {
    const time = Date.now();
    return this.history.checkpoint?.(this.sessionId, {activityId: task.activityId, ownerId: task.ownerId, prompt: task.prompt, source: task.source,
      ...this.identityOrigin(task.origin), ...(task.stop ?? task.stopReason ? {stopReason: task.stop ?? stopReasonFor({status: 'cancelled', cause: task.stopReason})} : {}), ...(task.diagnostic ? {diagnostic: task.diagnostic} : {}), status, time,
      ...(status === 'cancelled' && task.stoppedAt !== undefined ? {stoppedAt: task.stoppedAt} : {}),
      ...(error ? {error: error.slice(0, 2048)} : {})}) ?? Promise.resolve();
  }
  private pump(): void {
    if (this.closed) return;
    const actorConcurrency = this.options.concurrency === 'actor';
    if (!actorConcurrency && this.activeSlots.size > 0) return;
    for (let index = 0; index < this.queue.length; index++) {
      const task = this.queue[index]!;
      if (this.store.activities.get(this.sessionId, task.activityId)?.status === 'paused') continue;
      if (task.doomed) continue;
      if (this.releaseDependencies(task)) continue;
      if (this.activeSlots.has(task.ownerId)) {this.markBusy(task); continue;}
      this.queue.splice(index, 1);
      index--;
      const execution = (async () => {
        try {
          const run = async () => {await task.ready; await this.run(task);};
          await (task.scope ? task.scope(task.ownerId, run) : run());
        }
        catch (error) {
          const diagnostic = diagnosticOf('error', error);
          this.store.activities.update(this.sessionId, task.activityId, {status: 'failed', stage: 'Checkpoint save failed', stopReason: 'error', ...(diagnostic ? {diagnostic} : {}), detail: error instanceof Error ? error.message : String(error)});
          await this.options.handoff?.({sessionId: this.sessionId, ownerId: task.ownerId, activityId: task.activityId, source: task.source,
            ...task.origin, status: 'failed', error, stop: 'error', summary: {title: 'Task recording failed', report: 'The task has not run; the checkpoint could not be saved.', source: 'local'}});
          await this.options.settled?.(task.activityId, 'failed');
        }
      })().catch(() => {}).finally(() => {
        this.finished.set(task.activityId, {ownerId: task.ownerId, ...(task.outcome ?? this.fallbackOutcome(task))});
        this.tasks.delete(task.activityId); this.controllers.delete(task.activityId); this.activeSlots.delete(task.ownerId); this.inboxes.delete(task.activityId);
        task.resolve(); this.pump();
      });
      this.activeSlots.set(task.ownerId, execution);
      if (!actorConcurrency) break;
    }
  }
  /** Shows why a task that is ready but not running yet waits: its actor is still on an earlier activity. */
  private markBusy(task: QueuedTask<Id>): void {
    const member = this.options.member ? this.options.member(task.ownerId as Id) : Object.hasOwn(cast, task.ownerId) ? cast[task.ownerId as ActorId] : undefined;
    const stage = `Waiting on ${member?.name ?? task.ownerId}'s current task`;
    const current = this.store.activities.get(this.sessionId, task.activityId);
    if (current?.status === 'queued' && current.stage !== stage) this.store.activities.update(this.sessionId, task.activityId, {stage});
  }
  /** Ids named in `after` that are still unfinished (queued, running or waiting). Interrupted-by-restart ids count as unfinished; unknown ids count as finished. */
  private blockers(after: readonly string[] | undefined): string[] {
    return (after ?? []).filter(id => this.tasks.has(id) && !this.finished.has(id) || this.interrupted.has(id));
  }
  private waitingStage(after: readonly string[] | undefined): string | undefined {
    const names = this.blockers(after).map(id => {const owner = this.tasks.get(id)?.ownerId ?? this.interrupted.get(id)!; const member = this.options.member ? this.options.member(owner as Id) : Object.hasOwn(cast, owner) ? cast[owner as ActorId] : undefined; return member?.name ?? owner;});
    return names.length ? 'Waiting on ' + [...new Set(names)].join(', ') : undefined;
  }
  private fallbackOutcome(task: QueuedTask<Id>) {
    const status = this.store.activities.get(this.sessionId, task.activityId)?.status;
    const outcome: RoundStatus = status !== undefined && isFinished(status) ? status : 'cancelled';
    return {status: outcome, title: '', text: ''};
  }
  /**
   * Holds a task with unfinished `after` dependencies; on release keeps their reports for the run to enter after the brief, each as a report from its
   * author (the runtime forwards them; the Director takes no part), or cancels the task when one did not complete. Returns true while the task must stay queued.
   */
  private releaseDependencies(task: QueuedTask<Id>): boolean {
    const after = task.origin.after;
    if (!after?.length || task.dependenciesReleased) return false;
    const waiting = this.waitingStage(after);
    if (waiting) {
      if (this.store.activities.get(this.sessionId, task.activityId)?.stage !== waiting) {
        this.store.activities.update(this.sessionId, task.activityId, {stage: waiting});
      }
      return true;
    }
    task.dependenciesReleased = true;
    const reports = after.flatMap(id => {const done = this.finished.get(id); return done ? [{id, ...done}] : [];});
    // A batch can continue after a stopped prerequisite. A failed prerequisite needs a continuation or explicit instructions for this task.
    const blocked = reports.find(report => report.status !== 'completed' && (!task.resume || task.resume === 'batch' && report.status === 'failed'));
    if (blocked) {
      task.doomed = true;
      queueMicrotask(() => {this.cancel(task.activityId, 'director_cancel', `Not started: the task it waited for (${blocked.ownerId}, ${blocked.id}) ${blocked.status === 'failed' ? 'failed' : 'was stopped'}.`);});
      return true;
    }
    if (reports.length) {
      if (reports.some(report => report.status !== 'completed')) task.prompt = RESUMED_AFTER_STOP + '\n\n' + task.prompt;
      task.dependencyReports = reports.map(report => ({from: report.ownerId, text: formatReportEnvelope({from: report.ownerId,
        title: (report.title || report.id) + (report.status === 'completed' ? '' : ' · ' + report.status), body: report.text.slice(0, DEPENDENCY_REPORT_LIMIT)})}));
    }
    this.store.activities.update(this.sessionId, task.activityId, {stage: 'Waiting to enter'});
    task.ready = this.trackWrite(task.ready.then(() => this.checkpoint(task, 'queued')));
    void task.ready.catch(() => {});
    return false;
  }
  private trackWrite(operation: Promise<void>, countsAsBusy = true): Promise<void> {
    this.pendingWrites.set(operation, countsAsBusy);
    const remove = () => {this.pendingWrites.delete(operation);};
    void operation.then(remove, remove);
    return operation;
  }
  /**
   * The round a starting activity belongs to, from what the ledger and checkpoints persist. A Director activity continues the open round (one whose last
   * activity ended while dispatched work was open). An aside of a companion (started by a teammate's message while it was idle) joins the actor's latest
   * round when both descend from the same root task; otherwise it stands alone as a short `[reply]` record. Everything else starts its own round.
   */
  private async joinedRound(ownerId: string, kind: InputKind, origin: TaskOrigin): Promise<string | undefined> {
    if (isDirector(ownerId)) return await this.history.openRound?.(this.sessionId, ownerId);
    if (roundEffect([], this.sessionId, ownerId, kind) !== 'aside') return undefined;
    return (await this.sameRootRound(ownerId, origin))?.activityId;
  }
  /** The actor's latest closed round when it descends from the same root task as `origin` (persisted checkpoint root ids), else undefined. Ask before the new input is recorded. */
  private async sameRootRound(ownerId: string, origin: TaskOrigin): Promise<RoundRecord | undefined> {
    const last = await this.history.lastRound?.(this.sessionId, ownerId);
    if (!last || !origin.rootActivityId) return undefined;
    const root = (await this.history.activeTasks?.(this.sessionId))?.find(task => task.activityId === last.activityId)?.rootActivityId;
    return root === origin.rootActivityId ? last : undefined;
  }
  private async run(task: QueuedTask<Id>): Promise<void> {
    const {ownerId, prompt, activityId, controller, source, origin} = task;
    const current = this.store.activities.get(this.sessionId, activityId);
    if (task.recalled || !current || current.status === 'cancelled') return;
    const signal = controller.signal;
    const update = (status: 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled', stage: string, detail = '') =>
      this.store.activities.update(this.sessionId, activityId, {status, stage, detail});
    const identity = {sessionId: this.sessionId, activityId, ownerId};
    const checkpoint = async (status: 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled', error?: string) => {
      await this.checkpoint(task, status, error);
    };
    let delivery: TaskDelivery | undefined;
    const kind = inputKind({ownerId, source, ...origin});
    /** This activity's own entries as a summary; also what a suspended or absorbed activity shows on its card, since it writes no record of its own. */
    const ownSummary = async (status: RoundStatus, forDelivery = false) => {
      const entries = (await this.history.load(this.sessionId, ownerId).catch(() => [])).filter(entry => entry.activityId === activityId);
      const messages: ModelMessage[] = entries.map(storedMessage);
      const summary = summarizeRound(messages.filter(message => message.role !== 'assistant' || !message.memoryOnly && !message.textToolCall), status);
      const text = messages.findLast(message => message.role === 'assistant' && !message.contextExcluded && !message.memoryOnly && !message.textToolCall && message.text.trim())?.text;
      if (forDelivery && !isDirector(ownerId) && origin.inputKind === 'director' && text) delivery = {title: summary.title, text: reportText(parseSynopsis(text).answer)};
      return summary;
    };
    /** The round this activity continues (Director) or joins (absorbed aside); decided once, when its input is recorded. */
    let joined: string | undefined;
    const finish = async (status: 'completed' | 'failed' | 'cancelled') => {
      const inbox = this.inboxes.get(activityId);
      if (inbox) {inbox.sealed = true; await Promise.allSettled([...inbox.pending]);}
      try {
        if (!this.history.finishRecord) return await this.history.finish?.(this.sessionId, ownerId, activityId, status);
        const effect = roundEffect(this.store.getSnapshot().activities, this.sessionId, ownerId, kind);
        // A Director activity that ends while its dispatched work is open only suspends the round.
        if (status === 'completed' && effect === 'suspends') return await ownSummary(status);
        const placement: RoundPlacement = effect !== 'aside' ? {kind: 'round'} : joined ? {kind: 'absorb'} : {kind: 'reply', title: asideTitle(prompt, origin)};
        const record = await this.history.finishRecord(this.sessionId, ownerId, activityId, status, placement);
        if (placement.kind === 'absorb') return await ownSummary(status);
        delivery = record.delivery;
        return record.summary;
      } catch {
        this.store.message(this.sessionId, ownerId, 'notice', 'Round memory could not be saved; original messages are preserved.', {activityId});
        return await ownSummary(status, true);
      }
    };
    const output: string[] = [];
    let recorded = false;
    let context: ActorContext<Id> | undefined;
    const settle = async (status: RoundStatus) => {
      await this.deliveries.settle(activityId, status);
      if (!this.options.settled) return;
      try {await this.options.settled(activityId, status);}
      catch {this.store.message(this.sessionId, ownerId, 'notice', 'Failed to save collaboration wrap-up checkpoint', {activityId});}
    };
    const request = async (input: InteractionInput, operation = signal): Promise<InteractionOutcome> => {
      signal.throwIfAborted();
      update('waiting_input', input.kind === 'permission' ? 'Awaiting permission' : 'Awaiting answer');
      const waiting = this.store.interactions.open(input, operation);
      try {await checkpoint('waiting_input'); return await waiting.result; }
      finally {
        if (!signal.aborted) update('running', 'Continuing');
      }
    };
    this.inboxes.set(activityId, {pending: new Set(), sealed: false});
    try {
      signal.throwIfAborted();
      update('running', 'On stage');
      await checkpoint('running');
      const entries = immutable([...await this.history.load(this.sessionId, ownerId)]);
      signal.throwIfAborted();
      for (const message of repairToolResults(withoutMemoryOnlyText(entries.flatMap(entry => entry.message ? [entry.message] : [])))) {
        await this.history.append({version: 1, ...identity, role: 'tool', text: message.text, message});
      }
      joined = await this.joinedRound(ownerId, kind, origin);
      const opensRound = roundEffect([], this.sessionId, ownerId, kind) !== 'aside';
      const keepLast = opensRound && !isDirector(ownerId) && !!await this.sameRootRound(ownerId, origin);
      // Human input keeps the images it references (`[image: <path>]`) on the ledger, so resume and later requests send them again.
      const promptImages = origin.inputKind === 'human' ? await loadReferencedImages(prompt, this.deliveries.pastedImages, origin.attachments) : undefined;
      await this.history.append({version: 1, ...identity, source, inputKind: origin.inputKind ?? 'unknown',
        ...(origin.inputKind === 'human' ? {time: task.receivedAt, attachments: origin.attachments} : {}),
        role: 'user', text: prompt, message: promptImages ? {role: 'user', text: prompt, images: promptImages} : {role: 'user', text: prompt}, ...(joined ? {roundId: joined} : {})});
      // The reports this task waited for follow the brief as messages from their authors, in the ledger and in the actor's window alike.
      for (const report of task.dependencyReports ?? []) {
        await this.history.append({version: 1, ...identity, source: report.from, inputKind: 'collaboration', role: 'user', text: report.text, message: {role: 'user', text: report.text}});
        this.store.message(this.sessionId, ownerId, 'user', report.text, {activityId, source: report.from, inputKind: 'collaboration'});
      }
      signal.throwIfAborted();
      const authorization = [...origin.authorization ?? [], ...entries.filter(entry => entry.role === 'user' && inputKind(entry) === 'human').map(entry => entry.text),
        ...(origin.inputKind === 'human' ? [prompt] : [])].slice(-8);
      let inboundUserOrDirector = false;
      const drain = async (boundary: 'step' | 'close' = 'step') => {
        const inbox = this.inboxes.get(activityId);
        if (inbox) await Promise.all([...inbox.pending]);
        signal.throwIfAborted();
        const received = await this.deliveries.drain(ownerId, activityId, boundary);
        // Inbox notes reach the recipient's window when it reads them (the Director's view hides peer input).
        if (!isDirector(ownerId)) for (const note of received.notes) this.store.message(this.sessionId, ownerId, 'user', note.text, {activityId, source: note.source, inputKind: 'collaboration'});
        // Reports reach the Director's timeline as foldable blocks (a companion's own window shows no reports); a restore draws the same ones from the ledger.
        if (isDirector(ownerId)) for (const block of received.reports) this.store.message(this.sessionId, ownerId, 'user', formatReportEnvelope(block), {activityId, source: block.from, inputKind: 'collaboration', ...(block.activityId ? {reportOf: block.activityId} : {})});
        // A runtime notice (prosoche check, Shell job) is drawn as its own dim row in the window of its recipient, the same row a restore draws from the ledger.
        for (const item of received.notices) this.store.message(this.sessionId, ownerId, 'user', item.text, {activityId, source: item.source, inputKind: 'collaboration', notice: item.notice});
        inboundUserOrDirector = received.userOrDirector;
        authorization.push(...received.humanInputs);
        if (authorization.length > 8) authorization.splice(0, authorization.length - 8);
        return received.messages;
      };
      // Multiple gates (especially Script children) share one lookup until delivery state changes.
      let steerRevision = -1, pendingSteer = false;
      context = {
        ...identity, ...origin, source, history: entries, signal, ...(promptImages ? {promptImages} : {}),
        drainInbox: drain,
        steerPending: () => {
          if (steerRevision !== this.deliveries.revision()) {
            steerRevision = this.deliveries.revision();
            pendingSteer = this.deliveries.snapshot().some(item => item.status === 'pending' && item.kind === 'human_steer' &&
              item.inputKind === 'human' && item.targetActivityId === activityId && item.ownerId === ownerId && !item.deferredUntilHuman);
          }
          return pendingSteer;
        },
        inboundUserOrDirector: () => inboundUserOrDirector,
        humanInputs: () => authorization,
        subscribeInbox: listener => this.deliveries.subscribe(listener),
        hasPendingInbox: () => this.deliveries.pending(ownerId, activityId).some(item => !item.deferredUntilHuman),
        inboundRecovery: () => this.deliveries.recoveryFor(activityId, origin.rootActivityId ?? activityId, origin.recovery),
        closeInbox: async () => {
          const inbox = this.inboxes.get(activityId);
          if (!inbox) return [];
          inbox.sealed = true;
          const incoming = await drain('close');
          if (incoming.length) inbox.sealed = false;
          return incoming;
        },
        stopReason: () => task.stopReason,
        authorization,
        record: async (message, step, usage) => {
          await this.history.append({version: 1, ...identity, role: message.role, text: message.text, message, ...(step ? {step} : {}), ...(usage ? {usage} : {})});
          recorded = true;
        },
        report: (stage, detail) => { signal.throwIfAborted(); update('running', stage, detail); },
        say: text => { signal.throwIfAborted(); output.push(text); this.store.message(this.sessionId, ownerId, 'assistant', text, {activityId}); },
        ask: (input, operation) => request({...identity, ...input}, operation),
        askPermission: async (input, operation) => {
          const result = await request({...identity, ...input}, operation);
          signal.throwIfAborted();
          if (result.status !== 'answered' || result.response.kind !== 'permission') return {decision: 'deny'};
          return {decision: result.response.decision, ...(result.response.note ? {note: result.response.note} : {})};
        },
        permission: async (input, operation) => {
          const result = await request({...identity, ...input}, operation);
          signal.throwIfAborted();
          return result.status === 'answered' && result.response.kind === 'permission' && result.response.decision !== 'deny';
        },
      };
      await this.options.taskStart?.(context);
      signal.throwIfAborted();
      // A routine fold is best effort: the next model request still applies the watermark rules, so a failure here never fails the task.
      if (opensRound) try {await this.options.roundStart?.(context, {keepLast});} catch {signal.throwIfAborted();}
      await this.execute(prompt, context);
      signal.throwIfAborted();
      if (output.length && !recorded) await this.history.append({version: 1, ...identity, role: 'assistant', text: output.join('\n')});
      signal.throwIfAborted();
      const summary = await finish('completed');
      task.stop = 'completed';
      if (summary) task.outcome = {status: 'completed', title: summary.title, text: delivery?.text ?? summary.report};
      if (summary) {
        this.store.activities.update(this.sessionId, activityId, {phase: 'finalizing', stage: 'Wrapping up', detail: summary.report});
        try {
          if (source === 'direct') await this.options.directAnchor?.({...identity, status: 'completed'});
          else await this.options.handoff?.({...identity, ...origin, source, summary, ...(delivery ? {delivery} : {}), status: 'completed', stop: 'completed'});
        }
        catch {this.store.message(this.sessionId, ownerId, 'notice', 'Summary handoff did not finish; it can be read from the actor ledger.', {activityId});}
      }
      await checkpoint('completed');
      await settle('completed');
      this.controllers.delete(activityId);
      this.store.activities.update(this.sessionId, activityId, {status: 'completed', stage: 'Completed', stopReason: 'completed', ...(summary ? {summary, title: summary.title, detail: summary.report} : {})});
      // No "completed" notice: the Director gets the report through the handoff, and the card already shows the state (an activity id means nothing to the person).
    } catch (error) {
      if (task.recalled) {
        const inbox = this.inboxes.get(activityId);
        if (inbox) {inbox.sealed = true; await Promise.allSettled([...inbox.pending]);}
        this.controllers.delete(activityId);
        this.store.purgeActivity(this.sessionId, activityId);
        await this.trackWrite(Promise.resolve(this.history.excludeActivity?.(this.sessionId, ownerId, activityId))).catch(() => {});
        await settle('cancelled');
        return;
      }
      const isUserCancel = (error instanceof UserCancelledError) ||
        (error instanceof Error && (error.name === 'UserCancelledError' || error.message.includes('User chose to stop'))) ||
        task.stopReason === 'user';
      if (isUserCancel) task.stopReason = 'user';
      const status: RoundStatus = signal.aborted || isUserCancel ? 'cancelled' : 'failed';
      const detail = formatFailureDetail(error);
      task.stop = stopReasonFor({status, cause: task.stopReason, error});
      const diagnostic = diagnosticOf(task.stop, error);
      if (diagnostic) task.diagnostic = diagnostic;
      // Tell the stopped actor's own ledger who stopped it, once, before the round is closed.
      const stopMarker = status === 'cancelled' ? stopNotice(task.stopReason, task.stopDetail, activityId) : undefined;
      if (stopMarker) await this.history.append({version: 1, ...identity, role: 'context', text: stopMarker.text, message: stopMarker}).catch(() => {});
      const summary = await finish(status);
      task.outcome = {status, title: summary?.title ?? '', text: (delivery?.text ?? summary?.report ?? detail).slice(0, 2000)};
      try {await checkpoint(status, signal.aborted || isUserCancel ? undefined : detail);}
      catch {this.store.message(this.sessionId, ownerId, 'notice', 'Failed to save final activity state; restart will mark it interrupted and will not run tools automatically', {activityId});}
      if (summary) {
        // On technical termination, hand off a local summary first instead of waiting for the failing model to compact.
        try {
          if (source === 'direct') await this.options.directAnchor?.({...identity, status});
          await this.options.handoff?.({...identity, ...origin, source, summary, ...(delivery ? {delivery} : {}), status, error, stop: task.stop, ...(task.diagnostic ? {diagnostic: task.diagnostic} : {}), ...(task.stopReason ? {stopReason: task.stopReason} : {})});
        } catch {this.store.message(this.sessionId, ownerId, 'notice', 'Final summary handoff did not finish', {activityId});}
      } else {
        await this.options.handoff?.({...identity, ...origin, source, status, error, stop: task.stop, ...(task.diagnostic ? {diagnostic: task.diagnostic} : {}),
          summary: {title: 'Task incomplete', report: detail.slice(0, 2000), source: 'local'}, ...(task.stopReason ? {stopReason: task.stopReason} : {})});
      }
      await settle(status);
      this.controllers.delete(activityId);
      this.store.activities.update(this.sessionId, activityId, {status, stage: status === 'cancelled' ? 'Interrupted' : 'Failed', detail, stopReason: task.stop,
        ...(task.diagnostic ? {diagnostic: task.diagnostic} : {}), ...(summary ? {summary, title: summary.title} : {})});
    } finally {
      this.store.interactions.cancelActivity(this.sessionId, activityId);
      this.controllers.delete(activityId);
    }
  }
}

/** Built-in demo and existing assemblies keep the four-role type. Dynamic catalog assembly uses DynamicEnsemble. */
export class Ensemble extends EnsembleRuntime<ActorId> {}
export class DynamicEnsemble extends EnsembleRuntime<string> {}
