/**
 * Weather over the start page's sea. The sea and its light stay what they are (`sea.ts`); weather only comes by. Most days are clear, one day has one weather
 * however often the page is opened, and it follows the season, never the person's place or how their work went.
 */
import type {MarkArt} from './mark.js';

export type Weather = 'clear' | 'snow';
/** A number in 0..1 that only depends on what goes in. */
const chance = (a: number, b = 0): number => {
  let h = Math.imul(a ^ 0x9E3779B9, 0x85EBCA6B) ^ Math.imul(b + 0x7F4A7C15, 0xC2B2AE35);
  h = Math.imul(h ^ h >>> 15, 0x2C1B3C6D); h = Math.imul(h ^ h >>> 12, 0x297A2D39);
  return ((h ^ h >>> 15) >>> 0) / 4294967296;
};
/** The weather of the local day `now` falls on. It always snows at Christmas. */
export function weatherAt(now: number): Weather {
  const date = new Date(now), month = date.getMonth() + 1, day = date.getDate();
  if (month === 12 && day >= 24 && day <= 26) return 'snow';
  const winter = month === 12 && day >= 10 || month <= 2;
  return winter && chance(date.getFullYear() * 400 + month * 32 + day) < 0.25 ? 'snow' : 'clear';
}

const mix = (a: number, b: number, k: number): number => {
  if (k <= 0) return a;
  if (k >= 1) return b;
  const r = a >> 16 & 255, g = a >> 8 & 255, l = a & 255;
  return Math.round(r + ((b >> 16 & 255) - r) * k) << 16 | Math.round(g + ((b >> 8 & 255) - g) * k) << 8 | Math.round(l + ((b & 255) - l) * k);
};
const ease = (x: number) => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);

export interface SnowPlan {
  readonly width: number; readonly height: number; readonly horizon: number; readonly day: boolean;
  readonly art: MarkArt; readonly markX: number; readonly markY: number;
  /** Edges that snow can lie on besides the name: half row `y`, from `x` on. */
  readonly ledges: readonly {readonly x: number; readonly y: number; readonly width: number}[];
}
/** Far, middle and near flakes: half cells per second, strength, share of all, and how much of the water they fall in front of. */
const DEPTHS = [{speed: 2.6, k: 0.42, share: 0.55, land: [0, 0.10]}, {speed: 4.4, k: 0.68, share: 0.3, land: [0.12, 0.42]}, {speed: 6.8, k: 0.95, share: 0.15, land: [0.45, 0.95]}] as const;
const MELT = 0.7, SETTLE = 150;
interface Flake {readonly depth: number; readonly land: number; readonly turn: number; readonly shift: number; readonly sway: number}
/** Snow that has come to rest: `from` is when it is there, 0..1 of the whole. */
interface Rest {readonly at: number; readonly from: number; readonly color: number; readonly k: number}
/** A hand through the air carries the flakes near it along for a moment; `push` is in half cells. */
interface Gust {readonly x: number; readonly y: number; readonly pushX: number; readonly pushY: number; readonly at: number}
/** Snow that was brushed off, on its way down to the water. */
interface Grain {x: number; y: number; vx: number; vy: number; readonly from: number; readonly land: number; landed: number}
/** Brushed snow stays away for a while and then settles again, in seconds. */
const BARE = 9, REGROW = 26, GUST = 1.7, GRAINS = 180;

export class Snow {
  private readonly flakes: readonly Flake[];
  private readonly rests: readonly Rest[];
  private readonly letters = new Set<number>();
  private readonly lightX: number;
  private readonly lightY: number;
  private readonly near: number;
  /** Seconds this snow has been watched: hands and grains live on it, whatever the time of day does. */
  private clock = 0;
  private last: number | undefined;
  private hand: {readonly x: number; readonly y: number; readonly at: number} | undefined;
  private readonly bared: Float64Array;
  private gusts: Gust[] = [];
  private grains: Grain[] = [];
  private shed = 0;
  constructor(readonly plan: SnowPlan) {
    const {width, height, horizon, art, markX, markY, day} = plan, water = Math.max(0, height - horizon);
    this.lightX = markX + art.lightX; this.lightY = markY + art.lightY; this.near = Math.min(30 * art.scale, width * 0.2);
    this.flakes = Array.from({length: Math.round(width * height / 120)}, (_, i): Flake => {
      const pick = chance(i, 1), depth = pick < DEPTHS[0].share ? 0 : pick < DEPTHS[0].share + DEPTHS[1].share ? 1 : 2, [from, to] = DEPTHS[depth]!.land;
      const land = horizon + Math.round(water * (from + (to - from) * chance(i, 2)));
      return {depth, land, turn: (land + 4) / (DEPTHS[depth]!.speed * (0.85 + 0.3 * chance(i, 3))) + MELT, shift: chance(i, 4), sway: chance(i, 5) * 6.28};
    });
    const rests: Rest[] = [], lie = (x: number, y: number, from: number, k = 1) => {
      if (x < 0 || x >= width || y < 0 || y >= height) return;
      const close = this.lit(x, y);
      rests.push({at: y * width + x, from, k, color: day ? mix(0xFFFFFF, 0xFFF6EA, close) : mix(0x9FB6E4, 0xFFFFFF, Math.min(1, 0.25 + close))});
    };
    // The drawing still has the second O; the page shows the moon in its place.
    const {rows} = art, solid = (x: number, y: number) => {const ink = rows[y]?.[x]; return ink !== undefined && ink !== '.' && Math.abs(x - art.lightX) >= 9.5 * art.scale;};
    // Snow lies where a stroke has nothing above it: on its upper pixels first, then in a low heap over the middle of a flat piece. A thin shade under it
    // keeps white snow and white letters apart. The badge is small, and so are letters two pixels thick: there the snow only touches them.
    const thin = art.scale < 1.3, badge = art.width > 72 * art.scale ? 16 * art.scale : 0, shade = day ? 0x5B7096 : 0x4C68A8;
    for (let y = 0; y < rows.length; y++) for (let x = 0; x < art.width; x++) {
      if (!solid(x, y)) continue;
      this.letters.add((markY + y) * width + markX + x);
      if (solid(x, y - 1) || solid(x - 1, y) && !solid(x - 1, y - 1)) continue;
      let end = x; while (solid(end + 1, y) && !solid(end + 1, y - 1)) end++;
      const wide = end - x + 1, small = x < badge, left = solid(x - 1, y - 1), right = solid(end + 1, y - 1);
      for (let i = x; i <= end; i++) {
        const rim = Math.min(left ? 99 : i - x, right ? 99 : end - i), seed = (markY + y) * 512 + i, from = 0.30 * chance(seed, 6), at = (markY + y + 1) * width + markX + i;
        lie(markX + i, markY + y, from, small ? day ? 0.3 : 0.5 : (wide < 3 ? 0.6 : day ? 0.88 : 1) * (thin ? day ? 0.35 : 0.8 : 1));
        if (!small && !thin && wide >= 3 && solid(i, y + 1) && markX + i >= 0 && markX + i < width) rests.push({at, from, color: shade, k: day ? 0.35 : 0.55});
        if (!small && wide >= 5 && rim >= 1) lie(markX + i, markY + y - 1, 0.30 + 0.35 * chance(seed, 8) + (rim < 2 ? 0.2 : 0));
        // Only where a stroke gives it shelter does it pile up higher, and it leans there.
        const lean = left ? i - x : right ? end - i : 99;
        if (!small && wide >= 5 && lean < wide * 0.6) lie(markX + i, markY + y - 2, 0.62 + 0.35 * lean / (wide * 0.6));
      }
    }
    // On an edge of glass it lies like a drift, thin and thick without ever ending in a step.
    for (const ledge of plan.ledges) for (let i = 0; i < ledge.width; i++) {
      const x = ledge.x + i, drift = Math.sin(i * 0.087 + 1) + 0.6 * Math.sin(i * 0.19 + 2.4) + 0.25 * Math.sin(i * 0.47), end = ease((Math.min(i, ledge.width - 1 - i) + 1) / 7);
      lie(x, ledge.y, 0.2 * chance(x, 11), (day ? 1 : 0.80) * end * (0.22 + 0.78 * ease((drift + 1.3) / 1.7)));
      lie(x, ledge.y - 1, 0.45 + 0.3 * chance(x, 12), (day ? 1 : 0.72) * end * ease((drift - 0.35) / 0.95));
    }
    this.rests = rests; this.bared = new Float64Array(rests.length).fill(-1e9);
  }
  /** How much of a resting pixel is there `settled` into the snowfall: none before its turn, and none for a while after a hand has passed. */
  private lies(index: number, settled: number): number {
    const {from} = this.rests[index]!, back = (this.clock - this.bared[index]! - BARE * (1 + 0.6 * from)) / REGROW;
    return settled > from && back > 0 ? Math.min(1, (settled - from) / 0.05, back) : 0;
  }
  /** The hand (in half cells) moved: it stirs the air on its way and brushes off what lies there. A touched letter also lets go of the snow above the hand. */
  private brush(x: number, y: number, settled: number): void {
    const {width, height, horizon, art} = this.plan, was = this.hand;
    if (was && x === was.x && y === was.y) return;
    this.hand = {x, y, at: this.clock};
    if (!was) return;
    const dx = x - was.x, dy = y - was.y, way = Math.hypot(dx, dy), speed = Math.min(70, way / Math.max(0.03, Math.min(0.1, this.clock - was.at))), ux = dx / way, uy = dy / way;
    this.gusts = [...this.gusts.filter(gust => this.clock - gust.at < GUST).slice(-9), {x: x - dx / 2, y: y - dy / 2, pushX: ux * speed * 0.10, pushY: uy * speed * 0.05, at: this.clock}];
    const reach = 2.6 * Math.max(1, art.scale), above = 13 * art.scale, touched = this.letters.has(Math.round(y) * width + Math.round(x)) || this.letters.has(Math.round(was.y) * width + Math.round(was.x));
    for (let index = 0; index < this.rests.length; index++) {
      const rest = this.rests[index]!, rx = rest.at % width, ry = Math.floor(rest.at / width);
      // The nearest point of the way the hand took, so that a quick sweep leaves no gaps.
      const along = Math.max(0, Math.min(1, ((rx - was.x) * dx + (ry - was.y) * dy) / (way * way))), hx = was.x + dx * along, hy = was.y + dy * along;
      if (Math.abs(rx - hx) > reach || ry - hy > reach || hy - ry > (touched && this.letters.has(rest.at + width) ? above : reach)) continue;
      const lay = this.lies(index, settled);
      if (lay <= 0) continue;
      this.bared[index] = this.clock;
      if (lay * rest.k < 0.5 || this.grains.length >= GRAINS) continue;
      const seed = this.shed++, a = chance(seed, 31), b = chance(seed, 32), c = chance(seed, 33), water = height - horizon;
      this.grains.push({x: rx, y: ry, vx: ux * speed * (0.10 + 0.22 * a) + (b - 0.5) * 5, vy: Math.min(0, uy * speed * 0.15) - 5 * c, from: ry, land: Math.max(ry + 2, horizon + water * (0.08 + 0.3 * a * b)), landed: -1});
    }
  }
  /** Brushed snow drops as powder: quick at first, then held by the air, and gone in the water. */
  private drop(pixels: Int32Array, dt: number): void {
    const {width, height, day} = this.plan;
    this.grains = this.grains.filter(grain => grain.landed < 0 || this.clock - grain.landed < 0.6);
    for (const grain of this.grains) {
      if (grain.landed < 0) {
        grain.vy += (17 - grain.vy) * (1 - Math.exp(-dt * 2.2)); grain.vx *= Math.exp(-dt * 1.6); grain.x += grain.vx * dt; grain.y += grain.vy * dt;
        if (grain.y >= grain.land) {grain.y = grain.land; grain.landed = this.clock;}
      }
      const x = Math.round(grain.x), y = Math.round(grain.y), at = y * width + x;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const near = this.lit(x, y), fade = grain.landed < 0 ? 1 : 1 - ease((this.clock - grain.landed) / 0.6), white = this.letters.has(at) || day;
      pixels[at] = mix(pixels[at]!, white ? day && !this.letters.has(at) ? 0xFFFFFF : 0x7F97C8 : mix(0xA9C0EE, 0xFFFFFF, near), Math.round((white && !day ? 0.45 : 0.55 + 0.35 * near) * fade * 16) / 16);
    }
  }
  private lit(x: number, y: number): number {return 1 / (1 + ((x - this.lightX) ** 2 + ((y - this.lightY) ** 2) * 0.7) / (this.near * this.near));}

  /** Lets it snow over `pixels`, which hold the sea at the same `time` (ms). `lain` is how long it has been snowing on the name, in ms; `hand` is where the pointer is, in half cells. */
  paint(pixels: Int32Array, time: number, lain: number, hand?: {readonly x: number; readonly y: number}): void {
    const {width, height, day, art} = this.plan, t = time / 1000, settled = Math.min(1, 0.34 + 0.66 * lain / 1000 / SETTLE), disc = 4.8 * art.scale;
    const passed = this.last === undefined || time < this.last ? 0 : (time - this.last) / 1000;
    this.last = time; this.clock += passed;
    if (hand) this.brush(hand.x, hand.y, settled); else this.hand = undefined;
    for (let index = 0; index < this.rests.length; index++) {
      const lay = this.lies(index, settled), {at, color, k} = this.rests[index]!;
      if (lay > 0) pixels[at] = mix(pixels[at]!, color, k * Math.round(lay * 8) / 8);
    }
    for (let i = 0; i < this.flakes.length; i++) {
      const {depth, land, turn, shift, sway} = this.flakes[i]!, run = t / turn + shift, round = Math.floor(run), age = (run - round) * turn, fall = turn - MELT, down = Math.min(1, age / fall);
      let y = -3 + (land + 3) * down, side = chance(i, round % 4096 + 20) * (width + 12) - 6 + down * fall * 0.35 + Math.sin(age * 0.7 + sway) * (0.8 + depth * 0.7);
      if (this.gusts.length && age < fall) {
        let pushX = 0, pushY = 0;
        for (const gust of this.gusts) {
          const since = this.clock - gust.at, k = since >= GUST ? 0 : Math.min(1, since / 0.15) * (1 - ease(since / GUST)) * Math.exp(-((side - gust.x) ** 2 + (y - gust.y) ** 2) / 90);
          pushX += gust.pushX * k; pushY += gust.pushY * k;
        }
        const most = Math.min(1, 9 / Math.max(1, Math.hypot(pushX, pushY)));
        side += pushX * most; y += pushY * most;
      }
      const x = Math.round(side);
      const top = Math.floor(y), part = Math.round(ease((y - top - 0.72) / 0.28) * 4) / 4;
      if (x < 0 || x >= width || top >= height) continue;
      const near = this.lit(x, y), over = Math.hypot(x - this.lightX, y - this.lightY) < disc;
      const k = DEPTHS[depth]!.k * (age > fall ? 1 - ease((age - fall) / MELT) : 1) * (day ? 0.75 : 0.30 + 0.70 * near);
      // Against the moon and against a bright sky a flake is a small shadow, everywhere else it is a small light.
      const color = over ? day ? 0xFFF1DE : 0x9FB2DC : day ? mix(0x9DB4D3, 0xE9A777, near * 0.6) : mix(0x9DBBF5, 0xFFFFFF, near);
      for (const [row, share] of [[top, 1 - part], [top + 1, part]] as const) {
        const at = row * width + x;
        if (share && row >= 0 && row < height && !(depth === 0 && this.letters.has(at))) pixels[at] = mix(pixels[at]!, color, Math.round(k * share * 16) / 16);
      }
    }
    if (this.grains.length) this.drop(pixels, Math.min(0.1, passed));
  }
}
