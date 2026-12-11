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
