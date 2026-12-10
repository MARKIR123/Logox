/**
 * The mailbox projection: what waits in an actor's durable inbox (`src/actors/delivery-queue.ts`) for the user to see, and how a
 * released report reads in the Director's timeline. Pure functions over `Delivery` records; nothing here stores or delivers anything.
 * A held report (`hold: 'root'`) and a passive inform (`passive`) are mailbox items; rows of the same actor and plan node merge.
 */
import {RUNTIME_RECORD_LABELS} from '../prompts/runtime/director.js';
import type {Delivery} from './delivery.js';

/** One delivery inside a mailbox row. */
export interface MailboxEntry {
  readonly id: string;
  readonly time: number;
  readonly body: string;
  /** The activity that produced it (a report's source task), when known. */
  readonly activityId?: string;
}
/** One row of the mailbox: a report (merged with its supplements) or one inform. */
export interface MailboxItem {
  /** The first delivery's id: the row's identity for expansion and hit-testing. */
  readonly id: string;
  readonly ownerId: string;
  /** The root activity a held report belongs to (what keeps it held while companions of that root work). */
  readonly root?: string;
  /** The sender's actor id, lower case. */
  readonly from: string;
  readonly kind: 'report' | 'message';
  /** The task title of a report; the summary (or first line) of an inform. */
  readonly title: string;
  /** Arrival of the first entry. */
  readonly time: number;
  /** Every delivery of the row in time order; more than one means supplements (`+N` is `entries.length - 1`). */
  readonly entries: readonly MailboxEntry[];
}

const HEADER = /^\[(?:Message|Broadcast|Interrupt) from ([^\]·]+?)(?: · ([^\]]*))?\][ \t]*\r?\n?/u;
/** An inform's sender, label and text without its envelope (the shape `src/actors/collaboration.ts` writes). */
function parseInform(text: string): {from?: string; title?: string; body: string} {
  const rest = text.replace(/^\s+/, ''), header = HEADER.exec(rest);
  const body = (header ? rest.slice(header[0].length) : rest).replace(/^\[Question for you[^\]\n]*\]\s*/u, '').trim();
  return {...(header?.[1] ? {from: header[1].trim().toLowerCase()} : {}), ...(header?.[2]?.trim() ? {title: header[2].trim()} : {}), body};
}
const firstLine = (text: string): string => text.split('\n').find(line => line.trim())?.trim() ?? '';

/** The part of a stored report a reader wants: the actor's text after the `Report:` line, without the runtime's own record. */
export function reportBody(delivery: Pick<Delivery, 'text' | 'source'>): string {
  const marker = '\nReport:\n', at = delivery.text.indexOf(marker);
  const body = at >= 0 ? delivery.text.slice(at + marker.length) : delivery.text;
  const record = body.indexOf('\n\n' + RUNTIME_RECORD_LABELS.header(delivery.source));
  return (record >= 0 ? body.slice(0, record) : body).trim();
}
/** The task title of a stored report: the field the runtime wrote, else the `Title:` line of an older record. */
export function reportTitle(delivery: Pick<Delivery, 'text' | 'title'>): string {
  return delivery.title ?? /^Title: (.*)$/m.exec(delivery.text)?.[1]?.trim() ?? firstLine(delivery.text);
}
/** Reports of one actor on one plan node belong together; a report without a node stands alone. */
const reportKey = (delivery: Delivery): string => delivery.planNode ? [delivery.source, delivery.rootActivityId ?? '', delivery.planNode].join('\0') : delivery.id;

/** What waits for `ownerId`, oldest first: held reports (merged per actor and plan node) and passive informs. */
export function mailboxItems(deliveries: readonly Delivery[], ownerId: string): MailboxItem[] {
  const items: MailboxItem[] = [];
  const reports = new Map<string, {from: string; root: string | undefined; entries: Delivery[]}>();
  for (const item of deliveries) {
    if (item.status !== 'pending' || item.ownerId !== ownerId) continue;
    if (item.hold && item.kind === 'report') {
      const key = reportKey(item), group = reports.get(key);
      if (group) group.entries.push(item); else reports.set(key, {from: item.source.toLowerCase(), root: item.rootActivityId, entries: [item]});
    } else if (item.passive && !item.hold) {
      const parsed = parseInform(item.text);
      items.push({id: item.id, ownerId, from: (parsed.from ?? item.source).toLowerCase(), kind: 'message', time: item.time,
        title: parsed.title ?? firstLine(parsed.body), entries: [{id: item.id, time: item.time, body: parsed.body, ...(item.sourceActivityId ? {activityId: item.sourceActivityId} : {})}]});
    }
  }
  for (const {from, root, entries} of reports.values()) {
    const sorted = [...entries].sort((a, b) => a.time - b.time);
    items.push({id: sorted[0]!.id, ownerId, ...(root ? {root} : {}), from, kind: 'report', title: reportTitle(sorted[0]!), time: sorted[0]!.time,
      entries: sorted.map(entry => ({id: entry.id, time: entry.time, body: reportBody(entry), ...(entry.sourceActivityId ? {activityId: entry.sourceActivityId} : {})}))});
  }
  return items.sort((a, b) => a.time - b.time);
}

/** A report as the Director's timeline draws it: one block per actor and plan node released together. */
export interface ReportBlock {
  /** The first delivery's id. */
  readonly id: string;
  readonly from: string;
  readonly title: string;
  /** Reports of the same actor and plan node that came before the last one of this block (`+N`); 0 for a lone first report. */
  readonly supplements: number;
  /** The reports in time order, separated by a rule. */
  readonly body: string;
}

/**
 * The blocks for `group`, reports that reached the Director in one drain. `all` is every delivery of the session: a report of the same actor and
 * node that was delivered in an earlier drain makes this one a supplement (`+1`, `+2`, …), also after a restore (`deliveredAt` orders the drains).
 */
export function reportBlocks(group: readonly Delivery[], all: readonly Delivery[]): ReportBlock[] {
  const ids = new Set(group.map(item => item.id));
  const at = Math.min(...group.map(item => item.deliveredAt ?? Number.POSITIVE_INFINITY));
  const blocks = new Map<string, Delivery[]>();
  for (const item of [...group].filter(item => item.kind === 'report').sort((a, b) => a.time - b.time)) {
    const key = reportKey(item);
    blocks.set(key, [...blocks.get(key) ?? [], item]);
  }
  return [...blocks.entries()].map(([key, items]) => {
    const earlier = items[0]!.planNode ? all.filter(item => item.kind === 'report' && item.status === 'delivered' && !ids.has(item.id) &&
      (item.deliveredAt ?? Number.POSITIVE_INFINITY) < at && reportKey(item) === key).length : 0;
    return {id: items[0]!.id, from: items[0]!.source.toLowerCase(), title: reportTitle(items[0]!), supplements: earlier + items.length - 1,
      body: items.map(reportBody).join('\n\n---\n\n')};
  });
}

/** The display-only envelope of a report block, read back by `src/tui/timeline/peer-message.ts:parsePeerMessage`: `[Report from <actor> · +N · <title>]`. */
export function reportEnvelope(block: ReportBlock): string {
  const title = block.title.replace(/[\]\r\n]+/g, ' ').trim();
  return `[Report from ${block.from}${block.supplements ? ' · +' + block.supplements : ''}${title ? ' · ' + title : ''}]\n${block.body}`;
}
/** True for a display-only report block message (`reportEnvelope`); it is a timeline row, not a team message. */
export const isReportEnvelope = (text: string): boolean => text.startsWith('[Report from ');

/** What the TUI reads and does with the mailbox of an actor's window (`src/application.ts` wires it to the delivery queue and `ActorServices.releaseMailbox`). */
export interface MailboxSource {
  items(ownerId: string): readonly MailboxItem[];
  /** Moves whenever any delivery changes. */
  revision(): number;
  subscribe(listener: () => void): () => void;
  /** Releases the given deliveries (default: all) of `ownerId` early. */
  send(ownerId: string, ids?: readonly string[]): Promise<void>;
}
