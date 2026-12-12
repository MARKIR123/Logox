/** Each actor can harvest at its cache cliff once settled. A new round or request cancels a pending or running harvest. */
import type {CacheClock} from '../context/cache-clock.js';
import {warmDelayMs, type KeepAliveTarget, type KeepAliveWho} from './cache-keepalive.js';

/** A started harvest: `finished` resolves true when it applied its answer, false when it failed or was cancelled. */
export interface HarvestRun {readonly finished: Promise<boolean>; cancel(): void}
/** What the footer shows of an actor's harvest. */
export type HarvestPhase = {readonly state: 'running'} | {readonly state: 'done'; readonly at: number};

export interface HarvestTimingOptions {
  clock: CacheClock;
  settled(who: KeepAliveWho): boolean;
  /** Starts the harvest when it has something to do and nothing blocks it; undefined when it declines. */
  start(who: KeepAliveWho, target: KeepAliveTarget): Promise<HarvestRun | undefined>;
}
interface Slot {
  readonly who: KeepAliveWho; readonly target: KeepAliveTarget; generation: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  run?: HarvestRun | undefined;
  doneAt?: number | undefined;
}
const keyOf = (who: Pick<KeepAliveWho, 'sessionId' | 'ownerId'>) => who.sessionId + '\n' + who.ownerId;

export class HarvestTiming {
  private readonly slots = new Map<string, Slot>();
  /** Set by the host: called whenever `phase()` may have changed (the footer re-reads). */
  onChange: (() => void) | undefined;
  constructor(private readonly options: HarvestTimingOptions) {}

  armed(who: KeepAliveWho, target: KeepAliveTarget): void {
    const key = keyOf(who);
    this.drop(key);
    const slot: Slot = {who, target, generation: 0};
    this.slots.set(key, slot);
    if (!target.reply || target.reply.toolCalls?.length) return;
    this.schedule(slot);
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
  private async attempt(slot: Slot): Promise<void> {
    const {who, target, generation} = slot;
    if (this.options.clock.expired(who, target.startedAt) || !this.options.settled(who)) return;
    const run = await this.options.start(who, target);
    if (!run) return;
    if (slot.generation !== generation) {run.cancel(); return;}
    this.adopt(slot, run);
  }
  private adopt(slot: Slot, run: HarvestRun): void {
    slot.run = run; slot.doneAt = undefined;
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
