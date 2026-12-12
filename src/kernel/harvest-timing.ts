/**
 * When an actor's harvest (`src/anamnesis/harvest.ts`) runs. The harvest moment is the actor's cache cliff, once it is settled.
 * - The Director: the cliff while the human is awaited and nothing else is open. The timing reuses `CacheKeeper` instead of repeating its arithmetic: when
 *   the keeper warms the Director's cache for the returning human it offers its last slot (`slot`) and that slot's request is the harvest instead of a
 *   1-token ping; otherwise (no warm-ups planned, a provider the keeper cannot replay, an unknown lifetime) this class keeps one timer at
 *   `warmDelayMs(ttl)` after the last refresh.
 * - A companion: always the timer, at its own cliff, and only when it is settled (no open activity of that actor, nothing certain to wake it). A peer wait
 *   is never harvested: the actor is certain to wake and its cache is still useful.
 * A real request of the actor (`woke`) cancels everything, a running harvest included. Whether there is anything to harvest, and the run itself, belong
 * to the caller (`start`).
 */
import type {CacheClock} from '../context/cache-clock.js';
import {isDirector} from '../runtime/director-id.js';
import {warmDelayMs, type KeepAliveHarvest, type KeepAliveTarget, type KeepAliveWho} from './cache-keepalive.js';

/** A started harvest: `finished` resolves true when it applied its answer, false when it failed or was cancelled. */
export interface HarvestRun {readonly finished: Promise<boolean>; cancel(): void}
/** What the footer shows of an actor's harvest. */
export type HarvestPhase = {readonly state: 'running'} | {readonly state: 'done'; readonly at: number};

export interface HarvestTimingOptions {
  clock: CacheClock;
  /** Starts the harvest when it has something to do and nothing blocks it; undefined when it declines. */
  start(who: KeepAliveWho, target: KeepAliveTarget): Promise<HarvestRun | undefined>;
}
/** What the keeper side knows, bound once it exists. */
export interface KeeperFacts {
  /** True when the actor is settled for a harvest: the Director awaits the human with nothing else open; a companion has no open activity and no wake-up certain. */
  settled(who: KeepAliveWho): boolean;
}
interface Slot {
  readonly who: KeepAliveWho; readonly target: KeepAliveTarget; generation: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** A keeper slot is still expected (Director with warm-ups). */
  pending: boolean;
  run?: HarvestRun | undefined;
  doneAt?: number | undefined;
}
const keyOf = (who: Pick<KeepAliveWho, 'sessionId' | 'ownerId'>) => who.sessionId + '\n' + who.ownerId;

export class HarvestTiming implements KeepAliveHarvest {
  private readonly slots = new Map<string, Slot>();
  private facts: KeeperFacts | undefined;
  /** Set by the host: called whenever `phase()` may have changed (the footer re-reads). */
  onChange: (() => void) | undefined;
  constructor(private readonly options: HarvestTimingOptions) {}
  attach(facts: KeeperFacts): void {this.facts = facts;}

  armed(who: KeepAliveWho, target: KeepAliveTarget, warming: boolean): void {
    const key = keyOf(who);
    this.drop(key);
    const slot: Slot = {who, target, generation: 0, pending: false};
    this.slots.set(key, slot);
    if (!target.reply || target.reply.toolCalls?.length) return;
    // The keeper offers the Director its last slot when it warms for the human; every other case has the timer.
    const keeperSlot = warming && isDirector(who.ownerId);
    if (keeperSlot) slot.pending = true;
    else this.schedule(slot);
  }
  /** Recheck the deadline when the timer fires, since a manual fork can move it. */
  private schedule(slot: Slot): void {
    const {clock} = this.options, delay = warmDelayMs(clock.lifetime(slot.who).ms);
    if (delay === undefined) return;
    const deadline = () => (clock.lastRefresh(slot.who) ?? slot.target.startedAt) + delay;
    const generation = slot.generation;
    slot.timer = setTimeout(() => {
      if (slot.generation !== generation) return;
      slot.timer = undefined;
      if (deadline() > clock.now()) this.schedule(slot);
      else void this.attempt(slot);
    }, Math.max(0, deadline() - clock.now()));
    slot.timer.unref?.();
  }
  /** The keeper's last slot of a human wait. */
  async slot(who: KeepAliveWho, target: KeepAliveTarget): Promise<boolean> {
    const slot = this.slots.get(keyOf(who));
    return slot?.pending === true ? this.attempt(slot, target) : false;
  }
  released(who: Pick<KeepAliveWho, 'sessionId' | 'ownerId'>): void {
    const slot = this.slots.get(keyOf(who));
    if (slot?.pending) slot.pending = false;
  }
  woke(who: Pick<KeepAliveWho, 'sessionId' | 'ownerId'>): void {
    const key = keyOf(who);
    if (this.slots.has(key)) {this.drop(key); this.onChange?.();}
  }
  private drop(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    slot.generation++;
    clearTimeout(slot.timer);
    slot.run?.cancel();
    this.slots.delete(key);
  }
  /** Starts the harvest if the cache is still inside its lifetime and the actor is settled. */
  private async attempt(slot: Slot, target = slot.target): Promise<boolean> {
    const {who, generation} = slot;
    if (this.options.clock.expired(who, target.startedAt) || !this.facts?.settled(who)) return false;
    const run = await this.options.start(who, target);
    if (!run) return false;
    if (slot.generation !== generation) {run.cancel(); return false;}
    this.adopt(slot, run);
    return true;
  }
  private adopt(slot: Slot, run: HarvestRun): void {
    slot.run = run; slot.pending = false; slot.doneAt = undefined;
    this.onChange?.();
    void run.finished.then(applied => {
      if (slot.run !== run) return;
      slot.run = undefined;
      if (applied) slot.doneAt = this.options.clock.now();
      this.onChange?.();
    });
  }
  /** Follows a harvest started elsewhere (a manual `/anamnesis` run) so the footer shows it. */
  follow(who: KeepAliveWho, run: HarvestRun): void {
    const slot = this.slots.get(keyOf(who));
    if (slot) this.adopt(slot, run);
  }
  /** The latest real request of the actor with the cache still warm, or undefined: what a manual run may fork. */
  warm(sessionId: string, ownerId: string): {who: KeepAliveWho; target: KeepAliveTarget} | undefined {
    const slot = this.slots.get(keyOf({sessionId, ownerId}));
    if (!slot?.target.reply || slot.target.reply.toolCalls?.length) return undefined;
    const {clock} = this.options;
    return clock.lifetime(slot.who).confidence !== 'assumed' && !clock.expired(slot.who, slot.target.startedAt) ? {who: slot.who, target: slot.target} : undefined;
  }
  /** `running` while the harvest works, `done` (with its time) after it applied, until the actor's next real request. */
  phase(who: Pick<KeepAliveWho, 'sessionId' | 'ownerId'>): HarvestPhase | undefined {
    const slot = this.slots.get(keyOf(who));
    return slot?.run ? {state: 'running'} : slot?.doneAt !== undefined ? {state: 'done', at: slot.doneAt} : undefined;
  }
  dispose(): void {for (const key of [...this.slots.keys()]) this.drop(key);}
}
