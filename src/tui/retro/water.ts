/**
 * The water behind the pages. A page opens with one picture of the sea under frosted glass, and while somebody looks the water runs on. Behind glass it is
 * slow and soft, so a half cell is only painted again once it is visibly off: one step costs a few milliseconds and touches a few cells in a hundred.
 */
import {themeRevision} from '../../config/theme-palette.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {glassPane, glassTone} from './glass.js';
import {hexOf, Sea} from './sea.js';
import {glassLook} from './sheet.js';

/** How much of the sea a page lets through: enough to feel the place, never enough to read it. */
const THROUGH = 0.78;
/** The moment of the sea a page opens with; without motion it stays there. */
const STILL = 5200;
/** How long one picture of the moving water stands (ms). */
export const WATER_MS = 100;
/** How far the light of a half cell may drift, of 255, before it is painted again. */
const STIR = 4;
/** The blur of frosted glass (`glass.ts`: 9 across, 5 down), across on every second column: nothing finer is left to see. */
const weigh = (radius: number, step: number) => {
  const reach = Math.floor(radius / step), raw = Array.from({length: reach * 2 + 1}, (_, i) => Math.exp(-(((i - reach) * step) ** 2) / (radius * radius * 0.45))), sum = raw.reduce((a, b) => a + b, 0);
  return Float32Array.from(raw, value => value / sum);
};
const ACROSS = weigh(9, 2), DOWN = weigh(5, 1);

export type Pane = readonly (readonly string[])[];
class Water {
  pane: Pane;
  private readonly sea: Sea;
  /** The light each half cell was last painted from. */
  private readonly shown: Float32Array;
  private readonly half: number;
  private readonly soft: Float32Array;
  private readonly smooth: Float32Array;
  /** One row with the page's colour on either side of it. */
  private readonly padded: Float32Array;
  private readonly tone: (r: number, g: number, b: number) => string;
  constructor(readonly key: string, private readonly width: number, private readonly height: number, public time: number) {
    const sea = this.sea = new Sea({width, height, mark: 'light', markX: Math.round(width * 0.78) - 8, markY: Math.max(0, Math.min(8, Math.round(height * 0.06)))}), pixels = sea.paint(time);
    const behind = (x: number, y: number) => x < 0 || y < 0 || x >= width || y * 2 >= height ? undefined : {top: hexOf(pixels[y * 2 * width + x]!), bottom: hexOf(pixels[(y * 2 + 1) * width + x]!)};
    const look = {...glassLook(), picture: true, rim: 0}, ground = palette.bg, glass = glassTone(look), tones = new Map<string, string>();
    const through = (color: string) => {let known = tones.get(color); if (!known) {if (tones.size > 20_000) tones.clear(); tones.set(color, known = mixHex(color, ground, THROUGH));} return known;};
    this.tone = (r, g, b) => through(glass(r, g, b));
    this.pane = glassPane(behind, {x: 0, y: 0, width, height}, look).map(row => row.map(through));
    this.half = Math.ceil(width / 2);
    const line = this.half * 3;
    this.smooth = new Float32Array(line * height);
    this.soft = new Float32Array(line * (height + DOWN.length - 1));
    this.shown = new Float32Array(width * height * 3);
    const page = Number.parseInt(ground.slice(1), 16);
    for (let i = 0; i < this.soft.length; i++) this.soft[i] = page >> (2 - i % 3) * 8 & 255;
    this.padded = Float32Array.from({length: (this.half + ACROSS.length - 1) * 3}, (_, i) => page >> (2 - i % 3) * 8 & 255);
    this.blur(pixels);
    this.update(true);
  }
  /** Across uses a symmetric kernel on exact half integers. Down rounds to float after each tap, as in the original blur. */
  private blur(pixels: Int32Array): void {
    const {width, height, half, soft, smooth, padded} = this, line = half * 3;
    const wide = ACROSS.length >> 1, deep = DOWN.length >> 1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < half; x++) {
        const at = y * width + x * 2, a = pixels[at]!, b = x * 2 + 1 < width ? pixels[at + 1]! : a, to = (wide + x) * 3;
        padded[to] = ((a >> 16 & 255) + (b >> 16 & 255)) / 2;
        padded[to + 1] = ((a >> 8 & 255) + (b >> 8 & 255)) / 2;
        padded[to + 2] = ((a & 255) + (b & 255)) / 2;
      }
      const offset = (y + deep) * line;
      for (let i = 0; i < line; i++) {
        soft[offset + i] = (padded[i]! + padded[i + 24]!) * ACROSS[0]! + (padded[i + 3]! + padded[i + 21]!) * ACROSS[1]!
          + (padded[i + 6]! + padded[i + 18]!) * ACROSS[2]! + (padded[i + 9]! + padded[i + 15]!) * ACROSS[3]! + padded[i + 12]! * ACROSS[4]!;
      }
    }
    // Keep the accumulator in a register. Float32 rounding after each term is
    // observable at the drift threshold; combine neither taps nor roundings.
    const f = Math.fround;
    for (let i = 0; i < smooth.length; i++) {
      let v = f(soft[i]! * DOWN[0]!);
      v = f(v + soft[i + line]! * DOWN[1]!);
      v = f(v + soft[i + line * 2]! * DOWN[2]!);
      v = f(v + soft[i + line * 3]! * DOWN[3]!);
      v = f(v + soft[i + line * 4]! * DOWN[4]!);
      v = f(v + soft[i + line * 5]! * DOWN[5]!);
      v = f(v + soft[i + line * 6]! * DOWN[6]!);
      v = f(v + soft[i + line * 7]! * DOWN[7]!);
      v = f(v + soft[i + line * 8]! * DOWN[8]!);
      v = f(v + soft[i + line * 9]! * DOWN[9]!);
      smooth[i] = v + soft[i + line * 10]! * DOWN[10]!;
    }
  }
  run(ms: number): void {
    if (!ms) return;
    this.blur(this.sea.paint(this.time += ms));
    this.update(false);
  }
  private update(initial: boolean): void {
    const {width, shown, smooth, half} = this;
    this.pane = this.pane.map((row, y) => {
      let moved: string[] | undefined;
      const end = ((y + 1) * half - 1) * 3;
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 3, i = (y * half + (Math.max(0, x - 1) >> 1)) * 3, j = Math.min(end, i + 3);
        const f = !x ? 0 : x & 1 ? 0.25 : 0.75;
        const r = smooth[i]! + (smooth[j]! - smooth[i]!) * f, g = smooth[i + 1]! + (smooth[j + 1]! - smooth[i + 1]!) * f,
          b = smooth[i + 2]! + (smooth[j + 2]! - smooth[i + 2]!) * f;
        if (!initial && Math.abs(r - shown[at]!) < STIR && Math.abs(g - shown[at + 1]!) < STIR && Math.abs(b - shown[at + 2]!) < STIR) continue;
        shown[at] = r; shown[at + 1] = g; shown[at + 2] = b;
        if (initial) continue;
        const color = this.tone(r, g, b);
        if (row[x] !== color) (moved ??= row.slice())[x] = color;
      }
      return moved ?? row;
    });
  }
}

let water: Water | undefined;
function waterOf(width: number, height: number): Water {
  const key = width + 'x' + height + ':' + themeRevision();
  // After a resize the water goes on from where it was.
  return water?.key === key ? water : water = new Water(key, width, height * 2, water?.time ?? STILL);
}
/** The glass of a page `width` × `height` cells, one row per half cell, as the water stands now. A row that did not change stays the same array. */
export const pagePane = (width: number, height: number): Pane => waterOf(width, height).pane;
/** Lets the water run on for `ms`. */
export function stirPage(width: number, height: number, ms: number): void {waterOf(width, height).run(ms);}
