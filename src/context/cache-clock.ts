import type {CacheLifetime} from '../providers/cache.js';

type Identity = {readonly sessionId: string; readonly ownerId: string};
/** Used only when neither a known lifetime nor a provider estimate is available. */
export const MAX_CACHE_LIFETIME_MS = 60 * 60_000;
const fallback = {ms: MAX_CACHE_LIFETIME_MS, confidence: 'assumed'} as const;
const key = (who: Identity) => JSON.stringify([who.sessionId, who.ownerId]);

/** One prompt cache per actor in a session. All three request paths record starts, never response or ledger times. */
export class CacheClock {
  private readonly starts = new Map<string, number>();
  onChange?: () => void;

  constructor(private readonly resolve?: (who: Identity) => CacheLifetime | undefined, readonly now = () => Date.now()) {}

  lifetime(who: Identity): CacheLifetime | typeof fallback {
    try {return this.resolve?.(who) ?? fallback;} catch {return fallback;}
  }
  refresh(who: Identity, startedAt: number): void {
    const id = key(who), previous = this.starts.get(id);
    if (previous !== undefined && previous >= startedAt) return;
    this.starts.set(id, startedAt);
    this.onChange?.();
  }
  lastRefresh(who: Identity): number | undefined {return this.starts.get(key(who));}

  /** After a restart the last assistant entry is the best evidence available. Without either time, preserve the prefix. */
  expired(who: Identity, lastReply?: number): boolean {
    const start = this.lastRefresh(who) ?? lastReply;
    return start !== undefined && this.now() - start >= this.lifetime(who).ms;
  }
}
