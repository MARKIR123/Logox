/**
 * Retro Modern's glass: a pane that carries the colours behind it. `glassPane()` is pure: it reads the cells behind the pane, blurs the light they give off
 * and returns one colour per half cell. The caller draws words on top and owns the layer order: page, timeline, critters, glass, input. Glass never lies on
 * glass, and it needs colour behind it; on an empty page use a plain surface.
 *
 * Coordinates are half cells vertically: a terminal row holds an upper and a lower half, so `y` and `height` count halves.
 */

/** What one terminal cell shows: its two halves and, when it holds a glyph, the glyph's colour. Missing halves are the page. */
export interface BackdropCell {readonly top?: string | undefined; readonly bottom?: string | undefined; readonly ink?: string | undefined}
export type Backdrop = (x: number, row: number) => BackdropCell | undefined;
export interface GlassRect {readonly x: number; readonly y: number; readonly width: number; readonly height: number}

export const glassMaterials = ['frosted', 'clear', 'acrylic', 'liquid', 'tide', 'sheet'] as const;
export type GlassMaterial = typeof glassMaterials[number];
export const glassStrengths = ['solid', 'medium', 'clear'] as const;
export type GlassStrength = typeof glassStrengths[number];
/** How much of the backdrop comes through, from almost solid to fully clear. */
const CLARITY: Readonly<Record<GlassStrength, number>> = {solid: 0.12, medium: 0.62, clear: 1};

export interface GlassLook {
  readonly material: GlassMaterial;
  readonly strength: GlassStrength;
  /** The page behind everything; also decides whether the glass is darkened or lightened to keep words readable. */
  readonly page: string;
  /** The colour of the pane itself, and of the light on its edge. */
  readonly frost: string;
  readonly shine: string;
  /** Lit wave crests of the `tide` material. */
  readonly crest: string;
  /** Tinted glass takes this colour instead of `frost` and keeps more of it. */
  readonly tint?: string | undefined;
  /** What lies behind is a picture with its own light: take its colours as they are. A timeline is mostly dark page, so its few colours are made to shine. */
  readonly picture?: boolean | undefined;
  /** Light on the upper edge, 0..1; leave it out for the material's own. A pane with words in its first row has none. */
  readonly rim?: number | undefined;
}

interface Recipe {
  /** Blur radius across and down, in half cells. */
  readonly across: number; readonly down: number;
  /** Share of the pane's own colour when solid and when clear. */
  readonly veil: readonly [number, number];
  readonly grain: number; readonly lens?: boolean; readonly sway?: boolean; readonly rim?: number;
  /** Fills keep the colours they have on the page instead of being made to shine. */
  readonly plain?: boolean;
  /** Pale fills are colours of their own, like the band of a message in the morning, and dark ink on a light page is only text, whatever its hue. */
  readonly tints?: boolean;
  /** By day and by night: how much of the shade and of the hue the blur left over the page comes through. Wide blur greys a colour that only fills a line. */
  readonly hue?: {readonly day: readonly [number, number]; readonly night: readonly [number, number]};
}
const RECIPES: Readonly<Record<GlassMaterial, Recipe>> = {
  frosted: {across: 9, down: 5, veil: [0.94, 0.06], grain: 0, rim: 0.07},
  clear: {across: 5, down: 2, veil: [0.92, 0.02], grain: 0, rim: 0.07, plain: true},
  acrylic: {across: 16, down: 8, veil: [0.96, 0.36], grain: 0},
  liquid: {across: 2, down: 1, veil: [0.92, 0.02], grain: 0, lens: true},
  sheet: {across: 11, down: 8, veil: [0.94, 0.06], grain: 0, tints: true, hue: {day: [0.42, 2.2], night: [0.9, 1.4]}},
  tide: {across: 5, down: 3, veil: [0.94, 0.08], grain: 0, sway: true},
};
const TINT_VEIL = [0.96, 0.26] as const;
/** Darkest dark glass and lightest light glass may get, as relative luminance: the theme's text keeps at least 4.5:1 on either side. */
const DARK_LIMIT = 0.135, LIGHT_LIMIT = 0.36;
/** Cells sampled around the pane, so colour just outside an edge still reaches it. */
const MARGIN = 18;

type Rgb = readonly [number, number, number];
const parsed = new Map<string, Rgb>();
function rgb(color: string): Rgb {
  const known = parsed.get(color); if (known) return known;
  const value = Number.parseInt(color.slice(1), 16), next: Rgb = [value >> 16 & 255, value >> 8 & 255, value & 255];
  if (parsed.size >= 4096) parsed.clear();
  parsed.set(color, next); return next;
}
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const byte = (value: number) => value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
const HEX_BYTE = Array.from({length: 256}, (_, i) => i.toString(16).padStart(2, '0'));
const hex = (r: number, g: number, b: number) => '#' + HEX_BYTE[byte(r)]! + HEX_BYTE[byte(g)]! + HEX_BYTE[byte(b)]!;
const LINEAR = Float64Array.from({length: 256}, (_, value) => {
  const share = value / 255; return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
});
const luminance = (r: number, g: number, b: number) => 0.2126 * LINEAR[byte(r)]! + 0.7152 * LINEAR[byte(g)]! + 0.0722 * LINEAR[byte(b)]!;
const chroma3 = (r: number, g: number, b: number) => {
  const high = r > g ? (r > b ? r : b) : (g > b ? g : b);
  if (!high) return 0;
  const low = r < g ? (r < b ? r : b) : (g < b ? g : b);
  return (high - low) / high;
};
/** Scratch output of `computeVivid()` so per-cell colour math never allocates tuples. */
let vr = 0, vg = 0, vb = 0;
/** More saturated and up to `lift` times brighter, never clipped: a clipped channel would shift the hue. */
function computeVivid(r: number, g: number, b: number, saturation: number, lift: number): void {
  const grey = r * 0.3 + g * 0.59 + b * 0.11;
  const sr = Math.max(0, grey + (r - grey) * saturation);
  const sg = Math.max(0, grey + (g - grey) * saturation);
  const sb = Math.max(0, grey + (b - grey) * saturation);
  const high = Math.max(1, sr, sg, sb);
  const scale = Math.min(lift, Math.max(1, 235 / high), 255 / high);
  vr = sr * scale; vg = sg * scale; vb = sb * scale;
}
const smooth = (value: number) => value <= 0 ? 0 : value >= 1 ? 1 : value * value * (3 - 2 * value);

/** The light a half cell gives off. A coloured word shines and white text hardly does; otherwise every paragraph would turn the glass to grey fog. */
function emitInto(
  cell: BackdropCell | undefined,
  lower: boolean,
  pageR: number,
  pageG: number,
  pageB: number,
  dark: boolean,
  picture: boolean,
  plain: boolean,
  tints: boolean,
  out: Float32Array,
  at: number,
): void {
  const fill = lower ? cell?.bottom : cell?.top;
  if (picture) {
    if (fill) {
      const c = rgb(fill);
      out[at] = c[0]; out[at + 1] = c[1]; out[at + 2] = c[2];
    } else {
      out[at] = pageR; out[at + 1] = pageG; out[at + 2] = pageB;
    }
    return;
  }
  let ur = pageR, ug = pageG, ub = pageB, lit = false;
  if (fill) {
    const c = rgb(fill), cr = c[0], cg = c[1], cb = c[2];
    const pale = !plain && chroma3(cr, cg, cb) < (tints ? 0.05 : 0.3) && luminance(cr, cg, cb) > 0.12;
    if (pale) {
      const k = dark ? 0.3 : 0.6;
      ur = pageR + (cr - pageR) * k; ug = pageG + (cg - pageG) * k; ub = pageB + (cb - pageB) * k;
    } else {
      ur = cr; ug = cg; ub = cb;
    }
    lit = ur !== pageR || ug !== pageG || ub !== pageB;
  }
  if (cell?.ink) {
    const ink = rgb(cell.ink), ir = ink[0], ig = ink[1], ib = ink[2];
    const coloured = chroma3(ir, ig, ib) > 0.2 && !(tints && !dark && luminance(ir, ig, ib) < 0.06);
    let tr = ir, tg = ig, tb = ib;
    if (coloured) {
      computeVivid(ir, ig, ib, 1.8, 1);
      tr = vr; tg = vg; tb = vb;
    }
    const k = (coloured ? 0.7 : plain ? 0.34 : 0.16) * (lower ? 1 : 0.8);
    ur += (tr - ur) * k; ug += (tg - ug) * k; ub += (tb - ub) * k;
    lit = true;
  }
  if (!lit || plain) {
    out[at] = ur; out[at + 1] = ug; out[at + 2] = ub;
    return;
  }
  if (dark) computeVivid(ur, ug, ub, 1.7, 1.75);
  else computeVivid(ur, ug, ub, 2.6, 0.97);
  out[at] = vr; out[at + 1] = vg; out[at + 2] = vb;
}

const kernels = new Map<number, Float32Array>();
function kernel(radius: number): Float32Array {
  const known = kernels.get(radius); if (known) return known;
  const values = Float32Array.from({length: radius * 2 + 1}, (_, i) => Math.exp(-((i - radius) ** 2) / (radius * radius * 0.45)));
  const total = values.reduce((sum, v) => sum + v, 0);
  kernels.set(radius, values.map(v => v / total)); return kernels.get(radius)!;
}
function blurInto(source: Float32Array, out: Float32Array, width: number, height: number, radius: number, across: boolean): void {
  const weights = kernel(radius), klen = weights.length, rowStride = width * 3;
  if (across) {
    const last = width - 1, innerStart = Math.min(radius, width), innerEnd = Math.max(innerStart, width - radius);
    for (let y = 0; y < height; y++) {
      const row = y * rowStride;
      for (let x = 0; x < innerStart; x++) {
        let r = 0, g = 0, b = 0;
        for (let i = -radius; i <= radius; i++) {
          const sx = x + i < 0 ? 0 : x + i > last ? last : x + i;
          const from = row + sx * 3, weight = weights[i + radius]!;
          r += source[from]! * weight; g += source[from + 1]! * weight; b += source[from + 2]! * weight;
        }
        const at = row + x * 3; out[at] = r; out[at + 1] = g; out[at + 2] = b;
      }
      for (let x = innerStart; x < innerEnd; x++) {
        let r = 0, g = 0, b = 0, from = row + (x - radius) * 3;
        for (let k = 0; k < klen; k++, from += 3) {
          const weight = weights[k]!;
          r += source[from]! * weight; g += source[from + 1]! * weight; b += source[from + 2]! * weight;
        }
        const at = row + x * 3; out[at] = r; out[at + 1] = g; out[at + 2] = b;
      }
      for (let x = Math.max(innerEnd, innerStart); x < width; x++) {
        let r = 0, g = 0, b = 0;
        for (let i = -radius; i <= radius; i++) {
          const sx = x + i < 0 ? 0 : x + i > last ? last : x + i;
          const from = row + sx * 3, weight = weights[i + radius]!;
          r += source[from]! * weight; g += source[from + 1]! * weight; b += source[from + 2]! * weight;
        }
        const at = row + x * 3; out[at] = r; out[at + 1] = g; out[at + 2] = b;
      }
    }
    return;
  }
  const last = height - 1, innerStart = Math.min(radius, height), innerEnd = Math.max(innerStart, height - radius);
  for (let y = 0; y < height; y++) {
    const row = y * rowStride;
    if (y >= innerStart && y < innerEnd) {
      for (let x = 0; x < width; x++) {
        let r = 0, g = 0, b = 0, from = (y - radius) * rowStride + x * 3;
        for (let k = 0; k < klen; k++, from += rowStride) {
          const weight = weights[k]!;
          r += source[from]! * weight; g += source[from + 1]! * weight; b += source[from + 2]! * weight;
        }
        const at = row + x * 3; out[at] = r; out[at + 1] = g; out[at + 2] = b;
      }
    } else {
      for (let x = 0; x < width; x++) {
        const col = x * 3;
        let r = 0, g = 0, b = 0;
        for (let i = -radius; i <= radius; i++) {
          const sy = y + i < 0 ? 0 : y + i > last ? last : y + i;
          const from = sy * rowStride + col, weight = weights[i + radius]!;
          r += source[from]! * weight; g += source[from + 1]! * weight; b += source[from + 2]! * weight;
        }
        const at = row + col; out[at] = r; out[at + 1] = g; out[at + 2] = b;
      }
    }
  }
}

interface GlassCacheEntry {
  readonly key: string;
  readonly hash: number;
  readonly light: Float32Array;
  readonly result: readonly (readonly string[])[];
}
const GLASS_CACHE_LIMIT = 4;
const glassCache: GlassCacheEntry[] = [];
let scratchLight = new Float32Array(0);
let scratchBlurA = new Float32Array(0);
let scratchBlurB = new Float32Array(0);

function hashFloats(data: Float32Array, len: number): number {
  const view = new Uint32Array(data.buffer, data.byteOffset, len);
  let h = 2166136261;
  for (let i = 0; i < len; i++) {
    h ^= view[i]!;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function sameFloats(a: Float32Array, b: Float32Array, len: number): boolean {
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** How far a colour must go toward `limit` to keep words readable. Exactly as far as needed: in coarse steps the brightest light came out darker than what lies around it. */
function excess(r: number, g: number, b: number, limit: Rgb, dark: boolean): number {
  const over = (k: number) => {const light = luminance(lerp(r, limit[0], k), lerp(g, limit[1], k), lerp(b, limit[2], k)); return dark ? light > DARK_LIMIT : light < LIGHT_LIMIT;};
  if (!over(0)) return 0;
  let low = 0, high = 1;
  for (let step = 0; step < 7; step++) {const middle = (low + high) / 2; if (over(middle)) low = middle; else high = middle;}
  return high;
}
/** The colour plain glass (no lens, no sway, no rim) shows for the blurred light behind it, as `glassPane` gives it. */
export function glassTone(look: GlassLook): (r: number, g: number, b: number) => string {
  const page = rgb(look.page), dark = luminance(...page) < 0.5, own = rgb(look.tint ?? look.frost), limit: Rgb = dark ? page : [255, 255, 255];
  const veil = lerp(...(look.tint ? TINT_VEIL : RECIPES[look.material].veil), CLARITY[look.strength]);
  return (r, g, b) => {
    r = lerp(r, own[0], veil); g = lerp(g, own[1], veil); b = lerp(b, own[2], veil);
    const k = excess(r, g, b, limit, dark);
    if (k) {r = lerp(r, limit[0], k); g = lerp(g, limit[1], k); b = lerp(b, limit[2], k);}
    return hex(Math.round(r / 2) * 2, Math.round(g / 2) * 2, Math.round(b / 2) * 2);
  };
}

/** The pane as rows of colours, one row per half cell. `time` (ms) moves only the `tide` material. */
export function glassPane(behind: Backdrop, rect: GlassRect, look: GlassLook, time = 0): readonly (readonly string[])[] {
  const {x: left, y: top, width, height} = rect;
  if (width <= 0 || height <= 0) return [];
  const recipe = RECIPES[look.material], clarity = CLARITY[look.strength], page = rgb(look.page);
  const pageR = page[0], pageG = page[1], pageB = page[2], dark = luminance(pageR, pageG, pageB) < 0.5;
  // Without refraction the exact kernel footprint is sufficient, even for a very short sheet.
  const picture = !!look.picture, distorted = !!(recipe.lens || recipe.sway);
  const mx = distorted ? MARGIN : recipe.across, my = distorted ? MARGIN : recipe.down;
  const w = width + mx * 2, h = height + my * 2, len = w * h * 3;
  if (scratchLight.length < len) scratchLight = new Float32Array(len);
  const light = scratchLight;
  for (let y = 0; y < h; y++) {
    const half = top - my + y, lower = (half & 1) === 1, row = half >> 1, rowAt = y * w * 3;
    for (let x = 0; x < w; x++) {
      emitInto(behind(left - mx + x, row), lower, pageR, pageG, pageB, dark, picture, !!recipe.plain, !!recipe.tints, light, rowAt + x * 3);
    }
  }
  const key = `${left},${top},${width},${height},${look.material},${look.strength},${look.page},${look.frost},${look.shine},${look.crest},${look.tint ?? ''},${picture ? 1 : 0},${look.rim ?? ''},${recipe.sway ? time : 0}`;
  const hash = hashFloats(light, len);
  for (let i = glassCache.length - 1; i >= 0; i--) {
    const entry = glassCache[i]!;
    if (entry.key === key && entry.hash === hash && entry.light.length === len && sameFloats(entry.light, light, len)) {
      if (i !== glassCache.length - 1) {
        glassCache.splice(i, 1);
        glassCache.push(entry);
      }
      return entry.result;
    }
  }
  const saved = light.slice(0, len);
  if (scratchBlurA.length < len) scratchBlurA = new Float32Array(len);
  if (scratchBlurB.length < len) scratchBlurB = new Float32Array(len);
  blurInto(saved, scratchBlurA, w, h, recipe.across, true);
  blurInto(scratchBlurA, scratchBlurB, w, h, recipe.down, false);
  const blurred = scratchBlurB;
  const own = rgb(look.tint ?? look.frost), ownR = own[0], ownG = own[1], ownB = own[2];
  const shine = rgb(look.shine), shineR = shine[0], shineG = shine[1], shineB = shine[2];
  const crest = rgb(look.crest), crestR = crest[0], crestG = crest[1], crestB = crest[2];
  const veil = lerp(...(look.tint ? TINT_VEIL : recipe.veil), clarity);
  const downStride = w * 3, maxX = w - 2, maxY = h - 2;
  const sample = (fx: number, fy: number, channel: number) => {
    const sx = fx < 0 ? 0 : fx > maxX ? maxX : fx, sy = fy < 0 ? 0 : fy > maxY ? maxY : fy;
    const i = Math.floor(sx), j = Math.floor(sy), u = sx - i, v = sy - j, at = (j * w + i) * 3 + channel;
    const topVal = blurred[at]! + (blurred[at + 3]! - blurred[at]!) * u;
    const botVal = blurred[at + downStride]! + (blurred[at + downStride + 3]! - blurred[at + downStride]!) * u;
    return topVal + (botVal - topVal) * v;
  };
  const [shade, hue] = recipe.hue?.[dark ? 'night' : 'day'] ?? [1, 1];
  if (shade !== 1 || hue !== 1) for (let at = 0; at < len; at += 3) {
    const r = blurred[at]! - pageR, g = blurred[at + 1]! - pageG, b = blurred[at + 2]! - pageB, grey = r * 0.3 + g * 0.59 + b * 0.11;
    blurred[at] = pageR + grey * shade + (r - grey) * hue; blurred[at + 1] = pageG + grey * shade + (g - grey) * hue; blurred[at + 2] = pageB + grey * shade + (b - grey) * hue;
  }
  const limit: Rgb = dark ? page : [255, 255, 255];
  const rimTop = look.rim ?? recipe.rim ?? 0;
  const rows: string[][] = new Array(height);
  for (let y = 0; y < height; y++) {
    const row: string[] = new Array(width);
    const rowOffset = (y + my) * downStride;
    for (let x = 0; x < width; x++) {
      let r: number, g: number, b: number;
      if (!distorted) {
        const edge = y === 0 ? rimTop : 0;
        const baseAt = rowOffset + (x + mx) * 3;
        const throughR = blurred[baseAt]! + (ownR - blurred[baseAt]!) * veil;
        const throughG = blurred[baseAt + 1]! + (ownG - blurred[baseAt + 1]!) * veil;
        const throughB = blurred[baseAt + 2]! + (ownB - blurred[baseAt + 2]!) * veil;
        r = throughR + (shineR - throughR) * edge;
        g = throughG + (shineG - throughG) * edge;
        b = throughB + (shineB - throughB) * edge;
      } else {
        let fx = x + MARGIN, fy = y + MARGIN, edge = y === 0 ? rimTop : 0, split = 0, swell = 0;
        if (recipe.lens) {
          // Thick glass bends most at its rim and parts the colours a little there.
          const right = width - 1 - x, bottom = height - 1 - y, sides = Math.max(0, 1 - Math.min(x, right) / 7), ends = Math.max(0, 1 - Math.min(y, bottom) / 4);
          fx += (x < right ? 1 : -1) * sides * sides * 13 * clarity; fy += (y < bottom ? 1 : -1) * ends * ends * 7 * clarity; split = Math.max(sides, ends) * 1.6 * clarity;
          edge = !y || !x ? 0.5 * (1 - x / width * 0.55) : !bottom || !right ? 0.1 + 0.24 * x / width : 0;
        } else if (recipe.sway) {
          fx += Math.sin(y * 0.28 + time / 1100) * 3 * clarity;
          fy += (Math.sin(x * 0.16 - time / 1500) + 0.6 * Math.sin(x * 0.07 + y * 0.3 + time / 2100)) * 2.4 * clarity;
          swell = smooth((Math.sin(x * 0.12 + y * 0.5 - time / 1300) + Math.sin(x * 0.05 - y * 0.35 + time / 1700) - 0.9) / 1.1) * 0.3 * clarity;
          if (y === 0) edge = 0.18;
        }
        const sR = sample(fx - split, fy, 0), sG = sample(fx, fy, 1), sB = sample(fx + split, fy, 2);
        const throughR = sR + (ownR - sR) * veil;
        const throughG = sG + (ownG - sG) * veil;
        const throughB = sB + (ownB - sB) * veil;
        const crestRVal = throughR + (crestR - throughR) * swell;
        const crestGVal = throughG + (crestG - throughG) * swell;
        const crestBVal = throughB + (crestB - throughB) * swell;
        r = crestRVal + (shineR - crestRVal) * edge;
        g = crestGVal + (shineG - crestGVal) * edge;
        b = crestBVal + (shineB - crestBVal) * edge;
      }
      const k = excess(r, g, b, limit, dark);
      if (k) {r += (limit[0] - r) * k; g += (limit[1] - g) * k; b += (limit[2] - b) * k;}
      // Even steps keep neighbouring cells equal more often, so an unchanged pane sends little to the terminal.
      row[x] = hex(Math.round(r / 2) * 2, Math.round(g / 2) * 2, Math.round(b / 2) * 2);
    }
    rows[y] = row;
  }
  glassCache.push({key, hash, light: saved, result: rows});
  if (glassCache.length > GLASS_CACHE_LIMIT) glassCache.shift();
  return rows;
}
