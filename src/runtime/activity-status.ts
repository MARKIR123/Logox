import type {Activity} from './contracts.js';

export const finishedActivityStatuses = Object.freeze(['completed', 'failed', 'cancelled'] as const);

/** Use for activities that reached a final outcome. */
export function isFinished(status: Activity['status']): status is typeof finishedActivityStatuses[number] {
  return finishedActivityStatuses.some(finished => finished === status);
}

/** Use when a final outcome other than successful completion matters. */
export function isUnsuccessful(status: Activity['status']): status is 'failed' | 'cancelled' {
  return isFinished(status) && status !== 'completed';
}

const chains = new WeakMap<readonly Activity[], ReadonlyMap<string, readonly Activity[]>>();

/** Each explicit resume of an unsuccessful task shares one ordered list with the original dispatch. Fresh rework stays separate. */
export function actorAttempts(activities: readonly Activity[]): ReadonlyMap<string, readonly Activity[]> {
  const cached = chains.get(activities);
  if (cached) return cached;
  const attempts = new Map<string, Activity[]>();
  let byId: Map<string, Activity> | undefined;
  for (const item of activities) {
    if (!item.resumeTaskId || attempts.has(item.activityId)) continue;
    byId ??= new Map(activities.map(a => [a.activityId, a]));
    const path: Activity[] = [];
    const seen = new Set<string>();
    let at = item;
    while (at.kind === 'actor' && at.resumeTaskId && !attempts.has(at.activityId)) {
      const prior = byId.get(at.resumeTaskId);
      if (!prior || prior.kind !== 'actor' || prior.ownerId !== at.ownerId || prior.sessionId !== at.sessionId ||
          !isUnsuccessful(prior.status) || prior === at || seen.has(prior.activityId)) break;
      seen.add(at.activityId);
      path.push(at);
      at = prior;
    }
    if (!path.length) continue;
    const chain = attempts.get(at.activityId) ?? [at];
    attempts.set(at.activityId, chain);
    for (const next of path.reverse()) {
      chain.push(next);
      attempts.set(next.activityId, chain);
    }
  }
  chains.set(activities, attempts);
  return attempts;
}

export function workingTime(attempts: readonly Activity[]): number {
  return attempts.reduce((total, item) => total + (item.startedAt !== undefined && item.finishedAt !== undefined
    ? Math.max(0, item.finishedAt - item.startedAt) : 0), 0);
}

/** Use for started work that is running or waiting for input. */
export function isWorking(status: Activity['status']): boolean {
  return status === 'running' || status === 'waiting_input';
}

/** Use for work that can proceed without a separate resume action: waits, settling and delivery holds ask this. Paused work is unfinished but not open. */
export function isOpen(status: Activity['status']): boolean {
  return status === 'queued' || isWorking(status);
}

/** Use for work that is not done: open work and paused work that may still resume. Cancelling, restarting and abandoning ask this. */
export function isUnfinished(status: Activity['status']): boolean {
  return isOpen(status) || status === 'paused';
}

/** Use when only work that is scheduled to run or already running counts. */
export function isRunnable(status: Activity['status']): status is 'queued' | 'running' {
  return status === 'queued' || status === 'running';
}

/** Use for work held in the queue or paused for later execution. */
export function isQueuedOrPaused(status: Activity['status']): boolean {
  return status === 'queued' || status === 'paused';
}
