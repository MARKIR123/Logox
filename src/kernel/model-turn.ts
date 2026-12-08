import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {FALLBACK_CAPABILITIES} from '../providers/capabilities.js';
import {ProviderError, isProviderInterruption, isProviderTimeout, retryDiagnostic} from '../providers/http.js';
import type {Delta, ModelRequest, ModelTurn, Provider} from '../runtime/messages.js';
import {extractNarration} from '../runtime/narration.js';
import {perf} from '../runtime/perf.js';
import {FINGERPRINT_VERSION, appendFingerprint} from '../providers/fingerprint.js';
import type {ReadyRequest} from './request.js';
import type {AgentRun} from './run.js';
import {refineTurn} from './turn-refine.js';
import {DEFAULT_REASONING_SOFT_CAP} from '../config/config.js';
import {estimateRequest, textTokenWeight} from '../context/budget.js';

/** Card step note on a turn whose tool call was recovered from reply text. */
const TEXT_CALL_RECOVERED_STEP_NOTE = 'Tool call written as text was run as a real call.';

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
const retryIn = (hintedMs: number | undefined) => hintedMs === undefined ? '' : ' in ' + Math.ceil(hintedMs / 1000) + 's';

/** Concise display cause for a retried provider attempt (`stream interrupted (ECONNRESET)`, `HTTP 429 rate limited`, etc.). */
export function retryReason(error: unknown): string {
  if (!(error instanceof ProviderError)) return error instanceof Error ? error.message.split('\n')[0]!.slice(0, 100) : 'request failed';
  if (isProviderTimeout(error)) return 'request timed out';
  const d = error.diagnostic;
  if (d?.phase === 'stream') return 'stream interrupted' + (d.code ? ' (' + d.code + ')' : '');
  if (d?.phase === 'connection') return 'connection failed' + (d.code ? ' (' + d.code + ')' : '');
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
    let streamedText = '';
    let streamNarrationExtracted = false;
    const cap = taskModel?.reasoningSoftCap() ?? DEFAULT_REASONING_SOFT_CAP;
    const thinking = taskModel?.thinking();
    const localAbort = new AbortController();
    const signal = AbortSignal.any([run.context.signal, localAbort.signal]);
    let softCapTripped = false;
    let reasoningWeight = 0;
    let beganAnswer = false;
    const guardTracker = run.thinkingGuard.beginTurn({
      effort: request.thinkingEffort ?? thinking?.effort,
      levels: thinking?.levels,
      enabled: !state.closing,
      onAbort: () => {localAbort.abort();},
    });
    try {
      usedProvider = taskModel?.provider() ?? options.provider();
      options.keepAlive?.wake(run.context);
      requestedAt = Date.now();
      options.context?.meter(run.context).recordRequest('task');
      const answered = await usedProvider.respond(request, delta => {
        if (signal.aborted) return;
        if (delta.kind !== 'reasoning') {
          beganAnswer = true;
          guardTracker.onAnswerStart();
        }
        if (delta.kind === 'tool') return draft(delta);
        emitted = true;
        const kind = delta.kind;
        if (state.closing && kind === 'text') return;
        if (kind === 'text' && steps.get(thinkingId).state === 'running') {
          steps.finish(thinkingId, 'completed'); steps.endGroup('completed'); steps.phase('text');
        }
        if (kind === 'text') {
          streamedText += delta.text;
          if (!streamNarrationExtracted && (streamedText.includes('\n') || streamedText.length >= 40)) {
            const early = extractNarration(streamedText);
            if (early) {
              streamNarrationExtracted = true;
              options.store.activities.update(run.context.sessionId, run.context.activityId, {
                progress: {label: early.narration},
              });
            }
          }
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
        if (kind === 'reasoning' && !beganAnswer) {
          guardTracker.onReasoningDelta(delta.text);
          if (cap > 0 && !guardTracker.aborted) {
            reasoningWeight += textTokenWeight(delta.text);
            if (reasoningWeight > cap) {softCapTripped = true; localAbort.abort();}
          }
        }
        if (perf.active) {
          const chunkEnd = performance.now();
          perf.recordStreamChunk(run.context.ownerId + ':' + kind, chunkEnd - chunkStart, delta.text.length, chunkEnd);
        }
      }, signal).catch(error => {
        if (!localAbort.signal.aborted || run.context.signal.aborted) throw error;
        return undefined;
      });
      guardTracker.dispose();
      run.context.signal.throwIfAborted();
      endDraft('completed');
      if (localAbort.signal.aborted) {
        options.store.flush();
        const reasoning = options.store.getSnapshot().messages.find(message => message.id === thinkingId)?.text ?? '';
        let turn: ModelTurn;
        if (guardTracker.aborted) {
          const outcome = guardTracker.commitAbort();
          const turnTokens = guardTracker.turnTokens;
          turn = {
            message: {role: 'assistant', text: '', reasoning, contextExcluded: true},
            stop: 'length',
            ...(outcome?.kind === 'event' ? {thinkingGuard: outcome.event} : {}),
            ...(outcome?.kind === 'exhausted' ? {thinkingGuardExhausted: {tokens: outcome.tokens, ms: outcome.ms}} : {}),
            usage: answered?.usage ?? {input: estimateRequest(request), output: turnTokens, reasoning: turnTokens, estimated: true},
          };
        } else {
          turn = {message: {role: 'assistant', text: '', reasoning, contextExcluded: true}, stop: 'length', ...(softCapTripped ? {softCutoff: true as const} : {}),
            usage: answered?.usage ?? {input: estimateRequest(request), output: Math.ceil(reasoningWeight), estimated: true}};
        }
        state.providerAnswered();
        return {kind: 'turn', turn, request, thinkingId, textId, usedProvider, requestedAt};
      }
      // Calls written as text become real calls and repeated runtime text leaves the reply, before anything is shown as the reply or delivered.
      const turn = refineTurn(answered!, request);
      guardTracker.recordCompleted(turn);
      if (turn !== answered) {
        if (textId) options.store.updateMessage(textId, {text: turn.message.text});
        if (turn.recovered) options.store.updateMessage(thinkingId, {step: {...steps.get(thinkingId), note: TEXT_CALL_RECOVERED_STEP_NOTE}});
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
      guardTracker.dispose();
      endDraft(run.context.signal.aborted ? 'cancelled' : 'failed');
      options.store.flush();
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
        continue;
      }
      const interruption = isProviderInterruption(error);
      const retryable = !run.context.signal.aborted && error instanceof ProviderError && error.retryable && attempt < options.retries;
      const wait = retryable ? retryDelay(error, attempt) : undefined;
      const selection = taskModel?.selection();
      const providerName = selection?.provider;
      const modelName = selection?.model;
      const reason = retryReason(error);
      // The failed attempt ends before anything announces a retry: no snapshot holds a live request clock next to a retry notice.
      let attemptStep: ReturnType<typeof steps.interrupted> | undefined;
      let failedOutput: {text: string; reasoning: string | undefined} | undefined;
      if (retryable && (interruption || !emitted)) {
        const snapshot = options.store.getSnapshot();
        failedOutput = {text: snapshot.messages.find(message => message.id === textId)?.text ?? '', reasoning: snapshot.messages.find(message => message.id === thinkingId)?.text};
        const retryMeta = {attempt: attempt + 1, max: options.retries, reason,
          ...(wait ? {waitMs: wait.hintedMs ?? wait.ms} : {}),
          ...(providerName ? {provider: providerName} : {}),
          ...(modelName ? {model: modelName} : {}),
          ...(failedOutput.text.length ? {partialChars: failedOutput.text.length} : {})};
        attemptStep = steps.interrupted(thinkingId, retryMeta); steps.endGroup('failed');
        // Partial text streamed by a dropped attempt folds into the retry row in the timeline instead of sitting as an orphan reply.
        if (textId && failedOutput.text.trim()) options.store.updateMessage(textId, {droppedByAttempt: thinkingId});
      }
      // Stream drops and HTTP 429/5xx share one in-loop retry path up to `options.retries` (`max_retries`); task-level handoffs keep `actorServices.recovery`.
      const diagnostic = retryable && (interruption || !emitted)
        ? retryDiagnostic(error as ProviderError, {...selection, attempt: attempt + 1, retries: options.retries, streamed: emitted})
        : undefined;
      const retry = retryable && (interruption || !emitted) &&
        await (options.retryProvider?.(run.context, error as ProviderError, diagnostic, attempt + 1, options.retries) ?? Promise.resolve(true));
      if (retry && attemptStep && failedOutput && wait) {
        // A failed attempt is kept for history reading only. Retries reuse the original request and never splice partial replies or run half-received tool arguments.
        if (interruption && emitted) await run.context.record({role: 'assistant', text: failedOutput.text, ...(failedOutput.reasoning ? {reasoning: failedOutput.reasoning} : {}), contextExcluded: true}, attemptStep);
        textId = undefined; emitted = false;
        run.context.report('Network retry', (interruption ? '[Network] ' + (reason[0]!.toUpperCase() + reason.slice(1)) : '[Network] Service unavailable' + ((error as ProviderError).diagnostic?.status ? ' (HTTP ' + (error as ProviderError).diagnostic!.status + ')' : '')) +
          ' · Retrying' + retryIn(wait.hintedMs) + ' (' + (attempt + 1) + '/' + options.retries + ')');
        const resume = steps.reconnecting();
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
      const finalRetry = error instanceof ProviderError && (interruption || attempt > 0)
        ? {attempt: attempt + 1, max: options.retries, reason, ...(providerName ? {provider: providerName} : {}), ...(modelName ? {model: modelName} : {}), ...(text.length ? {partialChars: text.length} : {})}
        : undefined;
      const step = run.context.signal.aborted ? steps.finish(thinkingId, 'cancelled') : (interruption || attempt > 0) ? steps.interrupted(thinkingId, finalRetry) : steps.finish(thinkingId, 'failed');
      if (!run.context.signal.aborted && textId && text.trim() && (interruption || attempt > 0)) options.store.updateMessage(textId, {droppedByAttempt: thinkingId});
      // The store keeps the raw `⏵` line while the reply streams; the ledger never does.
      const partial = extractNarration(text);
      await run.persist({role: 'assistant', text: partial ? partial.cleanText : text, ...(partial ? {stage: partial.narration} : {}), ...(reasoning ? {reasoning} : {}), ...(state.closing ? {memoryOnly: true as const} : {})}, step);
      if (state.closing && !run.context.signal.aborted) {
        if (await run.drainInbox(true)) return {kind: 'rebuild'};
        run.context.signal.throwIfAborted();
        return {kind: 'finished'};
      }
      if (await taskModel?.fallback(error)) {
        run.thinkingGuard.resetRound();
        state.foreignModelSignatures(messages.flatMap(message => message.role === 'assistant' && message.signature ? [message.signature] : []));
        options.context?.meter(run.context).invalidate();
        state.taskModelChanged('The task model changed. Continue from preserved results without replaying completed operations.');
        return {kind: 'rebuild'};
      }
      if (error instanceof ProviderError) error.context = {...taskModel?.selection(), attempts: attempt + 1};
      throw error;
    }
  }
}
