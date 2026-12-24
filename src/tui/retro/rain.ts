/**
 * Rain on the start page. Thin cloud veils the light, which answers with a wider, paler ring; drops fall in three depths and open rings on the water; the name is
 * wet. A hand in the air is an umbrella, a hand on the water leaves rings of its own.
 */
import {chance, ease, mix} from './pixels.js';
import {Hand, lightOver, nameMask, type Falling, type WeatherPlan} from './weather.js';

/** Far, middle and near drops: half cells per second, length, strength, share of all, how much of the water they fall in front of, and how wide their ring grows. */
const DEPTHS = [{speed: 27, long: 2, k: 0.20, share: 0.5, land: [0, 0.12], ring: 2}, {speed: 40, long: 3, k: 0.32, share: 0.32, land: [0.12, 0.45], ring: 4}, {speed: 56, long: 4, k: 0.46, share: 0.18, land: [0.45, 1], ring: 7}] as const;
const RING = 0.95, SPLASH = 0.24, WIND = 0.09, VEIL_MS = 240;
const INK = {
  night: {cloud: 0x1A2541, lit: 0x62759E, ring: 0xAFC4EA, drop: 0x7E9CD8, bright: 0xEAF1FF, water: 0x15203C, bead: 0x5F7FC4},
  day: {cloud: 0xC6D1DF, lit: 0xE4DDD8, ring: 0xFFF8EE, drop: 0x7C97BD, bright: 0x9FA6B8, water: 0xCBD7E4, bead: 0x9DBBE6},
} as const;
interface Drop {readonly depth: number; readonly land: number; readonly turn: number; readonly shift: number}
interface Run {readonly x: number; readonly from: number; readonly to: number; readonly turn: number; readonly shift: number}

export class Rain implements Falling {
  private readonly drops: readonly Drop[];
  private readonly runs: readonly Run[];
  private readonly name: Uint8Array;
  /** The first letter pixel from above in each column. */
  private readonly roof: Int32Array;
  private readonly lit: (x: number, y: number) => number;
  private readonly tone: Int32Array;
  private readonly veil: Float32Array;
  /** The moon or the sun itself, which still shines through. */
  private readonly disc: (at: number) => boolean;
  private veiled = -1e9;
  private readonly hand = new Hand();
  private touched: {readonly x: number; readonly y: number} | undefined;
  private rings: {readonly x: number; readonly y: number; readonly at: number}[] = [];
  constructor(readonly plan: WeatherPlan) {
    const {width, height, horizon, art, markX, markY, day} = plan, water = Math.max(0, height - horizon), sky = Math.max(0, Math.min(height, horizon)), ink = INK[day ? 'day' : 'night'];
    this.name = nameMask(plan); this.lit = lightOver(plan);
    this.roof = new Int32Array(width).fill(-1);
    for (let x = 0; x < width; x++) for (let y = 0; y < sky; y++) if (this.name[y * width + x]) {this.roof[x] = y; break;}
    this.drops = Array.from({length: Math.round(width * height / 62)}, (_, i): Drop => {
      const pick = chance(i, 1), depth = pick < DEPTHS[0].share ? 0 : pick < DEPTHS[0].share + DEPTHS[1].share ? 1 : 2, {speed, long, land: [from, to]} = DEPTHS[depth]!;
      const land = horizon + Math.round(water * (from + (to - from) * chance(i, 2)));
      return {depth, land, turn: (land + long) / speed + RING + 0.4 * chance(i, 3), shift: chance(i, 4)};
    });
    // Water runs down where a stroke is tall enough to run on.
    const runs: Run[] = [];
    for (let x = 0; x < width; x++) for (let y = 0; y < sky; y++) {
      if (!this.name[y * width + x]) continue;
      const from = y; while (y < sky && this.name[y * width + x]) y++;
      if (y - from >= 8 * art.scale && chance(x, 41) < 0.4) runs.push({x, from, to: y - 1, turn: 5 + 6 * chance(x, 42), shift: chance(x, 43)});
    }
    this.runs = runs;
    this.disc = (at: number) => Math.hypot(at % width - markX - art.lightX, Math.floor(at / width) - markY - art.lightY) < 4.8 * art.scale;
    this.tone = new Int32Array(sky * width); this.veil = new Float32Array(sky * width);
    for (let y = 0; y < sky; y++) for (let x = 0; x < width; x++) this.tone[y * width + x] = mix(ink.cloud, ink.lit, this.lit(x, y) ** 1.6);
  }

  /** Cloud passes slowly, so it is looked at only a few times a second. */
  private cloud(time: number): void {
    if (Math.abs(time - this.veiled) < VEIL_MS) return;
    this.veiled = time;
    const {veil, name} = this, {width, day} = this.plan, t = time / 1000, base = day ? 0.42 : 0.34;
    for (let at = 0, y = 0; at < veil.length; y++) for (let x = 0; x < width; x++, at++) {
      const wave = Math.sin(x * 0.034 - t * 0.11 + 1.4 * Math.sin(y * 0.13 + x * 0.011 + t * 0.03)) + 0.6 * Math.sin(x * 0.071 - t * 0.17 + y * 0.19 + 2);
      veil[at] = Math.round((base + 0.13 * wave) * (name[at] ? 0.3 : this.disc(at) ? 0.5 : 1) * 64) / 64;
    }
  }

  paint(pixels: Int32Array, time: number, _since: number, hand?: {readonly x: number; readonly y: number}): void {
    const {width, height, horizon, day, art, markX, markY, ledges} = this.plan, {name, tone, veil, touched} = this, ink = INK[day ? 'day' : 'night'], t = time / 1000;
    this.hand.follow(time, hand, !!hand && hand.y < horizon - 1);
    this.cloud(time);
    for (let at = 0; at < veil.length; at++) pixels[at] = mix(pixels[at]!, tone[at]!, veil[at]!);
    // The ring of a rainy moon: wide, pale, and only just there.
    const lightX = markX + art.lightX, lightY = markY + art.lightY, wide = 14.5 * art.scale, thick = 1.7 * art.scale;
    for (let y = Math.max(0, Math.floor(lightY - wide - 3 * thick)); y < Math.min(horizon, height); y++) for (let x = Math.max(0, Math.floor(lightX - wide - 3 * thick)); x < Math.min(width, lightX + wide + 3 * thick); x++) {
      const d = (Math.hypot(x - lightX, y - lightY) - wide) / thick, at = y * width + x;
      if (Math.abs(d) < 2.6 && !name[at]) pixels[at] = mix(pixels[at]!, ink.ring, Math.round((day ? 0.30 : 0.13) * Math.exp(-d * d / 2) * 64) / 64);
    }
    // Broken by rain, the water carries less of the light.
    for (let at = Math.max(0, horizon) * width; at < pixels.length; at++) pixels[at] = mix(pixels[at]!, ink.water, day ? 0.24 : 0.28);

    if (hand && touched && (hand.x !== touched.x || hand.y !== touched.y) && hand.y >= horizon && this.hand.clock - (this.rings.at(-1)?.at ?? -1) > 0.11) this.rings.push({...hand, at: this.hand.clock});
    this.touched = hand;
    this.rings = this.rings.filter(ring => this.hand.clock - ring.at < 1.4);
    for (const {x, y, at} of this.rings) this.ring(pixels, x, y, 9, (this.hand.clock - at) / 1.4, 0.75);

    for (const {x, from, to, turn, shift} of this.runs) {
      const age = ((t / turn + shift) % 1) * turn, y = from + Math.floor(age * 5.5);
      for (let tail = 0; tail < 3; tail++) if (y - tail >= from && y - tail <= to) pixels[(y - tail) * width + x] = mix(pixels[(y - tail) * width + x]!, ink.bead, 0.62 - tail * 0.2);
    }

    for (let i = 0; i < this.drops.length; i++) {
      const {depth, land, turn, shift} = this.drops[i]!, {speed, long, k, ring} = DEPTHS[depth]!, run = t / turn + shift, round = Math.floor(run), age = (run - round) * turn;
      const start = chance(i, round % 4096 + 20) * (width + 14) - 10;
      // The middle ones fall on the name, the near ones on the glass, and there they burst.
      let stop = land, hard = false;
      if (depth === 1) {const roof = this.roof[Math.round(start + WIND * markY)]; if (roof !== undefined && roof >= 0) {stop = roof; hard = true;}}
      if (depth === 2) for (const ledge of ledges) {const x = start + WIND * ledge.y; if (land > ledge.y && x >= ledge.x && x < ledge.x + ledge.width) {stop = ledge.y + 1; hard = true;}}
      const fall = (stop + long) / speed;
      if (age < fall) {
        const low = Math.floor(-long + age * speed) + long - 1, x = Math.round(start + WIND * low);
        if (x < 0 || x >= width) continue;
        for (let j = 0; j < long; j++) {
          const y = low - j, at = y * width + x;
          if (y < 0 || y >= stop || y >= height || depth === 0 && name[at]) continue;
          const near = this.lit(x, y), dry = depth ? this.shelter(x, y) : 0;
          pixels[at] = mix(pixels[at]!, mix(ink.drop, ink.bright, near), Math.round(k * (1 - j / (long + 1)) * (day ? 1 : 0.55 + 0.6 * near) * (1 - dry) * 24) / 24);
        }
        continue;
      }
      const x = Math.round(start + WIND * stop), since = age - fall;
      if (hard) this.splash(pixels, x, stop, since / SPLASH);
      else this.ring(pixels, x, stop, ring * Math.max(1, art.scale * 0.8), since / RING, 0.55 * (1 - (depth ? this.shelter(x, stop) : 0)));
    }
    this.umbrella(pixels, t);
  }

  /** Rings lie flat on the water, so they are wide and low. */
  private ring(pixels: Int32Array, x: number, y: number, size: number, age: number, k: number): void {
    if (age < 0 || age >= 1 || k <= 0) return;
    const {width, height, horizon, day} = this.plan, ink = INK[day ? 'day' : 'night'], across = 0.6 + size * Math.sqrt(age), high = across * 0.38, strong = k * (1 - age) ** 1.3;
    const dot = (px: number, py: number, share: number) => {
      const cx = Math.round(px), cy = Math.round(py), at = cy * width + cx;
      if (cx < 0 || cx >= width || cy < horizon || cy >= height) return;
      pixels[at] = mix(pixels[at]!, mix(ink.drop, ink.bright, day ? 0 : this.lit(cx, horizon)), Math.round(strong * share * 24) / 24);
    };
    for (let dx = -Math.round(across); dx <= Math.round(across); dx++) {
      const rise = high * Math.sqrt(Math.max(0, 1 - (dx / across) ** 2));
      dot(x + dx, y - rise, 0.7); if (Math.round(y + rise) !== Math.round(y - rise)) dot(x + dx, y + rise, 1);
    }
  }
  private splash(pixels: Int32Array, x: number, y: number, age: number): void {
    if (age < 0 || age >= 1) return;
    const {width, height, day} = this.plan, ink = INK[day ? 'day' : 'night'], out = age < 0.45 ? 1 : 2, dry = 1 - this.shelter(x, y);
    for (const side of [-1, 1]) {
      const px = x + side * out, py = y - out, at = py * width + px;
      if (px >= 0 && px < width && py >= 0 && py < height) pixels[at] = mix(pixels[at]!, mix(ink.drop, day ? 0xFFFFFF : ink.bright, day ? 0.3 : this.lit(px, py) + 0.3), Math.round(0.75 * (1 - age * 0.7) * dry * 16) / 16);
    }
  }

  private get reach(): number {return 7 * Math.max(1, this.plan.art.scale * 0.8);}
  private dome(dx: number): number {return this.hand.y - 4 + (dx / this.reach) ** 2 * 3.6;}
  /** How dry it is under the hand. Far enough below it the rain closes again. */
  private shelter(x: number, y: number): number {
    const {hand, reach} = this, dx = x - hand.x;
    if (hand.k < 0.02 || Math.abs(dx) > reach) return 0;
    const below = y - this.dome(dx);
    return below < 0 ? 0 : hand.k * (1 - ease((below - 16) / 14));
  }
  /** Drops dance on the umbrella nobody sees, and run off at its rim. */
  private umbrella(pixels: Int32Array, t: number): void {
    const {hand, reach} = this, {width, height, day} = this.plan, ink = INK[day ? 'day' : 'night'];
    if (hand.k < 0.05) return;
    const dot = (px: number, py: number, k: number) => {
      const x = Math.round(px), y = Math.round(py), at = y * width + x;
      if (x >= 0 && x < width && y >= 0 && y < height) pixels[at] = mix(pixels[at]!, day ? 0x6F8FBE : mix(ink.drop, ink.bright, 0.35 + 0.65 * this.lit(x, y)), Math.round(k * hand.k * 16) / 16);
    };
    const beat = Math.floor(t / 0.10), size = Math.round(reach);
    for (let dx = -size; dx <= size; dx++) {
      const own = chance(dx + 64, beat % 4096), top = this.dome(dx);
      if (own < 0.30) dot(hand.x + dx, top - (own < 0.10 ? 1.4 : 0), own < 0.10 ? 0.45 : 0.75);
    }
    for (const side of [-1, 1]) {const age = (t * 1.9 + (side + 1) * 0.27) % 1, y = this.dome(reach) + age * age * 15; for (let j = 0; j < 2; j++) dot(hand.x + side * (reach + 1), y - j, (0.7 - j * 0.3) * (1 - age * 0.6));}
  }
}
