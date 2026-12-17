import {createHash} from 'node:crypto';
import type {ResolvedTool} from '../tools/catalog.js';
import {normalizeMessages, withoutAnsweredUnexecuted, type ModelRequest, type ToolDefinition} from '../runtime/messages.js';
import {FALLBACK_CAPABILITIES, usesAppendOnlyHistory} from '../providers/capabilities.js';
import {ProviderError} from '../providers/http.js';
import {roleCacheRetention} from '../providers/cache.js';
import {omitImages} from '../providers/vision-fallback.js';
import {createRuntimeContextMessage, isBoardUpdate, isTransientContext, recallNotice, withoutAnsweredTransient, type RuntimeContextMessage} from '../runtime/context-updates.js';
import {withoutMemoryOnlyText, withoutSynopses} from '../context/round-memory.js';
import {askOwedWhileWorking, SYNOPSIS_FOLLOW_UP} from '../prompts/runtime/recovery.js';
import {restoreBrokenReadStubs} from './read-reuse.js';
import type {AgentAssembly, AgentRequestBase} from './agent.js';
import type {AgentRun} from './run.js';

/** Model requests an actor may work with an unanswered question before its single working reminder. */
const ASK_WORK_REMINDER_AFTER = 4;

export class UserCancelledError extends Error {
  readonly stopReason = 'user' as const;
  constructor(message = 'Reached this round\'s execution limit; user chose to stop') {
    super(message);
    this.name = 'UserCancelledError';
  }
}

/** One cache route per session and actor, opaque and bounded so no path or name leaves the machine. */
export function promptCacheKey(sessionId: string, ownerId: string): string {
  return 'logox-' + createHash('sha256').update(sessionId + '\0' + ownerId).digest('hex').slice(0, 32);
}

export type RequestInstruction = Omit<AgentRequestBase, 'pool'> & {pool?: readonly ResolvedTool[]};
type ContextManagerPrepare = NonNullable<AgentRun['options']['context']>['prepare'];
export type Prepared = NonNullable<Awaited<ReturnType<ContextManagerPrepare>>>;

export interface ReadyRequest {
  readonly kind: 'ready';
  readonly assembly: AgentAssembly;
  readonly instruction: RequestInstruction;
  /** The tool list exactly as sent (without `$schema`). */
  readonly base: {readonly tools: readonly ToolDefinition[]};
  /** The tools offered in this request. */
  readonly definitions: readonly ToolDefinition[];
  readonly prepared: Prepared | undefined;
  readonly request: ModelRequest;
  readonly appendUpdate: (value: RuntimeContextMessage) => Promise<boolean>;
}

/** Appends a host context message unless the same note is already the latest of its kind and slot. */
export function contextAppender(run: AgentRun, appendOnly: boolean): (value: RuntimeContextMessage, restoreBoard?: boolean) => Promise<boolean> {
  return async (value, restoreBoard = false) => {
    const {context, messages, options} = run;
    const update = value.kind.startsWith('environment-') || value.kind === 'capability-change' ? value : {...value, data: {...value.data, activityId: context.activityId}};
    const board = isBoardUpdate(update);
    const previousIndex = messages.findLastIndex(message => message.role === 'context' && message.kind === update.kind &&
      (board || message.data?.activityId === update.data?.activityId) && (message.data?.slot ?? '') === (update.data?.slot ?? ''));
    const previous = messages[previousIndex];
    if (board && !restoreBoard && previous?.role === 'context' && previous.data?.version === update.data?.version) return false;
    // A transient note the model already answered is no longer in its requests, so the same text may be needed again.
    const dropped = !appendOnly && isTransientContext(update) && messages.slice(previousIndex + 1).some(message => message.role === 'assistant');
    if (previous?.role !== 'context' || dropped || previous.text !== update.text || JSON.stringify(previous.data) !== JSON.stringify(update.data)) {
      context.signal.throwIfAborted();
      await run.persist(update);
      options.contextUpdated?.(context, update);
      const recalled = recallNotice(update);
      if (recalled) options.store.message(context.sessionId, context.ownerId, 'user', recalled.text, {activityId: context.activityId, source: 'system', inputKind: 'collaboration', notice: recalled.notice});
      return true;
    }
    return false;
  };
}

/**
 * Builds the next request: instruction, context updates and request-only notes, budgeted projection and cache fields.
 * `rebuild` means input arrived meanwhile and the caller must start over.
 */
export async function prepareRequest(run: AgentRun, buildInstruction: (assembly: AgentAssembly) => Promise<RequestInstruction>,
  waitNotices: readonly {readonly id: string; readonly text: string}[]): Promise<ReadyRequest | {readonly kind: 'rebuild'}> {
  const {options, state, messages, taskModel} = run;
  const context = run.context;
  const activeProvider = taskModel?.provider() ?? options.provider();
  const assembly: AgentAssembly = {capabilities: await activeProvider.resolveCapabilities?.(context.signal) ?? activeProvider.capabilities ?? FALLBACK_CAPABILITIES, history: messages};
  const instruction = await buildInstruction(assembly);
  if (state.iterationsSpent(options.iterations)) {
    const outcome = await context.ask({kind: 'question', title: 'Continue this task?', questions: [{
      id: 'continue', header: 'Iterations', question: 'Reached ' + options.iterations + ' model round trips. Continue?',
      options: [{id: 'yes', label: 'Continue', description: 'Add another budget quota of round trips.'}, {id: 'no', label: 'Stop', description: 'Keep current results and end task.'}],
    }]});
    if (outcome.status !== 'answered' || outcome.response.kind !== 'question' ||
      outcome.response.answers.continue?.type !== 'option' || outcome.response.answers.continue.optionId !== 'yes') {
      throw new UserCancelledError();
    }
    state.iterationsExtended();
  }
  // Refused tools stay in the request (the cache prefix starts with the tool list); calls to them are answered with an error instead.
  const definitions = instruction.tools;
  const visionEnabled = typeof options.supportsVision === 'function' ? options.supportsVision() : (options.supportsVision ?? true);
  const appendOnly = usesAppendOnlyHistory(assembly.capabilities);
  const appendUpdate = contextAppender(run, appendOnly);
  for (const update of 'contextUpdates' in instruction ? instruction.contextUpdates ?? [] : []) await appendUpdate(update);
  for (const notice of waitNotices) {
    await appendUpdate(createRuntimeContextMessage('task-state', notice.text, {slot: 'wait-' + notice.id}));
    options.store.message(context.sessionId, context.ownerId, 'notice', notice.text, {activityId: context.activityId});
  }
  // Files this actor had read or written that someone else changed: one compact note per request, before the budgeted projection.
  const fileChanges = await options.tools.fileChanges?.(context.sessionId, context.ownerId, context.activityId);
  if (fileChanges) await appendUpdate(createRuntimeContextMessage('task-state', fileChanges, {slot: 'file-changes'}));
  for (const ask of run.asks.owed(context.sessionId, context.ownerId)) {
    if (state.owedSeen(ask.id) === ASK_WORK_REMINDER_AFTER) await appendUpdate(createRuntimeContextMessage('reminder', askOwedWhileWorking(ask.from, ask.label), {slot: 'owed-' + ask.id}));
  }
  if (state.recovery) await appendUpdate(createRuntimeContextMessage('reminder', state.recovery));
  if (state.closing) await appendUpdate(createRuntimeContextMessage('finalizer', SYNOPSIS_FOLLOW_UP));
  const base = {system: instruction.system,
    ...(instruction.toolDiscovery ? {toolDiscovery: instruction.toolDiscovery} : {}),
    // Tool fields and validation are unchanged; omits the draft-version URL repeated in every schema.
    tools: definitions.map(tool => {const {$schema: _, ...parameters} = tool.parameters; return {...tool, parameters};})};
  const prepare = () => options.context?.prepare(context, base, context.signal, false, undefined, appendOnly, state.cutoffMaxTokens);
  let prepared = await prepare();
  // A prior activity's card can be in the journal but absent from this projection after a fold.
  // Re-budget only on that boundary, not on every match or every tool step.
  const board = instruction.contextUpdates?.find(isBoardUpdate);
  if (board && prepared && !prepared.request.messages.some(m => m.role === 'context' && m.data?.slot === board.data?.slot && m.data?.version === board.data?.version)) {
    if (await appendUpdate(board, true)) prepared = await prepare();
  }
  if (await run.drainInbox()) return {kind: 'rebuild'};
  if (taskModel && prepared && prepared.model.identity !== taskModel.model().identity) {
    throw new ProviderError('Task model and context budget identity mismatch; wire ContextManager.model to TaskModels.model');
  }
  const initialProjection = prepared?.request ?? {...base, messages};
  // Hiding synopses, answered reminders, answered never-executed turns and old finalizer notes saves tokens, but on an append-only protocol it is a history edit.
  const projected = {...initialProjection, messages: [...normalizeMessages(appendOnly ? initialProjection.messages : withoutSynopses(withoutMemoryOnlyText(withoutAnsweredUnexecuted(withoutAnsweredTransient(initialProjection.messages)))))
    .filter(message => appendOnly || message.role !== 'context' || message.kind !== 'finalizer' || state.closing && message.data?.activityId === context.activityId)
    // Sessions saved before snapshots stopped being stored still hold old copies; removing them is itself a history edit where that matters.
    .filter(message => appendOnly || message.role !== 'context' || message.data?.slot !== 'director-facts')]};
  // A signature belongs only to the model that produced it; keep the full ledger and tool pairing, and do not replay old signed thinking on a switched request.
  // A task model whose vision mark is false never receives an image: each one becomes a line of text saying why. Resolved per request, so a model switch applies at once.
  const selected = taskModel?.selection();
  const blind = selected && options.tools.marks?.vision(selected.provider, selected.model) === false ? omitImages(projected.messages, selected.provider + '/' + selected.model, 'actor') : undefined;
  const restored = await restoreBrokenReadStubs(blind?.messages ?? projected.messages, options.cwd);
  const sendable = restored.map(message => {
    if (message.role !== 'tool' || (!message.read && !message.readRef)) return message;
    const {read: _read, readRef: _ref, ...receipt} = message;
    return receipt;
  });
  const sendsImages = visionEnabled && !blind;
  let request: ModelRequest = state.foreignSignatures.size ? {...projected, supportsVision: sendsImages, messages: sendable.map(message =>
    message.role === 'assistant' && message.signature && state.foreignSignatures.has(message.signature)
      ? {role: 'assistant' as const, text: message.text, ...(message.toolCalls ? {toolCalls: message.toolCalls} : {})} : message)} : {...projected, supportsVision: sendsImages, messages: sendable};
  const dumpDir = options.requestDumpDir?.(context);
  const fingerprintFile = options.requestFingerprintFile?.(context);
  const cutoffFields = {
    ...(state.cutoffMaxTokens !== undefined ? {maxTokensOverride: true as const, ...(!prepared ? {maxTokens: state.cutoffMaxTokens} : {})} : {}),
  };
  request = {...request, ...cutoffFields, cacheKey: promptCacheKey(context.sessionId, context.ownerId),
    cacheRetention: {role: roleCacheRetention(context.ownerId), ...(instruction.cacheRetention ? {actor: instruction.cacheRetention} : {})}, ...(dumpDir ? {dumpDir} : {}),
    ...(fingerprintFile ? {fingerprint: {file: fingerprintFile, ownerId: context.ownerId, activityId: context.activityId, purpose: 'task'}} : {})};
  return {kind: 'ready', assembly, instruction, base, definitions, prepared, request, appendUpdate};
}
