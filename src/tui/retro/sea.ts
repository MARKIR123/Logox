/**
 * The night sea and its morning: Retro Modern's one picture. Everything follows from one light, the moon or the sun in the second O of the name, and from the
 * slope of the water; no reflection is drawn by hand. Pixels are half cells. All work happens on numbers: a frame is computed thirty times a second.
 *
 * Approved by Kurios on 2026-12-22 (`opus-tide-cabinet.mjs`), the lit air over the horizon on 2026-12-24. The speeds, the strength of the halo and the colours are
 * settled: do not add shows to them.
 */
import {existsSync, readFileSync} from 'node:fs';
import {z} from 'zod';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {markArt, type Mark, type MarkArt} from './mark.js';

const int = (color: string): number => Number.parseInt(color.slice(1), 16);
const mix = (a: number, b: number, k: number): number => {
  if (k <= 0 || a === b) return a;
  if (k >= 1) return b;
  const r = a >> 16 & 255, g = a >> 8 & 255, l = a & 255;
  return Math.round(r + ((b >> 16 & 255) - r) * k) << 16 | Math.round(g + ((b >> 8 & 255) - g) * k) << 8 | Math.round(l + ((b & 255) - l) * k);
};
/** Colours add like light, so a ring over blue never turns muddy. */
const add = (under: number, c: number, k: number): number => {
  const one = (shift: number) => {const u = under >> shift & 255; return Math.round(255 - (255 - u) * (255 - (c >> shift & 255) * k) / 255);};
  return one(16) << 16 | one(8) << 8 | one(0);
};
const names = new Map<number, string>();
export function hexOf(color: number): string {
  const known = names.get(color); if (known) return known;
  const name = '#' + color.toString(16).padStart(6, '0');
  if (names.size >= 20_000) names.clear();
  names.set(color, name); return name;
}
const ease = (x: number) => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
const gauss = (d: number, r: number) => Math.exp(-(d * d) / (2 * r * r));
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(value => (value + 0.5) / 16);
const bayer = (x: number, y: number) => BAYER[(y & 3) * 4 + (x & 3)]!;

interface Hour {
  readonly day: boolean; readonly page: number;
  /** Letters, ring of the badge and its core; `dusk` is a letter far from the light, `edge` its lit rim, `back` its dark one. */
  readonly fg: number; readonly ring: number; readonly core: number; readonly dusk: number; readonly edge: number; readonly back: number;
  /** From still water to a crest; `path` is how much light turns a crest into `lit`. */
  readonly water: readonly [number, number, number]; readonly lit: number; readonly path: number;
  readonly mirror: number; readonly mid: number; readonly light: number; readonly glow: number;
  readonly disc: readonly [number, number]; readonly halo: readonly number[];
  /** The thin air over the horizon in the light of the moon or the sun: at the water, above it, and where it runs into the sky. */
  readonly air: readonly [number, number, number];
}
const ink = z.string().regex(/^#[0-9A-F]{6}$/i).transform(int);
const hourSchema = z.strictObject({clay: ink, fg: ink, ring: ink, core: ink, dusk: ink, edge: ink, back: ink, water: z.tuple([ink, ink, ink]), lit: ink,
  mirror: ink, mid: ink, light: ink, glow: ink, disc: z.tuple([ink, ink]), halo: z.array(ink), air: z.tuple([ink, ink, ink])});
/** The picture's colours are theme data (`scenes/sea.json` beside the family's themes), read once: `dist/src` keeps the source layout, the bundle sits two levels up. */
const HOURS = (() => {
  const file = 'config/themes/retro-modern/scenes/sea.json', local = new URL('../../' + file, import.meta.url), bundled = new URL('../src/' + file, import.meta.url);
  return z.strictObject({night: hourSchema, day: hourSchema}).parse(JSON.parse(readFileSync(existsSync(local) ? local : bundled, 'utf8')));
})();
/** Baked clay, for what belongs to everyone and so has no member's colour. */
export const clay = (): string => hexOf(HOURS[isLightTheme() ? 'day' : 'night'].clay);
function hour(): Hour {
  const day = isLightTheme();
  return {...HOURS[day ? 'day' : 'night'], day, path: day ? 1.1 : 0.35, page: int(palette.bg)};
}

export interface SeaPlan {
  /** Cells across, half cells down. */
  readonly width: number; readonly height: number;
  readonly mark: Mark;
  /** Height of the mark in half cells, sixteen when left out. */
  readonly size?: number | undefined;
  /** Upper left corner of the mark; the water begins right below it. */
  readonly markX: number; readonly markY: number;
}
/** The person's lamp: a soft second light where the pointer is, `k` 0..1. */
export interface Lamp {readonly x: number; readonly y: number; readonly k: number}
const WAVES = [[0.11, 0.9, 1 / 1700, 1], [0.047, -0.55, -1 / 2600, 1.2], [0.29, 1.7, 1 / 1100, 0.45]] as const;
const FADE = 0.35;
const row = (j: number) => j < 14 ? j : 14 + (j - 14) * 0.62;
/** How much of each tone of `air` there is, and how much of the light lies on the water below it. */
const AIR = {night: [0.62, 0.34, 0.42, 0.62], day: [0.95, 0.62, 0.50, 0.55]} as const, SHEEN = 7;
const SEAS = [[-1.7, -1.5, 1.3], [1.5, 0.5, 1], [-0.5, 2.3, 0.8]] as const;

/** One picture of a given size. Reuse it from frame to frame: it keeps what does not move. */
export class Sea {
  readonly pixels: Int32Array;
  private readonly hour = hour();
  private readonly art: MarkArt;
  private readonly horizon: number;
  private readonly lightX: number;
  private readonly lightY: number;
  private readonly sines: readonly {readonly s: Float32Array; readonly c: Float32Array}[];
  private readonly shine: Float32Array;
  private readonly shades: Int32Array;
  private readonly reflection: number[][];
  private readonly mirror: Int32Array;
  private readonly tilts: readonly {readonly s: Float32Array; readonly c: Float32Array}[];
  private readonly bend: Float32Array;
  private readonly sin: Float32Array;
  private readonly cos: Float32Array;
  private readonly litMask: Uint8Array;
  private readonly skies = new Map<number, Int32Array>();
  private readonly air: Int32Array;
  private readonly dusk: Float32Array;
  constructor(readonly plan: SeaPlan) {
    const {width, height, mark, markX, markY} = plan;
    this.pixels = new Int32Array(width * height).fill(this.hour.page);
    const art = this.art = markArt(mark, plan.size);
    this.horizon = markY + Math.round(16 * art.scale); this.lightX = markX + art.lightX; this.lightY = markY + art.lightY;
    const along = (step: number) => ({s: Float32Array.from({length: width}, (_, i) => Math.sin(i * step)), c: Float32Array.from({length: width}, (_, i) => Math.cos(i * step))});
    this.sines = WAVES.map(([step]) => along(step)); this.tilts = [along(-0.17), along(0.33)];
    this.bend = new Float32Array(width); this.sin = new Float32Array(width); this.cos = new Float32Array(width);
    this.litMask = new Uint8Array(Math.max(0, Math.min(height, this.horizon)) * width);
    const T = this.hour, skyRows = Math.max(0, Math.min(height, this.horizon)), [low, middle, high, sheen] = AIR[T.day ? 'day' : 'night'], reach = 7.5 * art.scale;
    // The air lies thickest on the water, and only the moon lights it: straight below it is brightest, and with the distance from it the night comes back,
    // in a small window too.
    const near = Math.min(30 * art.scale, width * 0.19), lit = (dx: number, dy: number) => 1 / (1 + (dx * dx + dy * dy * 1.6) / (near * near)) ** 1.25;
    this.dusk = Float32Array.from({length: width}, (_, x) => sheen * lit(x - this.lightX, 0));
    this.air = new Int32Array(skyRows * width);
    for (let y = 0; y < skyRows; y++) {
      const v = (this.horizon - y - 0.5) / reach, a = high * Math.exp(-v * 0.62), b = middle * Math.exp(-v * 1.25), c = low * Math.exp(-v * 3);
      for (let x = 0; x < width; x++) {
        const k = lit(x - this.lightX, Math.max(0, this.horizon - y - 8 * art.scale));
        this.air[y * width + x] = mix(mix(mix(T.page, T.air[2], a * k), T.air[1], b * k), T.air[0], c * k);
      }
    }
    const depth = Math.max(0, height - this.horizon);
    // The original fade has eight steps between each of four stops. Keep both
    // rounds of RGB mixing in order, once per depth and crest rather than per pixel.
    this.shades = new Int32Array(depth * 50);
    for (let j = 0; j < depth; j++) {
      const faint = Math.round(((1 - j / (depth + 3)) ** 0.95) * 32) / 32;
      for (const lit of [0, 1]) {
        const stops = [T.page, T.water[0], T.water[1], lit ? T.lit : T.water[2]];
        for (let i = 0; i <= 24; i++) {
          const k = Math.min(2, i >> 3);
          this.shades[j * 50 + lit * 25 + i] = mix(T.page, mix(stops[k]!, stops[k + 1]!, (i - k * 8) / 8), faint);
        }
      }
    }
    this.mirror = Int32Array.from({length: width}, (_, x) => T.day ? T.mirror : mix(T.mirror, T.light, 0.55 * Math.exp(-(((x - this.lightX) / 19 / art.scale) ** 2))));
    // Only the horizontal displacement and its fractional blend vary over time.
    this.reflection = [...art.rows].reverse().map((line, j) => {
      const hits: number[] = [];
      let previous = 0;
      for (let i = 0; i <= line.length; i++) {
        const on = i < line.length && line[i] !== '.' && Math.abs(i - art.lightX) >= 9.5 * art.scale && bayer(i, j) >= 0.1 + j * 0.055 / art.scale ? 1 : 0;
        if (on || previous) hits.push(i, on, previous);
        previous = on;
      }
      return hits;
    });
    this.shine = new Float32Array(width * depth);
    for (let j = 0; j < depth; j++) for (let i = 0; i < width; i++) this.shine[j * width + i] = Math.exp(-(((i - this.lightX) / (8 * art.scale + row(j) * 2.2)) ** 2)) * 2.1;
  }

  /** The picture at `time` ms. The same time and lamp always give the same picture. */
  paint(time: number, lamp?: Lamp): Int32Array {
    const breath = Math.round((1 + 0.10 * Math.sin(time / 2100) + 0.05 * Math.sin(time / 3400 + 1)) * 50) / 50;
    this.sky(breath, lamp && lamp.k > 0.01 ? lamp : undefined);
    this.water(time); this.sheen(); this.reflect(time); this.glitter(time, breath, lamp && lamp.k > 0.01 ? lamp : undefined);
    return this.pixels;
  }

  private sky(breath: number, lamp: Lamp | undefined): void {
    const {width, height} = this.plan, end = Math.max(0, Math.min(height, this.horizon)) * width, known = lamp ? undefined : this.skies.get(breath);
    if (known) {this.pixels.set(known); return;}
    const {hour: T, pixels, lightX, lightY, litMask: lit} = this, sky = pixels.subarray(0, end); sky.set(this.air);
    lit.fill(0);
    const {markX, markY} = this.plan, {rows, scale, lightX: own} = this.art;
    const r0 = 19 * scale, r0Wide = r0 * 2.1;
    // Every pixel of a letter has a facing, and the light is a lamp: near it a letter is bright and its rim shines, far from it the letter sinks into blue.
    for (let j = 0; j < rows.length; j++) {
      const line = rows[j]!;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '.' || Math.abs(i - own) < 9.5 * scale) continue;
        const x = markX + i, y = markY + j; if (x < 0 || x >= width || y < 0 || y >= height) continue;
        let nx = 0, ny = 0;
        for (let b = -1; b < 2; b++) for (let a = -1; a < 2; a++) {
          if (!a && !b) continue;
          const ch = rows[j + b]?.[i + a];
          if (!ch || ch === '.') {nx += a; ny += b;}
        }
        const n = Math.hypot(nx, ny);
        const dx0 = lightX - x, dy0 = lightY - y, d0 = Math.hypot(dx0, dy0) || 1;
        const close0 = gauss(d0, r0) * breath, wide0 = gauss(d0, r0Wide) * breath;
        let near = close0 * 0.55 + wide0 * 0.42;
        let rim = (close0 * 0.8 + wide0 * 0.35) * (n ? (nx * dx0 + ny * dy0) / n / d0 : 0);
        if (lamp) {
          const dx1 = lamp.x - x, dy1 = lamp.y - y, d1 = Math.hypot(dx1, dy1) || 1, k1 = lamp.k * 0.9;
          const close1 = gauss(d1, 11) * k1, wide1 = gauss(d1, 11 * 2.1) * k1;
          near += close1 * 0.55 + wide1 * 0.42;
          rim += (close1 * 0.8 + wide1 * 0.35) * (n ? (nx * dx1 + ny * dy1) / n / d1 : 0);
        }
        const base = line[i] === 'w' ? T.core : line[i] === 'b' ? T.ring : T.fg, body = mix(mix(base, T.dusk, 0.5), base, Math.min(1, near));
        const at = y * width + x;
        sky[at] = rim > 0 ? mix(body, T.edge, Math.min(0.85, rim)) : mix(body, T.back, Math.min(0.6, -rim * 0.85)); lit[at] = 1;
      }
    }
    const skyRows = end / width;
    for (let y = 0; y < skyRows; y++) for (let x = 0; x < width; x++) {
      const at = y * width + x;
      if (lit[at]) continue;
      const d = Math.hypot(x - lightX, y - lightY); let k = (gauss(d, 8.5 * scale) * 0.30 + gauss(d, 20 * scale) * 0.26) * breath;
      if (lamp) k += gauss(Math.hypot(x - lamp.x, y - lamp.y), 8) * 0.22 * lamp.k;
      if (k > 0.012) sky[at] = mix(sky[at]!, T.glow, Math.min(0.7, Math.round(k * 64) / 64));
    }
    // The round light, and the coloured ring it makes through thin cloud: felt before it is seen.
    for (let y = Math.max(0, Math.floor(lightY) - Math.ceil(14 * scale)); y < Math.min(skyRows, lightY + 15 * scale); y++) for (let x = Math.max(0, Math.floor(lightX) - Math.ceil(16 * scale)); x < Math.min(width, lightX + 17 * scale); x++) {
      const dx = x - lightX, dy = y - lightY, d = Math.hypot(dx, dy) / scale, at = y * width + x;
      if (d < 4.8) {
        const c = SEAS.some(([a, b, r]) => Math.hypot(dx / scale - a, dy / scale - b) < r) ? T.disc[1] : T.disc[0];
        sky[at] = (4.8 - d) * scale < 0.5 ? mix(c, T.day ? T.glow : T.ring, T.day ? 0.45 : 0.22) : c; continue;
      }
      const a = 0.36 * breath * gauss(d - 8.8, 1.35);
      if (a < 0.03 || (Math.abs(dx) > 11.5 * scale && lit[at])) continue;
      const v = Math.max(0, Math.min(T.halo.length - 1.001, ((d - 8.8) / 4.6 + 0.5) * (T.halo.length - 1))), i = Math.floor(v), c = mix(T.halo[i]!, T.halo[i + 1]!, v - i);
      sky[at] = T.day ? mix(sky[at]!, c, Math.min(1, a * 1.25)) : add(sky[at]!, c, Math.min(1, a));
    }
    if (!lamp) this.skies.set(breath, sky.slice());
  }

  private water(time: number): void {
    const {hour: T, pixels, sines, shine} = this, {width, height} = this.plan, depth = height - this.horizon;
    const r0 = T.page, shades = this.shades;
    const w0s = sines[0]!.s, w0c = sines[0]!.c, w1s = sines[1]!.s, w1c = sines[1]!.c, w2s = sines[2]!.s, w2c = sines[2]!.c;
    const d0 = WAVES[0][1], sp0 = WAVES[0][2], sz0 = WAVES[0][3];
    const d1 = WAVES[1][1], sp1 = WAVES[1][2], sz1 = WAVES[1][3];
    const d2 = WAVES[2][1], sp2 = WAVES[2][2], sz2 = WAVES[2][3];
    for (let j = 0; j < depth; j++) {
      const q = row(j), cover = (1 - j / depth) ** 0.6 * 1.2, start = (this.horizon + j) * width, calm = Math.min(0.8, q / 20 * 0.45), base = 1.775 - Math.min(1.25, q / 20 * 1.85);
      const p0 = q * d0 + time * sp0, p1 = q * d1 + time * sp1, p2 = q * d2 + time * sp2;
      const s0 = Math.sin(p0) * sz0, c0 = Math.cos(p0) * sz0;
      const s1 = Math.sin(p1) * sz1, c1 = Math.cos(p1) * sz1;
      const s2 = Math.sin(p2) * sz2, c2 = Math.cos(p2) * sz2;
      const calmFactor = 0.775 * (1 - calm), shineOff = j * width;
      for (let i = 0; i < width; i++) {
        if (cover < bayer(i + 2, j + 1)) {pixels[start + i] = r0; continue;}
        const wave = w0s[i]! * c0 + w0c[i]! * s0 + w1s[i]! * c1 + w1c[i]! * s1 + w2s[i]! * c2 + w2c[i]! * s2, light = shine[shineOff + i]!;
        const v = base + wave * 0.645 + light * calmFactor + (bayer(i, j) - 0.5) * 1.25, k = Math.floor(v);
        const step = k < 0 ? 0 : k >= 3 ? 24 : k * 8 + Math.round(ease((v - k - 1 + FADE) / FADE) * 8);
        pixels[start + i] = shades[j * 50 + (light > T.path ? 25 : 0) + step]!;
      }
    }
  }

  /** The first rows of the water lie so flat that they carry the light of the air above them: the sky does not end in a cut. */
  private sheen(): void {
    const {hour: T, pixels, dusk} = this, {width, height} = this.plan, tone = T.day ? T.air[0] : mix(T.air[2], T.air[0], 0.4);
    for (let j = 0; j < SHEEN && this.horizon + j < height; j++) {
      const fall = Math.exp(-j / 2.4), start = (this.horizon + j) * width;
      for (let i = 0; i < width; i++) {
        const k = Math.round(dusk[i]! * fall * 24) / 24;
        if (k > 0) pixels[start + i] = mix(pixels[start + i]!, tone, k);
      }
    }
  }

  /** The name in the water, swaying by fractions of a pixel so that whole rows never hop sideways. Under the light, its light is its reflection. */
  private reflect(time: number): void {
    const {pixels, reflection, mirror} = this, {width, height, markX} = this.plan, {scale} = this.art;
    for (let j = 0; j < reflection.length; j++) {
      const hits = reflection[j]!, y = this.horizon + 1 + j; if (y >= height) return;
      const off = Math.sin(j * 0.9 / scale + time / 900) * (0.4 * scale + j * 0.12), o = Math.floor(off), f = ease((off - o - 0.25) / 0.5);
      for (let i = 0; i < hits.length; i += 3) {
        const a = hits[i + 1]! * (1 - f) + hits[i + 2]! * f, x = markX + hits[i]! + o;
        if (!a || x < 0 || x >= width) continue;
        const at = y * width + x;
        pixels[at] = mix(pixels[at]!, mirror[x]!, Math.round(a * 8) / 8);
      }
    }
  }

  /** Where the swell tilts toward the eye it flashes; where it tilts away the water stays dark. */
  private glitter(time: number, breath: number, lamp: Lamp | undefined): void {
    const {hour: T, pixels, tilts, bend, sin, cos} = this, {width, height} = this.plan, depth = height - this.horizon;
    for (let i = 0; i < width; i++) {
      bend[i] = i * 0.10 + 1.3 * Math.sin(i * 0.045 + time / 1900);
      const b = bend[i]!;
      sin[i] = Math.sin(b);
      cos[i] = Math.cos(b);
    }
    const [a1, a2] = tilts, l0x = this.lightX;
    for (let j = 0; j < depth; j++) {
      const q = row(j), y = this.horizon + j, p0 = j * 1.9 - time / 720, p1 = j * 3.1 + time / 540, p2 = j * 0.7 - time / 630;
      const s0 = Math.sin(p0), c0 = Math.cos(p0), s1 = Math.sin(p1) * 0.7, c1 = Math.cos(p1) * 0.7, s2 = Math.sin(p2) * 0.5, c2 = Math.cos(p2) * 0.5;
      const reach = (1 - j / (depth + 3)) ** 0.95, sway = Math.sin(q * 0.9 + time / 1700) * (0.3 + q * 0.12);
      const l0w = 3 * this.art.scale + q * 0.62;
      let f = l0x + sway - l0w * 3.2, t = l0x + sway + l0w * 3.2, l1r = 0, l1g = 0;
      if (lamp) {
        l1r = gauss(y - Math.max(this.horizon, lamp.y), 5); l1g = lamp.k * 0.8;
        const lf = lamp.x + sway - 6 * 3.2, lt = lamp.x + sway + 6 * 3.2;
        if (lf < f) f = lf;
        if (lt > t) t = lt;
      }
      const from = Math.max(0, Math.floor(f)), to = Math.min(width, Math.ceil(t)), rowOff = y * width;
      for (let i = from; i < to; i++) {
        const tilt = sin[i]! * c0 + cos[i]! * s0 + a1!.s[i]! * c1 + a1!.c[i]! * s1 + a2!.s[i]! * c2 + a2!.c[i]! * s2;
        let a = 0;
        const sA = Math.abs(i - l0x - sway) / l0w;
        if (sA <= 3.2) a = ease((tilt * 0.5 + 0.42 * breath - sA * sA * 0.42) / 0.62) * reach * Math.min(1, 1.25 - sA * 0.28);
        if (lamp) {
          const sB = Math.abs(i - lamp.x - sway) / 6;
          if (sB <= 3.2) {
            const b = ease((tilt * 0.5 + 0.42 * lamp.k - sB * sB * 0.42) / 0.62) * l1r * l1g * Math.min(1, 1.25 - sB * 0.28);
            if (b > a) a = b;
          }
        }
        if (a > 0.05) {
          const at = rowOff + i, qk = Math.round(Math.min(1, a) * 16) / 16;
          pixels[at] = qk < 0.5 ? mix(pixels[at]!, T.mid, qk * 2) : mix(T.mid, T.light, qk * 2 - 1);
        }
      }
    }
  }
}
