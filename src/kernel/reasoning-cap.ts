import {DEFAULT_REASONING_SOFT_CAP} from '../config/config.js';
import {estimateRequest, textTokenWeight} from '../context/budget.js';
import {REASONING_CUTOFF_CONTINUE, REASONING_CUTOFF_REMINDER, REASONING_CUTOFF_RETRY, REASONING_CUTOFF_RETRY_WITH_FIRST_NOTE, REASONING_CUTOFF_RETRY_WITH_NOTE} from '../prompts/runtime/recovery.js';
import {createRuntimeContextMessage} from '../runtime/context-updates.js';
import type {Delta, ModelRequest, ModelTurn, Provider, ProviderCapabilities} from '../runtime/messages.js';

/** Caps each reply's streamed reasoning before the model answers or starts a tool call. */
export async function respondWithReasoningCap(provider: Pick<Provider, 'respond'>, request: ModelRequest, emit: (delta: Delta) => void,
  signal: AbortSignal, cap = DEFAULT_REASONING_SOFT_CAP): Promise<ModelTurn> {
  if (cap === 0) return provider.respond(request, emit, signal);
  const local = new AbortController();
  const combined = AbortSignal.any([signal, local.signal]);
  let reasoning = '', tokens = 0, beganAnswer = false;
  const turn = await provider.respond(request, delta => {
    if (combined.aborted) return;
    emit(delta);
    if (delta.kind !== 'reasoning') beganAnswer = true;
    else if (!beganAnswer) {
      reasoning += delta.text;
      tokens += textTokenWeight(delta.text);
      if (tokens >= cap) local.abort();
    }
  }, combined).catch(error => {
    if (!local.signal.aborted || signal.aborted) throw error;
    return undefined;
  });
  signal.throwIfAborted();
  if (!local.signal.aborted) return turn!;
  const estimated = Math.ceil(tokens);
  return {
    stop: 'length',
    softCutoff: true,
    message: {role: 'assistant', text: '', reasoning, reasoningCutoff: true},
    usage: turn?.usage ? {...turn.usage, reasoning: turn.usage.reasoning ?? estimated}
      : {input: estimateRequest(request), output: estimated, reasoning: estimated, estimated: true},
  };
}

/** The original request is only extended, so a cut can continue without rebuilding its prompt. */
export function reasoningRetry(request: ModelRequest, partial: ModelTurn['message'], cuts: number, activityId: string,
  recovery?: ProviderCapabilities['reasoningCutoffRecovery']) {
  if (cuts > 2) return undefined;
  const remindOnFirst = recovery === 'remind';
  const remindNow = cuts === (remindOnFirst ? 1 : 2);
  const continueNow = cuts === 1 && recovery === 'continue';
  const note = remindNow ? createRuntimeContextMessage('reminder', REASONING_CUTOFF_REMINDER, {slot: 'reasoning-cutoff', activityId})
    : continueNow ? createRuntimeContextMessage('reminder', REASONING_CUTOFF_CONTINUE, {slot: 'reasoning-continue', activityId}) : undefined;
  const notice = cuts === 2 ? REASONING_CUTOFF_RETRY_WITH_NOTE : remindOnFirst ? REASONING_CUTOFF_RETRY_WITH_FIRST_NOTE : REASONING_CUTOFF_RETRY;
  // This fast path extends the wire request directly, bypassing normalizeMessages.
  const {reasoningSource: _, ...continuation} = partial;
  return {request: {...request, messages: [...request.messages, continuation, ...(note ? [note] : [])]}, note, notice};
}
