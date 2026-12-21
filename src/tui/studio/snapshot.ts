import {basename} from 'node:path';
import {cast} from '../../actors/ensemble.js';
import {parseSynopsis, visibleWhileStreaming} from '../../context/synopsis.js';
import {isFinished, isUnfinished, isWorking} from '../../runtime/activity-status.js';
import type {Activity, Message, RuntimeSnapshot} from '../../runtime/contracts.js';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import {messageFrame} from '../../runtime/message-frame.js';
import {inputKind} from '../../runtime/provenance.js';
import {activeDirector} from '../../runtime/round-scope.js';
import type {RuntimeStore} from '../../runtime/store.js';
import {isTimelineMessage} from '../../runtime/system-events.js';
import {ownerStyle} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {isDelivery} from '../timeline/speaker-blocks.js';

export interface StudioActor {
  readonly id: string;
  readonly name: string;
  readonly color?: string | undefined;
}

export interface StudioMember {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly active: boolean;
  readonly status: string;
  readonly task: string;
  readonly model: string;
}

export interface StudioPaper {
  readonly id: string;
  readonly owner: string;
  readonly title: string;
  readonly source: string;
  readonly text: string;
  readonly time: number;
}

export interface StudioSnapshot {
  readonly project: string;
  readonly members: StudioMember[];
  readonly papers: StudioPaper[];
}

const MAX_PAPERS = 16;
const MAX_PAPER_CHARS = 6000;
const MAX_TOTAL_CHARS = 32000;
const MAX_TITLE_CHARS = 72;
const MAX_TASK_CHARS = 80;
const MAX_SESSION_SCAN = 600;
const MAX_TOTAL_SCAN = 1200;

const DATA_IMAGE_URI = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/giu;
const ACTIVITY_RANK: Readonly<Record<Activity['status'], number>> = {
  waiting_input: 4,
  running: 3,
  paused: 2,
  queued: 1,
  completed: 0,
  failed: 0,
  cancelled: 0,
};

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return '…';
  return text.slice(0, maxChars - 1).trimEnd() + '…';
}

function cleanSingleLine(text: string, maxChars: number): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line ? clipText(line, maxChars) : '';
}

function stripImageData(text: string): string {
  return text.includes('data:image/') ? text.replace(DATA_IMAGE_URI, '').replace(/\n{3,}/gu, '\n\n') : text;
}

function derivePaperTitle(text: string): string {
  for (const raw of text.split(/\r?\n/u)) {
    const cleaned = raw.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)+/u, '').trim();
    if (cleaned) return cleanSingleLine(cleaned, MAX_TITLE_CHARS);
  }
  return '';
}

function isRealHumanMessage(message: Message): boolean {
  if (message.role !== 'user' || message.notice || isDelivery(message)) return false;
  const kind = inputKind(message);
  if (kind === 'human') return true;
  return kind === 'unknown' && (!message.source || message.source === 'user' || message.source === 'steered');
}

function isVisibleAssistantBody(message: Message): boolean {
  return (
    message.role === 'assistant' &&
    !message.kind &&
    !message.notice &&
    !message.droppedByAttempt &&
    !message.step?.interrupted &&
    !message.reportOf
  );
}

function orderedRoster(actors: readonly StudioActor[]): StudioActor[] {
  const seen = new Set<string>();
  const director = actors.find(actor => isDirector(actor.id));
  const result: StudioActor[] = [
    director ?? {id: DIRECTOR_ID, name: cast.logox.name, color: cast.logox.color},
  ];
  seen.add(result[0]!.id);
  for (const actor of actors) {
    if (!actor.id || seen.has(actor.id)) continue;
    seen.add(actor.id);
    result.push(actor);
  }
  return result;
}

function activityModel(activity: Activity | undefined): string {
  return activity?.taskModel?.actual.model ?? activity?.taskModel?.initial.model ?? '';
}

function buildMembers(
  snapshot: RuntimeSnapshot,
  sessionId: string,
  actors: readonly StudioActor[],
): {members: StudioMember[]; activityById: Map<string, Activity>; displayNames: Map<string, string>} {
  const sessionActivities = snapshot.activities.filter(
    activity => activity.sessionId === sessionId && activity.kind !== 'anamnesis',
  );
  const activityById = new Map<string, Activity>();
  const selected = new Map<string, Activity>();
  for (const activity of sessionActivities) {
    activityById.set(activity.activityId, activity);
    const previous = selected.get(activity.ownerId);
    if (!previous || ACTIVITY_RANK[activity.status] >= ACTIVITY_RANK[previous.status]) {
      selected.set(activity.ownerId, activity);
    }
  }
  const director = activeDirector(sessionActivities);
  if (director) selected.set(director.ownerId, director);

  const pending = new Map<string, 'approval' | 'question'>();
  for (const item of snapshot.interactions) {
    if (item.sessionId !== sessionId || item.status !== 'pending') continue;
    if (item.kind === 'permission') pending.set(item.ownerId, 'approval');
    else if (!pending.has(item.ownerId)) pending.set(item.ownerId, 'question');
  }

  const displayNames = new Map<string, string>();
  const members = orderedRoster(actors).map((actor): StudioMember => {
    const style = ownerStyle(actor.id);
    const name = actor.name || style?.name || actor.id;
    displayNames.set(actor.id, name);
    const color = actor.color ?? style?.color ?? palette.accent;
    const activity = selected.get(actor.id);
    if (!activity) {
      return {id: actor.id, name, color, active: false, status: 'idle', task: '', model: ''};
    }
    const wait = isUnfinished(activity.status) ? pending.get(actor.id) : undefined;
    const status = wait ? 'waiting_input' : activity.status;
    const active = isWorking(status);
    const task = cleanSingleLine(activity.taskTitle || activity.title, MAX_TASK_CHARS);
    return {
      id: actor.id,
      name,
      color,
      active,
      status,
      task,
      model: activityModel(activity),
    };
  });

  return {members, activityById, displayNames};
}

function actorLabel(ownerId: string, displayNames: ReadonlyMap<string, string>): string {
  return displayNames.get(ownerId) ?? ownerStyle(ownerId)?.name ?? ownerId;
}

function buildPapers(
  snapshot: RuntimeSnapshot,
  sessionId: string,
  activityById: ReadonlyMap<string, Activity>,
  displayNames: ReadonlyMap<string, string>,
): StudioPaper[] {
  const frame = messageFrame(snapshot);
  const papers: StudioPaper[] = [];
  const seenIds = new Set<string>();
  let totalChars = 0;
  let totalScanned = 0;
  let sessionScanned = 0;

  for (let i = frame.length - 1; i >= 0; i--) {
    if (papers.length >= MAX_PAPERS || totalChars >= MAX_TOTAL_CHARS) break;
    if (totalScanned >= MAX_TOTAL_SCAN || sessionScanned >= MAX_SESSION_SCAN) break;
    totalScanned++;

    const message = frame.at(i);
    if (!message || message.sessionId !== sessionId) continue;
    sessionScanned++;

    if (seenIds.has(message.id)) continue;
    if (!isTimelineMessage(message) || message.role === 'system' || message.role === 'notice') continue;
    if (message.notice || message.reportOf) continue;

    let owner: string;
    let source: string;
    let rawText: string;

    if (isRealHumanMessage(message)) {
      owner = 'user';
      const target = isDirector(message.ownerId) || message.ownerId === 'user'
        ? undefined
        : actorLabel(message.ownerId, displayNames);
      source = target ? `User prompt · ${target}` : 'User prompt';
      rawText = message.text;
    } else if (isVisibleAssistantBody(message)) {
      owner = message.ownerId;
      const activity = message.activityId ? activityById.get(message.activityId) : undefined;
      const settled = Boolean(activity && isFinished(activity.status));
      const name = actorLabel(message.ownerId, displayNames);
      source = settled || !activity ? `${name} reply` : `${name} reply · live`;
      rawText = settled ? parseSynopsis(message.text).answer.trimEnd() : visibleWhileStreaming(message.text);
    } else {
      continue;
    }

    const cleaned = stripImageData(rawText).trim();
    if (!cleaned) continue;

    const remaining = MAX_TOTAL_CHARS - totalChars;
    const budget = Math.min(MAX_PAPER_CHARS, remaining);
    if (budget <= 0) break;

    const text = cleaned.slice(0, budget).replace(/[\uD800-\uDBFF]$/, '');
    if (!text) break;
    const title = derivePaperTitle(text) || source;
    seenIds.add(message.id);
    totalChars += text.length;
    papers.push({
      id: message.id,
      owner,
      title,
      source: text.length < cleaned.length ? source + ' · excerpt' : source,
      text,
      time: message.time ?? 0,
    });
  }

  // Keep papers strictly newest-to-oldest even when a ledger entry carries an earlier timestamp.
  papers.sort((a, b) => b.time - a.time);
  return papers;
}

export function studioSnapshot(
  store: RuntimeStore,
  sessionId: string,
  actors: readonly StudioActor[],
  projectRoot: string,
): StudioSnapshot {
  const snapshot = store.getSnapshot();
  const {members, activityById, displayNames} = buildMembers(snapshot, sessionId, actors);
  const papers = buildPapers(snapshot, sessionId, activityById, displayNames);
  return {
    project: basename(projectRoot),
    members,
    papers,
  };
}
