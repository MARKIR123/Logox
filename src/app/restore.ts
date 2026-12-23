/**
 * Session restore at startup, in two steps that the application container runs at different points of its wiring.
 * `recoverCheckpoints` loads the saved task checkpoints, recovers actor services and per-task model records, and restores
 * persisted usage. `replaySession` then replays the raw ledgers into the runtime store (nothing re-executes: open steps
 * are closed as interrupted), applies the restart plan (paused Director batches, held human messages, interrupted work),
 * and keeps the held-message list saved from then on. It owns the held-message save chain.
 */
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {recallNotice} from '../runtime/context-updates.js';
import {isFinished} from '../runtime/activity-status.js';
import {replayImageLinks} from '../context/images.js';
import {steeredText} from '../prompts/runtime/interruption.js';

import type {DynamicEnsemble} from '../actors/ensemble.js';
import type {ActorCatalog} from '../actors/catalog.js';
import {planRestart, restartDependencies, restartStopped} from '../actors/restart.js';
import type {ActorServices} from '../actors/services.js';
import type {TaskModelLedger, TaskModels} from '../actors/task-models.js';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {settleStep} from '../runtime/contracts.js';
import {EXTERNAL_REPLY, inputKind} from '../runtime/provenance.js';
import {reportBlocks} from '../runtime/mailbox.js';
import {formatReportEnvelope} from '../runtime/envelope.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {SystemEvent} from '../runtime/system-events.js';
import type {Journal} from '../store/journal.js';
import type {SessionStatus} from './status.js';
import type {Notice} from './state.js';
import {parseSynopsis, synopsisBlock} from '../context/synopsis.js';

export interface RecoverDeps {
  session: string; journal: Journal; actors: ActorCatalog; actorServices: ActorServices;
  taskModels: TaskModels; taskModelLedger: TaskModelLedger; configureMeter(ownerId: string): Promise<void>;
}
export interface RecoveredSession {
  /** Every active task checkpoint of the session ledger, before the restart plan changes them. */
  checkpoints: Awaited<ReturnType<Journal['activeTasks']>>;
  /** Actors of the catalog plus every owner a checkpoint names. */
  owners: string[];
  savedModels: Awaited<ReturnType<TaskModelLedger['load']>>;
}

export async function recoverCheckpoints(deps: RecoverDeps): Promise<RecoveredSession> {
  const {session, journal, actors, actorServices, taskModels, taskModelLedger, configureMeter} = deps;
  const checkpoints = await journal.activeTasks(session);
  await actorServices.recover(new Set(checkpoints.map(task => task.activityId)));
  const owners = [...new Set([...actors.list().map(actor => actor.id), ...checkpoints.map(task => task.ownerId)])];
  const savedModels = (await taskModelLedger.load(session, new Set(checkpoints.map(task => task.activityId))))
    .map(model => ['started', 'confirming', 'ready'].includes(model.phase) ? {...model, phase: 'cancelled' as const} : model);
  taskModels.restore(savedModels);
  for (const ownerId of owners) {
    await configureMeter(ownerId);
  }
  return {checkpoints, owners, savedModels};
}

export interface ReplayDeps extends RecoveredSession {
  session: string; journal: Journal; store: RuntimeStore; ensemble: DynamicEnsemble; actors: ActorCatalog; actorServices: ActorServices;
  notice: Notice;
  /** Preloaded `events.json` entries (if omitted, loaded from `journal.systemEvents(session)` and merged chronologically). */
  systemEvents?: readonly SystemEvent[];
  restoreReading?: SessionStatus['restoreReading'];
}

export async function replaySession(deps: ReplayDeps) {
  const {session, journal, store, ensemble, actors, actorServices, notice, checkpoints, owners, savedModels} = deps;
  // Restore the recorded messages without re-executing tools.
  const savedRounds = new Map<string, Awaited<ReturnType<Journal['rounds']>>[number]>();
  // Nothing runs after a restart: Director dispatches that never started come back as a paused batch, human requests that never started as held
  // messages, and everything else that was in flight is marked interrupted.
  const plan = planRestart(checkpoints, owner => !!actors.find(owner));
  for (const task of plan.cancel) {
    await journal.checkpoint(session, {...task, status: 'cancelled', stopReason: 'interrupted'});
    task.status = 'cancelled'; task.stopReason = 'interrupted';
  }
  for (const task of plan.restore) task.status = 'paused';
  const restoring = new Set(plan.restore.map(task => task.activityId));
  const [ownerEntries, persistedEvents] = await Promise.all([
    Promise.all(owners.map(async owner => {
      const history = await journal.loadHistory(session, owner);
      const records = await journal.rounds(session, owner, history.entries).catch(() => {
        notice(`Could not load round summary for ${owner}; preserving raw messages.`);
        return [];
      });
      for (const round of records) {
        // A continued round keeps its opening id, but closes on a later activity. An absorbed
        // aside also extends the range, so the last entry alone cannot determine the closer.
        let closer = round.activityId;
        if (isDirector(owner)) {
          for (let i = round.end - 1; i > round.start; i--) {
            const entry = history.entries[i]!;
            if (entry.role === 'user' && entry.roundId === round.activityId && entry.activityId) {
              closer = entry.activityId;
              break;
            }
          }
        }
        savedRounds.set(closer, round);
      }
      deps.restoreReading?.(owner, {...history, records});
      return history.entries;
    })),
    deps.systemEvents !== undefined ? Promise.resolve(deps.systemEvents) : journal.systemEvents(session),
  ]);
  const restored = ownerEntries.flat().sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  const checkpointById = new Map(checkpoints.map(task => [task.activityId, task]));
  const savedModelById = new Map(savedModels.map(item => [item.activityId, item]));
  // A now-recognizable answer suffix may have triggered a second, memory-only synopsis. As in the journal,
  // the repair is authoritative. Strip the earlier block only from that answer's display, never from storage.
  const repairedAnswers = new Map<(typeof restored)[number], string>();
  for (const entries of ownerEntries) {
    const answers = new Map<string, (typeof restored)[number]>();
    for (const entry of entries) {
      if (!entry.activityId || entry.message?.role !== 'assistant') continue;
      if (!entry.message.memoryOnly) answers.set(entry.activityId, entry);
      else if (parseSynopsis(entry.message.text).synopsis) {
        const prior = answers.get(entry.activityId);
        if (prior) repairedAnswers.set(prior, parseSynopsis(prior.text).answer);
      }
    }
  }
  const activityBounds = new Map<string, {first: number; last: number}>();
  const ledgerActivityIds = new Set<string>();
  for (const entry of restored) {
    if (entry.role !== 'context' && entry.activityId) ledgerActivityIds.add(entry.activityId);
    if (!entry.activityId || !entry.time) continue;
    const prev = activityBounds.get(entry.activityId);
    if (!prev) activityBounds.set(entry.activityId, {first: entry.time, last: entry.time});
    else {if (entry.time < prev.first) prev.first = entry.time; if (entry.time > prev.last) prev.last = entry.time;}
  }
  // Merge ledger records, checkpoint-only tasks, and persisted system events (`events.json`) into one chronological
  // sequence so a mid-task actor system notice never lands ahead of earlier rounds and hoists its actor card to the top.
  type RestoreItem =
    | {readonly kind: 'ledger'; readonly time: number; readonly entry: (typeof restored)[number]}
    | {readonly kind: 'checkpoint'; readonly time: number; readonly task: (typeof checkpoints)[number]}
    | {readonly kind: 'system'; readonly time: number; readonly event: SystemEvent};
  const timeline: RestoreItem[] = [
    ...restored.map(entry => ({kind: 'ledger' as const, time: entry.time ?? 0, entry})),
    ...checkpoints
      .filter(task => !ledgerActivityIds.has(task.activityId) && !restoring.has(task.activityId))
      .map(task => ({kind: 'checkpoint' as const, time: task.time ?? 0, task})),
    ...persistedEvents.map(event => ({kind: 'system' as const, time: event.time ?? 0, event})),
  ].sort((a, b) => a.time - b.time);
  const deliveries = actorServices.deliveries.snapshot();
  await store.replay(async () => {
    let deadline = performance.now() + 3;
    for (const item of timeline) {
      if (performance.now() >= deadline) {await yieldTurn(); deadline = performance.now() + 3;}
      if (item.kind === 'system') {
        // Activity errors are audit receipts, not independent timeline anchors. A late receipt
        // must not move an older activity's failure into a newer speaker turn.
        const event = item.event;
        const attached = event.kind === 'model_error' && event.activityId &&
          (ledgerActivityIds.has(event.activityId) || checkpointById.has(event.activityId));
        store.system(attached ? {...event, presentation: 'silent'} : event, true);
        continue;
      }
      if (item.kind === 'checkpoint') {
        const task = item.task;
        if (store.activities.get(session, task.activityId) || restoring.has(task.activityId)) continue;
        store.activities.create({sessionId: session, activityId: task.activityId, ownerId: task.ownerId,
          kind: isDirector(task.ownerId) ? 'director' : 'actor', title: task.taskTitle ?? task.prompt.slice(0, 80),
          status: task.status, stage: task.status === 'cancelled' ? 'Interrupted' : 'Checkpoint loaded',
          detail: task.error ? 'Failure reason: ' + task.error : '',
          inputKind: inputKind(task),
          ...(task.time ? {startedAt: task.time} : {}),
          ...(isFinished(task.status) && task.time ? {finishedAt: task.time} : {}),
          ...(task.taskTitle ? {taskTitle: task.taskTitle} : {}),
          ...(task.stopReason ? {stopReason: task.stopReason} : {}),
          ...(task.parentActivityId ? {parentActivityId: task.parentActivityId} : {}), ...(task.batchId ? {batchId: task.batchId} : {}),
          ...(task.recovery ? {recovery: task.recovery} : {}),
          ...(task.resumeTaskId ? {resumeTaskId: task.resumeTaskId} : {}),
          ...(task.rootActivityId ? {rootActivityId: task.rootActivityId} : {}),
          ...(task.actorDispatch ? {actorDispatch: task.actorDispatch} : {}),
          ...(task.planNode ? {planNode: task.planNode} : {})});
        if (task.source !== EXTERNAL_REPLY || inputKind(task) !== 'collaboration') store.message(session, task.ownerId, 'user', task.prompt, {activityId: task.activityId, source: task.source,
          inputKind: inputKind(task), attachments: task.attachments, time: task.time});
        continue;
      }
      const entry = item.entry;
      if (entry.role === 'context') {
        // Restore the same compact memory and board receipts as live (`kernel/request.ts:contextAppender`).
        const held = entry.message?.role === 'context' ? entry.message : undefined, recalled = held ? recallNotice(held) : undefined;
        const recalledActivity = typeof held?.data?.activityId === 'string' ? held.data.activityId : entry.activityId;
        if (recalled) store.message(session, entry.ownerId, 'user', recalled.text, {...(recalledActivity ? {activityId: recalledActivity} : {}), source: 'system',
          inputKind: 'collaboration', notice: recalled.notice, time: entry.time ?? 0});
        continue;
      }
      const origin = {...(entry.activityId ? {activityId: entry.activityId} : {}), ...(entry.source ? {source: entry.source} : {}),
        inputKind: inputKind(entry), attachments: entry.attachments, ...(entry.notice ? {notice: entry.notice} : {}), time: entry.time ?? 0};
      const activityId = entry.activityId;
      if (activityId && !store.activities.get(session, activityId)) {
        const recorded = savedRounds.get(activityId), checkpoint = checkpointById.get(activityId);
        const round = checkpoint && isFinished(checkpoint.status) && checkpoint.status !== recorded?.status ? undefined : recorded;
        const savedModel = savedModelById.get(activityId);
        const status = round?.status ?? checkpoint?.status ?? 'completed';
        const bounds = activityBounds.get(activityId);
        const startedAt = bounds?.first ?? (checkpoint?.time || undefined);
        const finishedAt = isFinished(status) ? (bounds?.last ?? (checkpoint?.time || undefined)) : undefined;
        store.activities.create({sessionId: session, activityId, ownerId: entry.ownerId, kind: isDirector(entry.ownerId) ? 'director' : 'actor',
          title: checkpoint?.taskTitle ?? (entry.text.slice(0, 80) || entry.ownerId), status,
          stage: round ? ({completed: 'Completed', failed: 'Failed', cancelled: 'Interrupted'}[round.status] ?? 'Completed')
            : checkpoint ? checkpoint.status === 'completed' ? 'Completed' : checkpoint.status === 'failed' ? 'Failed' : 'Interrupted' : 'History',
          // A summary is handoff material, not the reason a model request failed.
          detail: checkpoint?.error ? 'Failure reason: ' + checkpoint.error
            : status === 'completed' ? round?.summary.report ?? '' : '',
          inputKind: inputKind(checkpoint ?? entry),
          ...(startedAt ? {startedAt} : {}),
          ...(finishedAt ? {finishedAt} : {}),
          ...(checkpoint?.taskTitle ? {taskTitle: checkpoint.taskTitle} : {}),
          ...(round ? {summary: round.summary} : {}),
          ...(checkpoint?.stopReason ? {stopReason: checkpoint.stopReason} : {}),
          ...(checkpoint?.rootActivityId ? {rootActivityId: checkpoint.rootActivityId} : {}),
          ...(checkpoint?.actorDispatch ? {actorDispatch: checkpoint.actorDispatch} : {}),
          ...(checkpoint?.planNode ? {planNode: checkpoint.planNode} : {}),
          ...(checkpoint?.parentActivityId ? {parentActivityId: checkpoint.parentActivityId} : {}),
          ...(checkpoint?.batchId ? {batchId: checkpoint.batchId} : {}),
          ...(checkpoint?.after?.length ? {after: checkpoint.after} : {}),
          ...(checkpoint?.resumeTaskId ? {resumeTaskId: checkpoint.resumeTaskId} : {}),
          ...(checkpoint?.recovery ? {recovery: checkpoint.recovery} : {}),
          ...(savedModel ? {taskModel: {initial: savedModel.initial, actual: savedModel.actual, inherited: savedModel.inherited,
            switched: savedModel.switched, phase: savedModel.phase}} : {})});
      }
      if (entry.message?.role === 'assistant' && entry.message.memoryOnly) {
        // A closing follow-up is never shown, except the synopsis it brought, which folds under the answer as it did live.
        const {synopsis} = parseSynopsis(entry.message.text);
        if (synopsis) store.message(session, entry.ownerId, 'assistant', synopsisBlock(synopsis), origin);
        continue;
      }
      const thought = entry.message?.role === 'assistant' && entry.message.reasoningSource ? {reasoningSource: entry.message.reasoningSource} : {};
      if (entry.message?.role === 'assistant' && entry.message.textToolCall) {
        if (entry.message.reasoning) store.message(session, entry.ownerId, 'assistant', entry.message.reasoning, {...origin, ...thought, kind: 'thinking'});
        continue;
      }
      // Nothing runs after a restart: a step the ledger left open is closed here, whatever tool it belonged to. A tool record that
      // carries its result finished the way the result says; one without a result was interrupted.
      const step = entry.step ? settleStep(entry.step, entry.message?.role === 'tool' ? entry.message.isError ? 'failed' : 'completed' : 'cancelled', entry.step.runningSince ?? 0) : undefined;
      const attemptId = entry.message?.role === 'assistant' && (entry.message.reasoning || step)
        ? store.message(session, entry.ownerId, 'assistant', entry.message.reasoning ?? '', {...origin, ...thought, kind: 'thinking', ...(step ? {step} : {})})
        : undefined;
      if (entry.text && !(entry.role === 'user' && entry.source === EXTERNAL_REPLY && origin.inputKind === 'collaboration')) {
        const text = entry.message?.role === 'tool' ? entry.message.name + '\n' + entry.text :
          entry.source === 'steered' && entry.role === 'user' ? steeredText(entry.text) : repairedAnswers.get(entry) ?? entry.text;
        if (origin.inputKind === 'human' && entry.message?.role === 'user') {
          origin.attachments ??= replayImageLinks(text, entry.message.images, ensemble.deliveries.pastedImages);
        }
        store.message(session, entry.ownerId, entry.role === 'tool' ? 'notice' : entry.role, text,
          {...origin, ...(attemptId && step?.interrupted ? {droppedByAttempt: attemptId} : {}), ...(entry.role === 'tool' ? {kind: 'tool' as const, ...(step ? {step} : {})} : {})});
      }
      // The reports this entry delivered come back as the same foldable blocks the live drain drew (`ensemble.ts`).
      if (entry.role === 'user' && isDirector(entry.ownerId) && entry.deliveryIds?.length) {
        const group = deliveries.filter(item => item.kind === 'report' && entry.deliveryIds!.includes(item.id));
        if (group.length) for (const block of reportBlocks(group)) store.message(session, entry.ownerId, 'user', formatReportEnvelope(block), {...origin, source: block.from, inputKind: 'collaboration', ...(block.activityId ? {reportOf: block.activityId} : {})});
      }
    }
  });
  // A resumed session starts from folded ledgers: every owner gets one ensemble record with its next request if work is still open for it.
  for (const owner of owners) actorServices.recordDueFor(owner);
  const dependencies = restartDependencies(plan.restore, checkpoints);
  ensemble.restoreQueued(plan.restore, dependencies);
  actorServices.restoreRestart(plan.restore, dependencies.interrupted, checkpoints.filter(task => restartStopped(task) && !isDirector(task.ownerId) && inputKind(task) === 'director').map(task => task.activityId));
  // Held human messages are saved whenever the list changes (one write at a time) and come back marked restored, so they never auto-send.
  let heldTail: Promise<void> = Promise.resolve();
  const stopHeld = store.subscribeTo(['pending'], ({pending: next}) => {
    const items = next.filter(item => item.sessionId === session).map(({restored: _restored, ...item}) => item);
    heldTail = heldTail.then(() => journal.saveHeld(session, items)).catch(() => {notice('Held messages could not be saved.', 'command_error');});
  });
  const heldBefore = await journal.loadHeld(session).catch(() => {notice('Held messages could not be restored.', 'command_error'); return [];});
  for (const task of plan.held) store.addPending({sessionId: session, ownerId: task.ownerId, windowId: task.source === 'direct' ? DIRECTOR_ID : task.source, text: task.prompt, attachments: task.attachments, commandKey: task.commandKey, time: task.time, restored: true});
  // The replayed activities now say which roots still have open work: release the held reports of the others (the restart wakes nobody).
  await actorServices.settleHeldAfterRestore();
  for (const item of heldBefore) store.addPending({...item, restored: true});
  const heldIds = new Set(plan.held.map(task => task.activityId));
  const interruptedIds = new Set([
    ...plan.cancel.filter(task => !heldIds.has(task.activityId)).map(task => task.activityId),
    ...checkpoints.filter(task => restartStopped(task)).map(task => task.activityId),
  ]);
  const hasHistory = restored.length > 0 || checkpoints.length > 0 || heldBefore.length > 0;
  return {
    /** Stops saving the held list. */
    stopHeld,
    /** The latest queued save of the held list, awaited on close. */
    heldTail: () => heldTail,
    /** True when the session carried persisted messages, checkpoints or held messages. */
    hasHistory,
    /** Grounded unfinished/waiting counts for the non-persisted resume landing note. */
    summary: {
      interruptedTasks: interruptedIds.size,
      pausedTasks: plan.restore.length,
      heldMessages: plan.held.length + heldBefore.length,
    },
  };
}
