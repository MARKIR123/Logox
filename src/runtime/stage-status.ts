import type {ContextBreakdown} from '../context/breakdown.js';
/** Token totals split so a design can choose what to show: `input` excludes cache reads, `cached` is cache reads, output is generated tokens. */
export interface TokenTotals {readonly input: number; readonly output: number; readonly cached: number}
export interface GitStatus {readonly branch: string; readonly dirty: number; readonly ahead: number; readonly behind: number}
/** Cache facts of one window actor (epoch milliseconds); the countdown is `startedAt + lifetimeMs - now`. */
export interface CacheStatus {
  readonly lifetimeMs: number;
  /** `known`: configured or set by LOGOX (exact countdown); `estimated`: a conservative reading of the provider's documentation (shown with `~`, never warmed). */
  readonly confidence: 'known' | 'estimated';
  /** When the latest request that refreshed the cache started (a real request, a keep-alive ping or a harvest fork). */
  readonly startedAt: number;
  /** The current task is waiting on a peer, a question or a permission decision. */
  readonly keepAlive?: {readonly reason: 'peer' | 'answer'; readonly nextWarmAt?: number};
  /** The harvest of this actor's cache (`src/anamnesis/harvest.ts`): `running` while it forks the request, `done` (epoch milliseconds) after it applied, until the actor's next real request. */
  readonly harvest?: {readonly state: 'running'} | {readonly state: 'done'; readonly at: number};
}
/** Display snapshots carry public values only: no credentials, model clients or business callbacks. */
export interface StageStatus {
  readonly account?: import('../providers/account-view.js').AccountStatus;
  readonly ownerId: string;
  readonly name: string;
  readonly symbol?: string;
  readonly color?: string;
  readonly model?: {readonly provider: string; readonly model: string};
  /** Table facts about the selected model; unknown fields are omitted. Prices are per million tokens. */
  readonly modelInfo?: {readonly window?: number; readonly maxOutput?: number; readonly currency?: string; readonly input?: number; readonly output?: number; readonly cacheRead?: number; readonly subscription?: boolean};
  readonly effort?: string;
  /** Why effort is not a level: `unsupported` (model has no levels) or an error such as an unregistered provider. */
  readonly effortError?: string;
  readonly permission?: string;
  /**
   * `tokens`: last known context size (provider-reported when `estimated` is false); `high`: compaction watermark;
   * `over`: tokens exceed the window.
   */
  readonly context?: {readonly tokens: number; readonly window: number; readonly high?: number; readonly estimated?: boolean; readonly over?: boolean;
    /** Whole tokens per category, summing exactly to `tokens`; absent until a request has been measured. */
    readonly categories?: ContextBreakdown};
  readonly state: string;
  /** Session total across all windows: fresh input plus output (cache reads excluded). */
  readonly tokens?: number;
  readonly usage?: {readonly window: TokenTotals; readonly session: TokenTotals};
  /** Cost of the whole session (every window); the footer shows it. */
  readonly cost?: number;
  /** Cost of this window alone (the Usage sidebar's per-actor figure). */
  readonly windowCost?: {readonly amount: number; readonly currency: string; readonly partial?: boolean};
  readonly costCurrency?: string;
  /** True when some usage could not be priced or a cache rate fell back to the input rate. */
  readonly costPartial?: boolean;
  /** Prompt cache of the window actor; absent while its lifetime is unknown or no request has refreshed it yet. */
  readonly cache?: CacheStatus;
  readonly git?: GitStatus;
  readonly session?: string;
  readonly project?: string;
}
