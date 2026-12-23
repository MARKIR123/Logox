import {isQueuedOrPaused, isUnfinished, isUnsuccessful, isWorking} from '../runtime/activity-status.js';
import {MAILBOX_RELEASED} from '../prompts/runtime/mailbox.js';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import type {ActorContext, TaskHandle, TaskOrigin, TaskResult} from './ensemble.js';
import {deliberateResume, findContinuation, recoveryOptionsText, resumeSource, resumeVerdict} from './recovery-options.js';
import {ActorRecovery, budgetKey, faultKey, modelUnavailable} from './recovery.js';
import {formatFailureDetail, isProviderOutage, ProviderError} from '../providers/http.js';
import {projectInterruptions} from './provider-interruptions.js';
import {OutageBackoff} from './outage.js';
import type {OutageWaitNotice} from '../runtime/retry-notice.js';
import type {ActorCatalog} from './catalog.js';
import {ActorManagement} from './management.js';
import {skippedForSteer, untilSteer} from '../runtime/steer.js';
import {craftConfirmPage, craftDecision} from '../tools/orchestration/CraftActorTool/confirm.js';
import {craftDenied, craftRevise, craftSaved} from '../tools/orchestration/CraftActorTool/prompt.js';
import type {ActorDefinition} from './definitions.js';
import {builtinActors} from './builtins.js';
import {Collaboration, type CollaborationOptions} from './collaboration.js';
import type {Resources} from '../resources/manager.js';
import {storedMessage, type Journal} from '../store/journal.js';
import {dispatchNotes, liveOwnsNotes, ownsConflicts, reservedOwns} from '../tools/orchestration/ActorTool/notes.js';
import {buildRuntimeRecord} from './runtime-record.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {ModelPool} from '../providers/model-pool.js';
import type {ToolCall, ToolDefinition} from '../runtime/messages.js';
import {defaultToolRegistry, type ToolRegistry} from '../tools/registry.js';
import {builtinToolRegistrations} from '../tools/catalog.js';
import {normalizeToolInput} from '../tools/normalize.js';
import type {ToolResult} from '../tools/tools.js';
import {contextPolicySchema, type Config} from '../config/config.js';
import type {RoundStatus} from '../context/contracts.js';
import {ExecutionRecoveryError} from '../kernel/execution-recovery.js';
import {
  actorSchema,
  type TaskSpec,
  ACTOR_DESCRIPTION,
  craftActorSchema,
  CRAFT_ACTOR_DESCRIPTION,
  readActorSchema,
  READ_ACTOR_DESCRIPTION,
  listActorsSchema,
  LIST_ACTORS_DESCRIPTION,
  executeListActors,
  cancelActorSchema,
  CANCEL_ACTOR_DESCRIPTION,
  executeCancelActor,
  planSchema,
  executePlan,
  formatToolValidationError,
  canonicalToolName,
} from '../tools/index.js';
import type {PlanBoard} from '../store/plans.js';
import {planUnknownLinkNode} from '../prompts/runtime/plan.js';
import {renderBrief} from '../tools/orchestration/ActorTool/brief.js';
import {parseExpectMinutes} from '../tools/orchestration/ActorTool/expect.js';
import type {SessionManager} from '../store/sessions.js';
import {executeEchoes} from '../tools/coordination/EchoesTool/EchoesTool.js';
import type {ListActorsMemo} from '../tools/coordination/ListActorsTool/ListActorsTool.js';
import type {Activity, RuntimeSnapshot} from '../runtime/contracts.js';
import {DeliveryQueue} from './delivery-queue.js';
import {activeEnsembleRoster, directorFacts, hasDispatchedWork, hasOpenWork, heldProgress, openWork, teammatesBlock} from './facts.js';
import {ENSEMBLE_RECORD_HEADER, DIRECTOR_COORDINATION_WAKE, DIRECTOR_FAILURE,
  DIRECTOR_RECOVERY_EXHAUSTED, DIRECTOR_RECOVERY_LIFTED, DIRECTOR_EXECUTION_REVIEW, DIRECTOR_STREAM_REVIEW, DIRECTOR_USER_STOP,
  directorPausedTasks, pausedBatchesHint, automatedEvent} from '../prompts/runtime/director.js';
import {BRIEF_CHECK_ALREADY_CHECKED, BRIEF_CHECK_CLEAR, BRIEF_CHECK_SKIPPED, BRIEF_CHECK_STOPPED_TEXT, AUTO_PLAN_NOTE, nodesReopenedNote, briefCheckBlocked, briefCheckFailed, dispatchedResult, ownsConflictRefusal, reservedOwnsRefusal, endedBatchResult, queuedBehindNote, resumedBatchResult, resumedPausedResult, type DispatchedTask} from '../tools/orchestration/ActorTool/prompt.js';
import {briefCheckNeeded, type BriefChecker, type BriefCheckInput, type BriefCheckOutcome} from '../tools/orchestration/ActorTool/brief-check.js';
import {actorReadCall, actorResumeBatchState, actorResumeCall, actorResumeContinuation, actorResumeDuplicate, actorResumeMismatch,
  actorResumeMissing, actorResumeMixedRoots, actorResumeOtherRoot, actorResumeState, actorResumeUserStop, resumeQuestion, RESUME_DECLINED, type ResumeProposal} from '../tools/orchestration/ActorTool/prompt.js';
import {registerActiveProcess} from '../tools/process.js';
import {checkpointOrigin, restartStopped} from './restart.js';
import type {TaskCheckpoint} from '../store/journal.js';
import {deliveryPriority, deliverySchema, type Delivery} from '../runtime/delivery.js';
import {inputKind, type RuntimeNotice} from '../runtime/provenance.js';
import {definitionChangeNote, definitionChanges, definitionFingerprint} from '../runtime/definition-fingerprint.js';
import {dispatchGraph, earlierTasks} from './dispatch-graph.js';
import {invalidToolJson, PERMISSION_DENIED, toolArgumentsObject, toolUnavailable} from '../tools/tool-errors.js';

const serviceTools = new Set(['Echoes', 'Actor', 'CancelActor', 'ListActors', 'CraftActor', 'ReadActor', 'SendMessage', 'Plan', 'Reload']);


export interface ActorServicesOptions {
  /** Interactive hosts may schedule a restart once the requesting activity has settled. */
  requestReload?(activityId: string): string;
  onRework?(ownerId: string, activityId: string): void;
  toolRegistry?: ToolRegistry;
  /** The session's plan board (the `Plan` tool, `node` links of dispatches); without one plans are unavailable. */
  plans?: PlanBoard;
  historySessions?: Pick<SessionManager, 'info' | 'directory'>;
  learningSource?: import('../tools/coordination/EchoesTool/EchoesTool.js').LearningLookup;
  sessionId: string; catalog: ActorCatalog; registry: ProviderRegistry; resources: Resources; journal: Journal; config: Config;
  deliveries?: DeliveryQueue;
  enqueue(owner: string, prompt: string, source: string, origin?: TaskOrigin): TaskHandle;
  getActiveTask?(ownerId: string): { activityId: string } | undefined;
  canReceiveMessage?(ownerId: string): boolean;
  consult?: CollaborationOptions['consult'];
  injectMessage?: CollaborationOptions['injectMessage'];
  expectsReply?: CollaborationOptions['expectsReply'];
  pauseBatch?(batchId: string): void;
  resumeBatch?(batchId: string): void;
  resumePaused?(activityId: string, prompt: string): boolean;
  cancelActivity?(activityId: string, reason?: string): boolean;
  cancelTool?(actorId: string, toolId?: string, reason?: string): {success: boolean; message: string};
  cancelActor?(actorId: string, scope: 'tool' | 'activity', toolId?: string, reason?: string, activityId?: string): {success: boolean; message: string};
  getSnapshot?(): RuntimeSnapshot;
  projectDir: string;
  coordinationPath?: string;
  requireIdle(): void;
  authorize?(call: ToolCall, context: ActorContext): Promise<boolean>;
  modelResolver?: (actorId: string) => {provider: string; model: string; effort?: string; levels?: readonly string[]} | undefined;
  modelPool?: ModelPool;
  notice?(text: string): void;
  /** One line per outage backoff step; `first` is true for the first step of an outage (shown in the timeline, later steps only flash). */
  outageNotice?(text: string, first: boolean, info: OutageWaitNotice): void;
  /** The outage wait is over (recovered, a person wrote, or the Director was stopped): the host hides the wait notices it showed. */
  outageEnded?(): void;
  /** Test hook: replaces the 30 s, 2 min, 5 min wake delays used while a provider is down. */
  outageDelaysMs?: readonly number[];
}
/** Actor configuration, one-off skill borrowing, and summary handoff; the execution queue is still owned by the Ensemble. */
/** A runtime notice to deliver (`provenance.ts:RuntimeNotice`). */
export type RuntimeNoticeInput = RuntimeNotice;
const noticeFields = (input: RuntimeNoticeInput | undefined) => input ? {notice: input} : {};

export class ActorServices {
  readonly management: ActorManagement;
  readonly collaboration: Collaboration;
  readonly recovery: ActorRecovery;
  readonly deliveries: DeliveryQueue;
  private readonly backoff: OutageBackoff;
  private readonly definitions = new Map<string, ActorDefinition>();
  private readonly active = new Map<string, ActorDefinition>();
  private readonly depths = new Map<string, number>();
  private readonly origins = new Map<string, TaskOrigin>();
  private readonly stoppedActors = new Set<string>();
  /** Activities that called `settled`; their status may still read non-terminal for a moment. */
  private readonly ended = new Set<string>();
  private releasing: Promise<void> = Promise.resolve();
  private readonly pendingHandoffs = new Map<string, Delivery>();
  /** Per-caller ListActors fingerprints, owned by this ensemble so no-change replies never depend on function identity. */
  private readonly listActorsMemo: ListActorsMemo = {fingerprints: new Map()};
  private wakeTask: TaskHandle | undefined;
  private releaseTask: Promise<void> = Promise.resolve();
  /** Activities a restart interrupted that the Director may resume from a later root, and the interrupted blockers each restored batch still waits for. */
  private readonly restartInterrupted = new Set<string>();
  private readonly restartBlockers = new Map<string, Set<string>>();
  private readonly dispatchSignatures = new Map<string, number>();
  private briefChecker: BriefChecker | undefined;
  /** Director activities whose pending dispatch already got a `blocked` brief-check verdict; their revised call proceeds without re-checking. */
  private readonly briefCheckedActivities = new Set<string>();
  /** Installs the brief check run before multi-task batches with dependencies or shared paths (`src/app/request.ts` wires `Tools.runBriefCheck()`); without one no check runs. */
  setBriefCheck(checker: BriefChecker | undefined): void {this.briefChecker = checker;}
  private readonly groups = new Map<string, {remaining: Set<string>; depth: number; batchId: string; origin: TaskOrigin; paused: boolean}>();
  constructor(readonly options: ActorServicesOptions) {
    this.deliveries = options.deliveries ?? new DeliveryQueue(options.sessionId, options.journal);
    this.deliveries.onProviderFailures = items => this.interruptionAdvice(items);
    this.management = new ActorManagement(options.catalog, options.registry, options.requireIdle, owner => this.policy(owner), options.modelResolver, options.modelPool);
    this.collaboration = new Collaboration({
      sessionId: options.sessionId, consult: options.consult, expectsReply: options.expectsReply,
      member: owner => !!options.catalog.find(owner),
      members: () => options.catalog.list().map(a => a.id),
      coordinate: async (callId, message, summary, context) => {
        const root = context.rootActivityId ?? context.activityId;
        await this.deliveries.enqueue({id: 'help:' + context.activityId + ':' + callId, ownerId: DIRECTOR_ID, source: context.ownerId,
          sourceActivityId: context.activityId, rootActivityId: root, kind: 'help', inputKind: 'collaboration',
          text: (summary ? summary + '\n' : '') + message, origin: {rootActivityId: root, parentActivityId: context.activityId,
            authorization: [...context.authorization ?? []], ...(context.recovery ? {recovery: context.recovery} : {})}});
        this.wakeDirector();
      },
      getActiveTask: options.getActiveTask, injectMessage: options.injectMessage, getSnapshot: options.getSnapshot,
      post: async (target, text, source, context) => {
        await this.deliveries.enqueue({ownerId: target, source, sourceActivityId: context.activityId, rootActivityId: context.rootActivityId ?? context.activityId,
          kind: 'collaboration', inputKind: 'collaboration', text, passive: true});
      },
    });
    this.recovery = new ActorRecovery(options.sessionId, options.coordinationPath);
    this.backoff = new OutageBackoff(() => {
      const wake = () => {try {this.wakeDirector();} catch {options.notice?.('Coordination wake-up failed; pending reports remain saved.');}};
      // A wake-up that is still winding down must finish first, or its late bookkeeping would swallow this one.
      if (this.wakeTask) void this.wakeTask.done.then(wake, wake); else wake();
    }, (text, first, info) => options.outageNotice?.(text, first, info), options.outageDelaysMs, () => options.outageEnded?.());
  }
  /** What the actor's definition is now: its profile text and bound model. Stored on the work it starts, compared when that work is resumed. */
  private fingerprintOf(ownerId: string): string | undefined {
    const definition = this.options.catalog.find(ownerId);
    if (!definition) return undefined;
    const model = this.options.modelResolver?.(ownerId);
    return definitionFingerprint({prompt: [definition.prompt, definition.execution, definition.collaboration, definition.compression, definition.skills.join(',')],
      model: model ? model.provider + '/' + model.model + (model.effort ? ' ' + model.effort : '') : undefined});
  }
  definition(context: ActorContext): ActorDefinition {
    this.origins.set(context.activityId, context);
    if (context.dispatchDepth !== undefined) this.depths.set(context.activityId, context.dispatchDepth);
    let definition = this.definitions.get(context.activityId);
    if (!definition) {
      definition = this.options.catalog.find(context.ownerId);
      if (!definition) throw new Error('Actor is no longer available: ' + context.ownerId);
      this.definitions.set(context.activityId, definition); this.active.set(context.ownerId, definition);
    }
    return definition;
  }
  /** The ensemble record text: who holds which task and in what status, owned files, held-report progress and paused batches. Empty when nothing is open. */
  facts(context: Pick<ActorContext, 'ownerId' | 'activityId' | 'rootActivityId'>): string {
    const snapshot = this.options.getSnapshot?.();
    if (!snapshot) return '';
    if (!isDirector(context.ownerId)) return activeEnsembleRoster(snapshot, context);
    const facts = directorFacts(snapshot, context, this.deliveries.snapshot());
    return facts ? ENSEMBLE_RECORD_HEADER + '\n' + JSON.stringify(facts) : '';
  }
  /** Owners whose history was folded or whose session restarted and that still wait for their one ensemble record; the value is the record once computed. */
  private readonly recordDue = new Map<string, string>();
  /** A fold, compaction or restart removed (or never held) what the actor was told about the ensemble: it gets one record with its next request. */
  recordDueFor(ownerId: string): void {this.recordDue.set(ownerId, '\0');}
  /** The record this actor is due, computed once and kept until it is stored; empty (and no longer due) when no work is open. */
  restoreRecord(context: Pick<ActorContext, 'ownerId' | 'activityId' | 'rootActivityId'>): string {
    const cached = this.recordDue.get(context.ownerId);
    if (cached === undefined) return '';
    // The Director's record is due only while dispatched work is open (a queued, running, waiting or paused task, or a held report).
    const open = !isDirector(context.ownerId) || (this.options.getSnapshot ? hasDispatchedWork(this.options.getSnapshot()) : false) || this.deliveries.held(DIRECTOR_ID).length > 0;
    const text = cached === '\0' ? open ? this.facts(context) : '' : cached;
    if (text) this.recordDue.set(context.ownerId, text); else this.recordDue.delete(context.ownerId);
    return text;
  }
  /** The record was stored (or an identical one is already the latest). */
  recordStored(ownerId: string): void {this.recordDue.delete(ownerId);}
  policy(ownerId: string) {
    const role = this.active.get(ownerId) ?? this.options.catalog.find(ownerId);
    if (isDirector(ownerId) && role?.id === DIRECTOR_ID) return this.options.config.context;
    return contextPolicySchema.parse({...this.options.config.context, ...role?.context});
  }
  contract(ownerId: string): string | undefined {return (this.active.get(ownerId) ?? this.options.catalog.find(ownerId))?.compression;}
  skills(context: ActorContext) {return {actorId: context.ownerId, skills: this.definition(context).skills};}
  tools(ownerId: string): readonly ToolDefinition[] {
    return (this.options.toolRegistry ?? defaultToolRegistry).getToolsForActor(ownerId).filter(tool => serviceTools.has(tool.name));
  }
  definitionsForValidation(): readonly ToolDefinition[] {
    return builtinToolRegistrations().filter(item => serviceTools.has(item.definition.name)).map(item => item.definition);
  }
  private async stopTime(task: TaskCheckpoint): Promise<number | undefined> {
    if (task.stoppedAt !== undefined || task.handoff?.time !== undefined) return task.stoppedAt ?? task.handoff?.time;
    // Older direct tasks did not stage a handoff. Their terminal interruption marker is still ordered in the ledger.
    return (await this.options.journal.load(this.options.sessionId, task.ownerId)).findLast(entry =>
      entry.activityId === task.activityId && entry.message?.role === 'context' && entry.message.kind === 'interruption' &&
      entry.message.data?.by === (task.stopReason === 'cancelled_by_user' ? 'user' : 'director'))?.time;
  }
  async execute(call: ToolCall, context: ActorContext): Promise<ToolResult> {
    let input: unknown;
    try {
      const canonical = canonicalToolName(call.name) ?? call.name;
      const offered = this.tools(context.ownerId);
      const matchedTool = offered.find(tool =>
        tool.name.toLowerCase() === call.name.toLowerCase() ||
        canonicalToolName(tool.name) === canonical
      );
      if (!matchedTool) throw new Error(toolUnavailable(canonical, offered.map(tool => tool.name)));
      try {input = JSON.parse(call.arguments);} catch {throw new Error(invalidToolJson(canonical));}
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(toolArgumentsObject(input));
      input = normalizeToolInput(canonical, input);
      const checked = z.fromJSONSchema(matchedTool.parameters).safeParse(input);
      if (!checked.success) {
        const plain = formatToolValidationError(canonical, checked.error.issues, input);
        return {text: plain ?? checked.error.message, isError: true};
      }
      if (canonical === 'Reload') {
        if (!isDirector(context.ownerId) || context.via || context.inScript) throw new Error('Only the Director can request Reload directly.');
        if (!this.options.requestReload) throw new Error('Reload requires an interactive terminal.');
        call = {...call, name: canonical};
      }
      const allowed = !this.options.authorize || await this.options.authorize(call, context);
      context.signal.throwIfAborted();
      if (context.steerPending?.()) return skippedForSteer();
      if (!allowed) return {text: PERMISSION_DENIED, isError: true, disposition: 'denied'};
      if (canonical !== 'CraftActor') context.startTool?.();
      if (canonical === 'Reload') {
        context.signal.throwIfAborted();
        return {text: this.options.requestReload!(context.activityId), isError: false};
      }
      if (canonical === 'Actor') {
        if (context.recovery?.exhausted) throw new Error('The same failure has been remediated twice. Tell the user the current result and ask what to do next before dispatching more work.');
        let parsedInput: z.infer<typeof actorSchema>;
        if (input && typeof input === 'object' && 'actor' in input && typeof (input as {actor: unknown}).actor === 'string') {
          const single = input as {actor: string; prompt: string; title?: string; description?: string; goal?: string};
          parsedInput = {tasks: [{ownerId: single.actor, prompt: single.prompt, title: single.title ?? single.description ?? single.goal}]};
        } else {
          parsedInput = actorSchema.parse(input);
        }
        const {tasks, resumeBatch, briefCheck, continueAct} = parsedInput;
        const saved = resumeBatch || tasks.some(task => task.resumeTask) ? await this.options.journal.activeTasks(context.sessionId) : [];
        const savedById = new Map(saved.map(task => [task.activityId, task]));
        const resumed = new Set<string>(), roots = new Set<string>(), resumeNotes: string[] = [];
        const resumedSources = new Set<string>();
        const proposals: ResumeProposal[] = [];
        let humanInputs: Promise<readonly number[]> | undefined;
        const paused = new Map<string, Activity>();
        const liveTasks = this.options.getSnapshot?.().activities.filter(item => item.sessionId === this.options.sessionId) ?? [];
        for (const task of tasks) {
          const explicitTitle = task.title?.replace(/\s+/g, ' ').trim().slice(0, 120);
          if (explicitTitle) task.title = explicitTitle;
          if (isDirector(task.ownerId) || !this.options.catalog.find(task.ownerId)) throw new Error(`Invalid actor: ${task.ownerId}. Call ListActors and use an available companion ID in tasks[].ownerId.`);
          if (task.node) {
            const refusal = this.options.plans ? this.options.plans.check(task.node) : planUnknownLinkNode(task.node, []);
            if (refusal) throw new Error(refusal);
          }
          if (task.resumeTask) {
            const waiting = liveTasks.find(item => item.activityId === task.resumeTask && item.status === 'paused');
            if (this.options.resumePaused && waiting) {
              if (waiting.ownerId !== task.ownerId) throw new Error(actorResumeMismatch(waiting.activityId, waiting.ownerId));
              if (paused.has(task.resumeTask)) throw new Error(actorResumeDuplicate(task.resumeTask));
              paused.set(task.resumeTask, waiting);
              roots.add(waiting.rootActivityId ?? waiting.activityId);
              continue;
            }
            const previous = savedById.get(task.resumeTask);
            if (!previous) {
              const live = liveTasks.find(item => item.activityId === task.resumeTask);
              throw new Error(live ? actorResumeState(live.activityId, live.ownerId, live.status) : actorResumeMissing(task.resumeTask));
            }
            if (previous.ownerId !== task.ownerId) throw new Error(actorResumeMismatch(previous.activityId, previous.ownerId));
            const root = previous.rootActivityId ?? previous.activityId;
            if (previous.status !== 'failed' && !restartStopped(previous) && !deliberateResume(previous)) throw new Error(actorResumeState(previous.activityId, previous.ownerId, previous.status));
            const source = resumeSource(savedById, previous.activityId);
            if (resumedSources.has(source)) throw new Error(actorResumeDuplicate(source));
            const lineage = saved.filter(candidate => candidate.activityId !== source && resumeSource(savedById, candidate.activityId) === source);
            const continuation = findContinuation(savedById, previous, this.ended, this.origins);
            if (continuation) throw new Error(actorResumeContinuation(previous.activityId, continuation.activityId, continuation.ownerId, continuation.status as TaskCheckpoint['status']));
            // Resuming an older failure must not dodge a later stop in the same continuation chain.
            const original = savedById.get(source) ?? previous;
            let stopped: TaskCheckpoint | undefined;
            for (const stop of [previous, ...lineage.filter(candidate => candidate.activityId !== previous.activityId)].filter(deliberateResume)) {
              const stoppedAt = await this.stopTime(stop);
              if (stop !== previous && stoppedAt !== undefined && stoppedAt < previous.time) continue;
              humanInputs ??= this.options.journal.load(context.sessionId, DIRECTOR_ID).then(entries => entries.flatMap(entry =>
                entry.activityId === context.activityId && entry.role === 'user' && entry.inputKind === 'human' && entry.time !== undefined ? [entry.time] : []));
              if (stoppedAt === undefined || !(await humanInputs).some(time => time > stoppedAt)) {
                throw new Error(actorResumeUserStop(stop.activityId, stop.ownerId, stop.stopReason === 'cancelled_by_director', stoppedAt !== undefined));
              }
              if (!stopped || stop.time > stopped.time) stopped = stop;
            }
            if (stopped) proposals.push({owner: stopped.ownerId, stoppedId: stopped.activityId, byDirector: stopped.stopReason === 'cancelled_by_director',
              title: stopped.taskTitle ?? original.taskTitle ?? original.prompt, request: task.prompt});
            else if (root !== (context.rootActivityId ?? context.activityId) && !this.recovery.canResume(context.activityId, root) && !this.restartInterrupted.has(task.resumeTask) &&
              !this.deliveries.snapshot().some(item => isDirector(item.ownerId) && item.kind === 'failure' && item.sourceActivityId === task.resumeTask) &&
              !this.deliveries.snapshot().some(item => item.recipientActivityId === context.activityId && item.rootActivityId === root)) {
              throw new Error(actorResumeOtherRoot(previous.activityId, previous.ownerId));
            }
            roots.add(root);
            resumed.add(task.resumeTask);
            resumedSources.add(source);
            task.title ??= original.taskTitle ?? (original.prompt.split('\n', 1)[0]?.trim().slice(0, 120) || 'Task');
            // Restore the last assignment before ownership checks, not just in the prose sent to the actor.
            task.owns ??= previous.ownedFiles;
            task.acceptance ??= previous.acceptance;
            // A definition that changed since the work started does not stop the resume; the resumed task and the receipt both say so once.
            const current = this.fingerprintOf(task.ownerId);
            const changed = current ? definitionChangeNote(this.options.catalog.find(task.ownerId)?.name ?? task.ownerId, definitionChanges(previous.fingerprint, current)) : undefined;
            if (changed) resumeNotes.push(changed);
            task.prompt = '[Resuming interrupted Actor task]\n' + (changed ? changed + '\n' : '') + 'Original activity: ' + previous.activityId + '\nOriginal goal: ' + previous.prompt +
              '\nContinuation request: ' + task.prompt + '\nFirst check your own history summary and completed tool results, and do only the unfinished part. Keep existing output and do not re-run writes or commands that already succeeded; tool calls that were not fully generated were not executed, and approval denials still stand.';
          }
        }
        for (const activity of paused.values()) {
          const waiting = activity.after?.find(dependency => !resumed.has(dependency) && (this.restartInterrupted.has(dependency) ||
            liveTasks.some(item => item.activityId === dependency && item.status === 'paused' && !paused.has(dependency) && item.batchId !== resumeBatch)));
          if (waiting) {
            const owner = liveTasks.find(task => task.activityId === waiting)?.ownerId ?? savedById.get(waiting)?.ownerId;
            throw new Error(`Activity ${activity.activityId} is paused behind prerequisite ${waiting}. Resume the prerequisite first with ${owner ? actorResumeCall(owner, waiting) : `tasks[].resumeTask: ${JSON.stringify(waiting)}`}.`);
          }
        }
        if (roots.size > 1) throw new Error(actorResumeMixedRoots);
        // All work of the open plan shares the plan's root (a plan without one: the dispatcher's own).
        const planRoot = isDirector(context.ownerId) ? this.options.plans?.openPlanRoot() : undefined;
        const rootActivityId = roots.values().next().value ?? planRoot ?? context.rootActivityId ?? context.activityId;
        const recovery = this.deliveries.recoveryFor(context.activityId, rootActivityId,
          rootActivityId === (context.rootActivityId ?? context.activityId) ? context.recovery : undefined);
        if (recovery?.exhausted) throw new Error('Recovery for the target task is exhausted; new human instructions are required.');
        const currentSigs = this.recovery.signaturesCount(rootActivityId);
        const lastSigs = this.dispatchSignatures.get(rootActivityId) ?? 0;
        const hasProgress = currentSigs > lastSigs;
        if (hasProgress) this.dispatchSignatures.set(rootActivityId, currentSigs);
        const receivedDepth = Math.max(0, ...this.deliveries.snapshot().filter(item => item.recipientActivityId === context.activityId && item.rootActivityId === rootActivityId)
          .map(item => item.origin?.dispatchDepth ?? 0));
        const baseDepth = hasProgress ? 0 : Math.max(this.depths.get(context.activityId) ?? 0, receivedDepth);
        if (tasks.some(task => !task.resumeTask) && baseDepth >= 3) {
          throw new Error('Actor dispatch has made no new progress three times; wrap up the task using the existing results');
        }
        const prior = earlierTasks(this.options.getSnapshot?.().activities ?? [], context);
        const graph = dispatchGraph(tasks, prior, ref => !!this.options.catalog.find(ref));
        // The batch resumes after the new tasks exist, so a resumed blocker can take over its waiting dependents first.
        let applyBatch: (() => void) | undefined;
        if (context.steerPending?.()) return skippedForSteer();
        if (resumeBatch) {
          const group = [...this.groups.values()].find(group => group.batchId === resumeBatch);
          const members = saved.filter(previous => previous.batchId === resumeBatch);
          const batchPaused = liveTasks.some(task => task.batchId === resumeBatch && task.status === 'paused') || (!this.options.getSnapshot && group?.paused);
          const finishedBatch = members.length > 0 && members.every(previous => !isUnfinished(previous.status)) && !batchPaused;
          if (finishedBatch && !members.some(previous => resumed.has(previous.activityId))) {
            const candidates = members.filter(previous => isUnsuccessful(previous.status) &&
              !saved.some(child => child.resumeTaskId === previous.activityId && (child.status === 'completed' || isUnfinished(child.status) && !this.ended.has(child.activityId))));
            throw new Error(actorResumeBatchState(resumeBatch, 'has ended', candidates.length
              ? 'Resume individual activities with tasks[].resumeTask. ' + candidates.map(task => `${task.ownerId} ${task.activityId} (${task.status})`).join(', ') + '. A deliberate stop requires a later human request and confirmation.'
              : 'There are no failed or cancelled activities to resume. Use ReadActor with an activity ID from the dispatch receipt to inspect the results.'));
          }
          if (!finishedBatch && !batchPaused) {
            const activity = savedById.get(resumeBatch);
            const pausedIds = [...new Set(liveTasks.filter(task => task.status === 'paused' && task.batchId).map(task => task.batchId))];
            throw new Error(group || members.length ? actorResumeBatchState(resumeBatch, 'has no paused work', 'Wait for its reports or use ReadActor to inspect an activity.')
              : activity ? `${resumeBatch} is an activity ID for ${activity.ownerId} (${activity.status}). Use tasks[].resumeTask for this activity, or use ReadActor to inspect it.`
              : actorResumeBatchState(resumeBatch, 'is absent from this session', pausedIds.length ? `Use one of these paused batch IDs in resumeBatch: ${pausedIds.join(', ')}.`
                : 'There are no paused batches. Use ReadActor to find an activity ID, then use tasks[].resumeTask for unfinished work.'));
          }
          if (group && batchPaused) applyBatch = () => {this.restartBlockers.delete(resumeBatch); group.paused = false; this.options.resumeBatch?.(resumeBatch);};
          if (!tasks.length) {applyBatch?.(); return {text: applyBatch ? resumedBatchResult(resumeBatch) : endedBatchResult(resumeBatch), isError: false};}
        }
        // The deterministic gates come first and are never skipped: no work files under `.logox/` and no concurrent overlapping `owns`.
        const projectDir = this.options.projectDir;
        const reserved = reservedOwns(tasks, projectDir);
        if (reserved.length) return {text: reservedOwnsRefusal(reserved), isError: true};
        const conflicts = ownsConflicts(tasks, projectDir, graph);
        if (conflicts.length) return {text: ownsConflictRefusal(conflicts), isError: true};
        // Multi-task batches with dependencies or shared paths are checked at most once: a first `blocked` verdict returns notes, and the revised call proceeds without re-checking; a failed/stalled check never blocks.
        let briefLine: string | undefined = briefCheck === 'skip' ? BRIEF_CHECK_SKIPPED : undefined;
        const alreadyChecked = this.briefCheckedActivities.has(context.activityId);
        if (!briefLine && this.briefChecker && briefCheckNeeded(tasks, projectDir)) {
          if (alreadyChecked) {
            briefLine = BRIEF_CHECK_ALREADY_CHECKED;
          } else {
            const fresh = tasks.filter(task => !task.resumeTask);
            const input: BriefCheckInput = {companions: [...new Set(fresh.map(task => this.options.catalog.find(task.ownerId)?.name ?? task.ownerId))],
              tasks: fresh.map(task => ({ownerId: task.ownerId, title: task.title ?? task.prompt.split('\n', 1)[0]!.slice(0, 80), prompt: task.prompt,
                owns: task.owns ?? [], acceptance: task.acceptance ?? [], after: task.after ?? [],
                ...(task.node ? this.briefNode(task.node) : {})}))};
            const controller = new AbortController();
            let stoppedByTool = false;
            const onAbort = () => controller.abort(context.signal.reason);
            if (context.signal.aborted) onAbort();
            else context.signal.addEventListener('abort', onAbort, {once: true});
            const releaseProcess = registerActiveProcess(call.id, {pid: 0, activityId: context.activityId, toolId: call.id, sessionId: context.sessionId,
              kill: (reason = 'Stopped by user') => {stoppedByTool = true; controller.abort(new Error(reason));}});
            let outcome: BriefCheckOutcome;
            try {outcome = await this.briefChecker(input, {...context, signal: controller.signal});}
            catch (error) {
              if (context.signal.aborted) throw error;
              if (stoppedByTool) return {text: BRIEF_CHECK_STOPPED_TEXT, isError: true};
              outcome = {status: 'failed', reason: (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error'};
            } finally {
              releaseProcess();
              context.signal.removeEventListener('abort', onAbort);
              context.reportBriefCheck?.(undefined);
            }
            if (stoppedByTool) return {text: BRIEF_CHECK_STOPPED_TEXT, isError: true};
            // A brief check can finish normally without committing the old assignments.
            if (context.steerPending?.()) return skippedForSteer();
            if (outcome.status === 'blocked') {
              this.briefCheckedActivities.add(context.activityId);
              return {text: briefCheckBlocked(outcome.gaps), isError: false};
            }
            briefLine = outcome.status === 'clear' ? BRIEF_CHECK_CLEAR : briefCheckFailed(outcome.reason);
          }
        }
        // Later human input permits asking, never dispatch. Keep confirmations local to this call,
        // after validation and before even the first plan mutation or paused-batch release.
        if (proposals.length) {
          const pending = untilSteer(context);
          try {
            for (const proposal of proposals) {
              if (pending.signal.aborted) return skippedForSteer();
              const decision = await context.ask(resumeQuestion(proposal), pending.signal);
              context.signal.throwIfAborted();
              if (pending.signal.aborted) return skippedForSteer();
              const answer = decision.status === 'answered' && decision.response.kind === 'question' ? decision.response.answers.resume : undefined;
              if (answer?.type !== 'option' || answer.optionId !== 'resume') {
                return {text: RESUME_DECLINED, isError: true, disposition: 'denied', unexecuted: true};
              }
            }
          } finally {pending.dispose();}
        }
        if (paused.size) {
          const latest = this.options.getSnapshot?.().activities;
          for (const id of paused.keys()) if (!latest?.some(item => item.sessionId === this.options.sessionId && item.activityId === id && item.status === 'paused')) {
            const old = paused.get(id)!;
            throw new Error(actorResumeState(id, old.ownerId, latest?.find(item => item.activityId === id)?.status ?? 'no longer present in this session'));
          }
        }
        if (alreadyChecked) this.briefCheckedActivities.delete(context.activityId);
        const titleOf = (task: TaskSpec) => task.title ?? task.prompt.split('\n', 1)[0]!.slice(0, 80);
        // Every Director dispatch belongs to the plan: a new task without `node` becomes a top-level node of the open plan, which is created first when none is open.
        // This runs after every refusal and the brief check, so a call that dispatches nothing leaves no plan behind. A failure here never blocks the work.
        let planNote: string | undefined;
        const unplanned = isDirector(context.ownerId) && this.options.plans ? tasks.filter(task => !task.node && !task.resumeTask) : [];
        if (unplanned.length) {
          const attached = await this.options.plans!.attach(unplanned.map(task => ({title: titleOf(task), owner: task.ownerId})), titleOf(unplanned.find(task => task.title) ?? unplanned[0]!), context.rootActivityId ?? context.activityId);
          if (attached.ok) {
            unplanned.forEach((task, index) => {task.node = attached.nodes[index];});
            planNote = AUTO_PLAN_NOTE;
          }
        }
        // A continuation stays on the node of the work it continues while that node is in the open plan.
        if (this.options.plans) for (const task of tasks) if (task.resumeTask && !task.node && !paused.has(task.resumeTask)) {
          const node = this.options.plans.nodeOfActivity(task.resumeTask);
          if (node) task.node = node;
        }
        // The Director's new work on an accepted node (rework) reopens it; a companion's dispatch never does.
        const reopened: string[] = [];
        if (isDirector(context.ownerId) && this.options.plans) {
          for (const id of new Set(tasks.flatMap(task => task.node && !paused.has(task.resumeTask ?? '') ? [task.node] : []))) {
            if (!this.options.plans.node(id)?.accepted) continue;
            const reopen = await this.options.plans.apply([{op: 'reopen', id}], DIRECTOR_ID, {root: context.rootActivityId ?? context.activityId});
            if (reopen.ok) reopened.push(id);
          }
        }
        const origin: TaskOrigin = {parentActivityId: context.activityId, rootActivityId,
          inputKind: 'director', authorization: context.reviewMessages?.().filter(message => message.role === 'user').map(message => message.text).slice(-8) ?? context.authorization ?? [],
          ...(recovery ? {recovery} : {}), ...(continueAct && isDirector(context.ownerId) ? {continueAct: true} : {})};
        const nextDepth = baseDepth + (tasks.every(task => task.resumeTask) ? 0 : 1);
        const group = {remaining: new Set<string>(), depth: nextDepth, batchId: randomUUID(), origin, paused: false};
        const dispatched = new Map<string, string>();
        const batch = graph.ordered.map(({key, task}) => ({key, ownerId: task.ownerId, title: titleOf(task), owns: task.owns ?? []}));
        const snapshot = this.options.getSnapshot?.();
        const order = snapshot?.activities.reduce((next, item) => item.sessionId === context.sessionId && item.actorDispatch?.dispatcher === context.ownerId
          ? Math.max(next, item.actorDispatch.order + 1) : next, 0) ?? 0;
        const receipt: DispatchedTask[] = [];
        for (const {key, task, inCall, external} of graph.ordered) {
          const owner = task.ownerId;
          const after = [...inCall.map(ref => dispatched.get(ref)!), ...external];
          const original = task.resumeTask ? paused.get(task.resumeTask) : undefined;
          if (original) {
            // This assignment has never run. Keep its id, brief, plan link and original place in the queue.
            dispatched.set(key, original.activityId);
            receipt.push({activityId: original.activityId, ownerId: owner, title: original.taskTitle ?? original.title, owns: original.ownedFiles ?? [], after: original.after ?? [], ...(task.id ? {id: task.id} : {})});
            continue;
          }
          const fingerprint = this.fingerprintOf(owner);
          const childOrigin = {...origin, actorDispatch: {dispatcher: context.ownerId, order, ...(task.id ? {taskId: task.id} : {})},
            batchId: group.batchId, ...(fingerprint ? {fingerprint} : {}), ...(task.resumeTask ? {resumeTaskId: task.resumeTask} : {}), ...(task.title ? {taskTitle: task.title} : {}),
            ...(task.owns?.length ? {ownedFiles: [...new Set(task.owns)]} : {}), ...(task.acceptance?.length ? {acceptance: task.acceptance} : {}), ...(after.length ? {after} : {}),
            ...(task.node ? {planNode: task.node} : {}), ...(task.expect ? {expectMinutes: parseExpectMinutes(task.expect)} : {})};
          // Teammates are the other tasks of the call it does not wait for, and live work on the same root it does not wait for.
          const earlier = graph.ancestors(key);
          const teammates = teammatesBlock(owner, batch.filter(mate => mate.key !== key && !earlier.has(mate.key)), snapshot, rootActivityId, new Set(external));
          const brief = renderBrief(task);
          // A task on a plan node is told where its node sits: the path from the root and its own subtree, after the brief.
          const planBlock = task.node ? this.options.plans?.contextFor(task.node) : undefined;
          const prompt = (brief ? task.prompt + '\n\n' + brief : task.prompt) + (planBlock ? '\n\n' + planBlock : '') + (teammates ? '\n\n' + teammates : '');
          const handle = this.options.enqueue(owner, prompt, DIRECTOR_ID, childOrigin);
          this.origins.set(handle.activityId, childOrigin);
          if (task.node && reopened.includes(task.node)) this.options.onRework?.(owner, handle.activityId);
          if (task.node) this.options.plans?.link(task.node, {activityId: handle.activityId});
          this.depths.set(handle.activityId, nextDepth);
          group.remaining.add(handle.activityId); this.groups.set(handle.activityId, group);
          dispatched.set(key, handle.activityId);
          receipt.push({activityId: handle.activityId, ownerId: owner, title: titleOf(task), owns: [...new Set(task.owns ?? [])], after, ...(task.id ? {id: task.id} : {})});
        }
        for (const task of tasks) if (task.resumeTask && paused.has(task.resumeTask)) this.options.resumePaused?.(task.resumeTask, task.prompt);
        applyBatch?.();
        for (const activityId of resumed) {
          this.restartInterrupted.delete(activityId);
          for (const waiting of this.restartBlockers.values()) waiting.delete(activityId);
        }
        return {
          text: paused.size === tasks.length ? resumedPausedResult(receipt) : dispatchedResult(receipt, group.batchId, [...dispatchNotes(tasks, this.options.projectDir), ...liveOwnsNotes(tasks, snapshot?.activities.filter(activity => activity.sessionId === context.sessionId) ?? [], this.options.projectDir, graph), ...resumeNotes, ...this.queuedNotes(receipt, snapshot), ...(planNote ? [planNote] : []), ...(reopened.length ? [nodesReopenedNote(reopened)] : [])], briefLine),
          isError: false,
        };
      }
      if (canonical === 'CraftActor') {
        const {content, scope} = craftActorSchema.parse(input);
        const result = await this.management.craftActor(content, scope ?? 'project', async review => {
          const pending = untilSteer(context);
          try {
            if (pending.signal.aborted) return {kind: 'cancel'};
            const decision = craftDecision(await context.ask(craftConfirmPage(review), pending.signal));
            if (pending.signal.aborted) return {kind: 'cancel'};
            if (decision.kind === 'create') context.startTool?.();
            return decision;
          } finally {pending.dispose();}
        }, context.signal);
        if (result.status === 'saved') return {text: craftSaved(result.path), isError: false};
        if (result.status === 'revise') return {text: craftRevise(result.note ?? ''), isError: false};
        if (context.steerPending?.()) return skippedForSteer();
        return {text: craftDenied(result.path), isError: true, disposition: 'denied'};
      }
      if (canonical === 'ReadActor') {
        const {ownerId, activityId} = readActorSchema.parse(input);
        const reported = activityId ? this.deliveries.snapshot().find(item => isDirector(item.ownerId) && item.kind === 'report' && item.sourceActivityId === activityId && item.source === ownerId) : undefined;
        if (reported) return {text: '# Task report: ' + ownerId + ' (' + activityId + ')' + (reported.hold && reported.status === 'pending' ? ' (held, not yet delivered)' : '') + '\n\n' + reported.text, isError: false};
        const entries = await this.options.journal.load(context.sessionId, ownerId);
        const rounds = await this.options.journal.rounds(context.sessionId, ownerId, entries);
        const relevantRounds = rounds.filter(round => !activityId || round.activityId === activityId).slice(-4);
        const relevantEntries = entries.filter(entry => !activityId || entry.activityId === activityId);
        if (!entries.length && !this.options.catalog.find(ownerId)) throw new Error(`Unknown actor: ${ownerId}. Use ListActors and pass an available actor's ID as ownerId.`);
        if (activityId && !relevantEntries.length) throw new Error(`No ledger entries for activity ${activityId} under ${ownerId}. Check its owner and activity ID in ListActors, or call ReadActor with ownerId alone for recent history.`);
        const finalAssistant = relevantEntries.findLast(entry => entry.role === 'assistant' && entry.text.trim());
        const toolsCalled = [...new Set(relevantEntries.flatMap(e => (e.message && e.message.role === 'assistant' ? e.message.toolCalls?.map(c => c.name) ?? [] : [])))];

        const summaryText = relevantRounds.map(r => `[Round ${r.activityId}]: ${r.summary.title}\n${r.summary.report}`).join('\n\n');
        const report = [
          `# Subagent Report: ${ownerId}`,
          summaryText ? summaryText : (finalAssistant?.text ? `Final Output:\n${finalAssistant.text}` : 'No text response recorded.'),
          toolsCalled.length ? `Tools executed: ${toolsCalled.join(', ')}` : '',
        ].filter(Boolean).join('\n\n');

        return {text: report.slice(0, 4000), isError: false};
      }
      if (canonical === 'Echoes') {
        if (context.via || context.inScript || context.sessionId !== this.options.sessionId) throw new Error('Echoes requires the current actor window.');
        return await executeEchoes(this.options.journal, context, input, this.options.historySessions, this.options.learningSource);
      }
      if (canonical === 'ListActors') {
        const roles = this.options.catalog.snapshot().definitions.reduce((acc, a) => ({...acc, [a.id]: {name: a.name, title: a.title}}), {});
        return executeListActors({}, {
          caller: context.ownerId,
          getSnapshot: this.options.getSnapshot ?? (() => ({revision: 0, pending: [], activities: [], interactions: [], messages: []})),
          roles,
          deliveries: () => this.deliveries.snapshot(),
          idleModel: this.options.modelResolver,
          memo: this.listActorsMemo,
        });
      }
      if (canonical === 'Plan') {
        const parsedPlan = planSchema.safeParse(input);
        if (!parsedPlan.success) return {text: formatToolValidationError('Plan', parsedPlan.error.issues, input) ?? parsedPlan.error.message, isError: true};
        return executePlan(parsedPlan.data, {caller: context.ownerId, root: context.rootActivityId ?? context.activityId, board: this.options.plans});
      }
      if (canonical === 'CancelActor') {
        const cancelArgs = cancelActorSchema.parse(input);
        return executeCancelActor(cancelArgs, {
          caller: context.ownerId,
          cancelTool: (actorId, toolId, reason) => {
            return this.options.cancelTool ? this.options.cancelTool(actorId, toolId, reason) : {success: false, message: 'Tool cancellation not available.'};
          },
          cancelActivity: (actorId, reason, activityId) => {
            if (this.options.cancelActor) {
              return this.options.cancelActor(actorId, 'activity', undefined, reason, activityId);
            }
            const success = this.options.cancelActivity ? this.options.cancelActivity(activityId ?? actorId, reason) : false;
            return {success, message: success ? `Activity for ${actorId} cancelled.` : `Failed to cancel activity for ${actorId}.`};
          },
        });
      }
      const collab = await this.collaboration.execute(call, context);
      return {text: collab.text, isError: collab.isError, ...(collab.facts ? {facts: collab.facts} : {}), ...(collab.images ? {images: collab.images} : {})};
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (error instanceof z.ZodError) {
        return {text: formatToolValidationError(call.name, error.issues, input) ?? error.message, isError: true};
      }
      return {text: error instanceof Error ? error.message : 'Actor operation failed', isError: true};
    }
  }
  /** What the brief check reads of a plan node a task names: its title, owner and acceptance. */
  private briefNode(id: string): {node?: {id: string; title: string; owner: string; acceptance: readonly string[]}} {
    const node = this.options.plans?.node(id);
    return node ? {node: {id: node.id, title: node.title, owner: node.owner, acceptance: node.acceptance}} : {};
  }
  /** One line per dispatched task whose companion is still on an earlier task (read from the snapshot taken before the dispatch): it queues behind that running task. */
  private queuedNotes(receipt: readonly DispatchedTask[], before: RuntimeSnapshot | undefined): string[] {
    if (!before) return [];
    const name = (ownerId: string) => this.options.catalog.find(ownerId)?.name ?? ownerId;
    return receipt.flatMap(task => {
      const running = before.activities.findLast(activity => activity.sessionId === this.options.sessionId && activity.ownerId === task.ownerId && activity.kind === 'actor' &&
        isWorking(activity.status));
      return running ? [queuedBehindNote(task, name(task.ownerId), running.taskTitle ?? running.title, running.activityId)] : [];
    });
  }
  /** Resolves `after` references (activity ids or actor ids) to unfinished activity ids; finished or unknown activity ids are dropped, unknown actors are rejected. */
  async grantExecution(context: ActorContext): Promise<void> {
    if (context.inputKind !== 'human' || !context.grantExecution) return;
    const root = context.rootActivityId ?? context.activityId;
    await this.recovery.grantExecution(root);
    context.signal.throwIfAborted();
    await this.deliveries.grantRecovery(root, context.activityId);
  }
  stopDirector(_activityId: string): void {
    this.recovery.stop();
    this.backoff.reset();
    this.wakeTask?.cancel();
  }
  stopActor(activityId: string): void {
    this.stoppedActors.add(activityId);
    const activity = this.options.getSnapshot?.().activities.find(item => item.activityId === activityId && item.sessionId === this.options.sessionId);
    if (activity && isQueuedOrPaused(activity.status)) return;
    const group = this.groups.get(activityId);
    const batchId = group?.batchId ?? this.origins.get(activityId)?.batchId;
    if (group) group.paused = true;
    if (batchId) this.options.pauseBatch?.(batchId);
  }
  private async interruptionAdvice(items: readonly Delivery[], afterReset?: string) {
    const {options} = this;
    const tasks = await options.journal.activeTasks(options.sessionId).catch(() => []);
    // No timer or new delivery: a previously read reset can become relevant once, on a later human turn.
    const candidates = !afterReset ? items : items.filter(item => !tasks.some(task =>
      isDirector(task.ownerId) && task.inputKind === 'human' && task.status === 'completed' &&
      task.activityId !== afterReset && task.rootActivityId === item.rootActivityId && task.time >= item.providerInterruption!.resetAt!));
    return projectInterruptions(candidates, {
      saved: new Map(tasks.map(task => [task.activityId, task])), ended: this.ended, origins: this.origins,
      actors: new Set(options.catalog.list().map(actor => actor.id)), plan: options.plans?.active(),
      activities: options.getSnapshot?.().activities.filter(activity => activity.sessionId === options.sessionId) ?? [],
      now: Date.now(),
    }, !!afterReset);
  }
  async elapsedResetHint(context: ActorContext): Promise<string> {
    if (!context.rootActivityId || context.inputKind !== 'human' || !isDirector(context.ownerId)) return '';
    const now = Date.now();
    const crossed = this.deliveries.snapshot().filter(item => item.status === 'delivered' && !item.successorId &&
      item.rootActivityId === context.rootActivityId && item.providerInterruption?.resetAt &&
      item.deliveredAt !== undefined && item.deliveredAt < item.providerInterruption.resetAt && item.providerInterruption.resetAt <= now);
    if (!crossed.length) return '';
    return [...(await this.interruptionAdvice(crossed, context.activityId)).values()].join('').trim();
  }
  resumeDirector(activityId?: string): string {
    // New human input releases deferred items and held reports together.
    if (activityId) {
      // A human message ends any outage wait, and it takes precedence over a recovery budget a deferred failure had exhausted.
      this.backoff.reset();
      const exhausted = this.deliveries.snapshot().filter(item => item.status === 'pending' && item.deferredUntilHuman &&
        item.origin?.recovery?.exhausted && !item.origin.recovery.key.startsWith('execution:'));
      this.releaseTask = this.deliveries.releaseDeferred(liftExhaustion).then(() => this.recovery.lift(exhausted.map(item => item.rootActivityId ?? item.origin?.rootActivityId)))
        .then(() => this.deliveries.release(DIRECTOR_ID)).then(() => {});
    }
    const report = this.recovery.resume(activityId);
    const snapshot = this.options.getSnapshot?.();
    const batches = [...new Set([...this.groups.values()].filter(group => group.paused && (!snapshot || snapshot.activities.some(item =>
      item.sessionId === this.options.sessionId && item.batchId === group.batchId && item.status === 'paused'))).map(group => group.batchId))];
    return [report, batches.length ? pausedBatchesHint(batches.map(id => ({id, interrupted: [...this.restartBlockers.get(id) ?? []]}))) : ''].filter(Boolean).join('\n');
  }
  /** A cancelled prerequisite can hold work in later batches as well as its own. */
  private pauseFailedWork(activityId: string, ownBatch?: string) {
    const waiting = this.options.getSnapshot?.().activities.filter(item => item.sessionId === this.options.sessionId &&
      isQueuedOrPaused(item.status)) ?? [];
    const affected = new Set([activityId]), batches = new Set(ownBatch ? [ownBatch] : []);
    for (const id of affected) for (const item of waiting) {
      if (!item.after?.includes(id)) continue;
      affected.add(item.activityId);
      if (item.batchId) batches.add(item.batchId);
    }
    for (const batchId of batches) {
      this.options.pauseBatch?.(batchId);
      for (const group of this.groups.values()) if (group.batchId === batchId) group.paused = true;
    }
    return waiting.filter(item => item.batchId && batches.has(item.batchId));
  }
  /**
   * After a restart: Director dispatches that never started return as paused groups (listed by `resumeDirector` and resumable from the next root),
   * and `resumable` names the activities the restart interrupted, which the Director may resume with `resumeTask`.
   */
  restoreRestart(restore: readonly TaskCheckpoint[], blockers: ReadonlyMap<string, string>, resumable: readonly string[]): void {
    for (const id of resumable) this.restartInterrupted.add(id);
    const batches = new Map<string, TaskCheckpoint[]>();
    for (const task of restore) if (task.batchId) batches.set(task.batchId, [...batches.get(task.batchId) ?? [], task]);
    for (const [batchId, tasks] of batches) {
      const origin: TaskOrigin = {...checkpointOrigin(tasks[0]!), inputKind: 'director'};
      const depth = Math.max(0, ...tasks.map(task => task.dispatchDepth ?? 0)), group = {remaining: new Set(tasks.map(task => task.activityId)), depth, batchId, origin, paused: true};
      for (const task of tasks) {this.groups.set(task.activityId, group); this.origins.set(task.activityId, checkpointOrigin(task)); this.depths.set(task.activityId, depth);}
      const waiting = new Set(tasks.flatMap(task => task.after ?? []).filter(id => blockers.has(id)));
      if (waiting.size) this.restartBlockers.set(batchId, waiting);
    }
  }
  async recover(validActivities?: ReadonlySet<string>): Promise<void> {
    await this.recovery.recover(validActivities);
    const tasks = await this.options.journal.activeTasks(this.options.sessionId);
    await this.deliveries.recover(tasks);
    // Held reports are settled after the session replays (`settleHeldAfterRestore`): here the runtime snapshot is still empty, so every root would look finished.
    for (const task of tasks) {
      if (task.handoff && (!validActivities || !task.handoff.rootActivityId || validActivities.has(task.handoff.rootActivityId)) &&
        !this.deliveries.snapshot().some(item => item.id === task.handoff!.id)) await this.deliveries.enqueue(task.handoff);
    }
  }
  async flush(): Promise<void> {await this.releaseTask; await this.deliveries.flush(); await this.recovery.flush();}
  /** True while a Director wake-up is held back by a provider outage. */
  get outageWaiting(): boolean {return this.backoff.waiting;}
  /** Drops the pending outage wake-up. */
  close(): void {this.backoff.close();}
  private armOutage(error: ProviderError): void {this.backoff.arm(error.context?.provider ?? 'the model provider');}
  /** A failure on another provider does not predict the Director's own provider, so it needs no wait. */
  private otherProvider(error: ProviderError): boolean {
    const director = this.options.modelResolver?.(DIRECTOR_ID)?.provider, failed = error.context?.provider;
    return !!director && !!failed && director !== failed;
  }
  /** Delivers a runtime notice (a background job ended, for one) to the Director like a companion's message and wakes it when idle; a running Director receives it at its next step. The runtime never wakes a companion by itself. */
  async notifyDirector(text: string, source: string, notice?: RuntimeNoticeInput): Promise<void> {
    await this.deliveries.enqueue({ownerId: DIRECTOR_ID, source, kind: 'collaboration', inputKind: 'collaboration', text, ...noticeFields(notice)});
    this.wakeDirector();
  }
  /** Keeps a runtime notice in a companion's inbox (read when it next works). Wakes nobody: the runtime never starts a companion by itself. */
  async storeFor(ownerId: string, text: string, source: string, notice?: RuntimeNoticeInput): Promise<void> {
    await this.deliveries.enqueue({ownerId, source, kind: 'collaboration', inputKind: 'collaboration', text, ...noticeFields(notice)});
  }
  /** Whether finished reports of `root` are held for the Director (the prosoche's straggler check). */
  hasHeldFor(root: string): boolean {
    return this.deliveries.held(DIRECTOR_ID).some(item => (item.rootActivityId ?? '') === root);
  }
  /** Releases the held reports of `root` without waking the Director (the notice sent next wakes it once, with both); true when any were released. */
  releaseHeldFor(root: string): Promise<boolean> {
    return this.deliveries.release(DIRECTOR_ID, item => (item.rootActivityId ?? '') === root);
  }
  /**
   * The user releasing mailbox items early (`Send now` / `Send all`), through the same release the runtime uses: held reports leave their hold, and an owner that is
   * running reads them at its next step boundary. An idle Director is woken with them; an idle companion is started with them as its round's input.
   * `ids` limits the release to those deliveries (default: the whole mailbox of the owner).
   */
  async releaseMailbox(ownerId: string, ids?: readonly string[]): Promise<void> {
    const match = (item: Delivery) => !ids || ids.includes(item.id);
    const director = isDirector(ownerId);
    await this.deliveries.release(ownerId, match, {wake: director});
    if (director) {this.wakeDirector(); return;}
    const waiting = this.deliveries.pending(ownerId).filter(item => match(item) && !item.deferredUntilHuman);
    const first = waiting[0];
    if (!first || this.options.getActiveTask?.(ownerId)) return;
    this.options.enqueue(ownerId, MAILBOX_RELEASED, first.source, {rootActivityId: first.rootActivityId ?? first.sourceActivityId, inputKind: 'collaboration', coordinationWake: true});
  }
  /** Whether a notice to the Director that satisfies `match` has not been delivered yet. */
  noticePending(match: (item: Delivery) => boolean): boolean {
    return this.deliveries.pending(DIRECTOR_ID).some(item => item.kind === 'collaboration' && match(item));
  }
  private wakeDirector(): void {
    if (this.recovery.stopped() || this.wakeTask || this.backoff.waiting) return;
    if (this.options.canReceiveMessage?.(DIRECTOR_ID) ?? !!this.options.getActiveTask?.(DIRECTOR_ID)) return;
    const pending = [...this.deliveries.pending(DIRECTOR_ID)].filter(item => !item.deferredUntilHuman && !item.passive)
      .sort((a, b) => deliveryPriority[a.kind] - deliveryPriority[b.kind]);
    const first = pending[0];
    if (!first) return;
    // An early wake (something urgent, or a root that is not held) still says which reports are outstanding.
    const snapshot = this.options.getSnapshot?.();
    const outstanding = snapshot ? heldProgress(snapshot, this.deliveries.snapshot()) : undefined;
    const handle = this.options.enqueue(DIRECTOR_ID, automatedEvent(DIRECTOR_COORDINATION_WAKE + (outstanding ? '\n' + outstanding : '')), first.source,
      {...first.origin, rootActivityId: first.rootActivityId ?? first.origin?.rootActivityId ?? first.sourceActivityId,
        inputKind: 'actor', coordinationWake: true, priority: first.kind === 'failure' || first.kind === 'help'});
    this.wakeTask = handle;
    const admitted = new Set(pending.map(item => item.id));
    void handle.done.then(() => {
      if (this.wakeTask?.activityId !== handle.activityId) return;
      this.wakeTask = undefined;
      const completed = this.options.getSnapshot?.().activities.find(activity => activity.activityId === handle.activityId)?.status === 'completed';
      if (completed) this.backoff.reset();
      if (completed || this.deliveries.pending(DIRECTOR_ID).some(item => !item.deferredUntilHuman && !item.passive && !admitted.has(item.id))) {
        try {this.wakeDirector();} catch {this.options.notice?.('Coordination wake-up failed; pending reports remain saved.');}
      }
    });
  }
  /**
   * Releases the held reports of every root that has no open work left (see `facts.ts:openWork`); true when any were released.
   * `reporting` is the activity whose report is being admitted (its status may not be terminal yet); activities that already called `settled` are ended too.
   */
  /**
   * After a restart has replayed the session: releases the held reports of roots with no open work left, without waking anyone. A companion dispatch the
   * restart paused still counts as open work here (it resumes on request), so its teammates' reports stay held with it.
   */
  settleHeldAfterRestore(): Promise<boolean> {
    const snapshot = this.options.getSnapshot?.();
    const paused = new Set(snapshot?.activities.filter(activity => activity.kind === 'actor' && activity.status === 'paused').map(activity => activity.rootActivityId ?? activity.activityId) ?? []);
    return this.releaseEndedRoots(undefined, root => paused.has(root));
  }
  private releaseEndedRoots(reporting?: string, alsoOpen: (root: string) => boolean = () => false): Promise<boolean> {
    const run = this.releasing.then(async () => {
      const held = this.deliveries.held(DIRECTOR_ID);
      if (!held.length) return false;
      const snapshot = this.options.getSnapshot?.();
      const ended = new Set(this.ended); if (reporting) ended.add(reporting);
      const open = (root: string) => !!snapshot && (hasOpenWork(openWork(snapshot, root, this.deliveries.snapshot(), ended)) || alsoOpen(root));
      const roots = new Set(held.map(item => item.rootActivityId ?? '')); let released = false;
      for (const root of roots) if (!open(root) && await this.deliveries.release(DIRECTOR_ID, item => (item.rootActivityId ?? '') === root)) released = true;
      return released;
    });
    this.releasing = run.then(() => {}, () => {});
    return run;
  }
  private closeHandoff(activityId: string): void {
    this.groups.get(activityId)?.remaining.delete(activityId);
    this.groups.delete(activityId); this.pendingHandoffs.delete(activityId);
  }
  private async admitHandoff(event: Delivery, outage?: ProviderError): Promise<void> {
    const activityId = event.sourceActivityId!;
    this.pendingHandoffs.set(activityId, event);
    await this.options.journal.stageHandoff?.(this.options.sessionId, activityId, event);
    await this.deliveries.enqueue(event);
    this.closeHandoff(activityId);
    // The wake-up waits only once the failure is queued, so a short delay can never fire before there is something to deliver.
    if (outage) this.armOutage(outage);
    await this.releaseEndedRoots(activityId);
    if (!event.deferredUntilHuman) this.wakeDirector();
  }
  async handoff(result: Omit<TaskResult, 'sessionId'> & {sessionId?: string}) {
    const pending = this.pendingHandoffs.get(result.activityId);
    if (pending) return this.admitHandoff(pending);
    const group = this.groups.get(result.activityId);
    const executionError = result.error instanceof ExecutionRecoveryError ? result.error : undefined;
    if (isDirector(result.ownerId) && (result.status === 'completed' || (!result.recovery && !executionError))) return;
    const origin = group?.origin ?? this.origins.get(result.activityId) ?? result;
    if (!isDirector(result.ownerId) && !group && inputKind({...origin, ownerId: result.ownerId, source: result.source}) !== 'director') return;
    const eventId = 'terminal:' + result.activityId + ':' + result.status;
    if (this.deliveries.snapshot().some(item => item.id === eventId)) {this.closeHandoff(result.activityId); return;}
    const rootActivityId = origin.rootActivityId ?? result.rootActivityId ?? result.activityId;
    const [cause, ...diagnostics] = (executionError?.message ?? (result.error instanceof ProviderError ? formatFailureDetail(result.error) : undefined))?.split('\n') ?? [];
    const failure = cause ? '\nRuntime termination cause: ' + cause + '. Earlier tool failures are separate observations.' + (diagnostics.length ? '\n' + diagnostics.join('\n') : '') : '';
    const stopLine = result.stop ? `\nStop reason: ${result.stop}` + (result.diagnostic && !failure ? `\nDiagnostic: ${result.diagnostic}` : '') : '';
    const body = `Actor ${result.ownerId} activity ${result.activityId} (${result.status})${stopLine}${failure}\nTitle: ${result.delivery?.title ?? result.summary.title}\nReport:\n${result.delivery?.text ?? result.summary.report}`;
    const record = isDirector(result.ownerId) ? '' : await this.runtimeRecord(result.ownerId, result.activityId, origin);
    const report = record ? body + '\n\n' + record : body;
    if (result.stopReason === 'shutdown') {this.closeHandoff(result.activityId); return;}
    const userStopped = result.stopReason === 'user' || result.stop === 'cancelled_by_user' || this.stoppedActors.delete(result.activityId);
    const failed = result.status !== 'completed';
    // A Director wake that failed on a provider outage is not a new failure: its deliveries return to pending and the backoff schedules the next try, without spending recovery budget.
    if (isDirector(result.ownerId) && failed && !userStopped && isProviderOutage(result.error) &&
      (origin.coordinationWake || origin.recovery?.key.startsWith('provider:temporary:'))) {
      this.armOutage(result.error); this.closeHandoff(result.activityId); return;
    }
    const status = this.options.getSnapshot?.().activities.find(item => item.sessionId === this.options.sessionId && item.activityId === result.activityId)?.status;
    // A task cancelled from the queue is already terminal here. Pause its dependents, leaving unrelated queued work alone.
    const paused = failed || userStopped ? this.pauseFailedWork(result.activityId, status === 'cancelled' ? undefined : group?.batchId ?? origin.batchId) : [];
    // Recovery state describes one failure: it follows the work only while the failure it names is the cause that ended it (never across a resume that failed differently).
    const faultCause = executionError ? 'execution:' + (executionError.kind === 'no_delivery' ? 'no_delivery' : 'truncated') : faultKey(result.error, result.stop);
    const sameFault = origin.recovery?.key === faultCause;
    // Budgets count per plan node: the group origin is shared by the whole dispatch, the activity's own origin names its node.
    const budget = budgetKey(rootActivityId, this.origins.get(result.activityId)?.planNode ?? origin.planNode);
    // A companion's execution failure always reaches the Director (its claim budget is the loop guard); only a Director's own 'stop' waits for a human.
    const deferred = userStopped || this.recovery.stopped() || modelUnavailable(result.error) || (executionError?.disposition === 'stop' && isDirector(result.ownerId)) ||
      !!(origin.recovery?.exhausted && sameFault && !origin.recovery.key.startsWith('execution:'));
    const inheritedRecovery = origin.recovery && (sameFault || userStopped) ? {...origin.recovery} : undefined;
    // A completed task resolves its failure and the Director's own cancel is not a fault: neither carries nor spends recovery state.
    const recovery = !failed || result.stop === 'cancelled_by_director' ? undefined : deferred ? inheritedRecovery
      : executionError ? await this.recovery.directorClaim(budget, executionError.kind)
      : await this.recovery.next(budget, result.error, origin.recovery, result.stop);
    const noClaim = !!executionError && !recovery && failed && result.stop !== 'cancelled_by_director';
    if (recovery) {
      const actorTask = !failed ? undefined : isDirector(result.ownerId) ? origin.recovery?.actorTask
        : isProviderOutage(result.error) ? {ownerId: result.ownerId, activityId: result.activityId} : undefined;
      delete recovery.actorTask;
      if (actorTask) recovery.actorTask = actorTask;
    }
    const outage = failed && !userStopped && !deferred && !isDirector(result.ownerId) && isProviderOutage(result.error) && !this.otherProvider(result.error) ? result.error : undefined;
    const base = userStopped ? DIRECTOR_USER_STOP
      : executionError ? executionError.kind === 'no_delivery' ? DIRECTOR_EXECUTION_REVIEW : DIRECTOR_STREAM_REVIEW
      : recovery?.exhausted ? DIRECTOR_RECOVERY_EXHAUSTED
      : failed ? DIRECTOR_FAILURE : '';
    // A provider interruption may be read hours later. Persist facts, not actionable calls based on this instant.
    const provider = result.status === 'failed' && !userStopped && !isDirector(result.ownerId) && result.error instanceof ProviderError &&
      (modelUnavailable(result.error) || isProviderOutage(result.error)) ? result.error : undefined;
    const options = failed && !provider ? await this.failureOptions(result, recovery?.actorTask, userStopped ? 'user_stop' : recovery?.exhausted ? 'exhausted' : undefined) : '';
    const instruction = provider && base === DIRECTOR_FAILURE ? '' : base;
    const batches = !provider && paused.length ? directorPausedTasks(paused) : '';
    const planNode = this.origins.get(result.activityId)?.planNode ?? origin.planNode;
    await this.admitHandoff(deliverySchema.parse({id: eventId, sessionId: this.options.sessionId, status: 'pending', time: Date.now(),
      ownerId: DIRECTOR_ID, source: result.ownerId, sourceActivityId: result.activityId,
      rootActivityId, kind: failed ? 'failure' : 'report', inputKind: 'actor',
      ...(!failed ? {title: result.delivery?.title ?? result.summary.title} : {}), ...(!failed && planNode ? {planNode} : {}),
      ...(provider ? {providerInterruption: {category: provider.category,
        ...(provider.diagnostic?.resetAt ? {resetAt: provider.diagnostic.resetAt} : {}),
        ...(paused.length ? {paused: paused.map(item => item.activityId)} : {})}} : {}),
      text: [instruction, options, batches, report].filter(Boolean).join('\n'),
      deferredUntilHuman: !!(deferred || noClaim), ...(!failed && !userStopped && !deferred && !isDirector(result.ownerId) ? {hold: 'root' as const} : {}), origin: {parentActivityId: result.activityId, rootActivityId,
        dispatchDepth: group?.depth ?? this.depths.get(result.activityId) ?? origin.dispatchDepth ?? 0,
        authorization: [...origin.authorization ?? []], ...(recovery ? {recovery} : {})}}), outage);
  }
  /**
   * The recovery menu that ends a failure notice (`recovery-options.ts`), from the state at hand-off. The target is the failed companion task, or for a Director
   * failure the companion task its recovery names. Resume is offered only when the checkpoint is saved and `resumeVerdict()` accepts it.
   */
  private async failureOptions(result: {ownerId: string; activityId: string; summary: {title: string}; delivery?: {title?: string} | undefined},
    named: {ownerId: string; activityId: string} | undefined, blocked: 'user_stop' | 'exhausted' | undefined): Promise<string> {
    const target = isDirector(result.ownerId) ? named : {ownerId: result.ownerId, activityId: result.activityId};
    if (!target) return '';
    let saved: ReadonlyMap<string, TaskCheckpoint> = new Map();
    try {saved = new Map((await this.options.journal.activeTasks(this.options.sessionId)).map(task => [task.activityId, task]));} catch {}
    const previous = saved.get(target.activityId);
    const ended = new Set(this.ended); ended.add(result.activityId);
    const busy = new Set((this.options.getSnapshot?.().activities ?? []).filter(item => item.sessionId === this.options.sessionId && item.kind === 'actor' &&
      isUnfinished(item.status) && item.activityId !== result.activityId).map(item => item.ownerId));
    const idle = this.options.catalog.list().filter(actor => !isDirector(actor.id) && actor.id !== target.ownerId && !busy.has(actor.id)).map(actor => actor.id);
    const activity = this.options.getSnapshot?.().activities.find(item => item.sessionId === this.options.sessionId && item.activityId === target.activityId);
    return recoveryOptionsText({target: {...target, title: activity?.taskTitle ?? activity?.title ?? result.summary.title}, live: false, idle,
      resume: resumeVerdict(previous, {saved, ended, origins: this.origins, userStopped: blocked === 'user_stop'}), ...(blocked ? {blocked} : {})});
  }
  /** The runtime's own account of an activity for the Director, built from the ledger; a missing ledger yields no block rather than a failed handoff. */
  private async runtimeRecord(ownerId: string, activityId: string, origin: TaskOrigin): Promise<string> {
    try {
      const sessionId = this.options.sessionId;
      const entries = await this.options.journal.load(sessionId, ownerId);
      const round = (await this.options.journal.rounds(sessionId, ownerId, entries)).find(record => record.activityId === activityId);
      const source = this.origins.get(activityId) ?? origin;
      const memory = round?.memory, model = memory?.source;
      return buildRuntimeRecord({actor: ownerId, cwd: this.options.projectDir,
        messages: entries.filter(entry => entry.activityId === activityId).map(storedMessage),
        ownedFiles: source.ownedFiles, acceptance: source.acceptance,
        roundKnown: model === 'model' || model === 'runtime',
        marker: model === 'runtime' ? /^\[[a-z]+\]/.exec(memory!.summary)?.[0] : undefined});
    } catch {return '';}
  }
  async settled(activityId: string, status: RoundStatus) {
    this.ended.add(activityId);
    this.briefCheckedActivities.delete(activityId);
    await this.recovery.settled(activityId, status);
    const pending = this.pendingHandoffs.get(activityId);
    if (pending) await this.admitHandoff(pending);
    else if (this.groups.has(activityId)) await this.handoff({ownerId: this.definitions.get(activityId)?.id ?? 'actor', activityId,
      source: DIRECTOR_ID, status, summary: {title: 'Task not handed off normally', report: 'The task ended during queueing or recording; please verify its state.', source: 'local'},
      ...(status === 'cancelled' ? {stopReason: 'shutdown'} : {})});
    if (await this.releaseEndedRoots()) this.wakeDirector();
    const definition = this.definitions.get(activityId);
    if (definition && this.active.get(definition.id) === definition) this.active.delete(definition.id);
    this.definitions.delete(activityId); this.depths.delete(activityId); this.origins.delete(activityId); this.stoppedActors.delete(activityId);
  }
}

/** Rewrites a deferred failure whose recovery budget was exhausted so that the human's new message is not overridden by the old stop. */
function liftExhaustion(item: Delivery): Delivery {
  const recovery = item.origin?.recovery;
  if (!recovery?.exhausted || recovery.key.startsWith('execution:')) return item;
  const {exhausted: _, ...open} = recovery;
  return {...item, text: item.text.replace(DIRECTOR_RECOVERY_EXHAUSTED, DIRECTOR_RECOVERY_LIFTED), origin: {...item.origin, recovery: open}};
}
