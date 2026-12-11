import {isDirector} from '../runtime/director-id.js';
import {formatPeerEnvelope, formatQuestionEnvelope} from '../runtime/envelope.js';
import {randomUUID} from 'node:crypto';
import {sendMessageSchema, sendMessageTool} from '../tools/coordination/SendMessageTool/SendMessageTool.js';
import {ASK_AFTER_REFUSED, ASK_WITHDRAWN, broadcastReceipt, storedForDirector, storedForIdle, storedOffStage} from '../tools/coordination/SendMessageTool/prompt.js';
import {askWaitsForAsker} from '../runtime/asks.js';
import type {RuntimeSnapshot} from '../runtime/contracts.js';
import {normalizeToolInput} from '../tools/normalize.js';
import type {ActorContext, TaskHandle, TaskOrigin} from './ensemble.js';
import type {ToolCall, ToolDefinition, ModelMessage} from '../runtime/messages.js';
import type {CollaborationRecord, Journal} from '../store/journal.js';

export interface CollaborationOptions {
  sessionId: string;
  journal: Journal;
  member(ownerId: string): boolean;
  /** Only registers with the Ensemble; never await the returned handle's done. */
  enqueue(ownerId: string, prompt: string, source: string, origin?: TaskOrigin): TaskHandle;
  getActiveTask?: ((ownerId: string) => { activityId: string } | undefined) | undefined;
  injectMessage?: ((targetOwnerId: string, message: string, source: string, summary?: string, mode?: 'interrupt' | 'queue') => Promise<boolean> | boolean) | undefined;
  interrupt?: ((targetOwnerId: string, message: string, source: string, summary?: string) => boolean) | undefined;
  /** Stores `text` in the target's durable inbox: read at its next step boundary, whatever starts that activity; it never wakes the target. */
  post?: ((targetOwnerId: string, text: string, source: string, context: ActorContext) => Promise<void>) | undefined;
  hasOnStageActivity?: ((targetOwnerId: string, context: ActorContext) => boolean) | undefined;
  getSnapshot?: (() => RuntimeSnapshot) | undefined;
  projectDir?: string | undefined;
  members?: (() => string[]) | undefined;
  coordinate?(callId: string, message: string, summary: string | undefined, context: ActorContext): Promise<void>;
}
/** Direct inter-actor messaging; messages are data, never authority over the user or Director. */
export class Collaboration {
  private readonly deliveries = new Map<string, TaskHandle[]>();
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly options: CollaborationOptions) {}
  tools(_ownerId: string): readonly ToolDefinition[] {
    return [sendMessageTool];
  }
  execute(call: ToolCall, context: ActorContext<string>): Promise<Extract<ModelMessage, {role: 'tool'}>> {
    const operation = this.tail.then(async () => {
      try {
        context.signal.throwIfAborted();
        if (context.sessionId !== this.options.sessionId || !this.options.member(context.ownerId)) throw new Error('Invalid collaboration identity');
        if (!this.tools(context.ownerId).some(tool => tool.name === call.name)) throw new Error('Actor is not authorized to use this collaboration tool');
        const records = await this.options.journal.collaborations(context.sessionId);
        const sendInput = sendMessageSchema.parse(normalizeToolInput('SendMessage', JSON.parse(call.arguments)));
        const to = sendInput.to;
        const isBroadcast = to.toLowerCase() === 'all';
        const asking = sendInput.type === 'ask';
        if (sendInput.type === 'withdraw') {
          if (isBroadcast) throw new Error('Withdraw questions for one recipient at a time.');
          return {role: 'tool' as const, callId: call.id, name: call.name, text: ASK_WITHDRAWN, isError: false};
        }
        if (asking) {
          if (isBroadcast) throw new Error('An ask needs one recipient who owes the answer; use inform for `all`.');
          if (to === context.ownerId) throw new Error('You cannot ask yourself.');
          if (!isDirector(context.ownerId) && !isDirector(to) &&
            askWaitsForAsker(this.options.getSnapshot?.().activities ?? [], context.sessionId, context.activityId, to)) {
            throw new Error(ASK_AFTER_REFUSED);
          }
          if (!isDirector(to) && this.options.member(to) && !this.options.getActiveTask?.(to) && this.options.hasOnStageActivity && !this.options.hasOnStageActivity(to, context)) {
            throw new Error(`${to} has not been dispatched, so nobody would answer. Ask Director (logox) instead.`);
          }
          sendInput.message = formatQuestionEnvelope(context.ownerId, sendInput.message);
        }
        if (!isBroadcast && !isDirector(to) && !this.options.member(to)) {
          throw new Error('Unknown or unavailable collaboration target: ' + to);
        }
        // An inform needs no answer, so an idle recipient keeps it in its inbox until it next works.
        const passive = !sendInput.wake && !asking;
        const peer = {from: context.ownerId, summary: sendInput.summary};
        const note = formatPeerEnvelope({kind: 'message', ...peer}, sendInput.message);
        const post = this.options.post;

        // A reply still wakes the Director: it asked as the coordinator and waits for the answer.
        if (!isBroadcast && isDirector(to) && !isDirector(context.ownerId) && passive && sendInput.type !== 'reply' && post) {
          await post(to, note, context.ownerId, context);
          return {role: 'tool' as const, callId: call.id, name: call.name, text: storedForDirector(!!this.options.getActiveTask?.(to)), isError: false};
        }
        if (!isBroadcast && isDirector(to) && !isDirector(context.ownerId) && this.options.coordinate) {
          await this.options.coordinate(call.id, sendInput.message, sendInput.summary, context);
          return {role: 'tool' as const, callId: call.id, name: call.name,
            text: 'Assistance request admitted for Director coordination. No in-flight request or process was cancelled.', isError: false};
        }
        if (isBroadcast) {
          const targets = (this.options.members?.() ?? ['techne', 'kalon', 'aletheia']).filter(id => id !== context.ownerId);
          const broadcast = formatPeerEnvelope({kind: 'broadcast', ...peer}, sendInput.message);
          const delivered: string[] = [], stored: string[] = [];
          for (const target of targets) {
            const running = !!this.options.getActiveTask?.(target);
            if (isDirector(target) && passive && post) {await post(target, broadcast, context.ownerId, context); (running ? delivered : stored).push(target); continue;}
            if (isDirector(target) && this.options.coordinate) {await this.options.coordinate(call.id + ':broadcast', sendInput.message, sendInput.summary, context); delivered.push(target); continue;}
            const injected = running && this.options.injectMessage &&
              await this.options.injectMessage(target, sendInput.message, context.ownerId, sendInput.summary, sendInput.mode);
            if (injected) {delivered.push(target); continue;}
            if (this.options.hasOnStageActivity && !this.options.hasOnStageActivity(target, context)) continue;
            if (passive && post) {await post(target, broadcast, context.ownerId, context); stored.push(target); continue;}
            this.options.enqueue(target, broadcast, context.ownerId, {
              rootActivityId: context.rootActivityId ?? context.activityId,
              parentActivityId: context.activityId,
              inputKind: 'collaboration',
            });
            delivered.push(target);
          }
          return {role: 'tool' as const, callId: call.id, name: call.name, text: broadcastReceipt(delivered, stored), isError: false};
        }

        // An active recipient receives the message in its running context instead of a queued card.
        const active = this.options.getActiveTask?.(to);
        if (active && this.options.injectMessage) {
          const mode = sendInput.mode ?? 'queue';
          const injected = await this.options.injectMessage(to, sendInput.message, context.ownerId, sendInput.summary, mode);
          if (injected) {
            const actionDesc = mode === 'interrupt' ? 'interrupted and injected' : 'delivered';
            return {
              role: 'tool' as const,
              callId: call.id,
              name: call.name,
              text: `Successfully ${actionDesc} message into active task of ${to} without creating a new card.`,
              isError: false,
            };
          }
        }

        if (sendInput.mode === 'interrupt' && this.options.interrupt) {
          const interrupted = this.options.interrupt(to, sendInput.message, context.ownerId, sendInput.summary);
          if (interrupted) {
            return {role: 'tool' as const, callId: call.id, name: call.name, text: `Successfully interrupted ${to} and injected message into its active activity without queueing.`, isError: false};
          }
        }

        // Target is off-stage: peers cannot dispatch an off-stage actor without Director
        const isOffStage = !isDirector(context.ownerId) && this.options.hasOnStageActivity && !this.options.hasOnStageActivity(to, context);
        if (isOffStage) {
          if (passive && post) {
            await post(to, note, context.ownerId, context);
            return {role: 'tool' as const, callId: call.id, name: call.name, text: storedOffStage(to), isError: false};
          }
          if (this.options.coordinate) {
            await this.options.coordinate(call.id + ':offstage:' + to, sendInput.message, `Peer message to off-stage ${to}: ${sendInput.summary || ''}`, context);
            return {
              role: 'tool' as const,
              callId: call.id,
              name: call.name,
              text: `Recipient ${to} has not been dispatched by Director; message routed to Director Logox for coordination.`,
              isError: false,
            };
          }
          return {
            role: 'tool' as const,
            callId: call.id,
            name: call.name,
            text: `Recipient ${to} has not been dispatched by Director and cannot be awakened by a peer.`,
            isError: true,
          };
        }

        const channelId = randomUUID();
        const receipt = `Delivered message to ${to}.`;
        const delivery = {
          owner: to,
          source: context.ownerId,
          prompt: note,
        };
        records.push({
          id: channelId,
          sessionId: context.sessionId,
          activityId: context.activityId,
          requester: context.ownerId,
          target: to,
          reason: sendInput.summary ? sendInput.summary.slice(0, 2000) : sendInput.message.slice(0, 100),
          status: 'closed',
          messages: [{from: context.ownerId, text: sendInput.message.slice(0, 2000), activityId: context.activityId}],
          relatedActivities: [],
        });
        context.signal.throwIfAborted();
        await this.options.journal.saveCollaborations(context.sessionId, records);
        context.signal.throwIfAborted();
        // The Director's informs are instructions, so they start work; a teammate's inform waits in the idle recipient's inbox.
        if (passive && !isDirector(context.ownerId) && post) {
          await post(to, note, context.ownerId, context);
          return {role: 'tool' as const, callId: call.id, name: call.name, text: storedForIdle(to), isError: false};
        }
        try {
          const taskTitle = sendInput.summary?.trim() || `Rework from ${context.ownerId}`;
          const handle = this.options.enqueue(delivery.owner, delivery.prompt, delivery.source, {
            rootActivityId: context.rootActivityId ?? context.activityId,
            parentActivityId: context.activityId,
            inputKind: 'collaboration',
            taskTitle,
            authorization: context.reviewMessages?.().filter(message => message.role === 'user').map(message => message.text).slice(-8) ?? context.authorization ?? [],
          });
          this.deliveries.set(channelId, [...this.deliveries.get(channelId) ?? [], handle]);
          const remove = () => {
            const remaining = (this.deliveries.get(channelId) ?? []).filter(item => item !== handle);
            if (remaining.length) this.deliveries.set(channelId, remaining); else this.deliveries.delete(channelId);
          };
          void handle.done.then(remove, remove);
        } catch (error) {
          for (const record of records) if (record.id === channelId) record.status = 'interrupted';
          await this.options.journal.saveCollaborations(context.sessionId, records);
          throw error;
        }
        return {role: 'tool' as const, callId: call.id, name: call.name, text: receipt, isError: false};
      } catch (error) {
        return {role: 'tool' as const, callId: call.id, name: call.name, text: error instanceof Error ? error.message : 'Collaboration delivery failed', isError: true};
      }
    });
    this.tail = operation.then(() => {}, () => {});
    return operation;
  }
  private update(change: (record: CollaborationRecord) => void): Promise<void> {
    const operation = this.tail.then(async () => {
      const records = await this.options.journal.collaborations(this.options.sessionId);
      records.forEach(change);
      await this.options.journal.saveCollaborations(this.options.sessionId, records);
    });
    this.tail = operation.catch(() => {});
    return operation;
  }
  settle(activityId: string, status: string): Promise<void> {
    if (status === 'completed') return Promise.resolve();
    return this.update(record => {
      if ((record.activityId === activityId || record.relatedActivities?.includes(activityId) || record.messages.some(message => message.activityId === activityId)) && ['pending', 'approved', 'closed'].includes(record.status)) {
        record.status = 'closed';
        for (const handle of this.deliveries.get(record.id) ?? []) handle.cancel();
        this.deliveries.delete(record.id);
      }
    });
  }
  recover(): Promise<void> {
    return this.update(record => {if (['pending', 'approved'].includes(record.status)) record.status = 'interrupted';});
  }
}
