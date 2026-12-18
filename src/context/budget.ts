import {z} from 'zod';
import {createHash, randomUUID} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import type {ModelMessage, ModelRequest, ModelTurn} from '../runtime/messages.js';
import type {ModelCapacity} from './contracts.js';
import {extractDiscoveredToolNames, retainDiscoveryPairs} from '../tools/discovery.js';
import {runtimeContextText} from '../runtime/context-updates.js';

// Keep the SHA-256 state just before the closing bracket. Only journal-owned, deeply
// immutable snapshots may share this state. Ordinary caller arrays can still change.
const prefixes = new WeakMap<readonly unknown[], ReturnType<typeof createHash>>();

// Recent validated ranges survive a local append, including an old saved fold or context.
// Copy a bounded table, never a parent reference. Independent branches cannot pollute each other.
const ranges = new WeakMap<readonly unknown[], Map<number, string>>();
function remember(entries: readonly unknown[], length: number, hash: string) {
  const table = ranges.get(entries);
  if (!table) return;
  table.delete(length);
  if (table.size >= 8) table.delete(table.keys().next().value!);
  table.set(length, hash);
}
function publishHash(snapshot: readonly unknown[], hash: ReturnType<typeof createHash>, previous?: readonly unknown[]) {
  prefixes.set(snapshot, hash);
  ranges.set(snapshot, new Map(previous && ranges.get(previous)));
  if (previous && prefixes.has(previous)) remember(snapshot, previous.length, digest(previous));
}

function arrayHash(values: readonly unknown[], prefix?: readonly unknown[]) {
  const prior = prefix && prefixes.get(prefix);
  const hash = prior?.copy() ?? createHash('sha256').update('[');
  for (let i = prior ? prefix!.length : 0; i < values.length; i++) {
    if (i) hash.update(',');
    hash.update(JSON.stringify(values[i]) ?? 'null');
  }
  return hash;
}

/** Publish a new immutable journal snapshot, extending the exact JSON digest of its predecessor. */
export function historySnapshot<T>(entries: readonly T[], previous?: readonly T[]): readonly T[] {
  const snapshot = Object.freeze(previous ? [...previous, ...entries] : entries);
  publishHash(snapshot, arrayHash(snapshot, previous), previous);
  return snapshot;
}

export function digest(value: unknown): string {
  if (Array.isArray(value)) return (prefixes.get(value)?.copy() ?? arrayHash(value)).update(']').digest('hex');
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function prefixDigest(entries: readonly unknown[], length: number): string {
  return digest(length === entries.length ? entries : entries.slice(0, length));
}

async function arrayHashAsync(values: readonly unknown[], prefix?: readonly unknown[]) {
  const prior = prefix && prefixes.get(prefix);
  const hash = prior?.copy() ?? createHash('sha256').update('[');
  let nextYield = performance.now() + 3;
  for (let i = prior ? prefix!.length : 0; i < values.length; i++) {
    if (i) hash.update(',');
    hash.update(JSON.stringify(values[i]) ?? 'null');
    if (performance.now() >= nextYield) {await yieldTurn(); nextYield = performance.now() + 3;}
  }
  return hash;
}

export async function historySnapshotAsync<T>(entries: readonly T[], previous?: readonly T[]): Promise<readonly T[]> {
  const snapshot = Object.freeze(previous ? [...previous, ...entries] : entries);
  publishHash(snapshot, await arrayHashAsync(snapshot, previous), previous);
  return snapshot;
}

export async function prefixDigestAsync(entries: readonly unknown[], length: number): Promise<string> {
  const full = length === entries.length;
  const cached = ranges.get(entries)?.get(length);
  if (cached) {remember(entries, length, cached); return cached;}
  const hash = full ? prefixes.get(entries)?.copy() : undefined;
  const result = (hash ?? await arrayHashAsync(full ? entries : entries.slice(0, length))).update(']').digest('hex');
  if (!full && length >= 0 && length < entries.length) remember(entries, length, result);
  return result;
}

export function textTokenWeight(text: string): number {
  if (!/[^\x00-\x7f]/.test(text)) return text.length / 4;
  let tokens = 0;
  for (const char of text) tokens += char.codePointAt(0)! > 0x7f ? 1 : 0.25;
  return tokens;
}
export function estimateText(text: string): number {return Math.ceil(textTokenWeight(text));}
/** Shortens text to at most `budget` estimated tokens (same weights as `estimateText`), ending with an ellipsis when it was cut. Never throws. */
export function truncateToTokens(text: string, budget: number): string {
  const value = text.trim();
  if (estimateText(value) <= budget) return value;
  const room = Math.max(0, budget - 1);
  let tokens = 0, end = 0;
  for (const char of value) {
    tokens += char.codePointAt(0)! > 0x7f ? 1 : 0.25;
    if (Math.ceil(tokens) > room) break;
    end += char.length;
  }
  return value.slice(0, end).trimEnd() + '…';
}
/** Estimated tokens of one image, used by every request estimate and by the request fingerprint sizes. */
export const IMAGE_TOKENS = 1200;
const estimates = new WeakMap<ModelMessage, number>();
export function estimateMessage(message: ModelMessage): number {
  if (!Object.isFrozen(message)) return messageTokens(message);
  const cached = estimates.get(message);
  if (cached !== undefined) return cached;
  const tokens = messageTokens(message);
  estimates.set(message, tokens);
  return tokens;
}
function messageTokens(message: ModelMessage): number {
  if (message.role === 'context') {
    if (message.kind === 'capability-change' && message.data?.baseline === true) return 0;
    return estimateText(runtimeContextText(message)) + 8;
  }
  const images = 'images' in message ? message.images : undefined;
  const textOnly = images?.length ? {...message, images: undefined} : message;
  return estimateText(JSON.stringify(textOnly)) + (images?.length ?? 0) * IMAGE_TOKENS + 8;
}
export function estimateRequest(request: ModelRequest): number {
  const expanded = request.toolDiscovery ? extractDiscoveredToolNames(retainDiscoveryPairs(request.messages, extractDiscoveredToolNames(request.messages))) : undefined;
  const tools = request.toolDiscovery ? request.tools.filter(tool => !tool.deferLoading || expanded!.has(tool.name))
    .map(({deferLoading: _, ...tool}) => tool) : request.tools;
  return estimateText(request.system) + estimateText(JSON.stringify(tools)) + 16 +
    request.messages.reduce((sum, message) => sum + estimateMessage(message), 0);
}
export interface BudgetPolicy {
  reserve_tokens: number; low_watermark_ratio: number; high_watermark_ratio?: number | undefined;
  max_budget_tokens?: number | undefined; target_budget_tokens?: number | undefined;
}
export function watermarks(model: ModelCapacity, policy: BudgetPolicy) {
  const reserve = Math.min(policy.reserve_tokens, Math.floor(model.window / 4));
  const high = Math.min(Math.max(model.window - reserve, Math.floor(model.window * (policy.high_watermark_ratio ?? 0.8))), policy.max_budget_tokens ?? Infinity);
  const low = Math.min(Math.floor(model.window * policy.low_watermark_ratio), policy.target_budget_tokens ?? Infinity, high - 1);
  return {high, low, safety: Math.max(16, Math.min(128, Math.floor(model.window / 32)))};
}
export const usageRecordSchema = z.strictObject({time: z.number().finite().optional(),id: z.string().min(1), model: z.string(), category: z.enum(['task', 'summary', 'approval', 'automa', 'fork', 'keepalive', 'anamnesis', 'harvest', 'web']),
  input: z.number().finite().nonnegative(), output: z.number().finite().nonnegative(),
  reasoning: z.number().finite().nonnegative().optional(),
  estimated: z.literal(true).optional(),
  cacheRead: z.number().finite().nonnegative(), cacheWrite: z.number().finite().nonnegative(),
  /** Part of `cacheWrite` stored with the 1-hour lifetime (billed at 2x instead of 1.25x). */
  cacheWrite1h: z.number().finite().nonnegative().optional()})
  .refine(record => record.cacheRead + record.cacheWrite <= record.input, 'Cache usage cannot exceed total input')
  .refine(record => (record.cacheWrite1h ?? 0) <= record.cacheWrite, 'One-hour cache writes cannot exceed cache writes');
export type UsageRecord = z.infer<typeof usageRecordSchema>;

function requestHeader(request: ModelRequest) {
  return digest({system: request.system, tools: request.tools, ...(request.toolDiscovery ? {toolDiscovery: request.toolDiscovery} : {})});
}

const verified = new WeakSet<object>();
function immutable(value: unknown): boolean {
  if (!value || typeof value !== 'object' || verified.has(value)) return true;
  if (!Object.isFrozen(value) || !Object.values(value).every(immutable)) return false;
  verified.add(value);
  return true;
}

// Keep immutable messages by reference. Only mutable or replaced messages need serialization.
function matchesPrefix(saved: ModelMessage | string, current: ModelMessage): boolean {
  if (saved === current) return true;
  return (typeof saved === 'string' ? saved : JSON.stringify(saved)) === JSON.stringify(current);
}

/** An anchor belongs to the exact model, rules, tool schemas and projected prefix. */
export class TokenMeter {
  private anchor: {identity: string; header: string; messages: (ModelMessage | string)[]; tokens: number} | undefined;
  readonly spent = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0};
  private records: UsageRecord[] = [];
  private readonly requests = new Map<UsageRecord['category'], number>();
  private summaryModel: () => string = () => 'unknown';
  private onCharge: (record: UsageRecord) => void = () => {};
  configureUsage(summaryModel: () => string, onCharge: (record: UsageRecord) => void, restored: readonly UsageRecord[] = []): void {
    this.summaryModel = summaryModel; this.onCharge = onCharge;
    if (this.records.length) throw new Error('Usage can only be restored before the first request');
    for (const record of restored) {this.records.push({...record}); this.add(record);}
  }
  get usageRevision(): number {return this.records.length;}
  usageRecords(): readonly UsageRecord[] {return this.records.map(record => ({...record}));}
  /** Requests attempted in this process, including replies that report no usage. */
  recordRequest(category: UsageRecord['category']): void {this.requests.set(category, (this.requests.get(category) ?? 0) + 1);}
  requestCounts(): ReadonlyMap<UsageRecord['category'], number> {return new Map(this.requests);}
  private add(usage: Pick<UsageRecord, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): void {
    this.spent.input += usage.input; this.spent.output += usage.output;
    this.spent.cacheRead += usage.cacheRead; this.spent.cacheWrite += usage.cacheWrite;
  }
  /** True when the request extends the provider-anchored prefix, so its token count rests on reported usage. */
  anchored(request: ModelRequest, model: ModelCapacity): boolean {
    const anchor = this.anchor;
    if (!anchor || anchor.identity !== model.identity || request.messages.length < anchor.messages.length ||
      requestHeader(request) !== anchor.header) return false;
    return anchor.messages.every((message, index) => matchesPrefix(message, request.messages[index]!));
  }
  estimate(request: ModelRequest, model: ModelCapacity): number {
    const anchor = this.anchor;
    if (anchor && this.anchored(request, model)) {
      return anchor.tokens + request.messages.slice(anchor.messages.length)
        .reduce((sum, message) => sum + estimateMessage(message), 0);
    }
    return estimateRequest(request);
  }
  chargeUsage(usage: ModelTurn['usage'], model = this.summaryModel(), category: UsageRecord['category'] = 'summary'): void {
    if (!usage || !Number.isFinite(usage.input + usage.output) || usage.input < 0 || usage.output < 0) return;
    const cacheRead = usage.cacheRead ?? 0, cacheWrite = usage.cacheWrite ?? 0;
    if (![cacheRead, cacheWrite].every(value => Number.isFinite(value) && value >= 0) || cacheRead + cacheWrite > usage.input) return;
    const oneHour = usage.cacheWrite1h ?? 0;
    if (!Number.isFinite(oneHour) || oneHour < 0 || oneHour > cacheWrite) return;
    const reasoning = usage.reasoning;
    const record = {id: randomUUID(), model, category, input: usage.input, output: usage.output, cacheRead, cacheWrite,
      ...(reasoning !== undefined && Number.isFinite(reasoning) && reasoning >= 0 ? {reasoning} : {}),
      ...(usage.estimated ? {estimated: true as const} : {}), ...(oneHour > 0 ? {cacheWrite1h: oneHour} : {})};
    this.records.push(record); this.add(record); this.onCharge({...record});
  }
  observe(request: ModelRequest, turn: ModelTurn, model: ModelCapacity): void {
    const usage = turn.usage;
    this.chargeUsage(usage, model.identity, 'task');
    if (!usage || !['complete', 'tools'].includes(turn.stop) || !Number.isFinite(usage.input + usage.output) ||
      usage.input <= 0 || usage.output < 0) {this.anchor = undefined; return;}
    const messages = [...request.messages, turn.message];
    this.anchor = {identity: model.identity, header: requestHeader(request),
      messages: messages.map(message => immutable(message) ? message : JSON.stringify(message)), tokens: usage.input + usage.output};
  }
  invalidate(): void {this.anchor = undefined;}
}
