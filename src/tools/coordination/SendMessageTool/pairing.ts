import {isDirector} from '../../../runtime/director-id.js';
import type {Activity, Message} from '../../../runtime/contracts.js';
import {messageToolCall} from '../../../tui/timeline/tool-ui.js';
import {inputKind} from '../../../runtime/provenance.js';
import {parsePeerMessage} from '../../../tui/timeline/peer-message.js';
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
 * Actor-to-actor conversations stay out of the Director's timeline: only messages the Director sends or receives are shown there.
 * (Every actor's own window still shows what that actor sent.)
 */
export function hiddenFromView(message: Message, view: string): boolean {
  if (!isDirector(view) || !isSend(message)) return false;
  const facts = sendFacts(message);
  return Boolean(facts) && !isDirector(facts!.sender) && !isDirector(facts!.to);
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
    const kind = message.role === 'user' ? inputKind(message) : undefined;
    if (message.notice || kind !== 'collaboration' && kind !== 'collaboration_interrupt') continue;
    const list = incoming.get(message.ownerId) ?? [];
    list.push(message); incoming.set(message.ownerId, list);
  }
  const claimed = new Set<string>();
  const deliveredCopy = (asker: string, sender: string, text: string): string | undefined => {
    const wanted = text.trim();
    const found = incoming.get(asker)?.find(message => {
      if (claimed.has(message.id) || message.text.startsWith('[Event ')) return false;
      const peer = parsePeerMessage(message.text);
      return (peer.from ?? message.source?.toLowerCase()) === sender.toLowerCase() && peer.body.trim() === wanted;
    });
    if (found) claimed.add(found.id);
    return found?.id;
  };
  const open: {id: string; activityId: string | undefined; from: string; to: string; text: string}[] = [];
  for (const message of messages) {
    if (!isSend(message) || failed(message)) continue;
    const facts = sendFacts(message);
    if (!facts) continue;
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
  const done = (status: string) => status === 'completed' || status === 'failed' || status === 'cancelled';
  const byId = new Map(messages.map(message => [message.id, message]));
  for (const ask of open) {
    const message = byId.get(ask.id), asker = activities.find(item => item.activityId === message?.activityId && item.sessionId === message?.sessionId);
    if (!asker || !done(asker.status)) continue;
    if (activities.some(item => item.sessionId === asker.sessionId && item.ownerId === ask.to && !done(item.status))) continue;
    pairs.set(ask.id, {...pairs.get(ask.id), ended: true});
  }
  return pairs;
}
