import {isFinished} from '../../../runtime/activity-status.js';
import {isDirector} from '../../../runtime/director-id.js';
import {messageToolCall, type Activity, type Message} from '../../../runtime/contracts.js';
import {inputKind} from '../../../runtime/provenance.js';
import {isWakeBatch, parsePeerEnvelope} from '../../../runtime/envelope.js';
import {callArgs} from '../../ui-format.js';

/** What a SendMessage card knows about the conversation it belongs to. */
export interface SendPairing {
  /** The question this message answers or follows up (shown as `Q` before the message itself). */
  readonly question?: string;
  /** For an ask: the reply that closed it. */
  readonly answer?: string;
  readonly answered?: boolean;
  /** For an answered ask: who replied and what, drawn under the ask as a corner block. `incomingId`: the asker's incoming message carrying that reply, which the asker's view then leaves out (it lives under the ask). */
  readonly reply?: {readonly from: string; readonly text: string; readonly incomingId?: string};
  /** For an unanswered ask: its sender's activity is over and the recipient has nothing running, so no reply is coming. */
  readonly ended?: boolean;
  readonly withdrawn?: boolean;
}

export interface SendFacts {
  readonly sender: string;
  readonly to: string;
  readonly type: 'inform' | 'ask' | 'reply' | 'withdraw';
  readonly text: string;
}

const isSend = (message: Message): boolean => message.kind === 'tool' && message.step?.call?.name.toLowerCase() === 'sendmessage';
const failed = (message: Message): boolean => message.step?.state === 'failed' || message.step?.state === 'cancelled' || Boolean(message.step?.disposition);

function incomingKey(message: Message) {
  const kind = message.role === 'user' ? inputKind(message) : undefined;
  if (message.notice || kind !== 'collaboration' && kind !== 'collaboration_interrupt' || isWakeBatch(message.text)) return;
  const peer = parsePeerEnvelope(message.text);
  if (!peer.reply) return; // A progress update may have exactly the same text.
  return deliveryKey(message.ownerId, peer.from ?? message.source ?? '', peer.body);
}
const deliveryKey = (to: string, from: string, text: string) => JSON.stringify([to, from.toLowerCase(), text.trim()]);

const sendFactsCache = new WeakMap<Message, SendFacts | null>();
export function sendFacts(message: Message): SendFacts | undefined {
  const cached = sendFactsCache.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const call = messageToolCall(message);
  if (!call || call.name.toLowerCase() !== 'sendmessage') {sendFactsCache.set(message, null); return undefined;}
  const args = callArgs(call);
  const type = args.type === 'ask' || args.type === 'reply' || args.type === 'withdraw' ? args.type : 'inform';
  const result: SendFacts = {sender: message.ownerId, to: String(args.to ?? '').toLowerCase(), type, text: typeof args.message === 'string' ? args.message : ''};
  sendFactsCache.set(message, result);
  return result;
}


/**
 * Pairs asks with their replies the way the runtime does (`AskBoard.answer`): a reply from B to A closes every open ask
 * from A to B. Replies and follow-up asks carry the question they respond to, so an answer is never shown without it.
 */
export function pairSendMessages(messages: readonly Message[], activities: readonly Pick<Activity, 'sessionId' | 'activityId' | 'ownerId' | 'status'>[] = []): ReadonlyMap<string, SendPairing> {
  const pairs = new Map<string, SendPairing>();
  // Incoming peer messages by recipient: a reply's delivered copy is matched to it by sender and body, once each.
  const incoming = new Map<string, Message[]>();
  for (const message of messages) {
    const key = incomingKey(message);
    if (!key) continue;
    const list = incoming.get(key) ?? [];
    list.push(message); incoming.set(key, list);
  }
  const deliveredCopy = (asker: string, sender: string, text: string): string | undefined => {
    return incoming.get(deliveryKey(asker, sender, text))?.shift()?.id;
  };
  const open: {id: string; activityId: string | undefined; from: string; to: string; text: string}[] = [];
  for (const message of messages) {
    if (!isSend(message) || failed(message)) continue;
    const facts = sendFacts(message);
    if (!facts) continue;
    // A consultation is self-contained: no AskBoard entry or incoming copy, even on replay.
    const consultation = message.step?.facts?.consultation;
    if (facts.type === 'ask' && consultation) {
      pairs.set(message.id, {answered: true, answer: consultation.answer, reply: {from: facts.to, text: consultation.answer}});
      continue;
    }
    if (facts.type === 'withdraw') {
      for (const ask of open.filter(ask => ask.activityId === message.activityId && ask.from === facts.sender && ask.to === facts.to)) {
        pairs.set(ask.id, {...pairs.get(ask.id), withdrawn: true});
        open.splice(open.indexOf(ask), 1);
      }
      continue;
    }
    const owed = open.filter(ask => ask.from === facts.to && ask.to === facts.sender);
    if (facts.type === 'reply') {
      if (owed.length) {
        pairs.set(message.id, {question: owed.at(-1)!.text});
        const incomingId = deliveredCopy(owed[0]!.from, facts.sender, facts.text);
        const reply = {from: facts.sender, text: facts.text, ...(incomingId ? {incomingId} : {})};
        for (const ask of owed) {
          pairs.set(ask.id, {...pairs.get(ask.id), answered: true, answer: facts.text, reply});
          open.splice(open.indexOf(ask), 1);
        }
      }
      continue;
    }
    if (facts.type === 'ask') {
      open.push({id: message.id, activityId: message.activityId, from: facts.sender, to: facts.to, text: facts.text});
      pairs.set(message.id, {answered: false, ...(owed.length ? {question: owed.at(-1)!.text} : {})});
    }
  }
  // An ask nobody answered is "ended" once the asker's activity is over and the recipient has no live work left to answer it.
  const byId = new Map(messages.map(message => [message.id, message]));
  for (const ask of open) {
    const message = byId.get(ask.id), asker = activities.find(item => item.activityId === message?.activityId && item.sessionId === message?.sessionId);
    if (!asker || !isFinished(asker.status)) continue;
    if (activities.some(item => item.sessionId === asker.sessionId && item.ownerId === ask.to && !isFinished(item.status))) continue;
    pairs.set(ask.id, {...pairs.get(ask.id), ended: true});
  }
  return pairs;
}

/** Only an open question, an undelivered answer or an unclaimed delivery
 * can connect later traffic to a settled conversation. Pair the prefix alone:
 * the full projection may already include the late answer. */
export function sendBoundary(prefix: readonly Message[]) {
  const traffic = prefix.filter(m => isSend(m) || m.role === 'user' && !m.notice);
  const pairs = pairSendMessages(traffic);
  const recipients = new Set<string>(), questions = new Set<string>(), withdrawals = new Set<string>();
  const missing = new Set<string>(), unused = new Set<string>(), claimed = new Set<string>();
  for (const m of traffic) {
    const pair = pairs.get(m.id);
    if (!pair || pair.withdrawn) continue;
    if (pair.reply) {
      if (pair.reply.incomingId) claimed.add(pair.reply.incomingId);
      else if (!m.step?.facts?.consultation) missing.add(deliveryKey(m.ownerId, pair.reply.from, pair.reply.text));
    } else if (pair.answered === false) {
      const {sender, to} = sendFacts(m)!;
      questions.add(JSON.stringify([sender, to]));
      withdrawals.add(JSON.stringify([sender, to, m.activityId]));
      recipients.add(to);
    }
  }
  for (const m of traffic) {
    const key = incomingKey(m);
    if (key && !claimed.has(m.id)) unused.add(key);
  }
  return {recipients, crosses(m: Message) {
    if (missing.size && m.role === 'user' && missing.has(incomingKey(m) ?? '')) return true;
    if (!isSend(m) || failed(m)) return false;
    const facts = sendFacts(m);
    if (!facts || facts.type === 'inform' || m.step?.facts?.consultation) return false;
    const {sender, to, text, type} = facts;
    if (type === 'withdraw') return withdrawals.has(JSON.stringify([sender, to, m.activityId]));
    return questions.has(JSON.stringify([to, sender])) ||
      type === 'reply' && unused.has(deliveryKey(to, sender, text));
  }};
}
