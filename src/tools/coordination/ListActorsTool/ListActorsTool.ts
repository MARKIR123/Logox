import {defineTool} from '../../metadata.js';
import {LIST_ACTORS_DESCRIPTION} from './prompt.js';
import {isQueuedOrPaused, isWorking} from '../../../runtime/activity-status.js';
import {DIRECTOR_ID} from '../../../runtime/director-id.js';
import {z} from 'zod';
import type {ToolResult} from '../../types.js';
import {type ActivityStatus, type RuntimeSnapshot} from '../../../runtime/contracts.js';
import {heldProgress, toolFacts} from '../../../actors/facts.js';
import type {Delivery} from '../../../runtime/delivery.js';

export const listActorsSchema = z.strictObject({});
export type ListActorsArgs = z.infer<typeof listActorsSchema>;
export interface ActorStatusReport {
  id: string; name: string; status: 'busy' | 'idle'; activityStatus?: ActivityStatus;
  stage?: string; activityId?: string; taskTitle?: string; currentTool?: string; tool_id?: string; toolElapsed?: string;
  queuedCount?: number; ownedFiles?: string[]; batchId?: string; recentFiles?: string[];
  taskModel?: string; switchedFrom?: string; nextModel?: string;
  recentTools?: ReturnType<typeof toolFacts>['recentTools'];
}
const DEFAULT_NAMES: Record<string, string> = {logox: 'Logox', techne: 'Techne', aletheia: 'Aletheia', kalon: 'Kalon'};

export interface ListActorsMemo {fingerprints: Map<string, {fingerprint: string; at: number}>}
// Per-ensemble memory keyed by the snapshot reader, which lives as long as the session's services.
const memos = new WeakMap<object, ListActorsMemo>();
// Volatile counters change on every call and are not a roster change.
const VOLATILE_KEYS = new Set(['toolElapsed', 'elapsedMs']);
export function rosterFingerprint(actors: readonly ActorStatusReport[]): string {
  return JSON.stringify(actors, (key, value) => VOLATILE_KEYS.has(key) ? undefined : value);
}

export function executeListActors(_args: ListActorsArgs, context: {
  caller: string; getSnapshot: () => RuntimeSnapshot; roles?: Record<string, {name: string; title?: string}>;
  idleModel?: ((actorId: string) => {provider: string; model: string} | undefined) | undefined;
  memo?: ListActorsMemo; now?: () => number;
  /** Reads the Director's deliveries so held-report progress ("Reported 1/3; still running: ...") can be shown. */
  deliveries?: () => readonly Delivery[];
}): ToolResult {
  const isDirector = context.caller === DIRECTOR_ID || context.caller === 'director';
  const snapshot = context.getSnapshot();
  const ids = [...new Set([...Object.keys(context.roles ?? DEFAULT_NAMES), ...snapshot.activities.map(activity => activity.ownerId)])]
    .filter(id => id !== context.caller && !(isDirector && id === DIRECTOR_ID));
  const actors: ActorStatusReport[] = ids.map(id => {
    const activities = snapshot.activities.filter(activity => activity.ownerId === id);
    const active = activities.findLast(activity => isWorking(activity.status)) ??
      activities.find(activity => isQueuedOrPaused(activity.status));
    const latest = active ?? activities.at(-1);
    const model = latest?.taskModel;
    const base = {id, name: context.roles?.[id]?.name ?? DEFAULT_NAMES[id] ?? id,
      ...(model ? {taskModel: model.actual.provider + '/' + model.actual.model} : {}),
      ...(model?.switched ? {switchedFrom: model.initial.provider + '/' + model.initial.model} : {})};
    if (!active) {
      const next = context.idleModel?.(id);
      return {...base, status: 'idle', stage: 'idle', ...(next ? {nextModel: next.provider + '/' + next.model} : {}), ...(latest ? {
        activityStatus: latest.status, activityId: latest.activityId, recentTools: toolFacts(snapshot, latest.activityId).recentTools,
      } : {})};
    }
    const state = {...base, status: 'busy' as const, activityStatus: active.status, stage: active.stage || active.status};
    return {...state, activityId: active.activityId, ...(active.taskTitle ? {taskTitle: active.taskTitle} : {}),
      queuedCount: activities.filter(activity => activity.status === 'queued').length,
      ...(active.ownedFiles?.length ? {ownedFiles: active.ownedFiles} : {}), ...(active.status === 'paused' && active.batchId ? {batchId: active.batchId} : {}),
      ...toolFacts(snapshot, active.activityId)};
  });
  const progress = context.deliveries ? heldProgress(snapshot, context.deliveries()) : undefined;
  const memo = context.memo ?? (memos.get(context.getSnapshot) ?? memos.set(context.getSnapshot, {fingerprints: new Map()}).get(context.getSnapshot)!);
  const now = (context.now ?? Date.now)();
  const fingerprint = rosterFingerprint(actors) + (progress ?? '');
  const previous = memo.fingerprints.get(context.caller);
  memo.fingerprints.set(context.caller, {fingerprint, at: now});
  if (previous?.fingerprint === fingerprint) {
    const seconds = Math.max(0, Math.round((now - previous.at) / 1000));
    return {text: `No change since your last check (${seconds}s ago). Peer messages arrive automatically; you do not need to poll.`, isError: false};
  }
  return {text: JSON.stringify({actors, ...(progress ? {heldReports: progress} : {})}, null, 2), isError: false};
}

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'ListActors', category: 'coordination', loading: 'eager', roles: 'all', terminalVisibility: 'card', description: 'List available actors in the active ensemble'};
export const tool = defineTool({metadata, schema: listActorsSchema, description: LIST_ACTORS_DESCRIPTION});
