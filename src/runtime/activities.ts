import {finishedActivityStatuses, isFinished} from './activity-status.js';
import {activitySchema, immutable, type Activity, type ActivityStatus} from './contracts.js';

const transitions: Record<ActivityStatus, readonly ActivityStatus[]> = {
  queued: ['running', 'paused', 'cancelled', 'failed'],
  running: ['waiting_input', 'paused', ...finishedActivityStatuses],
  waiting_input: ['running', 'paused', 'failed', 'cancelled'],
  paused: ['queued', 'running', 'cancelled', 'failed'],
  completed: [], failed: [], cancelled: [],
};
export function activityKey(sessionId: string, activityId: string): string {
  return JSON.stringify([sessionId, activityId]);
}
// Within one lineage insertion order is stable and terminal status cannot change.
const lineages = new WeakMap<readonly Activity[], symbol>();
export function activityLineage(list: readonly Activity[]) {return lineages.get(list);}

export class Activities {
  private lineage = Symbol();
  private readonly records = new Map<string, Activity>();
  constructor(private readonly onChange: () => void,
    /** Runs once, before the change is published, when an activity reaches a terminal status. */
    private readonly onFinish: (sessionId: string, activityId: string, status: 'completed' | 'failed' | 'cancelled') => void = () => {}) {}
  list(): readonly Activity[] {
    const list = Object.freeze([...this.records.values()]);
    lineages.set(list, this.lineage);
    return list;
  }
  clearSession(sessionId: string): void {
    const entries = [...this.records].filter(([, activity]) => activity.sessionId === sessionId);
    if (entries.some(([, activity]) => !isFinished(activity.status))) throw new Error('Activities have not finished; the display cannot be cleared');
    this.lineage = Symbol();
    for (const [key] of entries) this.records.delete(key);
    this.onChange();
  }
  get(sessionId: string, activityId: string): Activity | undefined {
    return this.records.get(activityKey(sessionId, activityId));
  }
  create(input: Omit<Activity, 'version'>): Activity {
    const record = immutable(activitySchema.parse({...input, version: 0, ...(input.status === 'running' && input.startedAt === undefined ? {startedAt: Date.now()} : {})}));
    const key = activityKey(record.sessionId, record.activityId);
    if (this.records.has(key)) throw new Error('Activity identity already exists');
    this.records.set(key, record);
    this.onChange();
    return record;
  }
  /** Drops an Anamnesis card (an automatic dream that found nothing leaves none behind). Other activities are history and cannot be removed. */
  remove(sessionId: string, activityId: string): boolean {
    const key = activityKey(sessionId, activityId), current = this.records.get(key);
    if (!current) return false;
    if (current.kind !== 'anamnesis') throw new Error('Only an Anamnesis card can be removed');
    this.lineage = Symbol();
    this.records.delete(key);
    this.onChange();
    return true;
  }
  /** Internal purge for a recalled human input whose activity disappears completely; caller publishes once. */
  purge(sessionId: string, activityId: string): boolean {
    this.lineage = Symbol();
    return this.records.delete(activityKey(sessionId, activityId));
  }
  /** A receipt on a completed recap, without reopening the activity or firing completion again. */
  markTitleApplied(sessionId: string, activityId: string) {
    const key = activityKey(sessionId, activityId), current = this.records.get(key);
    if (current?.kind !== 'anamnesis' || current.status !== 'completed' || !current.suggestedTitle || current.suggestedTitle.applied) return;
    this.records.set(key, immutable({...current, version: current.version + 1, suggestedTitle: {...current.suggestedTitle, applied: true}}));
    this.onChange();
  }
  update(sessionId: string, activityId: string, patch: Partial<Pick<Activity, 'suggestedTitle' | 'status' | 'stage' | 'detail' | 'title' | 'summary' | 'taskModel' | 'stopReason' | 'diagnostic' | 'fingerprint' | 'phase' | 'retrySince' | 'retry' | 'createdAt' | 'startedAt' | 'finishedAt' | 'after'>>): Activity {
    const key = activityKey(sessionId, activityId);
    const current = this.records.get(key);
    if (!current) throw new Error('Activity not found');
    const now = Date.now();
    const parsed = activitySchema.parse({...current, ...patch, version: current.version + 1});
    // The store stamps when the work first ran and when it ended, so durations never depend on message times.
    const next = {...parsed, ...(parsed.status === 'running' && parsed.startedAt === undefined ? {startedAt: now} : {}),
      ...(isFinished(parsed.status) && parsed.finishedAt === undefined ? {finishedAt: now} : {})};
    if (next.status !== current.status && !transitions[current.status].includes(next.status)) {
      throw new Error('Invalid activity status transition: ' + current.status + ' → ' + next.status);
    }
    if (isFinished(current.status)) throw new Error('A finished activity cannot be updated further');
    this.records.set(key, immutable(next));
    if (isFinished(next.status)) this.onFinish(sessionId, activityId, next.status);
    this.onChange();
    return next;
  }
}
