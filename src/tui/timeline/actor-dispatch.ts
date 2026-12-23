import {isFinished} from '../../runtime/activity-status.js';
import type {Activity} from '../../runtime/contracts.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import type {PeerBlock} from './peer-message.js';

/** Lead glyph of the assignment row: a hand-over, neither a tool card (`▮`) nor a speaker. One cell in Cascadia Mono and Consolas. */
export const ASSIGNMENT_GLYPH = '»';
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max - 1) + '…' : text;
/** A file shows by its name; a pattern (`js/**`, `src/*.ts`) shows whole, since its last part alone says nothing. */
const ownedLabel = (path: string): string => /[*?[{]/.test(path) ? clip(path.replace(/\\/g, '/'), 32) : path.split(/[\\/]/).pop() || path;

/**
 * What an assignment carries besides its title (the card's own title): who sent it, how many acceptance checks, the files it owns and the tasks it waits for.
 * Records without those fields give the sender alone.
 */
export function assignmentMeta(activity: Activity, from: string, activities: ReadonlyMap<string, Activity>, roles: ActorStyles): string[] {
  const files = activity.ownedFiles ?? [];
  const waits = (activity.after ?? []).map(id => activities.get(id)).flatMap(item => item ? [clip(item.taskTitle ?? item.title, 24)] : []);
  return [`from ${ownerStyle(from, roles)?.name ?? from}`,
    ...(activity.acceptance?.length ? [activity.acceptance.length === 1 ? '1 check' : `${activity.acceptance.length} checks`] : []),
    ...(files.length ? [`owns ${ownedLabel(files[0]!)}${files.length > 1 ? ` +${files.length - 1}` : ''}`] : []),
    ...(waits.length ? [`after ${waits.join(', ')}`] : [])];
}

/** The facts row of an open dispatch block: what still blocks it comes first. */
export function dispatchFacts(activity: Activity, activities: ReadonlyMap<string, Activity>): string[] {
  const files = activity.ownedFiles ?? [], checks = activity.acceptance?.length ?? 0;
  const waits = (activity.after ?? []).flatMap(id => {const item = activities.get(id); return item && !isFinished(item.status) ? [item.taskTitle ?? item.title] : [];});
  return [...(waits.length ? [`Waits for ${waits.join(', ')}`] : []), ...(checks ? [checks === 1 ? '1 check' : `${checks} checks`] : []),
    ...(files.length ? [`owns ${ownedLabel(files[0]!)}${files.length > 1 ? ` +${files.length - 1}` : ''}`] : [])];
}

/**
 * The assignment inside an actor's card in the Director's timeline: one `» Assignment · from Logox · 4 checks · owns x ▸` row in the sender's colour that opens
 * to the brief, drawn by `peer-message.ts:pushPeerMessage`. It is the card's origin, not a speaker turn, so the work after it needs no name. The actor's own
 * window shows the same brief as a chat message instead (`stage.ts:buildStageRows`): there it is a message to the reader.
 */
export function assignmentBlock(brief: PeerBlock, meta: readonly string[], roles: ActorStyles): PeerBlock {
  return {...brief, tags: [], summary: meta.join(' · '), fold: true, speaker: {name: 'Assignment', glyph: ASSIGNMENT_GLYPH, color: ownerColor(brief.from, roles)}};
}

/** Only a fresh dispatch to an existing plan node advances its rework number. */
export function dispatchTags(activities: ReadonlyMap<string, Activity>): Map<string, string> {
  const tags = new Map<string, string>();
  const reworks = new Map<string, number>();
  const ordered = [...activities.values()].filter(a => a.kind === 'actor' && (a.planNode || a.resumeTaskId))
    .sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
  for (const activity of ordered) {
    const {activityId, ownerId, rootActivityId, planNode, resumeTaskId} = activity;
    if (resumeTaskId) {
      const source = activities.get(resumeTaskId);
      tags.set(activityId, source?.ownerId === ownerId && source.status === 'failed' ? 'resumed after error' : 'resumed');
    }
    if (!rootActivityId || !planNode) continue;
    const key = JSON.stringify([rootActivityId, planNode, ownerId]);
    const count = reworks.get(key);
    if (count === undefined) reworks.set(key, 0);
    else if (!resumeTaskId) {
      reworks.set(key, count + 1);
      tags.set(activityId, count ? 'rework ' + (count + 1) : 'rework');
    }
  }
  return tags;
}

export function dispatchTitle(activity: Activity, instruction: string | undefined, roles: ActorStyles): string {
  const role = roles[activity.ownerId];
  const name = role?.name ?? activity.ownerId;
  const usable = (text?: string) => {
    const line = text?.trim().split('\n', 1)[0]?.trim();
    return line && line !== name && !line.startsWith(name + ' · ') && line !== role?.title ? line : undefined;
  };
  return usable(activity.taskTitle) ?? usable(activity.summary?.title) ?? usable(activity.title) ?? usable(instruction) ?? 'Task';
}
