import {z} from 'zod';
import {readFactSchema} from '../tools/facts.js';
import {runtimeContextMessageSchema} from './context-updates.js';
import type {ThinkingEffort} from '../config/model-preferences.js';

/** `path` is the file the image lives in on disk (decided when the image enters history); it is never sent to a provider. */
export const imageBlockSchema = z.strictObject({data: z.string(), mimeType: z.string(), path: z.string().optional()});
export type ImageBlock = z.infer<typeof imageBlockSchema>;
export const toolCallSchema = z.object({id: z.string(), name: z.string(), arguments: z.string(), kind: z.literal('tool-search').optional()});
export type ToolCall = z.infer<typeof toolCallSchema>;
/** Display provenance only. Absent or mixed sources cannot supply a trusted summary heading. */
export const reasoningSourceSchema = z.enum(['summary', 'reasoning', 'unknown']);
export type ReasoningSource = z.infer<typeof reasoningSourceSchema>;
/** Once a response mixes sources, no later part can restore title eligibility. */
export function mergeReasoningSource(previous: ReasoningSource | undefined, next: ReasoningSource): ReasoningSource {
  return previous && previous !== next ? 'unknown' : next;
}
export const modelMessageSchema = z.discriminatedUnion('role', [
  runtimeContextMessageSchema,
  z.object({role: z.literal('user'), text: z.string(), images: z.array(imageBlockSchema).optional()}),
  z.object({role: z.literal('assistant'), text: z.string(), reasoning: z.string().optional(), reasoningSource: reasoningSourceSchema.optional(),
    contextExcluded: z.literal(true).optional(),
    reasoningCutoff: z.literal(true).optional(),
    toolsExcluded: z.literal(true).optional(),
    memoryOnly: z.literal(true).optional(),
    /** The text is a tool call the provider returned as plain text: it executed nothing and is never a delivery (kept in history so the model can reissue it). */
    textToolCall: z.literal(true).optional(),
    signature: z.string().optional(), toolCalls: z.array(toolCallSchema).optional()}),
  z.object({role: z.literal('tool'), text: z.string(), callId: z.string(), name: z.string(), isError: z.boolean(),
    discoveredTools: z.array(z.string()).readonly().optional(), images: z.array(imageBlockSchema).optional(),
    /** Workspace files a foreground Shell command changed, as the runtime saw them (`src/tools/ShellTool/workspace-diff.ts`); ledger only, never sent. */
    changedFiles: z.array(z.string()).readonly().optional(),
    /** Ledger-only facts, independent of model receipt wording and output budgeting. */
    fileWritten: z.literal(true).optional(), exitCode: z.number().int().optional(),
    /** The range and reuse proof stay on the ledger, never encoded in a model receipt. */
    read: readFactSchema.optional(),
    readRef: z.strictObject({callId: z.string(), digest: z.string(), length: z.number().int().positive()}).optional(),
    /** The call failed before it could run (invalid arguments, voided batch, truncated arguments, unknown tool, restricted tools). Ledger and projection only; never sent to a provider. */
    unexecuted: z.literal(true).optional()}),
]);
export type ModelMessage = z.infer<typeof modelMessageSchema>;
/**
 * Usage of one model turn, stored on the ledger entry of that turn's assistant message (never on the message
 * itself, so request digests stay unchanged). `input` includes cache tokens, as providers report it. `cost` is in `currency`
 * and present only when a price was known when the turn was recorded.
 */
export const turnUsageSchema = z.strictObject({
  input: z.number().finite().nonnegative(), output: z.number().finite().nonnegative(),
  reasoning: z.number().finite().nonnegative().optional(),
  cacheRead: z.number().finite().nonnegative(), cacheWrite: z.number().finite().nonnegative(),
  cacheWrite1h: z.number().finite().nonnegative().optional(),
  estimated: z.literal(true).optional(),
  provider: z.string(), model: z.string(),
  cost: z.number().finite().nonnegative().optional(), currency: z.string().optional(),
});
export type TurnUsage = z.infer<typeof turnUsageSchema>;
export type ToolDiscoveryProtocol = 'none' | 'anthropic' | 'openai-responses';
export interface ToolDefinition {name: string; description: string; parameters: Record<string, unknown>; deferLoading?: true}
export interface ProviderCapabilities {
  toolDiscovery: ToolDiscoveryProtocol;
  runtimeInstructions: 'meta-user' | 'system' | 'developer';
  caching: 'none' | 'anthropic' | 'automatic' | 'openai-key';
  /** The API binds replayed thinking to the exact earlier messages, so nothing sent before may be removed. */
  appendOnlyHistory?: boolean;
  /** First retry after a reasoning cutoff: add a user turn to continue, or omit the fragment and add a reminder. */
  reasoningCutoffRecovery?: 'continue' | 'remind';
}
export interface ModelRequest {
  system: string;
  messages: readonly ModelMessage[];
  tools: readonly ToolDefinition[];
  toolDiscovery?: Exclude<ToolDiscoveryProtocol, 'none'>;
  maxTokens?: number;
  /** Allows `maxTokens` on this single request to exceed the default cap up to the model's known output capacity (used by cutoff escalation). */
  maxTokensOverride?: true;
  thinking?: false;
  /** Explicit request thinking effort. Unset uses the model's configured effort. */
  thinkingEffort?: ThinkingEffort;
  supportsVision?: boolean;
  stream?: boolean;
  /** Stable per session and actor; sent as `prompt_cache_key` where the provider's `caching` capability is `openai-key`. */
  cacheKey?: string;
  /** Anthropic-style cache lifetime: the actor's own `cache_retention` (`actor`) beats the model's setting, which beats the role default (`role`). */
  cacheRetention?: {actor?: 'short' | 'long'; role: 'short' | 'long'};
  /** Cache keep-alive replay or harvest fork: never stored in history; only labels the request dump and the fingerprint. */
  purpose?: 'keepalive' | 'harvest';
  /** Directory that receives the serialized request body when `LOGOX_DUMP_REQUESTS=1`. */
  dumpDir?: string;
  /** Where the always-on request fingerprint (`providers/fingerprint.ts`) is appended; absent when `kernel.request_fingerprints` is off or the caller is not an actor turn. */
  fingerprint?: RequestFingerprintTarget;
}
export interface RequestFingerprintTarget {
  /** `<session state>/requests/<actor>.fingerprints.jsonl` */
  file: string;
  ownerId: string;
  activityId?: string;
  /** `task` unless the request says otherwise; a cache keep-alive replay is always `keepalive`. */
  purpose?: string;
}
export interface ModelTurn {
  message: Extract<ModelMessage, {role: 'assistant'}>;
  stop: 'complete' | 'tools' | 'length' | 'other';
  /** Set by `src/kernel/turn-refine.ts` on a turn whose tool calls were recovered from reply text: how many. Never persisted (the message carries the calls). */
  recovered?: number;
  /** Set by `src/kernel/turn-refine.ts` when the visible reply was only runtime text the model repeated (already stripped from `message.text`). Never persisted. */
  echo?: true;
  /** Locally interrupted after streamed reasoning reached the configured limit. */
  softCutoff?: true;
  /** `cacheWrite1h` is the part of `cacheWrite` stored with the 1-hour lifetime, when the provider reports it. */
  usage?: {input: number; output: number; reasoning?: number | undefined; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number | undefined; estimated?: true | undefined};
}
/** `tool` reports a tool call whose arguments are still streaming: `chars` is the accumulated argument length so far, `target` its file path once that has arrived. */
export type Delta = {kind: 'text' | 'reasoning'; text: string; reasoningSource?: ReasoningSource} | {kind: 'tool'; name: string; chars: number; target?: string};
export interface Provider {
  readonly capabilities?: ProviderCapabilities;
  resolveCapabilities?(signal: AbortSignal): Promise<ProviderCapabilities>;
  respond(request: ModelRequest, onDelta: (delta: Delta) => void, signal: AbortSignal): Promise<ModelTurn>;
  /** What a cache keep-alive needs to know about this exact request; undefined when its cache needs none or cannot be replayed cheaply. */
  cacheProfile?(request: ModelRequest, signal: AbortSignal): Promise<CacheProfile | undefined>;
}
export interface CacheProfile {
  /** Lifetime of the entry the request wrote or read. */
  ttlMs: number;
  /** Same body with `maxTokens: 1` keeps the cached prefix and its thinking configuration. */
  replayable: boolean;
}
/**
 * Request projection: drops an assistant turn none of whose calls ran, with its results, once a later turn executed a call or delivered a final answer.
 * While no such later turn exists everything stays visible. A turn that also said something to the user is kept, and no assistant message is ever rewritten.
 * Pure and order-only, so later requests stay byte-stable.
 */
export function withoutAnsweredUnexecuted<T extends ModelMessage>(messages: readonly T[]): T[] {
  const dropped = new Set<number>();
  let answered = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || message.contextExcluded || message.toolsExcluded) continue;
    const calls = message.toolCalls ?? [];
    if (!calls.length) {
      if (message.text.trim() && !message.textToolCall) answered = true;
      continue;
    }
    const segment: number[] = [];
    for (let next = index + 1; next < messages.length && messages[next]!.role !== 'assistant'; next++) segment.push(next);
    const results = new Map<string, boolean>();
    for (const at of segment) {
      const result = messages[at]!;
      if (result.role === 'tool') results.set(result.callId, result.unexecuted === true);
    }
    if (calls.some(call => results.get(call.id) === false)) answered = true;
    else if (answered && !message.text.trim() && calls.every(call => results.get(call.id) === true)) {
      dropped.add(index);
      for (const at of segment) {
        const result = messages[at]!;
        if (result.role === 'tool' && calls.some(call => call.id === result.callId)) dropped.add(at);
      }
    }
  }
  return dropped.size ? messages.filter((_, index) => !dropped.has(index)) : [...messages];
}
/** The result a tool call with no recorded result gets in a request (an interrupted run); a fixed sentence the echo guard (`src/kernel/echo-guard.ts`) recognises. */
export const UNEXECUTED_CALL_TEXT = 'The previous run was interrupted and this tool has no complete result. Re-check the current state before deciding the next step.';
const withoutSource = new WeakMap<ModelMessage, ModelMessage>();
/** Repairs the request view only; the raw ledger and already-executed tools are unchanged. */
export function normalizeMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const output: ModelMessage[] = [], pending = new Map<string, ToolCall>(), excludedCalls = new Set<string>();
  const unpaired: ModelMessage[] = [];
  const closeBatch = () => {
    for (const call of pending.values()) output.push({role: 'tool', callId: call.id, name: call.name, text: UNEXECUTED_CALL_TEXT, isError: true});
    pending.clear();
    output.push(...unpaired); unpaired.length = 0;
  };
  for (const message of messages) {
    if (message.role === 'assistant' && message.contextExcluded) continue;
    if (message.role === 'assistant' && message.toolsExcluded) {
      closeBatch();
      for (const call of message.toolCalls ?? []) excludedCalls.add(call.id);
      if (message.text.trim()) output.push({role: 'assistant', text: message.text,
        ...(message.reasoning ? {reasoning: message.reasoning} : {}), ...(message.signature ? {signature: message.signature} : {})});
      continue;
    }
    if (message.role === 'tool') {
      if (excludedCalls.has(message.callId)) continue;
      if (pending.delete(message.callId)) output.push(message);
      else unpaired.push({role: 'user', text: '[Unpaired tool record, for reference only; does not mean it was re-executed]\n' + message.name + '\n' + message.text});
      continue;
    }
    closeBatch();
    // Records left by an interrupted thinking phase stay readable in the UI but must not be replayed as empty assistant messages.
    if (message.role === 'assistant' && !message.text && !message.toolCalls?.length && !(message.reasoningCutoff && message.reasoning)) continue;
    if (message.role === 'assistant' && message.reasoningSource) {
      // UI provenance stays in the ledger, not the request or its digest.
      let clean = withoutSource.get(message);
      if (!clean) {
        const {reasoningSource: _, ...input} = message;
        clean = input;
        if (Object.isFrozen(message)) withoutSource.set(message, Object.freeze(clean));
      }
      output.push(clean);
    } else output.push(message);
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) {excludedCalls.delete(call.id); pending.set(call.id, call);}
  }
  closeBatch();
  return output;
}
/** Fill in results for an interrupted batch; recovery records only the failure and never replays file or command side effects. */
export function repairToolResults(messages: readonly ModelMessage[]): Extract<ModelMessage, {role: 'tool'}>[] {
  const pending = new Map<string, ToolCall>();
  for (const message of messages) {
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) pending.set(call.id, call);
    if (message.role === 'tool') pending.delete(message.callId);
  }
  return [...pending.values()].map(call => ({role: 'tool', callId: call.id, name: call.name, text: UNEXECUTED_CALL_TEXT, isError: true}));
}
