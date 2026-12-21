// The recovery menu of a Director notice: which verbs are valid for a failed or suspect activity right now, each with its exact arguments.
// Pure: callers decide the facts (`resumeVerdict()` shares the checks the `Actor` tool applies to `resumeTask`), the template lives in `prompts/runtime/director.ts`.
import {isUnfinished, isUnsuccessful} from '../runtime/activity-status.js';
import type {TaskCheckpoint} from '../store/journal.js';
import {recoveryOptionsBlock, type RecoveryOption} from '../prompts/runtime/director.js';

/** A failed or cancelled task the human or Director stopped on purpose: later human input allows proposing a resume, not granting it. */
export const deliberateResume = (task: Pick<TaskCheckpoint, 'status' | 'stopReason'>): boolean => isUnsuccessful(task.status) &&
  (task.stopReason === 'cancelled_by_user' || task.stopReason === 'cancelled_by_director');

/** The first activity of the continuation chain `id` belongs to. */
export function resumeSource(saved: ReadonlyMap<string, Pick<TaskCheckpoint, 'resumeTaskId'>>, id: string): string {
  const seen = new Set<string>();
  for (let parent = saved.get(id)?.resumeTaskId; parent && !seen.has(parent); parent = saved.get(id)?.resumeTaskId) {
    seen.add(id);
    id = parent;
  }
  return id;
}

/** The activity that already continues `previous` (completed, unfinished, or queued but not yet saved), if any: a second resume would duplicate it. */
export function findContinuation(saved: ReadonlyMap<string, TaskCheckpoint>, previous: TaskCheckpoint, ended: ReadonlySet<string>,
  origins: ReadonlyMap<string, {resumeTaskId?: string | undefined}>): {activityId: string; ownerId: string; status: string} | undefined {
  const source = resumeSource(saved, previous.activityId);
  const existing = [...saved.values()].filter(candidate => candidate.activityId !== source && resumeSource(saved, candidate.activityId) === source)
    .findLast(candidate => candidate.status === 'completed' || isUnfinished(candidate.status) && !ended.has(candidate.activityId));
  if (existing) return {activityId: existing.activityId, ownerId: existing.ownerId, status: existing.status};
  const pending = [...origins].find(([id, origin]) => !saved.has(id) && !ended.has(id) && origin.resumeTaskId && resumeSource(saved, origin.resumeTaskId) === source);
  return pending ? {activityId: pending[0], ownerId: previous.ownerId, status: 'queued'} : undefined;
}

/**
 * Whether a resume of the ended activity would be accepted: it failed, no continuation exists, and no deliberate stop (`userStopped` or its stop reason) is in the way.
 * `undefined` when the checkpoint is not saved yet, so the answer is unknown and no resume is offered.
 */
export function resumeVerdict(previous: TaskCheckpoint | undefined, ctx: {saved: ReadonlyMap<string, TaskCheckpoint>; ended: ReadonlySet<string>;
  origins: ReadonlyMap<string, {resumeTaskId?: string | undefined}>; userStopped: boolean}): boolean | undefined {
  if (!previous) return undefined;
  if (ctx.userStopped || deliberateResume(previous)) return false;
  if (previous.status !== 'failed') return false;
  return !findContinuation(ctx.saved, previous, ctx.ended, ctx.origins);
}

export interface RecoveryOptionsInput {
  /** The activity the notice is about. */
  target: {ownerId: string; activityId: string; title: string};
  /** The activity is still running (a suspect notice), so it can be steered or stopped. */
  live: boolean;
  /** `resumeVerdict()` result; anything but true means no resume line. */
  resume: boolean | undefined;
  /** Idle companions other than the owner (ids). */
  idle: readonly string[];
  /** Nothing may be dispatched or resumed until the human writes (user stop, exhausted recovery). */
  blocked?: 'user_stop' | 'exhausted';
  /** The Director may do the work itself (false for a Director-owned failure). */
  takeOver?: boolean;
}

/** A single call preserves the original dispatch even when several members were interrupted together. */
export function resumeOption(targets: readonly {ownerId: string; activityId: string}[]): RecoveryOption {
  const tasks = targets.map(target => ({ownerId: target.ownerId, resumeTask: target.activityId, prompt: '<what remains>'}));
  return {verb: 'resume', call: 'Actor(' + JSON.stringify({tasks}) + ')'};
}

/** The options valid right now, in menu order. */
export function recoveryOptions(input: RecoveryOptionsInput): RecoveryOption[] {
  const {target} = input, options: RecoveryOption[] = [];
  // The notice itself says the human decides; a menu line would go stale once the human writes (`services.ts:liftExhaustion`).
  if (input.blocked) return [];
  if (input.live) {
    options.push({verb: 'steer', call: 'SendMessage(' + JSON.stringify({to: target.ownerId, message: '<guidance>', mode: 'interrupt'}) + ')'});
    options.push({verb: 'stop', call: 'CancelActor(' + JSON.stringify({actor: target.ownerId, scope: 'activity', activity_id: target.activityId, reason: '<why>'}) + ')'});
  } else {
    if (input.resume === true) {
      options.push(resumeOption([target]));
    }
    if (input.idle.length) {
      options.push({verb: 'reassign', call: 'Actor(' + JSON.stringify({tasks: [{ownerId: input.idle.join('|'), title: target.title, prompt: '<self-contained brief>'}]}) + ')'});
    }
  }
  if (input.takeOver !== false) options.push({verb: 'take over', call: 'do it yourself'});
  return options;
}

/** The finished block for a notice. */
export function recoveryOptionsText(input: RecoveryOptionsInput): string {return recoveryOptionsBlock(recoveryOptions(input));}
