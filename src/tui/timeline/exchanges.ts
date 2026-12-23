/**
 * Which message belongs to which dispatch, for the dispatch blocks of the Director's window. Only recorded links count, never a name or a time that fits:
 * - what a companion sends belongs to the activity it was sent from (`Message.activityId`), a report to the activity it names (`Message.reportOf`);
 * - what Logox sends belongs to the activity that received it, so it joins a block once its delivered copy exists in the companion's ledger.
 * A message and its delivered copy are paired by sender, recipient, kind and text; equal texts wait until there are as
 * many copies as messages. A later message never changes a pair, so reading on gives the same result as reading again. Everything else stays a message of its own: the caller draws it where it was sent.
 */
import type {Activity, Message} from '../../runtime/contracts.js';
import {isDirector} from '../../runtime/director-id.js';
import {isWakeBatch, parseEventHeader, parsePeerEnvelope} from '../../runtime/envelope.js';
import {inputKind} from '../../runtime/provenance.js';
import {sendFacts} from '../../tools/coordination/SendMessageTool/pairing.js';
import {incomingEnvelopes} from './peer-message.js';

export type ExchangeKind = 'ask' | 'reply' | 'inform' | 'report' | 'rework' | 'failure';
/** One message inside a dispatch block. */
export interface RecordedExchange {
  /** The message this came from: its rows carry the id, so a `Received` row can jump to it. */
  readonly id: string;
  /** An actor id, or the name of somebody outside the ensemble. */
  readonly from: string;
  readonly kind: ExchangeKind;
  readonly text: string;
  readonly time?: number | undefined;
  /** A report or sent-back work: the activity it reports on, or the one it started. */
  readonly task?: string;
  /** A report's own title, when it was sent with one. */
  readonly title?: string;
  /** A question nobody has answered yet, or a failure nobody has dealt with. */
  readonly open?: boolean;
}
export interface Arrival {
  /** The block (its first activity) and the exchange that arrived. */
  readonly anchor: string; readonly exchangeId: string; readonly from: string;
}
export interface ExchangeProjection {
  /** By the first activity of a dispatch; retried work stays in the block it started in. */
  readonly blocks: ReadonlyMap<string, readonly RecordedExchange[]>;
  /** Messages the Director received that a block already shows, by the id their row would have. A `Received` row may mark the place; the text is not drawn again. */
  readonly arrivals: ReadonlyMap<string, Arrival>;
  /** `SendMessage` calls of the Director a block already shows. */
  readonly sent: ReadonlySet<string>;
  /** Content version of each block: message texts never change under an id, so ids and open questions say it all. */
  readonly versions: ReadonlyMap<string, string>;
  /** Whether a later message can still change what these messages settled, so a history frozen from them has to be read again. */
  crosses(message: Message): boolean;
}

type Kind = 'ask' | 'reply' | 'inform';
interface Copy {readonly id: string; readonly activityId: string | undefined}
interface WaitingSend {readonly message: Message; readonly at: number; readonly entry: Waiting; readonly senderKey: string | undefined}
/** Sends and delivered copies of one text that have not found each other yet. */
interface Waiting {readonly pairKey: string; readonly name: string; readonly isReply: boolean; readonly body: string; readonly sends: WaitingSend[]; readonly copies: Copy[]}
type Draft = {-readonly [key in keyof RecordedExchange]: RecordedExchange[key]} & {at: number};

const DIRECTOR_ASK_TARGET = '\x01director';
const went = (message: Message): boolean => !(message.step?.state === 'failed' || message.step?.state === 'cancelled' || message.step?.disposition);
const isSendMessage = (message: Message): boolean => {
  const name = message.step?.call?.name;
  return name !== undefined && (name === 'SendMessage' || name.length === 11 && name.toLowerCase() === 'sendmessage');
};
const pairOf = (to: string, from: string) => to + '\0' + from;
const senderKeyOf = (to: string, from: string, activityId: string | undefined) =>
  activityId ? pairOf(to, from) + '\0' + activityId : undefined;
const askKeyOf = (asker: string, by: string): string | undefined =>
  isDirector(asker) ? pairOf(asker, by) : isDirector(by) ? pairOf(asker, DIRECTOR_ASK_TARGET) : undefined;

/** The copies one incoming message holds: a wake batch brings several. */
function copiesIn(message: Message) {
  if (message.role !== 'user' || message.notice || message.reportOf || message.externalReport) return [];
  const kind = inputKind(message), wake = isWakeBatch(message.text);
  if (kind !== 'collaboration' && kind !== 'collaboration_interrupt' && !(kind === 'actor' && wake)) return [];
  const events = wake ? message.text.split('\n').map(parseEventHeader).filter(event => event !== undefined) : [];
  return incomingEnvelopes(message).flatMap(({id, peer}, index) => peer.report || peer.broadcast ? [] : [{id, activityId: message.activityId,
    from: (peer.from ?? message.source ?? '').toLowerCase(), kind: (peer.reply ? 'reply' : peer.ask ? 'ask' : 'inform') as Kind, body: peer.body.trim(),
    sender: events[index]?.sourceActivityId}]);
}

export function projectExchanges(messages: readonly Message[], activities: readonly Activity[], attempts: ReadonlyMap<string, readonly Activity[]>, view: string): ExchangeProjection {
  const owners = new Map(activities.map(activity => [activity.activityId, activity.ownerId])), anchors = new Map<string, string>();
  for (const activity of activities) if (activity.kind === 'actor' && !isDirector(activity.ownerId)) anchors.set(activity.activityId, attempts.get(activity.activityId)?.[0]?.activityId ?? activity.activityId);
  const drafts = new Map<string, Draft[]>(), openAsks = new Map<string, Draft[]>(), arrivals = new Map<string, Arrival>(), sent = new Set<string>();
  const waiting = new Map<string, Map<string, Waiting>>(), waitingBySender = new Map<string, Set<WaitingSend>>();
  const add = (anchor: string, draft: Draft) => {
    const list = drafts.get(anchor);
    if (list) list.push(draft); else drafts.set(anchor, [draft]);
    if (draft.open && draft.kind === 'ask') {
      const key = isDirector(draft.from) ? pairOf(draft.from, owners.get(anchor) ?? '') : pairOf(draft.from, DIRECTOR_ASK_TARGET);
      const asks = openAsks.get(key);
      if (asks) asks.push(draft); else openAsks.set(key, [draft]);
    }
  };
  /** An answer closes every open question from one person to the other, whichever block it stands in. */
  const answered = (asker: string, by: string) => {
    const key = askKeyOf(asker, by);
    if (!key) return;
    const asks = openAsks.get(key);
    if (!asks) return;
    for (const item of asks) item.open = false;
    openAsks.delete(key);
  };
  const settledAsks = new Map<string, number>();
  const pair = ({message, at}: WaitingSend, copy: Copy) => {
    const facts = sendFacts(message)!;
    if (facts.sender !== view) {
      const anchor = anchors.get(message.activityId ?? ''), item = anchor && drafts.get(anchor)?.find(draft => draft.at === at);
      if (!anchor || !item) return;
      item.id = copy.id;
      arrivals.set(copy.id, {anchor, exchangeId: copy.id, from: facts.sender});
      return;
    }
    const anchor = anchors.get(copy.activityId ?? '');
    if (!anchor || owners.get(anchor) !== facts.to || facts.type === 'withdraw') return;
    // The answer may have come before the copy was recorded.
    add(anchor, {id: message.id, at, from: facts.sender, kind: facts.type, text: facts.text, time: message.time,
      ...(facts.type === 'ask' ? {open: (settledAsks.get(pairOf(facts.sender, facts.to)) ?? -1) < at} : {})});
    sent.add(message.id);
  };
  const untrackSend = (send: WaitingSend) => {
    if (!send.senderKey) return;
    const bucket = waitingBySender.get(send.senderKey);
    if (!bucket) return;
    bucket.delete(send);
    if (!bucket.size) waitingBySender.delete(send.senderKey);
  };
  const waitingFor = (to: string, from: string, kind: string, text: string): Waiting => {
    const key = pairOf(to, from), body = text.trim(), name = kind + '\0' + body;
    let texts = waiting.get(key);
    if (!texts) {texts = new Map(); waiting.set(key, texts);}
    let entry = texts.get(name);
    if (!entry) {entry = {pairKey: key, name, isReply: kind === 'reply', body, sends: [], copies: []}; texts.set(name, entry);}
    return entry;
  };
  /** Equal texts pair in order, but only once there are as many copies as sends. What is paired never changes afterwards. */
  const settle = (entry: Waiting) => {
    if (entry.sends.length !== entry.copies.length) return;
    entry.sends.splice(0).forEach((send, index) => {
      untrackSend(send);
      pair(send, entry.copies[index]!);
    });
    entry.copies.length = 0;
  };

  messages.forEach((message, at) => {
    if (message.reportOf) {
      const anchor = anchors.get(message.reportOf);
      if (!anchor || message.ownerId !== view) return;
      const peer = parsePeerEnvelope(message.text), from = owners.get(message.reportOf) ?? peer.from ?? '';
      add(anchor, {id: message.id, at, from, kind: 'report', text: peer.body, time: message.time, task: message.reportOf, ...(peer.summary ? {title: peer.summary} : {})});
      arrivals.set(message.id, {anchor, exchangeId: message.id, from});
      return;
    }
    if (message.role === 'user') {
      const kind = inputKind(message);
      // Work sent out again under the same dispatch: the new brief is what was asked for instead.
      if (message.activityId && !isDirector(message.ownerId) && kind === 'director') {
        const anchor = anchors.get(message.activityId);
        if (anchor && anchor !== message.activityId) add(anchor, {id: message.id, at, from: message.source ?? view, kind: 'rework', text: message.text, time: message.time, task: message.activityId});
        return;
      }
      if (!message.notice && !message.externalReport &&
          (kind === 'collaboration' || kind === 'collaboration_interrupt' || kind === 'actor' && isWakeBatch(message.text))) {
        for (const copy of copiesIn(message)) {
          if (message.ownerId !== view && copy.from !== view) continue;
          if (copy.sender) {
            // A wake names the sending activity. A help event can carry a title before the text and has no question heading.
            const bucket = waitingBySender.get(senderKeyOf(message.ownerId, copy.from, copy.sender)!);
            if (bucket) {
              let own: WaitingSend | undefined;
              const copyIsReply = copy.kind === 'reply';
              for (const send of bucket) {
                const {entry} = send;
                if (entry.isReply === copyIsReply && (copy.body === entry.body || copy.body.endsWith('\n' + entry.body))) {
                  if (!own || send.at < own.at) own = send;
                }
              }
              if (own) {
                own.entry.sends.splice(own.entry.sends.indexOf(own), 1);
                untrackSend(own);
                pair(own, copy);
                continue;
              }
            }
          }
          const entry = waitingFor(message.ownerId, copy.from, copy.kind, copy.body);
          entry.copies.push(copy);
          settle(entry);
        }
      }
      if (!isSendMessage(message)) return;
    } else if (!isSendMessage(message)) {
      return;
    }
    const facts = went(message) ? sendFacts(message) : undefined;
    if (!facts || facts.to === 'all' || facts.sender !== view && facts.to !== view) return;
    if (facts.type === 'withdraw' || facts.type === 'reply') {
      const [asker, by] = facts.type === 'reply' ? [facts.to, facts.sender] : [facts.sender, facts.to];
      settledAsks.set(pairOf(asker, by), at);
      answered(asker, by);
      if (facts.type === 'withdraw') return;
    }
    if (facts.sender !== view) {
      const anchor = anchors.get(message.activityId ?? '');
      if (!anchor || owners.get(anchor) !== facts.sender) return;
      add(anchor, {id: message.id, at, from: facts.sender, kind: facts.type as Kind, text: facts.text, time: message.time, ...(facts.type === 'ask' ? {open: true} : {})});
    }
    const entry = waitingFor(facts.to, facts.sender, facts.type, facts.text);
    const senderKey = senderKeyOf(facts.to, facts.sender, message.activityId);
    const send: WaitingSend = {message, at, entry, senderKey};
    entry.sends.push(send);
    if (senderKey) {
      let bucket = waitingBySender.get(senderKey);
      if (!bucket) {bucket = new Set(); waitingBySender.set(senderKey, bucket);}
      bucket.add(send);
    }
    settle(entry);
  });

  const blocks = new Map<string, readonly RecordedExchange[]>(), versions = new Map<string, string>();
  for (const [anchor, list] of drafts) {
    const items = list.sort((a, b) => a.at - b.at).map(({at: _at, ...item}) => item);
    blocks.set(anchor, items);
    versions.set(anchor, items.map(item => item.id + (item.open ? '?' : '')).join(' '));
  }
  const waitingSends = new Set<string>(), waitingCopies = new Set<string>();
  for (const texts of waiting.values()) for (const entry of texts.values()) {
    const key = entry.pairKey + '\0' + entry.name;
    if (entry.sends.length) waitingSends.add(key);
    if (entry.copies.length) waitingCopies.add(key);
  }
  const hasWaitingSend = waitingSends.size > 0 || waitingBySender.size > 0;
  const hasOpenAsk = openAsks.size > 0;
  const hasWaitingCopy = waitingCopies.size > 0;
  return {blocks, versions, arrivals, sent, crosses(message) {
    if (message.reportOf) return message.ownerId === view && anchors.has(message.reportOf);
    if (message.role === 'user') {
      if (hasWaitingSend) {
        for (const copy of copiesIn(message)) {
          if (waitingSends.has(pairOf(message.ownerId, copy.from) + '\0' + copy.kind + '\0' + copy.body)) return true;
          if (copy.sender) {
            const bucket = waitingBySender.get(senderKeyOf(message.ownerId, copy.from, copy.sender)!);
            if (bucket) {
              const copyIsReply = copy.kind === 'reply';
              for (const send of bucket) {
                if (send.entry.isReply === copyIsReply && (copy.body === send.entry.body || copy.body.endsWith('\n' + send.entry.body))) return true;
              }
            }
          }
        }
      }
      if (!hasOpenAsk && !hasWaitingCopy) return false;
    } else if (!hasOpenAsk && !hasWaitingCopy) {
      return false;
    }
    if (!isSendMessage(message) || !went(message)) return false;
    const facts = sendFacts(message);
    if (!facts || facts.to === 'all' || facts.sender !== view && facts.to !== view) return false;
    if (hasOpenAsk && (facts.type === 'reply' || facts.type === 'withdraw')) {
      const [asker, by] = facts.type === 'reply' ? [facts.to, facts.sender] : [facts.sender, facts.to];
      const key = askKeyOf(asker, by);
      if (key && openAsks.has(key)) return true;
    }
    if (hasWaitingCopy && facts.type !== 'withdraw') {
      if (waitingCopies.has(pairOf(facts.to, facts.sender) + '\0' + facts.type + '\0' + facts.text.trim())) return true;
    }
    return false;
  }};
}
