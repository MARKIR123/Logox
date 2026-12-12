import type {CacheClock} from '../context/cache-clock.js';
import type {CacheProfile, ModelRequest, ModelTurn, Provider} from '../runtime/messages.js';
import {costOf} from '../context/cost.js';
import {LONG_CACHE_MS} from '../providers/cache.js';
import type {HarvestTiming} from './harvest-timing.js';

/** Fire only when skipping the warm-up would cost at least this much more (price currency units) than the warm-up itself. */
export const MIN_WARM_SAVINGS = 0.05;
const WARM_TIMEOUT_MS = 60_000;

export interface KeepAliveWho {readonly sessionId: string; readonly ownerId: string; readonly activityId: string; readonly rootActivityId?: string | undefined}
type KeepAliveActor = Pick<KeepAliveWho, 'sessionId' | 'ownerId'>;
/** An unfinished task is waiting for a peer, or for its own question or permission prompt. */
export type KeepAliveReason = 'peer' | 'answer';
/** Read-only view of one idle stretch for the UI. */
export interface KeepAliveState {
  readonly reason: KeepAliveReason;
  /** When the next warm-up is due; absent while one is in flight. */
  readonly nextWarmAt?: number;
  /** Cost of the warm-ups of this stretch so far (price currency units). */
  readonly spent: number;
}
export interface KeepAliveTarget {
  /** The last real request of the actor, exactly as sent. */
  readonly request: ModelRequest;
  readonly provider: Provider;
  /** Model identity as used in usage records. */
  readonly model: string;
  /** When that request started: provider cache lifetimes are measured from request start. */
  readonly startedAt: number;
  readonly usage: ModelTurn['usage'];
  /** What the model answered to that request (without its ledger edits); a harvest fork appends it to the request so the next question reads the warm prefix. */
  readonly reply?: ModelTurn['message'];
}
export interface CacheKeeperOptions {
  clock: CacheClock;
  enabled(): boolean;
  /** Rechecked when the timer fires and when the footer reads the state. */
  certain(who: KeepAliveWho): KeepAliveReason | false;
  pricing: Parameters<typeof costOf>[1];
  /** Records the usage of one warm-up (category `keepalive`). */
  charge(who: KeepAliveWho, usage: NonNullable<ModelTurn['usage']>, model: string): void;
  countRequest?(who: KeepAliveWho): void;
  /** Notify harvest timing even when this provider cannot replay a request. */
  harvest?: Pick<HarvestTiming, 'armed' | 'woke'>;
}
/** `ttl * 0.9`, or `ttl - 10s` when that is smaller (pi's `getCacheWarmingDelayMs`); undefined when the lifetime is too short to warm. */
export function warmDelayMs(ttlMs: number): number | undefined {
  return ttlMs <= 10_000 ? undefined : Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}
/**
 * The two prices of keeping a prompt: `warm` (reading it back plus one output token) and `miss` (the extra cost of a cache miss, writing the whole
 * prompt instead of reading it; a long lifetime writes at the 1-hour price, see `src/context/AGENTS.md`). Undefined when the model has no complete
 * price, so unknown prices never warm.
 */
export function warmCosts(tokens: number, model: string, pricing: CacheKeeperOptions['pricing'], long = false): {warm: number; miss: number} | undefined {
  const base = {id: 'warm', category: 'keepalive' as const, model, input: tokens, cacheRead: 0, cacheWrite: 0};
  const write = costOf([{...base, output: 0, cacheWrite: tokens, ...(long ? {cacheWrite1h: tokens} : {})}], pricing), read = costOf([{...base, output: 0, cacheRead: tokens}], pricing);
  const warm = costOf([{...base, output: 1, cacheRead: tokens}], pricing);
  if (!write || !read || !warm || write.partial || read.partial || warm.partial) return undefined;
  return {warm: warm.amount, miss: write.amount - read.amount};
}
/** What one warm-up saves when the cache would otherwise miss: `miss - warm`. Undefined without a complete price. */
export function warmSavings(tokens: number, model: string, pricing: CacheKeeperOptions['pricing'], long = false): number | undefined {
  const costs = warmCosts(tokens, model, pricing, long);
  return costs && costs.miss - costs.warm;
}

interface Entry {
  generation: number; timer?: ReturnType<typeof setTimeout> | undefined; abort?: AbortController | undefined;
  readonly who: KeepAliveWho;
  ttlMs: number;
  /** Cost of the warm-ups of this idle stretch. */
  spent: number;
}
/**
 * Keeps the prompt cache of an idle actor alive by replaying its last request with `maxTokens: 1` (pi's cache warmer). The caller decides why an
 * actor will wake again (`certain`); a new real request of the actor (`wake`) always ends the warming. Warm-up requests never touch history; their
 * usage goes to `charge`.
 *
 * Stop before cumulative warm-up cost exceeds a single miss for either kind of wait.
 */
export class CacheKeeper {
  private readonly entries = new Map<string, Entry>();
  /** Set by the host: called whenever `state()` may have changed. */
  onChange: (() => void) | undefined;
  constructor(private readonly options: CacheKeeperOptions) {}
  private static key(who: KeepAliveActor): string {return who.sessionId + '\n' + who.ownerId;}
  /** The actor makes a real request now (or is gone): stop warming and abort a warm-up in flight. */
  wake(who: KeepAliveActor): void {
    this.options.harvest?.woke(who);
    const entry = this.entries.get(CacheKeeper.key(who));
    if (!entry) return;
    entry.generation++;
    clearTimeout(entry.timer); entry.abort?.abort();
    this.entries.delete(CacheKeeper.key(who));
    this.onChange?.();
  }
  dispose(): void {
    for (const entry of this.entries.values()) {entry.generation++; clearTimeout(entry.timer); entry.abort?.abort();}
    this.entries.clear();
  }
  /** The warming of the actor's current idle stretch, or undefined when nothing is (or will be) warmed. */
  state(who: KeepAliveActor): KeepAliveState | undefined {
    const entry = this.entries.get(CacheKeeper.key(who));
    if (!entry || entry.ttlMs <= 0 || !this.options.enabled()) return undefined;
    const reason = this.options.certain(entry.who);
    return reason ? {reason, spent: entry.spent, ...(entry.timer ? {nextWarmAt: this.deadline(entry)} : {})} : undefined;
  }
  /** An actor finished a real request: remember it and, if its cache is worth keeping, schedule the first warm-up. */
  async arm(who: KeepAliveWho, target: KeepAliveTarget): Promise<void> {
    this.wake(who);
    this.options.clock.refresh(who, target.startedAt);
    this.options.harvest?.armed(who, target);
    this.onChange?.();
    const tokens = target.usage?.input ?? 0;
    // Nothing was cached (prompt below the minimum, or caching off): there is nothing to keep.
    if (!this.options.enabled() || tokens <= 0 || (target.usage?.cacheRead ?? 0) + (target.usage?.cacheWrite ?? 0) <= 0) return;
    // Registered before the profile arrives so a `wake` meanwhile cancels this arming.
    const entry: Entry = {generation: 0, who, ttlMs: 0, spent: 0};
    this.entries.set(CacheKeeper.key(who), entry);
    let profile: CacheProfile | undefined;
    try {profile = await target.provider.cacheProfile?.(target.request, AbortSignal.timeout(10_000));} catch {profile = undefined;}
    // A request that cannot be replayed cheaply is never warmed.
    if (entry.generation !== 0 || !profile?.replayable || warmDelayMs(profile.ttlMs) === undefined) {
      if (entry.generation === 0) this.entries.delete(CacheKeeper.key(who));
      return;
    }
    entry.ttlMs = profile.ttlMs;
    this.schedule(who, entry, target);
  }
  private stop(who: KeepAliveWho, entry: Entry): void {
    if (this.entries.get(CacheKeeper.key(who)) === entry) {this.entries.delete(CacheKeeper.key(who)); this.onChange?.();}
  }
  private deadline(entry: Entry): number {
    return this.options.clock.lastRefresh(entry.who)! + warmDelayMs(entry.ttlMs)!;
  }
  private schedule(who: KeepAliveWho, entry: Entry, target: KeepAliveTarget): void {
    const generation = entry.generation;
    entry.timer = setTimeout(() => {void this.fire(who, entry, generation, target);}, Math.max(0, this.deadline(entry) - this.options.clock.now()));
    entry.timer.unref?.();
    this.onChange?.();
  }
  private async fire(who: KeepAliveWho, entry: Entry, generation: number, target: KeepAliveTarget): Promise<void> {
    if (entry.generation !== generation) return;
    const now = this.options.clock.now(), tokens = target.usage?.input ?? 0;
    entry.timer = undefined;
    if (!this.options.enabled() || !this.options.certain(who)) return this.stop(who, entry);
    // Late timers (sleep, suspended process) mean the entry may already be gone: warming then only pays for a rewrite.
    const refreshed = this.options.clock.lastRefresh(who)!;
    if (now >= refreshed + entry.ttlMs) return this.stop(who, entry);
    // A manual harvest may have refreshed the prefix while this timer was armed.
    if (now < this.deadline(entry)) return this.schedule(who, entry, target);
    // One cache miss is the most the whole stretch may spend: a 5-minute cache pays for about a dozen warm-ups, a 1-hour cache for about twenty.
    const costs = warmCosts(tokens, target.model, this.options.pricing, entry.ttlMs >= LONG_CACHE_MS);
    if (!costs || costs.miss - costs.warm < MIN_WARM_SAVINGS || entry.spent + costs.warm > costs.miss) return this.stop(who, entry);
    const controller = new AbortController();
    entry.abort = controller;
    let turn: ModelTurn;
    try {
      this.options.countRequest?.(who);
      this.options.clock.refresh(who, this.options.clock.now());
      turn = await target.provider.respond({...target.request, maxTokens: 1, stream: false, purpose: 'keepalive'}, () => {},
        AbortSignal.any([controller.signal, AbortSignal.timeout(WARM_TIMEOUT_MS)]));
    } catch {return this.stop(who, entry);}
    entry.abort = undefined;
    if (turn.usage) try {this.options.charge(who, turn.usage, target.model);} catch {}
    if (entry.generation !== generation) return;
    entry.spent += costs.warm;
    if ((turn.usage?.input ?? 0) <= 0 || (turn.usage?.cacheRead ?? 0) <= 0) return this.stop(who, entry);
    this.schedule(who, entry, {...target, usage: turn.usage});
  }
}
