import {messageFrame} from '../../runtime/message-frame.js';
import {actorAttempts, isUnfinished, isWorking, workingTime} from '../../runtime/activity-status.js';
import type {MailboxItem} from '../../runtime/mailbox.js';
import type {Activity, Message} from '../../runtime/contracts.js';
import {isDirector} from '../../runtime/director-id.js';

/** One entry of the list: a queued message of the user or a mailbox row. */
export type PendingEntry =
  | {readonly kind: 'queued'; readonly id: string; readonly time: number; readonly ownerId: string; readonly text: string; readonly restored: boolean}
  | {readonly kind: 'mailbox'; readonly id: string; readonly time: number; readonly item: MailboxItem};

/** `open` is the row's text or its arrow (it folds or unfolds the row). */
export type PendingControl = 'send' | 'edit' | 'open' | 'sendAll';

/** Merges the user's queued messages and the mailbox rows into one list, oldest first (the list itself shows the two groups apart). */
export function pendingEntries(queued: readonly {id: string; time: number; ownerId: string; text: string; restored?: true | undefined}[], mailbox: readonly MailboxItem[]): PendingEntry[] {
  return [
    ...queued.map((item): PendingEntry => ({kind: 'queued', id: item.id, time: item.time, ownerId: item.ownerId, text: item.text, restored: !!item.restored})),
    ...mailbox.map((item): PendingEntry => ({kind: 'mailbox', id: item.id, time: item.time, item})),
  ].sort((a, b) => a.time - b.time);
}

/** A running owner reads at the next step. Only an idle owner needs to wait for a batch wake. */
export function inboxStatus(input: {ownerId: string; items: readonly MailboxItem[]; activities: readonly Pick<Activity, 'activityId' | 'ownerId' | 'status' | 'rootActivityId'>[]; roles: Readonly<Record<string, {readonly name: string}>>}): string {
  const {ownerId, items, activities, roles} = input, name = (id: string) => roles[id]?.name ?? id.charAt(0).toUpperCase() + id.slice(1);
  const owner = name(ownerId);
  if (activities.some(activity => activity.ownerId === ownerId && isWorking(activity.status))) return `delivered at ${owner}'s next step`;
  const roots = new Set(items.flatMap(item => item.kind === 'report' && item.root ? [item.root] : []));
  const working = [...new Set(activities.filter(activity => !isDirector(activity.ownerId) && isUnfinished(activity.status) &&
    roots.has(activity.rootActivityId ?? activity.activityId)).map(activity => name(activity.ownerId)))];
  if (working.length) {
    const list = working.length === 1 ? working[0]! : working.slice(0, -1).join(', ') + ' and ' + working[working.length - 1]!;
    return 'auto-sends when ' + list + (working.length === 1 ? ' finishes' : ' finish');
  }
  if (items.every(item => item.kind === 'message')) return `read when ${owner} next works`;
  return 'waiting for you to send';
}

export interface ReportStats {readonly uses: number; readonly elapsed: number}
export function reportStats(item: MailboxItem, snapshot: {readonly activities: readonly Activity[]; readonly messages: readonly Message[]}): ReportStats | undefined {
  if (item.kind !== 'report') return undefined;
  let uses = 0, elapsed = 0;
  for (const entry of item.entries) {
    const activity = entry.activityId ? snapshot.activities.find(candidate => candidate.activityId === entry.activityId) : undefined;
    if (!activity) continue;
    const attempts = actorAttempts(snapshot.activities).get(activity.activityId) ?? [activity];
    for (const id of new Set(attempts.map(item => item.activityId))) uses += messageFrame(snapshot).forActivity(id).filter(message => message.ownerId === activity.ownerId && message.step?.call &&
      (message.kind === 'tool' || (message.role as string) === 'tool')).length;
    elapsed += workingTime(attempts);
  }
  return {uses, elapsed};
}

export interface InboxInput {
  readonly entries: readonly PendingEntry[];
  readonly currentView: string;
  readonly status: string;
  readonly summaries: ReadonlyMap<string, ReportStats | undefined>;
  readonly open: ReadonlySet<string>;
}
interface InboxEntry {
  readonly id: string;
  readonly ownerId: string;
  readonly time: number;
  readonly body: string;
  readonly expanded: boolean;
}
export interface HeldEntry extends InboxEntry {
  readonly kind: MailboxItem['kind'];
  readonly from: string;
  readonly title: string;
  readonly stats: ReportStats | undefined;
  readonly actions: readonly ['open', 'send'];
}
export interface QueuedEntry extends InboxEntry {
  readonly kind: 'queued';
  readonly restored: boolean;
  readonly targetId: string | undefined;
  readonly actions: readonly ['open', 'send', 'edit'];
}
export interface InboxModel {
  readonly ownerId: string;
  readonly status: string;
  readonly inbox: readonly HeldEntry[];
  readonly queued: readonly QueuedEntry[];
  readonly sendAll: boolean;
  readonly opened: boolean;
}

/** Group the chronological pendingEntries without losing the order within each group.
 * Actions are capabilities: a shell may omit a fold when its preview already shows everything. */
export function inboxModel({entries, currentView, status, summaries, open}: InboxInput): InboxModel {
  const inbox: HeldEntry[] = [], queued: QueuedEntry[] = [];
  for (const entry of entries) {
    const {id, time} = entry, expanded = open.has(id);
    if (entry.kind === 'queued') {
      const {ownerId, restored, text} = entry;
      queued.push({kind: 'queued', id, time, expanded, ownerId, restored, body: text,
        targetId: ownerId === currentView ? undefined : ownerId, actions: ['open', 'send', 'edit']});
    } else {
      const {kind, from, ownerId, title, entries: messages} = entry.item;
      inbox.push({kind, id, time, expanded, from, ownerId, title, stats: summaries.get(id), actions: ['open', 'send'],
        body: messages.map(message => message.body.trim() || '(empty)').join('\n\n')});
    }
  }
  return {inbox, queued, ownerId: inbox[0]?.ownerId ?? currentView, status, sendAll: inbox.length >= 2,
    opened: entries.some(entry => open.has(entry.id))};
}

/** True when the inbox just received its first item (it was empty, now is not); `previous` is undefined before the first look, which never counts. */
export const inboxArrived = (previous: number | undefined, count: number): boolean => previous === 0 && count > 0;
