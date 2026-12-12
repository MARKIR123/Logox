import type {Activity, Message} from '../../runtime/contracts.js';
import {parseAssignmentForDisplay} from '../../tools/orchestration/ActorTool/brief.js';
import type {ActorStyles} from '../appearance/actor-style.js';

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

export function dispatchTitle(activity: Activity, brief: Message | undefined, roles: ActorStyles): string {
  const role = roles[activity.ownerId];
  const name = role?.name ?? activity.ownerId;
  const usable = (text?: string) => {
    const line = text?.trim().split('\n', 1)[0]?.trim();
    return line && line !== name && !line.startsWith(name + ' · ') && line !== role?.title ? line : undefined;
  };
  const title = usable(activity.taskTitle);
  if (title) return title;
  // Older records can carry the dispatch title only in the activity or summary.
  const legacy = usable(activity.summary?.title) ?? usable(activity.title);
  if (!activity.inputKind && !activity.resumeTaskId && legacy) return legacy;
  const instruction = brief && usable(parseAssignmentForDisplay(brief.text, roles).body);
  return instruction ?? legacy ?? 'Task';
}
