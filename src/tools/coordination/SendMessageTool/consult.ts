import {randomUUID} from 'node:crypto';
import {parseSynopsis} from '../../../context/synopsis.js';
import type {ActorContext} from '../../../actors/ensemble.js';
import {runWorker} from '../../../kernel/worker-run.js';
import {untilSteer} from '../../../runtime/steer.js';
import {builtins} from '../../catalog.js';
import {CONSULT_ANSWER, CONSULT_DENIED, CONSULT_INSTRUCTIONS} from './consult-prompt.js';
import type {ModelTurn, Provider, ToolCall} from '../../../runtime/messages.js';
import type {ToolResult} from '../../types.js';

export interface ConsultOptions {
  cwd: string;
  provider: Provider;
  model: string;
  system: string;
  question: string;
  context: ActorContext;
  execute(call: ToolCall, context: ActorContext): Promise<ToolResult>;
  onRequest?(): void;
  onUsage?(turn: ModelTurn): void;
  forget?(sessionId: string, workerId: string): void;
  timeoutMs?: number;
}

const lookups = ['Read', 'Glob', 'Grep'] as const;
const maxRequests = 3;

/** No Actor or shelf: the caller supplies the model and permission path, never the caller's conversation. */
export async function runConsult(options: ConsultOptions): Promise<string> {
  const {cwd, provider, model, context} = options;
  const {sessionId, ownerId, activityId} = context;
  const workerId = 'consult-' + randomUUID();
  const steer = untilSteer(context);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('Consultation timed out.')), options.timeoutMs ?? 60_000);
  const signal = AbortSignal.any([steer.signal, timeout.signal]);
  const principal: ActorContext = {
    sessionId, ownerId, activityId, signal, history: context.history, authorization: context.authorization,
    ...(context.reviewMessages ? {reviewMessages: context.reviewMessages} : {}),
    via: {label: 'consultation', workerId, grant: {writes: [], exclusive: [], tools: lookups, confineToRoot: true}},
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Consultation only'};},
    permission: context.permission, ...(context.askPermission ? {askPermission: context.askPermission} : {}),
  };
  let requests = 0, inspections = 0;
  try {
    const result = await runWorker<string>({
      cwd, provider, model, sessionId, signal, workerId, cacheKey: workerId, vision: false,
      system: [options.system, CONSULT_INSTRUCTIONS].join('\n\n'), messages: [{role: 'user', text: options.question}],
      tools: lookups.map(name => builtins[name].definition), retries: 0, maxTurns: maxRequests, maxTokens: 4096,
      finalTurnReminder: CONSULT_ANSWER,
      terminal: {name: 'Finish', reminder: CONSULT_ANSWER, alone: CONSULT_ANSWER, accepted: '', plain: text => text,
        settle: () => ({ok: false, text: CONSULT_ANSWER})},
      onRequest() {
        // Cutoff recovery can issue more than one request in the same turn.
        if (++requests > maxRequests) throw new Error('Consultation request limit reached without an answer.');
        options.onRequest?.();
      },
      onUsage: turn => options.onUsage?.(turn),
      async executeCall(call) {
        if (!lookups.some(name => name === call.name)) return {isError: true, disposition: 'denied', text: CONSULT_DENIED};
        if (requests >= maxRequests || ++inspections > 4) return {isError: true, disposition: 'denied', text: CONSULT_ANSWER};
        return options.execute(call, principal);
      },
    });
    signal.throwIfAborted();
    const answer = result.kind === 'finished' ? parseSynopsis(result.value).answer.trim() : '';
    if (!answer) throw new Error('Consultation ended without a plain answer.');
    return answer;
  } finally {
    clearTimeout(timer);
    steer.dispose();
    options.forget?.(sessionId, workerId);
  }
}
