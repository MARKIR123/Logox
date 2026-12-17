import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import type {ModelMessage, ModelRequest, ModelTurn, Provider, ToolCall} from '../runtime/messages.js';
import {modelKey} from '../context/cost.js';
import type {AutomaContextSignal, Step} from '../runtime/contracts.js';
import {estimateRequest} from '../context/budget.js';
import {validateToolCall, formatToolValidationError, canonicalToolName, type ToolResult} from '../tools/tools.js';
import {extractDiscoveredToolNames, resolveToolLoad} from '../tools/discovery.js';
import {loadToolsSchema} from '../tools/protocol/LoadToolsTool/LoadToolsTool.js';
import {diagnoseToolError, failureDisposition} from '../tools/diagnostics.js';
import {invalidToolJson, PERMISSION_DENIED, toolArgumentsObject, toolUnavailable} from '../tools/tool-errors.js';
import {toolProgressFingerprint} from './execution-recovery.js';
import {isReadOnlyTool} from '../tools/catalog.js';
import {normalizeToolInput} from '../tools/normalize.js';
import {sendMessageSchema} from '../tools/coordination/SendMessageTool/SendMessageTool.js';
import {AUTOMA_TOOL_NAME} from '../tools/orchestration/AutomaTool/prompt.js';
import {ledgerEffects} from '../tools/facts.js';
import {outputForCall, settleToolResults, TurnOutputBudget} from './scratchpad.js';
import {TOOL_CANCELLED_TEXT, DIRECTOR_INTERRUPTED_TOOL_TEXT, USER_INTERRUPTED_TOOL_TEXT} from '../prompts/runtime/interruption.js';
import {automaContextNote, LOOP_STOP_ERROR} from '../prompts/runtime/recovery.js';
import {readContinuation} from '../tools/ReadTool/prompt.js';
import {READ_UNCHANGED_STUB} from '../prompts/runtime/file-changes.js';
import {baseCardTitle} from '../tools/ui-format.js';
import {earlierIdenticalRead, readDigest} from './read-reuse.js';
import type {Prepared, ReadyRequest} from './request.js';
import type {AgentRun} from './run.js';

/** The tool result for a call cut off by a stop: names the user or the Director, else the generic fallback. */
export function interruptedToolText(reason: 'user' | 'shutdown' | 'interrupted' | 'director_cancel' | undefined, fallback: string): string {
  return reason === 'user' ? USER_INTERRUPTED_TOOL_TEXT : reason === 'director_cancel' ? DIRECTOR_INTERRUPTED_TOOL_TEXT : fallback;
}

export const TRUNCATED_LIMIT_TEXT = 'This call was not executed: the response hit the output token limit before tool calls finished. Reissue smaller, complete calls.';
export const TRUNCATED_ARGS_TEXT = 'This call was not executed: tool arguments were incomplete or invalid JSON. Reissue complete tool calls.';
export const TRUNCATED_ABNORMAL_TEXT = 'This call was not executed: the model response did not end normally. Reissue complete tool calls.';

/** Specific unexecuted reason and disposition for a call inside a truncated or abnormally ended batch. */
export function truncatedCallResult(turn: Pick<ModelTurn, 'stop'>, call: ToolCall): ToolResult {
  if (turn.stop === 'length') return {text: TRUNCATED_LIMIT_TEXT, isError: true, disposition: 'skipped'};
  try {
    const parsed: unknown = JSON.parse(call.arguments);
    if (!parsed || typeof parsed !== 'object') return {text: TRUNCATED_ARGS_TEXT, isError: true, disposition: 'error'};
  } catch {
    return {text: TRUNCATED_ARGS_TEXT, isError: true, disposition: 'error'};
  }
  return {text: TRUNCATED_ABNORMAL_TEXT, isError: true, disposition: 'skipped'};
}

/** Short human-readable summary of the first invalid call in a voided batch, for sibling results and muted TUI cards. */
export function voidBatchCulprit(calls: readonly ToolCall[], schemaErrors: ReadonlyMap<string, Pick<SchemaError, 'text'>>): {readonly label: string; readonly name: string; readonly reason: string} {
  const failing = calls.find(call => schemaErrors.has(call.id));
  const raw = failing ? schemaErrors.get(failing.id)!.text : '';
  const name = failing ? canonicalToolName(failing.name) ?? failing.name : 'another tool';
  const label = failing ? baseCardTitle(failing) : name;
  const cleaned = raw
    .replace(/^Parameter validation failed for tool `[^`]+`:\s*/i, '')
    .replace(/^The required parameter\(s\)\s+(`[^`]+`(?:,\s*`[^`]+`)*)\s+is missing\.?/i, (_m, params: string) => 'missing ' + params.replaceAll('`', ''))
    .replace(/^Unexpected parameter\(s\)\s+(`[^`]+`(?:,\s*`[^`]+`)*)\s+provided\.?/i, (_m, params: string) => 'unexpected ' + params.replaceAll('`', ''))
    .split(/\.\s+Details:|\r?\n/)[0]!.trim().replace(/\.+$/, '');
  const reason = cleaned.length > 80 ? cleaned.slice(0, 79).trimEnd() + '…' : cleaned || 'invalid arguments';
  return {label, name, reason};
}

export interface ToolBatch {
  readonly ready: ReadyRequest;
  readonly prepared: Prepared | undefined;
  readonly request: ModelRequest;
  readonly turn: ModelTurn;
  readonly thinkingId: string;
  readonly truncated: boolean;
  /** The provider object that answered `request`; a fork of one of this batch's calls sends to it. */
  readonly provider: Provider;
}

/** Whether the batch stopped a loop or was answered with the restriction text. */
export interface ToolBatchResult {
  readonly repeatLimit: boolean;
  readonly refused: boolean;
}

/** Gives every call a unique id: a missing or repeated one is replaced. */
export function uniqueCallIds(calls: ToolCall[]): void {
  const ids = new Set<string>();
  for (const call of calls) {
    if (!call.id || ids.has(call.id)) call.id = randomUUID();
    ids.add(call.id);
  }
}

/** A tool that only observes cannot leave partial side effects, so a batch of them keeps its valid calls. */
function observationOnly(run: AgentRun, call: ToolCall): boolean {
  return isReadOnlyTool(call.name) && !run.options.extraTools?.some(tool => tool.name.toLowerCase() === call.name.toLowerCase());
}

interface SchemaError {readonly text: string; readonly plain?: true}

/** Availability and argument checks for a complete batch; the message per call id is the reason it cannot run. */
async function validateBatch(run: AgentRun, ready: ReadyRequest, calls: readonly ToolCall[], nested = false): Promise<Map<string, SchemaError>> {
  const {options} = run;
  const schemaErrors = new Map<string, SchemaError>();
  const current = options.requestBase ? await options.requestBase(run.context, {capabilities: ready.assembly.capabilities, history: run.messages, validationOnly: true}) : ready.instruction;
  for (const call of calls) {
    if (nested && current.refuseTools) {schemaErrors.set(call.id, {text: current.refuseTools}); continue;}
    const canonical = canonicalToolName(call.name);
    const eligible = current.pool?.some(item => item.definition.name.toLowerCase() === (canonical ?? call.name).toLowerCase()) ?? true;
    const callableNow = current.tools.some(tool => tool.name.toLowerCase() === (canonical ?? call.name).toLowerCase());
    if (!eligible || (!callableNow && !(nested && current.pool))) {
      schemaErrors.set(call.id, {text: toolUnavailable(call.name, current.tools.map(tool => tool.name), eligible)});
      continue;
    }
    // tools.call can address a deferred contract directly, but only within both actor pools.
    const candidates = nested && ready.instruction.pool ? ready.instruction.pool.map(item => item.definition) : ready.base.tools;
    const toolMatch = candidates.find(tool =>
      tool.name.toLowerCase() === call.name.toLowerCase() ||
      (canonical && canonicalToolName(tool.name) === canonical)
    );
    if (!toolMatch) {
      schemaErrors.set(call.id, {text: toolUnavailable(call.name, ready.base.tools.map(tool => tool.name))});
      continue;
    }
    const extra = options.extraTools?.find(tool =>
      tool.name.toLowerCase() === call.name.toLowerCase() ||
      (canonical && canonicalToolName(tool.name) === canonical)
    );
    try {
      if (extra) {
        let decoded: unknown;
        try {decoded = JSON.parse(call.arguments);} catch {schemaErrors.set(call.id, {text: invalidToolJson(call.name)}); continue;}
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          schemaErrors.set(call.id, {text: toolArgumentsObject(decoded)}); continue;
        }
        const args = normalizeToolInput(canonical ?? call.name, decoded);
        const check = z.fromJSONSchema(extra.parameters).safeParse(args);
        if (!check.success) {
          const text = formatToolValidationError(canonical ?? call.name, check.error.issues, args) ?? check.error.message;
          schemaErrors.set(call.id, {text, ...(canonical === 'Plan' ? {plain: true} : {})});
          continue;
        }
      } else {
        const check = validateToolCall(call);
        if (!check.valid) {
          schemaErrors.set(call.id, {text: check.error, ...(check.plain ? {plain: true as const} : {})});
          continue;
        }
      }
    } catch (e) {
      schemaErrors.set(call.id, {text: e instanceof Error ? e.message : String(e)});
      continue;
    }
  }
  return schemaErrors;
}

/** Both provider and Script calls arrive here after validating against the actor's current contracts. */
async function dispatch(run: AgentRun, call: ToolCall, toolContext: AgentRun['context']): Promise<ToolResult> {
  const {options} = run;
  const canonical = canonicalToolName(call.name);
  const matchedExtra = options.extraTools?.find(tool =>
    tool.name.toLowerCase() === call.name.toLowerCase() ||
    (canonical && canonicalToolName(tool.name) === canonical)
  );
  if (matchedExtra && options.executeExtra) {
    if (!run.approvalHandled.has(call.name) && !run.approvalHandled.has(matchedExtra.name)) {
      if (!await options.tools.authorizeExtension(call, toolContext)) return {text: PERMISSION_DENIED, isError: true, disposition: 'denied'};
      toolContext.startTool?.();
    }
    return options.executeExtra(call, toolContext);
  }
  return options.tools.execute(call, toolContext);
}

/**
 * Validates and runs one business tool batch, then stores the results in model order.
 * A truncated batch executes nothing; a batch with an invalid call is void unless every call only observes; a restricted request answers every call with its restriction.
 * Calls still without a result when the batch ends early are completed as interrupted.
 */
export async function runToolBatch(run: AgentRun, batch: ToolBatch): Promise<ToolBatchResult> {
  const {options, steps} = run;
  const {ready, prepared, request, turn, thinkingId, truncated, provider} = batch;
  const {instruction} = ready;
  const refusal = instruction.refuseTools;
  const calls = turn.message.toolCalls ?? [];
  const schemaErrors = !truncated && !refusal ? await validateBatch(run, ready, calls) : new Map<string, SchemaError>();
  const voidBatch = schemaErrors.size > 0 && calls.some(call => !observationOnly(run, call));

  const reasoning = turn.message.reasoning || options.store.getSnapshot().messages.find(message => message.id === thinkingId)?.text;
  const stored: Extract<ModelMessage, {role: 'assistant'}> = truncated ? {...turn.message, toolsExcluded: true, ...(reasoning ? {reasoning} : {})} : {...turn.message, ...(reasoning ? {reasoning} : {})};
  await run.persist(stored, steps.get(thinkingId));
  // What `Automa` forks from: this turn's request exactly as it was sent, and the assistant message exactly as it was just stored (never rebuilt).
  const parentTurn = {request, message: stored, provider, model: prepared ? modelKey(prepared.model.identity) : ''};
  if (prepared) options.context?.observe(run.context, request, truncated ? {...turn, stop: 'other'} : turn, prepared.model);
  // The same conditions `execute` below answers with an error before running anything; marks the stored result for the request projection.
  const neverRan = (call: ToolCall) => truncated || !!refusal || schemaErrors.has(call.id) || voidBatch;
  const completed = new Set<string>();
  const budget = new TurnOutputBudget();
  let repeatLimit = false;
  run.pacing.beginBatch();
  const signalPolicy = !refusal && !truncated && !run.context.via && ready.definitions.some(tool => tool.name === AUTOMA_TOOL_NAME)
    ? options.automaContextPolicy?.(run.context) : undefined;
  let requestTokens = turn.usage?.input || undefined;
  run.repeat.beginReply();
  const toolIds = new Map(calls.map(call => [call.id, steps.tool(call,
    instruction.pool?.find(item => item.definition.name === (canonicalToolName(call.name) ?? call.name))?.metadata.terminalVisibility)]));
  try {
    const execute = async (call: ToolCall): Promise<ToolResult> => {
      const context = run.context;
      if (refusal && !truncated) return {text: refusal, isError: true, disposition: 'error'};
      if (truncated) return truncatedCallResult(turn, call);
      const invalid = schemaErrors.get(call.id);
      if (invalid) {
        if (invalid.plain) return {text: invalid.text, isError: true, disposition: 'error'};
        const detail = invalid.text.startsWith('Parameter validation failed') ? invalid.text : 'Parameter validation failed for tool `' + call.name + '`: ' + invalid.text;
        return {text: detail.replace(/\.*$/, '') + (voidBatch
          ? '. To prevent partial side effects, the whole batch was not executed. Submit the corrected call and any other still-needed calls.'
          : '. The other read-only calls in this batch ran. Fix the arguments and reissue only this call.'), isError: true, disposition: 'error'};
      }
      if (voidBatch) {
        const culprit = voidBatchCulprit(calls, schemaErrors);
        return {text: `Skipped: blocked by ${culprit.label} (${culprit.reason}). To prevent partial side effects, this tool was not executed. Fix ${culprit.name} and reissue complete calls.`, isError: true, disposition: 'skipped'};
      }
      context.signal.throwIfAborted();
      context.report('Running tool', call.name);
      const canonical = canonicalToolName(call.name);
      const id = toolIds.get(call.id)!;
      const waiting = async <T>(reason: string, operation: () => Promise<T>): Promise<T> => {
        const resume = steps.wait(id, reason); try {return await operation();} finally {resume();}
      };
      const toolContext = {...context, parentTurn, callId: call.id, onOffload: () => options.onOffload?.(context.ownerId, context.activityId), startTool: () => steps.start(id), wait: (reason: string) => steps.wait(id, reason),
        reportSwarm: (swarm: NonNullable<Step['swarm']>) => steps.swarm(id, swarm),
        autoReviewed: (verdict: NonNullable<Step['auto']>) => steps.autoReview(id, verdict),
        reportBriefCheck: (status: Step['briefCheck']) => steps.briefCheck(id, status),
        permission: (input: Parameters<typeof context.permission>[0]) => waiting('Awaiting permission', () => context.permission(input)),
        ...context.askPermission ? {askPermission: (input: Parameters<typeof context.permission>[0]) => waiting('Awaiting permission', () => context.askPermission!(input))} : {},
        ask: (input: Parameters<typeof context.ask>[0]) => waiting('Awaiting answer', () => context.ask(input))};
      if (canonical === 'LoadTools') {
        const result = resolveToolLoad(loadToolsSchema.parse(JSON.parse(call.arguments)), instruction.pool ?? [], extractDiscoveredToolNames(run.messages));
        const receipt = result.unavailable.length ? {...result, next: 'Use an offered tool or pass exact names from the current tool catalog in names.'} : result;
        return {text: JSON.stringify(receipt), isError: false, discoveredTools: [...result.loaded, ...result.alreadyLoaded]};
      }
      if (canonical === 'Script') {
        return dispatch(run, call, {...toolContext,
          // Script times overlapping approval waits as a union and owns the children's clocks.
          permission: context.permission, ...(context.askPermission ? {askPermission: context.askPermission} : {}),
          reportScript: children => steps.script(id, children),
          scriptTool: async (child, nested) => {
            const error = (await validateBatch(run, ready, [child], true)).get(child.id);
            if (error) return {text: error.text, isError: true, disposition: 'error'};
            nested.signal.throwIfAborted();
            return dispatch(run, child, nested);
          },
        });
      }
      return dispatch(run, call, toolContext);
    };
    for (let start = 0; start < calls.length && !repeatLimit;) {
      let end = start + 1;
      if (!truncated && !voidBatch && observationOnly(run, calls[start]!)) while (end < calls.length && observationOnly(run, calls[end]!)) end++;
      for (let offset = start; offset < end && !repeatLimit; offset += run.concurrency) {
        run.context.signal.throwIfAborted();
        const group = calls.slice(offset, Math.min(end, offset + run.concurrency));
        // Wait for all started tools to finish, then save in model order; cancellation will not leave background processes.
        const results = await Promise.allSettled(group.map(async call => {
          const context = run.context;
          const id = toolIds.get(call.id)!;
          try {
            const rawResult = await execute(call);
            const result = diagnoseToolError(call, rawResult);
            const sent = (canonicalToolName(call.name) ?? call.name) === 'SendMessage' && !result.isError ? sendMessageSchema.safeParse(normalizeToolInput('SendMessage', JSON.parse(call.arguments))) : undefined;
            if (sent?.success && sent.data.type === 'reply') run.asks.answer(context.sessionId, context.ownerId, sent.data.to);
            if (sent?.success && sent.data.type === 'withdraw') run.asks.withdraw(context.activityId, sent.data.to);
            if (sent?.success && sent.data.type === 'ask') {
              run.asks.open({sessionId: context.sessionId, from: context.ownerId, fromActivityId: context.activityId, to: sent.data.to,
                label: (sent.data.summary || sent.data.message).replace(/\s+/g, ' ').slice(0, 120)});
              // The call is done once delivered; "awaiting reply" is a card summary derived from the conversation, not a running step.
              steps.finish(id, context.signal.aborted ? 'cancelled' : 'completed', call.name + '\n' + result.text);
              return result;
            }
            steps.finish(id, context.signal.aborted ? 'cancelled' : result.isError ? 'failed' : 'completed', call.name + '\n' + result.text,
              failureDisposition(result), result.planOutline, result.denial, result.facts);
            return result;
          } catch (error) {
            const rawErr: ToolResult = {text: context.signal.aborted ? 'Tool cancelled.' : String(error), isError: true};
            const result = diagnoseToolError(call, rawErr);
            steps.finish(id, context.signal.aborted ? 'cancelled' : 'failed', call.name + '\n' + (context.signal.aborted ? 'Tool cancelled.' : result.text));
            throw error;
          }
        }));
        const finals = group.map((call, index) => {
          const settled = results[index]!;
          const settledResult: ToolResult = settled.status === 'fulfilled' ? settled.value : diagnoseToolError(call, {text: run.context.signal.aborted ? TOOL_CANCELLED_TEXT : String(settled.reason), isError: true});
          // A deliberate stop says who stopped it; other cancellations keep the plain text.
          const result: ToolResult = run.context.signal.aborted && settledResult.isError && settledResult.text === TOOL_CANCELLED_TEXT
            ? {...settledResult, text: interruptedToolText(run.context.stopReason?.(), TOOL_CANCELLED_TEXT)} : settledResult;
          return result;
        });
        // Images get files, oversized results are offloaded, and the turn's total is capped, all decided once here and stored.
        const settledOutputs = await settleToolResults(finals.map((result, index) => outputForCall(group[index]!, result)),
          options.cwd, run.context.sessionId, run.context.ownerId, budget.allowance(group.length, calls.length - offset - group.length));
        for (let index = 0; index < group.length; index++) {
          const call = group[index]!, result = finals[index]!, output = settledOutputs[index]!;
          if (output.file) options.onOffload?.(run.context.ownerId, run.context.activityId);
          const step = steps.get(toolIds.get(call.id)!);
          const read = result.facts?.read;
          let readRef: Extract<ModelMessage, {role: 'tool'}>['readRef'];
          // Observe undecorated results in model order so notes cannot become part of a signature.
          let text = output.text;
          let signal: AutomaContextSignal | undefined;
          if (!neverRan(call)) {
            const unchanged = run.repeat.readNote(call, result);
            // The same range, word for word, is still in the request the model last saw: point at it instead of sending it again.
            const earlier = unchanged && !result.isError && !result.images?.length && output.text === result.text
              ? earlierIdenticalRead(ready.request.messages, call, result.text, options.cwd) : undefined;
            if (earlier && read?.kind === 'text') {
              text = READ_UNCHANGED_STUB + (read.nextOffset ? readContinuation(read.nextOffset) : '');
              readRef = {callId: earlier, digest: readDigest(result.text), length: text.length};
            }
            else if (unchanged) text += '\n' + unchanged;
            const looping = run.repeat.loopNote(call, result, run.directorWaiting());
            const failed = run.repeat.failureNote(call, result);
            if (looping) text += '\n\n' + looping;
            if (failed) text += '\n\n' + failed;
            if (options.onRepeatLimit && run.repeat.atStopLimit) repeatLimit = true;
            if (result.workspaceWrite) run.pacing.reset();
            else if (signalPolicy && !run.context.signal.aborted && !run.directorWaiting()) {
              const name = canonicalToolName(call.name);
              const eligible = !result.isError && (name === 'Read' || name === 'Glob' || name === 'Grep') ||
                result.observedOnly && (name === 'Shell' || call.name === 'mcp');
              if (eligible) signal = run.pacing.observe(text, signalPolicy, () => requestTokens ??= estimateRequest(request));
              if (signal?.mode === 'on') text += '\n\n' + automaContextNote(signal.tokens);
            }
          }
          budget.charge(text);
          const toolMessage: ModelMessage = {
            role: 'tool', callId: call.id, name: call.name,
            text, isError: result.isError, ...ledgerEffects(result),
            ...(result.discoveredTools ? {discoveredTools: result.discoveredTools} : {}),
            ...(result.changedFiles?.length ? {changedFiles: result.changedFiles} : {}),
            ...(read ? {read} : {}), ...(readRef ? {readRef} : {}),
            ...(output.images ? {images: output.images} : {}),
            ...(neverRan(call) ? {unexecuted: true as const} : {}),
          };
          // Live cards still have the original result; only replay receives the index/reference.
          const facts = result.facts;
          const replay = readRef && read?.kind === 'text' ? {...facts, read: {...read, reused: true as const}}
            : output.file && facts?.command ? {...facts, command: {...facts.command, indexed: true as const}}
            : output.file && (read || facts?.search) ? {...facts, indexed: true as const} : undefined;
          await run.persist(toolMessage, signal || replay || result.programRuns ? {...step,
            ...(replay ? {facts: replay} : {}), ...(result.programRuns ? {programRuns: result.programRuns} : {}),
            ...(signal ? {automaContextSignal: signal} : {})} : step);
          const fingerprint = !truncated && !schemaErrors.size ? toolProgressFingerprint(call, result) : undefined;
          if (fingerprint) await run.observeProgress(fingerprint);
          completed.add(call.id);
        }
      }
      start = end;
    }
  } finally {
    for (const call of calls) if (!completed.has(call.id)) {
      const text = repeatLimit ? LOOP_STOP_ERROR : interruptedToolText(run.context.stopReason?.(), 'Tool execution was interrupted before a complete result was obtained.');
      const step = steps.finish(toolIds.get(call.id)!, 'cancelled', call.name + '\n' + text);
      await run.persist({role: 'tool', callId: call.id, name: call.name, text, isError: true,
        ...(repeatLimit ? {unexecuted: true as const} : {})}, step);
    }
  }
  return {repeatLimit, refused: !!refusal && !truncated};
}
