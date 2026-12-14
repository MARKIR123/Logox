/**
 * The mailbox projection: what waits in an actor's durable inbox (`src/actors/delivery-queue.ts`) for the user to see, and how a
 * released report reads in the Director's timeline. Pure functions over `Delivery` records; nothing here stores or delivers anything.
 * A held report (`hold: 'root'`) and a passive inform (`passive`) are mailbox items. Every report is its own row and block, titled by its own task:
 * a rework or resume is a separate dispatch with its own card, so nothing merges and the reader never has to tell which part answers which task.
 */
import {RUNTIME_RECORD_LABELS} from '../prompts/runtime/director.js';
import type {Delivery} from './delivery.js';
import {parseInformEnvelope, reportText} from './envelope.js';

/** One delivery inside a mailbox row. */
export interface MailboxEntry {
  readonly id: string;
  readonly time: number;
  readonly body: string;
  /** The activity that produced it (a report's source task), when known. */
  readonly activityId?: string;
}
/** One row of the mailbox: one report or one inform. */
export interface MailboxItem {
  /** The delivery's id: the row's identity for expansion and hit-testing. */
  readonly id: string;
  readonly ownerId: string;
  /** The root activity a held report belongs to (what keeps it held while companions of that root work). */
  readonly root?: string;
  /** The sender's actor id, lower case. */
  readonly from: string;
  readonly kind: 'report' | 'message';
  /** The task title of a report; the summary (or first line) of an inform. */
  readonly title: string;
  readonly time: number;
  /** The delivery of the row (a list so release and the pending list read rows and queued input alike; always one). */
  readonly entries: readonly MailboxEntry[];
}

const firstLine = (text: string): string => text.split('\n').find(line => line.trim())?.trim() ?? '';

/** The part of a stored report a reader wants: the actor's text after the `Report:` line, without the runtime's own record. */
export function reportBody(delivery: Pick<Delivery, 'text' | 'source'>): string {
  const marker = '\nReport:\n', at = delivery.text.indexOf(marker);
  const body = at >= 0 ? delivery.text.slice(at + marker.length) : delivery.text;
  const record = body.indexOf('\n\n' + RUNTIME_RECORD_LABELS.header(delivery.source));
  return reportText((record >= 0 ? body.slice(0, record) : body).trim());
}
/** The task title of a stored report: the field the runtime wrote, else the `Title:` line of an older record. */
export function reportTitle(delivery: Pick<Delivery, 'text' | 'title'>): string {
  return delivery.title ?? /^Title: (.*)$/m.exec(delivery.text)?.[1]?.trim() ?? firstLine(delivery.text);
}
/** What waits for `ownerId`, oldest first: held reports and passive informs, one row each. */
export function mailboxItems(deliveries: readonly Delivery[], ownerId: string): MailboxItem[] {
  const items: MailboxItem[] = [];
  for (const item of deliveries) {
    if (item.status !== 'pending' || item.ownerId !== ownerId) continue;
    if (item.hold && item.kind === 'report') {
      items.push({id: item.id, ownerId, ...(item.rootActivityId ? {root: item.rootActivityId} : {}), from: item.source.toLowerCase(), kind: 'report', title: reportTitle(item), time: item.time,
        entries: [{id: item.id, time: item.time, body: reportBody(item), ...(item.sourceActivityId ? {activityId: item.sourceActivityId} : {})}]});
    } else if (item.passive && !item.hold) {
      const parsed = parseInformEnvelope(item.text);
      items.push({id: item.id, ownerId, from: (parsed.from ?? item.source).toLowerCase(), kind: 'message', time: item.time,
        title: parsed.title ?? firstLine(parsed.body), entries: [{id: item.id, time: item.time, body: parsed.body, ...(item.sourceActivityId ? {activityId: item.sourceActivityId} : {})}]});
    }
  }
  return items.sort((a, b) => a.time - b.time);
}

/** A report as the Director's timeline draws it: one block per report, titled by its own task. */
export interface ReportBlock {
  readonly id: string;
  /** The activity the report is about (`Delivery.sourceActivityId`). */
  readonly activityId?: string;
  readonly from: string;
  readonly title: string;
  readonly body: string;
}

/** The blocks for `group`, reports that reached the Director in one drain, in time order. */
export function reportBlocks(group: readonly Delivery[]): ReportBlock[] {
  return [...group].filter(item => item.kind === 'report').sort((a, b) => a.time - b.time)
    .map(item => ({id: item.id, ...(item.sourceActivityId ? {activityId: item.sourceActivityId} : {}), from: item.source.toLowerCase(), title: reportTitle(item), body: reportBody(item)}));
}

/** What the TUI reads and does with the mailbox of an actor's window (`src/application.ts` wires it to the delivery queue and `ActorServices.releaseMailbox`). */
export interface MailboxSource {
  items(ownerId: string): readonly MailboxItem[];
  /** Moves whenever any delivery changes. */
  revision(): number;
  subscribe(listener: () => void): () => void;
  /** Releases the given deliveries (default: all) of `ownerId` early. */
  send(ownerId: string, ids?: readonly string[]): Promise<void>;
}
