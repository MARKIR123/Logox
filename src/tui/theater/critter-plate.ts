import {readFileSync} from 'node:fs';
import {z} from 'zod';
import {mixHex} from '../appearance/colors.js';
import {safeText} from '../terminal/text.js';
import type {PixelGrid} from './render-halfblock.js';

const rows = z.array(z.string().min(1)).min(1);
const fontSchema = z.object({height: z.number().int().positive(), glyphs: z.record(z.string(), rows)});
const schema = z.object({palette: z.record(z.string(), z.string().regex(/^#[\da-f]{6}$/i)), font: fontSchema, small: fontSchema,
  frame: z.object({left: rows, middle: rows, right: rows}), emblems: z.record(z.string(), rows)});
let art: z.infer<typeof schema> | undefined;
const load = () => art ??= schema.parse(JSON.parse(readFileSync(new URL('./critters/plate.json', import.meta.url), 'utf8')));
export const plateHeight = (): number => load().frame.left.length;
const cache = new Map<string, PixelGrid>();

type Glyph = readonly string[];
const widthOf = (glyphs: readonly Glyph[]) => Math.max(0, glyphs.reduce((width, glyph) => width + glyph[0]!.length + 1, 0) - 1);

function shorten(glyphs: readonly Glyph[], max: number, dot: Glyph): readonly Glyph[] {
  if (widthOf(glyphs) <= max) return glyphs;
  const fit: Glyph[] = [];
  let width = 0;
  for (const glyph of glyphs) {
    const extra = glyph[0]!.length + (fit.length ? 1 : 0);
    if (width + extra + 1 + dot[0]!.length > max) break;
    fit.push(glyph);
    width += extra;
  }
  if (!fit.length) return glyphs[0] && glyphs[0][0]!.length <= max ? glyphs.slice(0, 1) : [];
  return [...fit, dot];
}

/** Frame caps are fixed, and the middle stamp repeats to fit the rendered text. */
export function composePlate(actor: string, name: string, status: string, color: string, maxWidth: number): PixelGrid | undefined {
  const {font, small, frame, emblems, palette} = load();
  const inset = frame.left[0]!.length + 1, tail = frame.right[0]!.length + 1;
  const maxText = Math.floor(maxWidth) - inset - tail;
  if (maxText < 1) return;
  const key = JSON.stringify([actor, name, status, color, maxText]);
  const hit = cache.get(key);
  if (hit) return hit;
  const large = (char: string) => font.glyphs[char] ?? font.glyphs['?']!;
  const tiny = (char: string) => small.glyphs[char] ?? Array.from({length: small.height}, (_, y) => {
    const source = large(char === '\\' ? '/' : char === ':' ? '·' : char === '_' ? '-' : char);
    return source[Math.round(y * (font.height - 1) / (small.height - 1))]!;
  });
  const clean = (text: string) => safeText(text).replace(/\s+/gu, ' ').trim();
  const names = shorten([...clean(name)].map(large), maxText, large('.'));
  if (!names.length) return;
  const separator = large('·');
  const separatorGap = 4;
  const separatorSpace = separator[0]!.length + 2 * separatorGap;
  const nameWidth = widthOf(names);
  const statuses = shorten([...clean(status).toLowerCase()].map(tiny), maxText - nameWidth - separatorSpace, tiny('.'));
  const statusX = inset + nameWidth + separatorSpace;
  const width = inset + nameWidth + (statuses.length ? statusX - inset - nameWidth + widthOf(statuses) : 0) + tail;
  const height = frame.left.length;
  const colors: Readonly<Record<string, string>> = {...palette, A: mixHex(color, palette['a']!, 0.33), a: mixHex(color, palette['a']!, 0.16),
    h: mixHex(color, palette['h']!, 0.63), t: mixHex(color, palette['t']!, 0.08), s: mixHex(color, palette['s']!, 0.27)};
  const pixels = frame.left.flatMap((left, y) => [...left + frame.middle[y]!.repeat(width - left.length - frame.right[y]!.length) + frame.right[y]!]
    .map(glyph => colors[glyph] ?? null));
  const paint = (glyph: Glyph, x: number, y: number, tint?: string) => {
    for (const [dy, row] of glyph.entries()) for (const [dx, cell] of [...row].entries()) {
      if (cell !== '.') pixels[(y + dy) * width + x + dx] = colors[tint ?? cell]!;
    }
  };
  const line = (glyphs: readonly Glyph[], left: number, y: number, tint: string) => {
    let x = left;
    for (const glyph of glyphs) {paint(glyph, x, y, tint); x += glyph[0]!.length + 1;}
  };
  paint(Object.hasOwn(emblems, actor) ? emblems[actor]! : emblems['logox']!, 2, 3);
  line(names, inset, 2, 't');
  if (statuses.length) {
    paint(separator, inset + nameWidth + separatorGap, 2, 'h');
    line(statuses, statusX, 2 + font.height - small.height, 's');
  }
  const bitmap = {width, height, pixels};
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  cache.set(key, bitmap);
  return bitmap;
}
