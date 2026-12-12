/**
 * The task graph of one `Actor` call. Every task is its own activity (one actor may have several tasks in a call, in waves), and `after`
 * names tasks, never actors: a task `id` in this or an earlier call, `#n` in this call or an activity id from an earlier receipt. Everything
 * is checked here, before anything is enqueued, so a refused call starts nothing.
 */

import type {Activity} from '../runtime/contracts.js';
import {isUnfinished} from '../runtime/activity-status.js';

export interface GraphTask {
  readonly id?: string | undefined;
  readonly ownerId: string;
  readonly after?: readonly string[] | undefined;
}

/** What an `after` reference outside the call resolves to. */
type ExternalRef = {activityId: string; status: Activity['status']} | undefined;

/** Session-local activity ids are exact. Short names follow the dispatcher's latest binding and the latest attempt of that work. */
export function earlierTasks(activities: readonly Activity[], who: {sessionId: string; ownerId: string}): (ref: string) => ExternalRef {
  const known = activities.filter(activity => activity.sessionId === who.sessionId);
  const exact = new Map(known.map(activity => [activity.activityId, activity]));
  const named = new Map<string, string>(), chains = new Map<string, string>(), latest = new Map<string, Activity>();
  const prior = known.filter(activity => activity.actorDispatch?.dispatcher === who.ownerId)
    .sort((a, b) => a.actorDispatch!.order - b.actorDispatch!.order);
  for (const activity of prior) {
    const {activityId, ownerId, rootActivityId, planNode, resumeTaskId} = activity;
    // Rework shares a plan node, root and owner. Resuming a task without a plan still continues the same chain.
    const chain = (resumeTaskId ? chains.get(resumeTaskId) : undefined) ??
      (rootActivityId && planNode ? JSON.stringify([rootActivityId, planNode, ownerId]) : activityId);
    chains.set(activityId, chain);
    latest.set(chain, activity);
    if (activity.actorDispatch?.taskId) named.set(activity.actorDispatch.taskId, chain);
  }
  return ref => {
    const chain = named.get(ref);
    return exact.get(ref) ?? (chain ? latest.get(chain) : undefined);
  };
}

export interface DispatchGraph<T extends GraphTask> {
  /** Tasks in an order where every task comes after the tasks of the call it waits for (otherwise as listed). */
  readonly ordered: readonly {readonly key: string; readonly task: T; readonly inCall: readonly string[]; readonly external: readonly string[]}[];
  /** The keys of every task of the call `key` waits for, directly or through other tasks. */
  ancestors(key: string): ReadonlySet<string>;
  /** Whether two tasks of the call are ordered (one waits for the other, directly or not). */
  related(a: string, b: string): boolean;
}

/** A task's key in its call: its `id`, else `#<position>`. */
export const taskKey = (task: GraphTask, index: number): string => task.id ?? '#' + (index + 1);

/**
 * Builds and checks the graph. `external` resolves prior tasks to activities (ended tasks are already satisfied);
 * `isActor` recognises actor ids, which `after` no longer accepts.
 */
export function dispatchGraph<T extends GraphTask>(tasks: readonly T[], external: (ref: string) => ExternalRef, isActor: (ref: string) => boolean): DispatchGraph<T> {
  const keys = tasks.map(taskKey);
  const byKey = new Map<string, number>();
  for (const [index, task] of tasks.entries()) {
    const key = keys[index]!;
    if (task.id !== undefined && isActor(task.id)) throw new Error(`Task id "${task.id}" is an actor id; choose another id.`);
    if (byKey.has(key)) throw new Error(`Two tasks use the id "${key}"; give each task its own id.`);
    byKey.set(key, index);
    // `#n` always names the n-th task, also when that task has its own id.
    if (task.id !== undefined) byKey.set('#' + (index + 1), index);
  }
  const edges = tasks.map((task, index) => {
    const inCall: string[] = [], outside: string[] = [];
    for (const ref of task.after ?? []) {
      const target = byKey.get(ref);
      if (target === index) throw new Error(`A task cannot run after itself: ${ref}. Remove that value from its after list.`);
      if (target !== undefined) {if (!inCall.includes(keys[target]!)) inCall.push(keys[target]!); continue;}
      const previous = external(ref);
      if (previous) {
        if (isUnfinished(previous.status) && !outside.includes(previous.activityId)) outside.push(previous.activityId);
        continue;
      }
      if (isActor(ref)) throw new Error(`\`after\` takes task ids, not actor names: "${ref}". Give the task to wait for an \`id\` and name that id, or use the activity id from an earlier receipt.`);
      throw new Error(`Unknown \`after\` reference ${JSON.stringify(ref)}. Use a task id from this call or your earlier calls in this session, #position in this call, or an activity ID from an Actor receipt.`);
    }
    return {inCall, outside};
  });
  const ordered: {key: string; task: T; inCall: string[]; external: string[]}[] = [];
  const visiting = new Set<number>(), done = new Set<number>();
  const visit = (index: number) => {
    if (done.has(index)) return;
    if (visiting.has(index)) throw new Error(`Circular \`after\` dependency involving ${keys[index]}. Remove an after link in the cycle so the first task can start.`);
    visiting.add(index);
    for (const key of edges[index]!.inCall) visit(byKey.get(key)!);
    visiting.delete(index); done.add(index);
    ordered.push({key: keys[index]!, task: tasks[index]!, inCall: edges[index]!.inCall, external: edges[index]!.outside});
  };
  for (const index of tasks.keys()) visit(index);
  const memo = new Map<string, Set<string>>();
  const ancestors = (key: string): Set<string> => {
    const known = memo.get(key);
    if (known) return known;
    const found = new Set<string>();
    for (const parent of edges[byKey.get(key)!]!.inCall) {found.add(parent); for (const above of ancestors(parent)) found.add(above);}
    memo.set(key, found);
    return found;
  };
  return {ordered, ancestors, related: (a, b) => ancestors(a).has(b) || ancestors(b).has(a)};
}
