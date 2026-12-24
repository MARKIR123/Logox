/**
 * Northern lights over the night sea. Two curtains hang high in the sky, faint enough that the moon still outshines them, and move so slowly that one notices them
 * having moved. The water carries a breath of their green, and the curtain opens a little where a hand is.
 */
import {add, mix} from './pixels.js';
import {Hand, lightOver, nameMask, type Falling, type WeatherPlan} from './weather.js';

const STEP_MS = 120, MOST = 0.60;
/** From the lower edge of a curtain to its top. */
const TONES = [0xA8F7D2, 0x4FDDA8, 0x3FA6C4, 0x7C6BE0, 0x9A5CC8] as const;
const CURTAINS = [{low: 0.66, tall: 0.34, sway: 0.10, k: 1, seed: 0, pace: 1}, {low: 0.40, tall: 0.26, sway: 0.07, k: 0.62, seed: 40, pace: -0.7}] as const;
const tone = (v: number): number => {const at = Math.max(0, Math.min(TONES.length - 1.001, v * (TONES.length - 1))), i = Math.floor(at); return mix(TONES[i]!, TONES[i + 1]!, at - i);};
const gauss = (d: number, r: number) => Math.exp(-(d * d) / (2 * r * r));

export class Aurora implements Falling {
  private readonly name: Uint8Array;
  private readonly dark: Float32Array;
  private readonly glow: Float32Array;
  private readonly color: Int32Array;
  /** What each column sends down to the water. */
  private readonly column: Float32Array;
  private readonly hand = new Hand();
  private drawn = -1e9;
  constructor(readonly plan: WeatherPlan) {
    const {width, height, horizon} = plan, sky = Math.max(0, Math.min(height, horizon)), lit = lightOver(plan);
    this.name = nameMask(plan); this.glow = new Float32Array(sky * width); this.color = new Int32Array(sky * width); this.column = new Float32Array(width);
    this.dark = Float32Array.from({length: sky * width}, (_, at) => 1 - 0.88 * lit(at % width, Math.floor(at / width)) ** 1.4);
  }
  private draw(time: number): void {
    if (Math.abs(time - this.drawn) < STEP_MS) return;
    this.drawn = time;
    const {glow, color, column, hand, dark} = this, {width, horizon} = this.plan, t = time / 1000, rows = glow.length / width, soft = Math.max(2, horizon * 0.10);
    glow.fill(0); column.fill(0);
    for (const {low, tall, sway, k, seed, pace} of CURTAINS) for (let x = 0; x < width; x++) {
      const u = x + seed * 3, near = hand.k * gauss(x - hand.x, 13);
      // Folds wander along the curtain, rays stand in it, and whole stretches of it come and go.
      const fold = Math.sin(u * 0.041 + t * 0.055 * pace) + 0.55 * Math.sin(u * 0.093 - t * 0.08 * pace + 1.7), bend = 2.2 * Math.sin(u * 0.05 + t * 0.07 * pace);
      const ray = 0.55 + 0.30 * Math.sin(u * 0.52 + bend) + 0.15 * Math.sin(u * 1.13 - bend * 1.6 + t * 0.21), stretch = 0.5 + 0.5 * Math.sin(u * 0.026 - t * 0.045 * pace + seed);
      const foot = horizon * (low + sway * fold) - 1.5 * near + soft * (1.6 * ray - 1.1), height = Math.max(2, horizon * tall * (0.6 + 0.6 * ray) * (1 + 0.35 * near)), strong = k * (0.30 + 0.70 * ray) * (0.12 + 0.88 * stretch) * (1 + 0.35 * near) + 0.10 * near * ray * k;
      // The lower edge melts into the night: cut sharply, it would stand there like a range of hills.
      for (let y = 0; y < rows; y++) {
        const up = foot - y, share = strong * (up < 0 ? Math.exp(-((up / soft) ** 2) / 2) : 0.72 * Math.exp(-((up / height) ** 1.5)) + 0.28 * Math.exp(-up / soft));
        if (share < 0.02) continue;
        const at = y * width + x, both = glow[at]! + share;
        color[at] = glow[at]! ? mix(color[at]!, tone(Math.max(0, up) / height / 1.7), share / both) : tone(Math.max(0, up) / height / 1.7);
        glow[at] = both; column[x]! += share * dark[at]!;
      }
    }
    for (let at = 0; at < glow.length; at++) glow[at] = Math.round(Math.min(1, glow[at]!) * MOST * dark[at]! * (this.name[at] ? 0.45 : 1) * 96) / 96;
    for (let x = 0; x < width; x++) column[x] = Math.min(1, column[x]! / horizon * 3.2);
  }

  paint(pixels: Int32Array, time: number, _since: number, hand?: {readonly x: number; readonly y: number}): void {
    const {width, height, horizon} = this.plan, {glow, color, column} = this;
    this.hand.follow(time, hand, !!hand && hand.y < horizon);
    this.draw(time);
    for (let at = 0; at < glow.length; at++) if (glow[at]) pixels[at] = add(pixels[at]!, color[at]!, glow[at]!);
    // Only what is bright on the water answers: the crests take the green, the hollows stay night.
    const reach = Math.max(6, horizon * 0.6);
    for (let y = Math.max(0, horizon); y < height; y++) {
      const fall = 0.62 * Math.exp(-(y - horizon) / reach);
      if (fall < 0.02) break;
      for (let x = 0; x < width; x++) {
        const at = y * width + x, crest = (pixels[at]! >> 8 & 255) / 120, k = Math.round(column[x]! * fall * Math.min(1, crest) * 32) / 32;
        if (k > 0) pixels[at] = add(pixels[at]!, 0x3FBF9A, k);
      }
    }
  }
}
