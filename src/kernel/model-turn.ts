import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {FALLBACK_CAPABILITIES} from '../providers/capabilities.js';
import {ProviderError, isProviderInterruption, isProviderOutage, isProviderTimeout} from '../providers/http.js';
import {createRuntimeContextMessage} from '../runtime/context-updates.js';
import {MODEL_FAILURE_MARKER} from '../prompts/runtime/interruption.js';
import {mergeReasoningSource, type Delta, type ModelRequest, type ModelTurn, type Provider, type ReasoningSource} from '../runtime/messages.js';
import {perf} from '../runtime/perf.js';
import {formatRetryNotice, retryDiagnostic, retryFailureReason, retryNoticeReason, type RetryInfo} from '../runtime/retry-notice.js';
import {FINGERPRINT_VERSION, appendFingerprint} from '../providers/fingerprint.js';
import type {ReadyRequest} from './request.js';
import type {AgentRun} from './run.js';
import {refineTurn} from './turn-refine.js';
import {respondWithReasoningCap} from './reasoning-cap.js';

/** The self-heal detail of a turn whose tool call was recovered from reply text. */
const TEXT_CALL_RECOVERED_DETAIL = 'A tool call written as text was run as a real call';

/** A drafting update reaches the store when the call grew by this many characters or this many milliseconds passed (or its tool or target changed). */
const DRAFT_CHARS_STEP = 1024, DRAFT_MS_STEP = 250;

/** Longest single wait a gateway's own cooldown hint may impose, jitter included. */
export const MAX_HINTED_WAIT_MS = 120_000;
/** Spread added on top of a stated cooldown so concurrent actors do not return at the same instant. */
const HINT_JITTER_MS = 500;
/**
 * How long to wait before retry number `attempt + 1`. The normal schedule is 500 ms doubling up to 30 s; a temporary error that states its own wait
 * (`Retry-After`, or text like "Cooldown wait 27s", read into `diagnostic.retryAfterMs` by `providerFailure()`) waits at least that long plus a little
 * jitter, never less than the schedule and never more than `MAX_HINTED_WAIT_MS`. `hintedMs` is set only when the hint decides the wait.
 */
export function retryDelay(error: unknown, attempt: number, random = Math.random): {readonly ms: number; readonly hintedMs: number | undefined} {
  const backoff = Math.min(30_000, 500 * 2 ** attempt);
  const stated = error instanceof ProviderError ? error.diagnostic?.retryAfterMs : undefined;
  if (stated === undefined || !(stated > backoff)) return {ms: backoff, hintedMs: undefined};
  const hinted = Math.min(MAX_HINTED_WAIT_MS, stated);
  return {ms: Math.min(MAX_HINTED_WAIT_MS, hinted + Math.floor(random() * HINT_JITTER_MS)), hintedMs: hinted};
}
/** Concise display cause for a retried provider attempt (`stream interrupted (ECONNRESET)`, `HTTP 429 rate limited`, etc.). */
export function retryReason(error: unknown): string {
  if (!(error instanceof ProviderError)) return error instanceof Error ? error.message.split('\n')[0]!.slice(0, 100) : 'request failed';
  if (isProviderTimeout(error)) return 'request timed out';
  const d = error.diagnostic;
  if (d?.phase === 'stream') return 'stream interrupted' + (d.code ? ' (' + d.code + ')' : '');
  if (d?.phase === 'connection') return 'connection failed' + (d.code ? ' (' + d.code + ')' : '');
  // A failure the stream itself reported after HTTP 200 (`overloaded_error`, `response.failed`): "HTTP 200" alone would read as success.
  if (d?.status === 200) return 'stream error' + (d.code ? ' (' + d.code + ')' : '');
  if (d?.status === 429) return 'HTTP 429 rate limited';
  if (d?.status === 529) return 'HTTP 529 overloaded';
  if (d?.status !== undefined) return 'HTTP ' + d.status + ' service unavailable';
  return error.message.replace(/^\[Network\]\s*/i, '').split('\n')[0]!.slice(0, 100);
}

/** What one request came to: a turn, or an instruction to the loop. */
export type ModelTurnResult =
  | {readonly kind: 'turn'; readonly turn: ModelTurn; readonly request: ModelRequest; readonly thinkingId: string; readonly textId: string | undefined;
    readonly usedProvider: Provider; readonly requestedAt: number}
  /** Build the request again: input arrived, the tools changed, images were downgraded or the task model was replaced. */
  | {readonly kind: 'rebuild'}
  /** The closing follow-up failed after the answer was delivered: the round is complete. */
  | {readonly kind: 'finished'};

/** A queued human task belongs to the next round. Never read its text into the current request. */
export function hasQueuedInput({context, options}: AgentRun): boolean {
  return options.store.getSnapshot().pending.some(item => !item.restored && item.sessionId === context.sessionId && item.ownerId === context.ownerId);
}

/** Only the optional follow-up may yield. Do not abort the activity or seal the inbox here. */
function watchClosingInput(run: AgentRun) {
  const local = new AbortController();
  const check = () => {if (hasQueuedInput(run) || run.context.hasPendingInbox?.()) local.abort();};
  const stopQueue = run.options.store.subscribeTo(['pending'], check);
  const stopInbox = run.context.subscribeInbox?.(check);
  check();
  return {signal: AbortSignal.any([run.context.signal, local.signal]), stop() {stopQueue(); stopInbox?.();}};
}

/**
 * The ledger marker after a reply that a model failure (not a stop) cut off: the partial reply stays readable for the next round, and this says it is
 * unfinished and that nothing in it ran. Request-visible like a deliberate stop marker (`actors/ensemble.ts:stopNotice`); never sent for a cancel.
 */
export function modelFailureNotice(activityId: string) {
  return createRuntimeContextMessage('interruption', MODEL_FAILURE_MARKER, {activityId, slot: 'interruption', by: 'model'});
}

/** Sends one request with retries, backoff and streaming display. Persists the partial reply when the request fails for good. */
export async function requestTurn(run: AgentRun, ready: ReadyRequest): Promise<ModelTurnResult> {
  const {options, state, steps, taskModel, messages} = run;
  const {instruction, appendUpdate} = ready;
  let request = ready.request;
  let emitted = false, textId: string | undefined;
  let thinkingId = steps.thinking();
  // Tool arguments can stream for minutes with no text or reasoning; the running step shows them as drafting (store writes throttled).
  let draftId: string | undefined, drafted: {tool: string; target: string | undefined; chars: number; at: number} | undefined;
  const draft = (delta: Extract<Delta, {kind: 'tool'}>) => {
    const at = Date.now();
    if (drafted && drafted.tool === delta.name && drafted.target === delta.target && delta.chars - drafted.chars < DRAFT_CHARS_STEP && at - drafted.at < DRAFT_MS_STEP) return;
    drafted = {tool: delta.name, target: delta.target, chars: delta.chars, at};
    let id = thinkingId;
    if (steps.get(id).state !== 'running') id = draftId ??= steps.draftStep(); // prose already closed the thinking step
    steps.drafting(id, {tool: delta.name, ...(delta.target ? {target: delta.target} : {}), chars: delta.chars});
  };
  const endDraft = (end: 'completed' | 'failed' | 'cancelled') => {
    if (draftId && steps.get(draftId).state === 'running') steps.finish(draftId, end);
    draftId = undefined; drafted = undefined;
  };
  let usedProvider: Provider | undefined, requestedAt = 0;
  let burstStartedAt = Date.now();
  state.turnStarted();
  for (let attempt = 0;; attempt++) {
    if (attempt > 0) {
      let changed = await run.drainInbox();
      if (options.requestBase) {
        const retryProvider = taskModel?.provider() ?? options.provider();
        const refreshed = await options.requestBase(run.context, {capabilities: await retryProvider.resolveCapabilities?.(run.context.signal) ?? retryProvider.capabilities ?? FALLBACK_CAPABILITIES, history: messages});
        changed ||= refreshed.system !== instruction.system || JSON.stringify(refreshed.tools) !== JSON.stringify(instruction.tools);
        for (const update of refreshed.contextUpdates ?? []) changed = await appendUpdate(update) || changed;
      }
      if (changed) {
        steps.finish(thinkingId, 'completed'); steps.endGroup('completed');
        return {kind: 'rebuild'};
      }
    }
    let reasoningSource: ReasoningSource | undefined;
    const watch = state.closing ? watchClosingInput(run) : undefined;
    const signal = watch?.signal ?? run.context.signal;
    try {
      signal.throwIfAborted();
      usedProvider = taskModel?.provider() ?? options.provider();
      options.keepAlive?.wake(run.context);
      requestedAt = Date.now();
      options.context?.cacheClock.refresh(run.context, requestedAt);
      options.context?.meter(run.context).recordRequest('task');
      const response = await respondWithReasoningCap(usedProvider, request, delta => {
        if (signal.aborted) return;
        if (delta.kind === 'tool') return draft(delta);
        emitted = true;
        const kind = delta.kind;
        if (kind === 'reasoning' && delta.text) {
          // Only publish provenance transitions; keep the existing throttle on chunks.
          const next = mergeReasoningSource(reasoningSource, delta.reasoningSource ?? 'unknown');
          if (next !== reasoningSource) {
            reasoningSource = next;
            options.store.updateMessage(thinkingId, {reasoningSource});
          }
        }
        if (state.closing && kind === 'text') return;
        if (kind === 'text' && steps.get(thinkingId).state === 'running') {
          steps.finish(thinkingId, 'completed'); steps.endGroup('completed'); steps.phase('text');
        }
        let id = kind === 'text' ? textId : thinkingId;
        if (!id) {
          id = options.store.message(run.context.sessionId, run.context.ownerId, 'assistant', '', {
            activityId: run.context.activityId, ...(kind === 'reasoning' ? {kind: 'thinking' as const} : {}),
          });
          if (kind === 'text') textId = id;
        }
        const chunkStart = perf.active ? performance.now() : 0;
        options.store.appendMessage(id, delta.text);
        if (perf.active) {
          const chunkEnd = performance.now();
          perf.recordStreamChunk(run.context.ownerId + ':' + kind, chunkEnd - chunkStart, delta.text.length, chunkEnd);
        }
      }, signal, taskModel?.reasoningSoftCap());
      signal.throwIfAborted();
      endDraft('completed');
      // A local cutoff may have only streamed chunks. Conversely a non-streaming provider may only set the final source.
      const finalSource = response.message.reasoningSource;
      const source = finalSource ? mergeReasoningSource(reasoningSource, finalSource) : reasoningSource;
      if (source && source !== reasoningSource) options.store.updateMessage(thinkingId, {reasoningSource: source});
      const answered = source && source !== finalSource ? {...response, message: {...response.message, reasoningSource: source}} : response;
      if (answered.softCutoff) {
        options.store.flush();
        state.providerAnswered();
        return {kind: 'turn', turn: answered, request, thinkingId, textId, usedProvider, requestedAt};
      }
      // Calls written as text become real calls and repeated runtime text leaves the reply, before anything is shown as the reply or delivered.
      const turn = refineTurn(answered, request);
      if (turn !== answered) {
        if (textId) options.store.updateMessage(textId, {text: turn.message.text});
        if (turn.recovered) run.state.healing('tool call', TEXT_CALL_RECOVERED_DETAIL, false);
        if (request.fingerprint) {
          const {file, ownerId, activityId} = request.fingerprint;
          appendFingerprint(file, () => JSON.stringify({v: FINGERPRINT_VERSION, kind: 'refined', time: Date.now(), ownerId, ...(activityId ? {activityId} : {}),
            ...(turn.recovered ? {recovered: turn.recovered} : {}), ...(turn.echo ? {echo: 1} : {})}));
        }
      }
      options.store.flush();
      state.providerAnswered();
      return {kind: 'turn', turn, request, thinkingId, textId, usedProvider, requestedAt};
    } catch (error) {
      endDraft(signal.aborted ? 'cancelled' : 'failed');
      options.store.flush();
      // The answer already stands. Never spend task retries, switch model or downgrade images for bookkeeping.
      if (state.closing && !run.context.signal.aborted) {
        const step = steps.finish(thinkingId, signal.aborted ? 'cancelled' : 'failed');
        await run.persist({role: 'assistant', text: '', memoryOnly: true}, step);
        if (await run.holdClose() || await run.drainInbox(true)) return {kind: 'rebuild'};
        run.context.signal.throwIfAborted();
        return {kind: 'finished'};
      }
      if (error instanceof ProviderError && error.diagnostic?.issue === 'too_many_images' && options.context && !run.context.signal.aborted && state.imageRetry()) {
        options.context.downgradeImages(run.context);
        steps.finish(thinkingId, 'failed'); steps.endGroup('failed');
        return {kind: 'rebuild'};
      }
      // The endpoint itself said it cannot stream: the one case that resends the same request without `stream`.
      if (error instanceof ProviderError && error.diagnostic?.issue === 'stream_unsupported' && request.stream !== false && !run.context.signal.aborted) {
        steps.finish(thinkingId, 'failed'); steps.endGroup('failed');
        thinkingId = steps.thinking();
        request = {...request, stream: false};
        textId = undefined; emitted = false;
        burstStartedAt = Date.now();
        continue;
      }
      const interruption = isProviderInterruption(error);
      // A temporary failure the stream reported after output began (`overloaded_error`, `response.failed`) is retried like a dropped stream:
      // a reply that did not finish never runs its tools (`turn-outcome.ts`), and the partial attempt leaves the context below.
      const streamFault = interruption || emitted && isProviderOutage(error);
      const retryable = !run.context.signal.aborted && error instanceof ProviderError && error.retryable && attempt < options.retries;
      const wait = retryable ? retryDelay(error, attempt) : undefined;
      const selection = taskModel?.selection();
      const providerName = selection?.provider;
      const modelName = selection?.model;
      const reason = retryReason(error);
      const retryInfo: RetryInfo | undefined = wait && (streamFault || !emitted) ? {
        attempt: attempt + 1, max: options.retries,
        reason: retryNoticeReason(streamFault ? reason : undefined, (error as ProviderError).diagnostic?.status),
        ...(wait.hintedMs !== undefined ? {waitMs: wait.hintedMs} : {}),
        ...(providerName ? {provider: providerName} : {}), ...(modelName ? {model: modelName} : {}),
      } : undefined;
      // The failed attempt ends before anything announces a retry: no snapshot holds a live request clock next to a retry notice.
      let attemptStep: ReturnType<typeof steps.interrupted> | undefined;
      let failedOutput: {text: string; reasoning: string | undefined} | undefined;
      if (retryInfo && wait) {
        const snapshot = options.store.getSnapshot();
        failedOutput = {text: snapshot.messages.find(message => message.id === textId)?.text ?? '', reasoning: snapshot.messages.find(message => message.id === thinkingId)?.text};
        const retryMeta = {attempt: retryInfo.attempt, max: retryInfo.max, reason,
          waitMs: wait.hintedMs ?? wait.ms,
          ...(providerName ? {provider: providerName} : {}),
          ...(modelName ? {model: modelName} : {}),
          ...(failedOutput.text.length ? {partialChars: failedOutput.text.length} : {}),
          startedAt: burstStartedAt};
        attemptStep = steps.interrupted(thinkingId, retryMeta); steps.endGroup('failed');
        // Keep streamed prose at its reading anchor, marked as interrupted, not as a second delivered answer.
        if (textId && failedOutput.text.trim()) options.store.updateMessage(textId, {droppedByAttempt: thinkingId});
      }
      // Stream drops and HTTP 429/5xx share one in-loop retry path up to `options.retries` (`max_retries`); task-level handoffs keep `actorServices.recovery`.
      const retry = retryInfo && await (options.retryProvider?.(run.context, error as ProviderError,
        retryDiagnostic(error as ProviderError, retryInfo, emitted), {kind: 'retry', ...retryInfo}) ?? Promise.resolve(true));
      if (retry && retryInfo && attemptStep && failedOutput && wait) {
        // A failed attempt is kept for history reading only. Retries reuse the original request and never splice partial replies or run half-received tool arguments.
        if (emitted) await run.context.record({role: 'assistant', text: failedOutput.text, ...(failedOutput.reasoning ? {reasoning: failedOutput.reasoning, reasoningSource} : {}), contextExcluded: true}, attemptStep);
        textId = undefined; emitted = false;
        run.context.report('Network retry', formatRetryNotice(retryInfo));
        const resume = steps.reconnecting(retryInfo);
        try {await delay(wait.ms, undefined, {signal: run.context.signal});} finally {resume();}
        // A retry resends the same request and keeps streaming: a silent non-streaming request is the first thing an idle-cutting intermediary drops.
        thinkingId = steps.thinking();
        continue;
      }
      // Already displayed increments are saved too, so the next round can see output from before the interruption.
      const snapshot = options.store.getSnapshot();
      const text = snapshot.messages.find(message => message.id === textId)?.text ?? '';
      const reasoning = snapshot.messages.find(message => message.id === thinkingId)?.text;
      // A connection that dropped on the last attempt ends it the same way as a retried one, carrying its reason for the final error row.
      const finalRetry = error instanceof ProviderError && (streamFault || attempt > 0)
        ? {attempt: attempt + 1, max: options.retries, reason, ...(providerName ? {provider: providerName} : {}), ...(modelName ? {model: modelName} : {}), ...(text.length ? {partialChars: text.length} : {}), startedAt: burstStartedAt, endedAt: Date.now()}
        : undefined;
      const step = run.context.signal.aborted ? steps.finish(thinkingId, 'cancelled')
        : (streamFault || attempt > 0) ? steps.interrupted(thinkingId, finalRetry, finalRetry ? undefined : retryFailureReason(error))
        : steps.finish(thinkingId, 'failed');
      if (!run.context.signal.aborted && textId && text.trim() && (streamFault || attempt > 0)) options.store.updateMessage(textId, {droppedByAttempt: thinkingId});
      await run.persist({role: 'assistant', text, ...(reasoning ? {reasoning, reasoningSource} : {}), ...(state.closing ? {memoryOnly: true as const} : {})}, step);
      // A cancel has its own stop marker; a failure says the partial reply above is unfinished, so "continue" never reads it as a complete answer.
      if (!run.context.signal.aborted && !state.closing && text.trim()) await run.persist(modelFailureNotice(run.context.activityId));
      if (await taskModel?.fallback(error)) {
        state.foreignModelSignatures(messages.flatMap(message => message.role === 'assistant' && message.signature ? [message.signature] : []));
        options.context?.meter(run.context).invalidate();
        state.taskModelChanged('The task model changed. Continue from preserved results without replaying completed operations.');
        return {kind: 'rebuild'};
      }
      if (error instanceof ProviderError) error.context = {...taskModel?.selection(), attempts: attempt + 1};
      throw error;
    } finally {watch?.stop();}
  }
}
