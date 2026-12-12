import {mixHex} from '../appearance/colors.js';
import type {CritterSymbol, CritterSymbolArt} from './critter-art.js';
import type {PixelGrid} from './render-halfblock.js';

/** Motion offsets are fractions of a terminal cell; lanes spread a stream by half an icon width. */
export interface SymbolFrame {
  readonly slot: number;
  readonly x: number;
  readonly y: number;
  readonly opacity: number;
  readonly lane?: -1 | 1;
  readonly beside?: true;
}
interface Effect {
  readonly life: number;
  /** Held: shown steadily for as long as the pose asks for it and gone at once when it stops (`life` is Infinity). */
  readonly held?: true;
  readonly period?: number;
  readonly frame: (age: number, spawn: number) => Omit<SymbolFrame, 'slot'> | undefined;
}

const fade = (age: number, start: number, life: number) =>
  (4 - Math.floor(4 * Math.max(0, age - start) / (life - start))) / 4;
const lane = (spawn: number): -1 | 1 => spawn % 2 ? 1 : -1;
/** `?` (an answer) and `!` (an approval) mean only "this actor waits on you": held at full strength with a hop every 1.2 s until answered. */
const HOP_TICKS = 12;
const needsYou: Effect = {life: Infinity, held: true, frame: t => ({x: 0, y: t % HOP_TICKS === 0 ? -1 : t % HOP_TICKS === 1 ? -0.5 : t % HOP_TICKS === 2 ? -0.2 : 0, opacity: 1})};
const verdict: Effect = {life: 15, frame: t => ({x: 0, y: t === 0 ? -0.5 : 0, opacity: fade(t, 6, 15)})};
const effects: Readonly<Record<CritterSymbol, Effect>> = {
  z: {life: 36, period: 12, frame: (t, spawn) => ({x: 0.55 * Math.sin(t * 0.26), y: -0.12 * t, lane: lane(spawn), opacity: fade(t, 14, 36)})},
  heart: {life: 10, frame: t => ({x: 0.38 * Math.sin(t * 0.9), y: t === 0 ? -0.5 : -(t - 1) * 0.325, opacity: fade(t, 3, 10)})},
  note: {life: 13, period: 7, frame: (t, spawn) => ({x: lane(spawn) * (0.2 + t * 0.035), y: -0.18 * t - 0.23 * Math.abs(Math.sin(t * 0.8)), lane: lane(spawn), opacity: fade(t, 4, 13)})},
  spark: {life: 10, frame: t => t === 2 || t === 6 || t === 7 ? undefined
    : {x: (t % 3 - 1) * 0.21, y: t % 2 ? -0.32 : 0, opacity: fade(t, 3, 10)}},
  sweat: {life: 11, frame: t => ({x: 0.12 + 0.03 * t, y: t * 0.21, beside: true, opacity: fade(t, 4, 11)})},
  question: needsYou,
  exclaim: needsYou,
  check: verdict,
  cross: verdict,
};

export const stillSymbol: readonly SymbolFrame[] = [{slot: 0, x: 0, y: 0, opacity: 1}];

/** `emitBefore` is relative to the signal start; already launched effects can finish. */
export function symbolFrames(kind: CritterSymbol, age: number, motion: boolean, emitBefore = Infinity): readonly SymbolFrame[] {
  if (!motion) return stillSymbol;
  const {life, period, frame, held} = effects[kind];
  if (age < 0 || emitBefore <= 0 || held && age >= emitBefore) return [];
  if (period === undefined) {
    const sprite = age < life ? frame(age, 0) : undefined;
    return sprite ? [{...sprite, slot: 0}] : [];
  }
  const result: SymbolFrame[] = [];
  const slots = Math.ceil(life / period);
  for (let spawn = Math.max(0, Math.ceil((age - life + 1) / period)); spawn <= Math.floor(Math.min(age, emitBefore - 1) / period); spawn++) {
    const sprite = frame(age - spawn * period, spawn);
    if (sprite) result.push({...sprite, slot: spawn % slots});
  }
  return result;
}

export interface SymbolClock {
  readonly kind: CritterSymbol;
  readonly since: number;
  readonly trigger?: number;
  readonly stopped?: number;
}

export function stepSymbol(previous: SymbolClock | undefined, kind: CritterSymbol | undefined, tick: number, trigger?: number): SymbolClock | undefined {
  if (kind !== undefined) {
    if (previous?.kind === kind && previous.trigger === trigger && previous.stopped === undefined) return previous;
    return {kind, since: tick, ...(trigger !== undefined && {trigger})};
  }
  if (!previous || previous.kind === 'z' || effects[previous.kind].held || tick - (previous.stopped ?? previous.since) >= effects[previous.kind].life) return undefined;
  return previous.stopped === undefined ? {...previous, stopped: tick} : previous;
}

type PixelSymbol = Extract<CritterSymbolArt, {rows: string[]}>;
const bitmaps = new WeakMap<PixelSymbol, Map<string, PixelGrid>>();

/** Colors have four levels. Position never affects the source raster. */
export function symbolBitmap(art: PixelSymbol, background: string, opacity: number): PixelGrid {
  let frames = bitmaps.get(art);
  if (!frames) bitmaps.set(art, frames = new Map());
  const key = opacity === 1 ? 'solid' : `${background}:${opacity}`;
  const hit = frames.get(key);
  if (hit) return hit;
  const palette = new Map(Object.entries(art.palette).map(([glyph, color]) => [glyph, opacity === 1 ? color : mixHex(color, background, opacity)]));
  const bitmap = {width: [...art.rows[0]!].length, height: art.rows.length,
    pixels: art.rows.flatMap(row => [...row].map(glyph => palette.get(glyph) ?? null))};
  if (frames.size >= 32) frames.clear();
  frames.set(key, bitmap);
  return bitmap;
}
