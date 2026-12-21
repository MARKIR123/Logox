import {isDirector} from '../runtime/director-id.js';
import {formatPeerEnvelope, formatQuestionEnvelope} from '../runtime/envelope.js';
import {sendMessageSchema, sendMessageTool} from '../tools/coordination/SendMessageTool/SendMessageTool.js';
import {ASK_AFTER_REFUSED, WITHDRAW_LOCAL, broadcastReceipt, storedForDirector, storedForIdle, workDelivered, workUnavailable} from '../tools/coordination/SendMessageTool/prompt.js';
import {askWaitsForAsker} from '../runtime/asks.js';
import type {RuntimeSnapshot} from '../runtime/contracts.js';
import {normalizeToolInput} from '../tools/normalize.js';
import type {ActorContext} from './ensemble.js';
import type {ToolCall, ToolDefinition, ModelMessage} from '../runtime/messages.js';

type Receipt = Extract<ModelMessage, {role: 'tool'}> & {facts?: import('../tools/facts.js').ToolFacts};
export type ConsultPeer = (to: string, question: string, context: ActorContext) => Promise<{answer: string; model: string}>;

export interface CollaborationOptions {
  consult?: ConsultPeer | undefined;
  sessionId: string;
  member(ownerId: string): boolean;
  getActiveTask?: ((ownerId: string) => {activityId: string} | undefined) | undefined;
  injectMessage?: ((targetOwnerId: string, message: string, source: string, summary?: string, mode?: 'interrupt' | 'queue', reply?: boolean) => Promise<boolean> | boolean) | undefined;
  /** Durable and passive; never dispatches. */
  post(targetOwnerId: string, text: string, source: string, context: ActorContext): Promise<void>;
  getSnapshot?: (() => RuntimeSnapshot) | undefined;
  members(): string[];
  coordinate?(callId: string, message: string, summary: string | undefined, context: ActorContext): Promise<void>;
  expectsReply?: ((from: string, to: string) => boolean) | undefined;
}

/** Messages have no dispatch capability. DeliveryQueue serializes actual inbox writes; a
 * model consultation must never hold a lock needed by other actors exchanging messages. */
export class Collaboration {
  constructor(private readonly options: CollaborationOptions) {}
  tools(_ownerId: string): readonly ToolDefinition[] {
    return [sendMessageTool];
  }
  async execute(call: ToolCall, context: ActorContext<string>): Promise<Receipt> {
    const receipt = {role: 'tool' as const, callId: call.id, name: call.name};
    const ok = (text: string): Receipt => ({...receipt, text, isError: false});
    const from = context.ownerId;
    const {member, consult, post, getActiveTask, injectMessage, coordinate} = this.options;
    try {
      context.signal.throwIfAborted();
      if (context.sessionId !== this.options.sessionId || !member(from)) throw new Error('Invalid collaboration identity');
      if (call.name !== sendMessageTool.name) throw new Error('Actor is not authorized to use this collaboration tool');
      const {to, message, summary, type = 'inform', about, mode = 'queue'} = sendMessageSchema.parse(normalizeToolInput('SendMessage', JSON.parse(call.arguments)));
      const broadcast = to.toLowerCase() === 'all';
      if (broadcast && type !== 'inform') throw new Error('Only inform can be sent to all. Choose one colleague.');
      if (about && type !== 'ask') throw new Error('Only ask accepts about: "work".');
      if (mode === 'interrupt' && (type !== 'inform' || broadcast)) throw new Error('Only a direct inform can interrupt a running tool.');
      if (type === 'withdraw') return ok(WITHDRAW_LOCAL);
      if (to === from) throw new Error('You cannot message yourself.');
      if (!broadcast && !member(to)) throw new Error('Unknown or unavailable collaboration target: ' + to);

      if (type === 'ask' && !about) {
        if (!consult || context.via || context.inScript) throw new Error('Read-only consultation unavailable. Ask directly from an actor.');
        try {
          const result = await consult(to, message, context);
          return {...ok(formatPeerEnvelope({kind: 'reply', from: to}, result.answer)), facts: {consultation: result}};
        } catch (error) {
          context.signal.throwIfAborted();
          throw new Error('No reply from ' + to + '. ' + (error instanceof Error ? error.message : 'Consultation failed.'));
        }
      }

      const reply = type === 'reply';
      const body = type === 'ask' ? formatQuestionEnvelope(from, message) : message;
      const note = formatPeerEnvelope({kind: broadcast ? 'broadcast' : reply ? 'reply' : 'message', from, summary}, body);
      if (broadcast) {
        const delivered: string[] = [], stored: string[] = [];
        for (const target of this.options.members()) {
          if (target === from) continue;
          context.signal.throwIfAborted();
          const active = getActiveTask?.(target);
          if (!isDirector(target) && active && await injectMessage?.(target, message, from, summary, mode)) {
            delivered.push(target);
          } else {
            await post(target, note, from, context);
            (isDirector(target) && active ? delivered : stored).push(target);
          }
        }
        return ok(broadcastReceipt(delivered, stored));
      }

      if (isDirector(to)) {
        // A late or unsolicited reply must not masquerade as a coordination request.
        if (type === 'ask' || (reply && this.options.expectsReply?.(from, to))) {
          if (!coordinate) throw new Error('Director coordination unavailable.');
          await coordinate(call.id, reply ? note : body, reply ? undefined : summary, context);
          return ok(reply ? 'Reply queued for the Director.' : 'Decision requested from the Director. The reply will arrive separately.');
        }
        await post(to, note, from, context);
        return ok(storedForDirector(!!getActiveTask?.(to)));
      }
      if (getActiveTask?.(to) && await injectMessage?.(to, body, from, summary, mode, reply)) {
        return ok(type === 'ask' ? workDelivered(to) : `Delivered to ${to} without creating a new card.`);
      }
      if (type === 'ask') {
        // Never invent a job to answer a question about work that is no longer running.
        if (askWaitsForAsker(this.options.getSnapshot?.().activities ?? [], context.sessionId, context.activityId, to)) throw new Error(ASK_AFTER_REFUSED);
        throw new Error(workUnavailable(to));
      }
      await post(to, note, from, context);
      return ok(storedForIdle(to));
    } catch (error) {
      context.signal.throwIfAborted();
      return {...receipt, text: error instanceof Error ? error.message : 'Collaboration delivery failed', isError: true};
    }
  }
}
