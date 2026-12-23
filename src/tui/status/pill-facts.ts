import {isWorking} from '../../runtime/activity-status.js';
import {isDirector} from '../../runtime/director-id.js';
import type {Activity} from '../../runtime/contracts.js';

export type PillState = 'question' | 'approval' | 'failed' | 'jobs';
/** The owner id of the pill that stands for the session's running background Shell jobs; no actor id can look like it. */
export const JOBS_PILL_ID = '⧗jobs';
/** How long a failed actor keeps its pill after it was first seen failing. */
export const FAILED_PILL_MS = 8000;

export interface PillOptions {
  /** Owners with a pending interaction: a waiting actor shows `?` (question) or `!` (approval). */
  readonly asking?: ReadonlyMap<string, 'question' | 'permission'>;
  /** Number of pending approvals per owner, shown when an owner has several waiting. */
  readonly askingCount?: ReadonlyMap<string, number>;
  /** Activity id -> time it was first seen failed; failed pills disappear `FAILED_PILL_MS` later. */
  readonly failedSince?: ReadonlyMap<string, number>;
}
export interface PillFact {readonly id: string; readonly ownerId: string; readonly state: Exclude<PillState, 'jobs'>; readonly count?: number}
export interface RunningJobs {readonly count: number; readonly oldestMs: number}
type Candidate = Pick<Activity, 'ownerId' | 'sessionId' | 'activityId' | 'status'> & {kind?: string};
const rank: Readonly<Record<PillState, number>> = {question: 0, approval: 0, failed: 1, jobs: 2};

function pillState(activity: Candidate, options: PillOptions, now: number): PillFact['state'] | undefined {
  if (isWorking(activity.status) && options.asking?.get(activity.ownerId) === 'permission') return 'approval';
  if (activity.status === 'waiting_input') return 'question';
  if (activity.status === 'failed') {
    const seen = options.failedSince?.get(activity.activityId);
    return seen !== undefined && now - seen < FAILED_PILL_MS ? 'failed' : undefined;
  }
}


export function attentionFacts(activities: readonly Candidate[], sessionId: string, activationOrder: readonly string[], options: PillOptions, clock: number): PillFact[] {
  // One mark per actor: its most urgent state wins (asking, then recently failed).
  const owners = new Map<string, {activity: Candidate; state: PillFact['state']}>();
  for (const activity of activities) {
    if (activity.sessionId !== sessionId || !activity.ownerId || isDirector(activity.ownerId) || activity.kind === 'anamnesis') continue;
    const state = pillState(activity, options, clock);
    if (!state) continue;
    const known = owners.get(activity.ownerId);
    if (!known || rank[state] < rank[known.state]) owners.set(activity.ownerId, {activity, state});
  }
  if (owners.size === 0) return [];

  // Activation order: earlier actors first, newer actors docked to the right.
  const sorted = [...owners.entries()].sort(([ownerA], [ownerB]) => {
    const idxA = activationOrder.indexOf(ownerA);
    const idxB = activationOrder.indexOf(ownerB);
    if (idxA >= 0 && idxB >= 0) return idxA - idxB;
    if (idxA >= 0) return -1;
    if (idxB >= 0) return 1;
    return 0;
  });

  return sorted.map(([ownerId, {activity, state}]) => {
    const count = state === 'approval' ? options.askingCount?.get(ownerId) : undefined;
    return {ownerId, id: activity.activityId, state, ...(count ? {count} : {})};
  });
}
