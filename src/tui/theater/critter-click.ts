import type {CritterSymbol} from './critter-art.js';
import {critterSeed} from './critter-idle.js';
import {CRITTER_TICK_MS, poseDuration} from './critter.js';

const DOUBLE_CLICK_MS = 300;
const reactions = ['heart', 'question', 'note'] as const satisfies readonly CritterSymbol[];
export const POKE_NUDGE_TICK = 5;

interface Poke {
  readonly since: number;
  readonly symbol: typeof reactions[number];
  readonly nudge: boolean;
}

/** A tap becomes a poke after the double-click window. A captured drag cancels the tap. */
export class CritterClicks {
  private readonly pending = new Map<string, number>();
  private readonly pokes = new Map<string, Poke>();
  private press: {actor: string; since: number; second: boolean} | undefined;
  private sequence = 0;

  constructor(private readonly seed: string) {}

  start(actor: string, now: number): void {
    this.advance(now);
    this.press = {actor, since: now, second: this.pending.has(actor)};
  }

  release(actor: string, now: number): boolean {
    const double = this.press?.actor === actor && this.press.second;
    if (double) this.pending.delete(actor);
    else this.pending.set(actor, now + DOUBLE_CLICK_MS);
    // Keep the press feedback for one frame even if press and release arrived together.
    if (this.press) this.press = {...this.press, second: false};
    return double;
  }

  cancel(): void {
    if (this.press?.second) this.pending.delete(this.press.actor);
    this.press = undefined;
  }

  advance(now: number): void {
    for (const [actor, poke] of this.pokes) {
      if (now - poke.since >= poseDuration('poke') * CRITTER_TICK_MS) this.pokes.delete(actor);
    }
    for (const [actor, deadline] of this.pending) {
      if (now < deadline || this.press?.actor === actor && this.press.second) continue;
      this.pending.delete(actor);
      const value = critterSeed(JSON.stringify([this.seed, actor, this.sequence++]));
      this.pokes.set(actor, {since: now, symbol: reactions[value % reactions.length]!, nudge: (value >>> 8) % 5 === 0});
    }
    if (this.press && !this.press.second && now - this.press.since >= CRITTER_TICK_MS) this.press = undefined;
  }

  flinching(actor: string, now: number): boolean {
    return this.press?.actor === actor && now - this.press.since < CRITTER_TICK_MS;
  }

  poke(actor: string): Poke | undefined {return this.pokes.get(actor);}
  get busy(): boolean {return Boolean(this.press && !this.press.second || this.pending.size || this.pokes.size);}
}
