import type {Delivery} from '../runtime/delivery.js';
import type {Activity} from '../runtime/contracts.js';
import type {DerivedPlan} from '../runtime/plan.js';
import type {TaskCheckpoint} from '../store/journal.js';
import {CHECK_PROVIDER_SETUP, directorPausedTasks, historicalFailure, NO_RECOVERY_TARGET, RESUME_ORIGINAL, recoveryOptionsBlock} from '../prompts/runtime/director.js';
import {resumeOption, resumeSource, resumeVerdict} from './recovery-options.js';

interface ReturnState {
  saved: ReadonlyMap<string, TaskCheckpoint>;
  ended: ReadonlySet<string>;
  origins: ReadonlyMap<string, {resumeTaskId?: string | undefined}>;
  actors: ReadonlySet<string>;
  activities: readonly Activity[];
  plan: DerivedPlan | undefined;
  now: number;
}

/** Do not resurrect an earlier attempt after a newer attempt, a change of owner or a settled plan. */
function unfinished(item: Delivery, state: ReturnState): TaskCheckpoint | undefined {
  const task = state.saved.get(item.sourceActivityId ?? '');
  if (!task || task.ownerId !== item.source || !state.actors.has(task.ownerId) ||
    (task.rootActivityId ?? task.activityId) !== item.rootActivityId || !resumeVerdict(task, {...state, userStopped: false})) return;
  const source = resumeSource(state.saved, task.activityId);
  for (const other of state.saved.values()) {
    if (other.time > task.time && other.resumeTaskId && resumeSource(state.saved, other.activityId) === source) return;
  }
  if (task.planNode) {
    const node = state.plan?.nodes.find(node => node.id === task.planNode);
    if (!node || node.owner !== task.ownerId || node.links.at(-1)?.activityId !== task.activityId ||
        node.abandoned || node.accepted || node.status === 'done') return;
  }
  return task;
}

/** One observation per event; one executable suggestion per original dispatch, without starting any work. */
export function projectInterruptions(items: readonly Delivery[], state: ReturnState, reminder = false): ReadonlyMap<string, string> {
  const advice = new Map<string, string>();
  const groups = new Map<string, {first: string; tasks: TaskCheckpoint[]; paused: Set<string>}>();
  for (const item of items) {
    const failure = item.providerInterruption;
    if (!failure) continue;
    const {category, resetAt} = failure;
    const observed = historicalFailure(category, item.time, state.now, resetAt) + '\n';
    if (!reminder) advice.set(item.id, observed);
    if (item.origin?.recovery?.exhausted || (resetAt && resetAt > state.now)) continue;
    if (category === 'authentication' || category === 'model_missing') {
      advice.set(item.id, observed + CHECK_PROVIDER_SETUP + '\n');
      continue;
    }
    const task = unfinished(item, state);
    if (!task || (reminder && !task.planNode)) {
      if (!reminder) advice.set(item.id, observed + NO_RECOVERY_TARGET + '\n');
      continue;
    }
    if (reminder) advice.set(item.id, observed);
    const key = JSON.stringify([item.rootActivityId, task.batchId ?? task.activityId]);
    const group = groups.get(key) ?? {first: item.id, tasks: [], paused: new Set<string>()};
    group.tasks.push(task);
    for (const id of failure.paused ?? []) group.paused.add(id);
    groups.set(key, group);
  }
  for (const {first, tasks, paused} of groups.values()) {
    const options = recoveryOptionsBlock([resumeOption(tasks)]);
    const waiting = state.activities.filter(activity => paused.has(activity.activityId) && activity.status === 'paused');
    advice.set(first, advice.get(first) + RESUME_ORIGINAL + '\n' + options + '\n' + (waiting.length ? directorPausedTasks(waiting) + '\n' : ''));
  }
  return advice;
}
