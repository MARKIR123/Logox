import type {ThinkingEffort} from '../../../config/model-preferences.js';
import type {ActorContext} from '../../../actors/ensemble.js';
import type {ModelTurn, TurnUsage} from '../../../runtime/messages.js';
import {BackgroundBoard} from '../../../runtime/background-jobs.js';
import {Semaphore} from '../../../kernel/semaphore.js';
import type {WebSearchOptions} from '../../WebSearchTool/backends.js';
import type {ResolvedAutomaModel} from './AutomaTool.js';
import type {AutomaProfile, WorkerRoute} from './preset.js';
import {WorkerShelf} from './workers.js';

/** What the application supplies so Automa can run; tests supply fakes. */
export interface AutomaEnvironment {
  /**
   * The requested route (defaults from the write grant) selects the code model
   * (`/model automa`, else the cheapest T2), otherwise the read model (`/model automa read`, else the cheapest T1); a style or role `preferred`
   * model applies when no binding does and it resolves; the session model is the last resort.
   * With `vision` set (a job marked `vision: true`) a model that cannot see images is replaced by the vision fallback;
   * the result's `vision` says whether the returned model can see images and `route` which route it came from.
   */
  resolveModel(preferred: string | undefined, vision: boolean | undefined, route: WorkerRoute, effort?: ThinkingEffort,
    binding?: ResolvedAutomaModel['binding']): ResolvedAutomaModel;
  profile?(ownerId: string): AutomaProfile | undefined;
  actorName?(ownerId: string): string | undefined;
  /** Jobs of one dispatch that run at once by default (`[automa] max_parallel`). */
  maxParallel?(): number;
  /** Most jobs one call may carry (`[automa] max_per_dispatch`). */
  maxPerDispatch?(): number;
  /** Workers running at once across the session (`[automa] max_running`); the rest wait as queued. */
  maxRunning?(): number;
  /** Forks one dispatcher runs at once (`[automa] max_forks_running`); the rest queue. */
  maxForks?(): number;
  /** Read-only calls of one worker turn that run side by side (`permissions.readonly_concurrency`). */
  readonlyConcurrency?(): number;
  /** Where parked workers are written: `<dir>/<activityId>/<id>.json` (`state/sessions/<sessionId>/subagents/automa`). */
  workerDir?(sessionId: string): string;
  /** Tests inject the clock that decides when an idle worker is parked. */
  clock?(): number;
  idleParkMs?(): number;
  /** The project rules every actor's prompt carries; workers append them to their own prompt in the same form. */
  guidelines?(context: ActorContext): readonly {path: string; text: string}[] | Promise<readonly {path: string; text: string}[]>;
  /** Provider retries per worker request (the kernel's `max_retries`). */
  retries?(): number;
  reasoningSoftCap?(model: string): number | undefined;
  onReasoningRetry?(context: ActorContext, notice: string): void;
  journalPath?(sessionId: string): string;
  countRequest?(context: ActorContext, category: 'automa' | 'fork'): void;
  charge?(context: ActorContext, usage: ModelTurn['usage'], model: string, category?: 'fork'): void;
  priceUsage?(usage: NonNullable<ModelTurn['usage']>, model: string): TurnUsage | undefined;
  /**
   * Hands the results of background jobs to the dispatcher's running task as one message (the path peer messages take: queued at the next step boundary, never
   * interrupting a tool). False when the task cannot receive it now; the runtime tries again. Without it `mode: "background"` is refused.
   */
  deliver?(target: {readonly sessionId: string; readonly ownerId: string; readonly activityId: string}, text: string, summary: string): Promise<boolean> | boolean;
  /** Results that end within this long of each other are delivered together; tests shorten it (default 3000). */
  coalesceMs?(): number;
  /** The session's plan (`PlanBoard`): a job naming a `node` is checked against it and linked to it when the dispatch starts. Without it `node` is refused. */
  plans?: {check(node: string): string | undefined; link(node: string, link: {readonly automaJob: string}): void};
}

/** What the application supplies for the web tools of one session. */
export interface WebEnvironment {
  available(context: ActorContext): Promise<boolean>;
  search(context: ActorContext): Promise<WebSearchOptions>;
  humanInput(context: ActorContext): string | undefined;
  extract(context: ActorContext, input: {question: string; content: string; url: string}): Promise<string | undefined>;
}

const sessionOf = (key: string): string => (JSON.parse(key) as [string, string])[0];

/**
 * The per-session bookkeeping behind Automa and the web tools: environments, the worker shelf, running-limit semaphores, held write patterns,
 * the one-dispatch-at-a-time guard, remembered refusals and the background board. `Tools` holds one and delegates; `releaseSession()` clears every map.
 */
export class WorkerHost {
  private readonly web = new Map<string, WebEnvironment>();
  private legacyAutoma: AutomaEnvironment | undefined;
  private readonly automas = new Map<string, AutomaEnvironment>();
  /** Finished workers that can still be continued: in memory, or parked on disk; they end with the dispatcher's task. */
  readonly shelf = new WorkerShelf();
  /** One running-limit semaphore per session (`[automa] max_running`), shared by every dispatcher of it. */
  readonly slots = new Map<string, Semaphore>();
  /** One fork-limit semaphore per dispatcher (`[automa] max_forks_running`), by `[sessionId, ownerId]`. */
  readonly forkSlots = new Map<string, Semaphore>();
  /** Write patterns held by running dispatches (wait or background), by `[sessionId, ownerId, n]`. */
  readonly dispatches = new Map<string, {readonly sessionId: string; readonly ownerId: string; readonly files: readonly string[]}>();
  private dispatchCount = 0;
  /** `[sessionId, ownerId]` of a call that is planning, or running in wait mode: one at a time per actor. */
  readonly starting = new Set<string>();
  /** The background jobs of every dispatcher: what is still open, what has not been delivered (`runtime/background-jobs.ts`). The kernel reads it to keep a dispatcher's task open. */
  readonly background = new BackgroundBoard();
  /** Per principal: dispatches refused whole, by their normalised arguments, so an identical retry is answered without planning again. */
  readonly refusals = new Map<string, Map<string, string>>();

  setWebEnvironment(sessionId: string, environment: WebEnvironment): void {
    this.web.set(sessionId, environment);
  }
  webFor(sessionId: string): WebEnvironment | undefined {return this.web.get(sessionId);}

  /** `onTick` is called by the shelf's clock to sweep settled and idle workers. */
  setAutomaEnvironment(environment: AutomaEnvironment, sessionId: string | undefined, onTick: () => Promise<void>): void {
    if (sessionId === undefined) this.legacyAutoma = environment; else this.automas.set(sessionId, environment);
    // A session keeps its own parking directory even after its environment is unregistered.
    if (sessionId === undefined) this.shelf.configure({now: environment.clock, idleParkMs: environment.idleParkMs?.(), dir: environment.workerDir});
    else this.shelf.setSessionDir(sessionId, environment.workerDir?.(sessionId));
    this.shelf.onTick = onTick;
  }
  /** The legacy single-session view; with concurrent sessions no one environment is the project default. */
  get automa(): AutomaEnvironment | undefined {
    if (this.legacyAutoma) return this.legacyAutoma;
    return this.automas.size === 1 ? this.automas.values().next().value : undefined;
  }
  automaFor(sessionId: string): AutomaEnvironment | undefined {return this.automas.get(sessionId) ?? this.legacyAutoma;}

  /** The key of a new running dispatch in `dispatches`. */
  nextDispatchKey(sessionId: string, ownerId: string): string {return JSON.stringify([sessionId, ownerId, ++this.dispatchCount]);}

  /** Closes the workers of tasks that have settled (`isSettled`) and parks those idle for too long; cheap when no worker waits. */
  async sweep(isSettled: (sessionId: string, activityId: string) => boolean): Promise<void> {
    if (!this.shelf.size) return;
    await this.shelf.sweep(isSettled);
  }

  /** Releases everything a closed session registered here. */
  async releaseSession(sessionId: string): Promise<void> {
    this.web.delete(sessionId);
    this.automas.delete(sessionId); this.slots.delete(sessionId);
    for (const key of [...this.forkSlots.keys()]) if (sessionOf(key) === sessionId) this.forkSlots.delete(key);
    this.background.cancelSession(sessionId);
    for (const key of [...this.dispatches.keys()]) if (sessionOf(key) === sessionId) this.dispatches.delete(key);
    for (const key of [...this.starting]) if (sessionOf(key) === sessionId) this.starting.delete(key);
    for (const key of [...this.refusals.keys()]) if (sessionOf(key) === sessionId) this.refusals.delete(key);
    await this.shelf.closeSession(sessionId);
  }
}
