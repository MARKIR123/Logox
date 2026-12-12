import {isUnfinished} from '../../runtime/activity-status.js';
import type {Activity, Message, RuntimeSnapshot} from '../../runtime/contracts.js';
import {roundScope} from '../../runtime/round-scope.js';
import type {TeamEvent} from '../../runtime/team-events.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import {liveStatus, liveStatusLine} from '../timeline/live-status.js';
import {categorizeToolMessage} from '../timeline/tool-groups.js';
import {messageToolCall} from '../timeline/tool-ui.js';
import type {ActorFact, StageFacts, ToolClass} from './director.js';

const builtInArt = new Set(['logox', 'techne', 'kalon', 'aletheia', 'automa']);
const activityRank: Record<Activity['status'], number> = {waiting_input: 4, running: 3, paused: 2, queued: 1, completed: 0, failed: 0, cancelled: 0};

function toolClass(messages: readonly Message[]): ToolClass {
  for (const message of messages) {
    if (message.step?.state !== 'running' || message.kind !== 'tool') continue;
    const name = messageToolCall(message)?.name.toLowerCase();
    if (name === 'edit' || name === 'write') return 'write';
    switch (categorizeToolMessage(message)) {
      case 'read': case 'search': case 'list': return 'read';
      case 'browse': return 'browse';
      case 'command': return 'run';
    }
  }
  return 'think';
}

export function stageFacts(snapshot: RuntimeSnapshot, sessionId: string, events: readonly TeamEvent[], roles: ActorStyles): StageFacts {
  const roster = Object.entries(roles).map(([id, {name, color}]) => ({id, name, color, art: builtInArt.has(id) ? id : 'masked'}));
  const activities = snapshot.activities.filter(activity => activity.sessionId === sessionId && activity.kind !== 'anamnesis');
  const {director} = roundScope(activities, sessionId);
  const selected = new Map<string, Activity>();
  for (const activity of activities) {
    const previous = selected.get(activity.ownerId);
    if (!previous || activityRank[activity.status] >= activityRank[previous.status]) selected.set(activity.ownerId, activity);
  }
  if (director) selected.set(director.ownerId, director);

  const relevant = new Set([...selected.values()].filter(activity => isUnfinished(activity.status)).map(activity => activity.activityId));
  const messages = new Map<string, Message[]>();
  for (const message of snapshot.messages) {
    const id = message.activityId;
    if (message.sessionId !== sessionId || id === undefined || !relevant.has(id)) continue;
    const list = messages.get(id);
    if (list) list.push(message);
    else messages.set(id, [message]);
  }
  const asking = new Map<string, 'question' | 'approval'>();
  for (const item of snapshot.interactions) {
    if (item.sessionId !== sessionId || item.status !== 'pending') continue;
    if (item.kind === 'permission') asking.set(item.ownerId, 'approval');
    else if (!asking.has(item.ownerId)) asking.set(item.ownerId, 'question');
  }
  const actors = Object.fromEntries(roster.map(({id}): [string, ActorFact] => {
    const activity = selected.get(id);
    if (!activity) return [id, {status: 'idle'}];
    const waits = asking.get(id) ?? (activity.status === 'waiting_input' ? 'question' : undefined);
    const own = messages.get(activity.activityId) ?? [];
    const live = liveStatus(own);
    const label = liveStatusLine(live) ?? (activity.stage || undefined);
    const streaming = live?.activity === 'Replying' || own.some(message => message.kind === 'thinking' && message.step?.state === 'running' && message.step.drafting);
    const compaction = activity.title === 'Compact' && activity.stage === 'Compacting context';
    return [id, {status: activity.status, activityId: activity.activityId,
      ...(activity.status === 'running' && {tool: toolClass(own), ...(streaming && {streaming}), ...(compaction && {command: 'compact' as const})}),
      ...(label && {label}), ...(waits && isUnfinished(activity.status) && {asking: waits})}];
  }));
  return {roster, actors, events};
}
