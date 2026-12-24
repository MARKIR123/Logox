/** The start page: the sea fills it, the last sessions lie on a sheet of glass, and the words of the hour stand in the sky. Layout and words only; the picture is `sea.ts`. */
import {taglineFor} from '../appearance/emblem.js';
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {themeRevision} from '../../config/theme-palette.js';
import {uiSettings} from '../../config/ui-settings.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {startChoice, type StartFrame, type StartHit, type StartModel, type StartPaint, type StartShell} from '../timeline/start-shell.js';
import {readable} from './block.js';
import {MARK_SIZE, markArt, markSizeFor, type Mark} from './mark.js';
import {hexOf, Sea, type Lamp} from './sea.js';
import {glassLook, glassSheet, type Ink, type SheetRow} from './sheet.js';
import {Aurora} from './aurora.js';
import {Rain} from './rain.js';
import {Snow} from './snow.js';
import {weatherAt, type Falling, type Weather, type WeatherPlan} from './weather.js';

/** Rows at the foot of the page where the critters stand. */
const TROUPE = 6;
const LIST_MAX = 104, RECENT = 3, STILL = 5200, LAMP_IN = 220, LAMP_REST = 3000;
/** The glass is a slow surface: it follows the water at this pace (ms). */
const GLASS_MS = 180;

interface Line {readonly left: string; readonly middle: string; readonly right: string; readonly sessionId?: string; /** Said in passing. */ readonly quiet?: boolean; /** Said to the person. */ readonly hello?: boolean; /** Keys and what they do. */ readonly keys?: readonly (readonly [string, string])[]}
const BROWSE = 'Ctrl+R';
const NOTHING: Line = {left: '', middle: '', right: ''};
/** `Label  words` lines the runtime wrote for the arrival. */
function factsOf(lines: readonly string[]): Line[] {
  return lines.filter(line => line.trim() && /^\s/.test(line)).map((line): Line => {
    const [, head = '', rest = ''] = /^(\S+(?: \S+)*?)(?:\s{2,}(.*))?$/.exec(line.trim().replace(/^•\s*/, '')) ?? [];
    return {left: head, middle: rest, right: ''};
  });
}
/**
 * What lies on the glass, in `room` rows: the way back into the last sessions, what waits for the person, and the keys that work here. Nothing is advertised:
 * commands have their menu. Before a model is set up, how to do that takes the place of the sessions.
 */
function listOf(model: StartModel, room: number, small: boolean): Line[] {
  const hello: Line[] = model.greeting ? [{...NOTHING, left: model.greeting, hello: true}] : [];
  const facts = factsOf(model.details ?? []), stop = facts.find(line => /^(Stopped at|Last turn|Open plan)$/.test(line.left))?.middle;
  const recent = model.recent.slice(0, RECENT).map((item, index): Line => ({left: item.title, middle: index === 0 && stop || item.status, right: item.when, sessionId: item.sessionId}));
  // Until a model is connected the page says how to, and does not invite to type.
  const first = factsOf(model.info.slice(1));
  const rows = (recent.length ? recent : [...hello, ...first]).slice(0, Math.max(0, room));
  if (small) return rows;
  const waiting = facts.filter(line => /^(Waiting|Board)$/.test(line.left)).slice(0, 1).map(line => ({...line, quiet: true}));
  const keys: Line = {left: '', middle: '', right: '', keys: recent.length
    ? [['Enter', 'Open'], ...(recent.length > 1 ? [['↑↓', 'Choose']] as const : []), [BROWSE, 'All sessions'], ['Type', 'to start new']] : [...(first.length ? [] : [['Type', 'to start']] as const), ['/', 'Commands'], [BROWSE, 'Other sessions']]};
  const gap = rows.length ? [NOTHING] : [];
  if (rows.length + gap.length + 1 > room) return rows;
  return [...rows, ...(rows.length + waiting.length + gap.length + 1 <= room ? waiting : []), ...gap, keys];
}

interface Layout {readonly mark: Mark; readonly size: number; readonly markX: number; readonly markRow: number; readonly title: number; readonly list: {readonly x: number; readonly y: number; readonly width: number; readonly lines: readonly Line[]} | undefined}
export function startLayout(model: StartModel, width: number, height: number, bare = false): Layout | undefined {
  if (width < 28 || height < 9) return undefined;
  const mark: Mark = height < 14 || width < 76 ? 'light' : width < 98 ? 'word' : 'full', small = mark === 'light';
  // The name grows with the window. The water keeps more than half of the page: it is the picture, the name only stands in it.
  const choice = uiSettings().emblem, tallest = Math.floor(height * (choice === 'large' ? 0.52 : 0.4) / 2) * 4;
  const size = mark !== 'full' || choice === 'small' ? MARK_SIZE : Math.max(MARK_SIZE, Math.min(markSizeFor(width * (choice === 'large' ? 0.96 : 0.9)), tallest)), markRows = size / 2, own = markArt(mark, size).width;
  // The name sits in the upper third, a little lower the more room there is.
  const markRow = small ? Math.max(0, Math.min(3, Math.floor((height - 9) / 5))) : Math.max(height < 18 ? 2 : 3, Math.min(12, 4 + Math.round((height - 27 - (markRows - 8) * 1.6) * 0.28)));
  const markX = small ? Math.max(12, Math.round(width * 0.66) - 8) : Math.floor((width - own) / 2);
  const sea = markRow + markRows, paneWidth = Math.min(LIST_MAX, width - (width < 60 ? 0 : 8));
  // One row of open water stays above the slab, and enough below the horizon for the reflection.
  const lines = bare ? [] : listOf(model, height - 2 - (sea + (small ? 1 : 4)), small), count = lines.length;
  const list = count > 0 ? {x: Math.floor((width - paneWidth) / 2), width: paneWidth, y: Math.max(sea + (small ? 1 : 4), Math.min(height - 1 - count - TROUPE, sea + 10 + Math.round((markRows - 8) / 2))), lines} : undefined;
  return {mark, size, markX, markRow, title: small ? markRow + 3 : Math.max(0, markRow - 2 - Math.floor((markRow - 3) / 4)), list};
}

/** The lamp follows the hand softly and goes out a few seconds after it stops. */
interface Hand {x: number; y: number; k: number; at: number; seen: number; px: number; py: number}
let hand: Hand | undefined;
function lampAt(pointer: StartPaint['pointer'], now: number, motion: boolean): Lamp | undefined {
  if (!motion) {hand = undefined; return undefined;}
  if (!hand) {
    if (!pointer) return undefined;
    hand = {x: pointer.x, y: pointer.y * 2, k: 0, at: now, seen: now, px: pointer.x, py: pointer.y};
  }
  const step = Math.min(100, Math.max(0, now - hand.at)); hand.at = now;
  if (pointer && (pointer.x !== hand.px || pointer.y !== hand.py)) {
    if (hand.k < 0.02) {hand.x = pointer.x; hand.y = pointer.y * 2;}
    hand.px = pointer.x; hand.py = pointer.y; hand.seen = now;
  }
  const on = !!pointer && now - hand.seen < LAMP_REST, follow = 1 - Math.exp(-step / 80);
  hand.x += (hand.px - hand.x) * follow; hand.y += (hand.py * 2 - hand.y) * follow;
  hand.k += ((on ? 1 : 0) - hand.k) * (1 - Math.exp(-step / LAMP_IN));
  return hand.k > 0.01 ? {x: hand.x, y: hand.y, k: Math.round(hand.k * 50) / 50} : undefined;
}

interface Stage {readonly model: StartModel; readonly bare: boolean; readonly width: number; readonly height: number; readonly theme: number; readonly weather: Weather; readonly sea: Sea; readonly falling: Falling | undefined; readonly layout: Layout; glass?: {readonly at: number; readonly chosen: number; readonly browse: boolean; readonly rows: readonly (readonly SideSegment[])[]}}
let stage: Stage | undefined;
/** The weather of the day, or the one the person chose. Northern lights need the night. */
function weatherOf(now: number): Weather {
  const choice = uiSettings().weather, weather = choice === 'auto' ? weatherAt(now) : choice;
  return weather === 'aurora' && isLightTheme() ? 'clear' : weather;
}
const FALLING: Readonly<Record<Weather, (plan: WeatherPlan) => Falling | undefined>> = {clear: () => undefined, rain: plan => new Rain(plan), snow: plan => new Snow(plan), aurora: plan => new Aurora(plan)};
/** Facts, size and theme fix the layout; a tick only paints. */
function stageFor(model: StartModel, width: number, height: number, now: number, bare: boolean): Stage | undefined {
  const theme = themeRevision(), weather = weatherOf(now);
  if (stage?.model === model && stage.bare === bare && stage.width === width && stage.height === height && stage.theme === theme && stage.weather === weather) return stage;
  const layout = startLayout(model, width, height, bare);
  if (!layout) return stage = undefined;
  const {mark, size, markX, list} = layout, markY = layout.markRow * 2, art = markArt(mark, size);
  // The pane begins on a lower half: the half above it is the ledge that rain and snow meet.
  const falling = FALLING[weather]({width, height: height * 2, horizon: markY + Math.round(16 * art.scale), day: isLightTheme(), art, markX, markY, ledges: list ? [{x: list.x, y: list.y * 2 - 2, width: list.width}] : []});
  return stage = {model, bare, width, height, theme, weather, layout, falling, sea: new Sea({width, height: height * 2, mark, size, markX, markY})};
}
/** How long the page has been standing open: snow keeps settling on it. A page that was away for a minute begins again. */
const SNOWED = 90_000;
let open: {readonly since: number; readonly last: number} | undefined;
function lainAt(now: number, motion: boolean): number {
  open = {since: open && now >= open.last && now - open.last < 60_000 ? open.since : now, last: now};
  return motion ? now - open.since : SNOWED;
}

export const retroStart: StartShell = (model, paint): StartFrame | undefined => {
  const {width, height, pointer, now, motion, pick, bare = false} = paint;
  const scene = stageFor(model, width, height, now, bare);
  if (!scene) return undefined;
  const {layout} = scene, own = markArt(layout.mark, layout.size).width, time = motion ? now % 86_400_000 : STILL, pixels = scene.sea.paint(time, lampAt(pointer, now, motion));
  scene.falling?.paint(pixels, time, lainAt(now, motion), motion && pointer ? {x: pointer.x, y: pointer.y * 2 + 0.5} : undefined);
  const lines: SideSegment[][] = [], words = new Map<number, Ink[]>(), {list} = layout;
  const tagline = taglineFor(uiSettings().tagline), version = model.version ? 'v' + model.version : '';
  const wordX = layout.mark === 'light' ? 2 : layout.markX, limit = layout.mark === 'light' ? layout.markX - 4 : own;
  if (layout.mark === 'light') words.set(layout.title - 1, [{x: wordX, text: 'L O G O X', color: palette.fg, bold: true}]);
  words.set(layout.title, [{x: wordX, text: clipEllipsis(tagline, Math.max(1, limit)), color: palette.muted},
    ...(layout.mark !== 'light' && version ? [{x: layout.markX + own - displayWidth(version), text: version, color: palette.muted}] : [])]);
  pictureRows(lines, pixels, width, height, words, list);
  const hits: StartHit[] = [];
  if (list) {
    const typed: Line = {...NOTHING, keys: [[BROWSE, 'All sessions']]}, shown = pick === null ? list.lines.map(line => line.keys ? typed : line) : list.lines;
    // One row is lit: the one Enter opens. The hand chooses by moving onto a row, so it needs no light of its own.
    const lit = pick === null ? undefined : startChoice(list.lines.flatMap(line => line.sessionId ?? []), pick), chosen = lit === undefined ? -1 : list.lines.findIndex(line => line.sessionId === lit);
    const under = pointer && pointer.x >= list.x && pointer.x < list.x + list.width ? pointer.y - list.y : -1;
    const browse = under >= 0 && keysOf(shown[under] ?? NOTHING, list.width).some(({x, key, does}) => key === BROWSE && pointer!.x >= list.x + x && pointer!.x < list.x + x + key.length + 1 + does.length);
    if (!scene.glass || scene.glass.chosen !== chosen || scene.glass.browse !== browse || !motion || now - scene.glass.at >= GLASS_MS || now < scene.glass.at) {
      const behind = (x: number, y: number) => x < 0 || y < 0 || x >= width || y >= height ? undefined : {top: hexOf(pixels[y * 2 * width + x]!), bottom: hexOf(pixels[(y * 2 + 1) * width + x]!)};
      const paneY = list.y - 1, rows = [{inks: []}, ...sheetRows(shown, list.width, chosen, browse)];
      scene.glass = {at: now, chosen, browse, rows: glassSheet(behind, {x: list.x, y: paneY, width: list.width}, rows, {...glassLook(), picture: true})};
    }
    // The upper edge of the pane is half a row: its first line keeps the water above it.
    scene.glass.rows.forEach((row, index) => {
      const y = list.y - 1 + index;
      lines[y] = [...cut(lines[y]!, 0, list.x), ...(index ? row : edge(row, cut(lines[y]!, list.x, list.x + list.width))), ...cut(lines[y]!, list.x + list.width, width)];
    });
    shown.forEach((line, index) => {if (line.sessionId) hits.push({x0: list.x, x1: list.x + list.width, y: list.y + index, sessionId: line.sessionId});
      else for (const {x, key, does} of keysOf(line, list.width)) if (key === BROWSE) hits.push({x0: list.x + x, x1: list.x + x + key.length + 1 + does.length, y: list.y + index, sessionId: null});});
  }
  return {lines, hits, busy: motion};
};

/** The keys that fit, and where they stand on the sheet. */
function keysOf(line: Line, width: number): {readonly x: number; readonly key: string; readonly does: string}[] {
  const out: {x: number; key: string; does: string}[] = []; let x = 4;
  for (const [key, does] of line.keys ?? []) {
    const size = displayWidth(key) + 1 + does.length;
    if (x + size > width - 2) break;
    out.push({x, key, does}); x += size + 3;
  }
  return out;
}
function sheetRows(lines: readonly Line[], width: number, chosen: number, browse: boolean): SheetRow[] {
  // Facts and key names are read over moving light: quieter than a title, but well clear of the muted grey a still page can afford.
  const soft = mixHex(palette.fg, palette.muted, 0.55);
  const recent = lines.some(line => line.sessionId), widest = Math.max(...lines.map(line => line.hello ? 0 : displayWidth(line.left)));
  const tab = recent ? Math.max(16, Math.round(width * 0.42)) : Math.min(Math.round(width / 2), 4 + widest + 4);
  return lines.map((line, index): SheetRow => {
    if (line.keys) {
      return {inks: keysOf(line, width).flatMap(({x, key, does}): Ink[] => {
        const lit = browse && key === BROWSE;
        return [{x, text: key, color: lit ? palette.user : palette.fg}, {x: x + displayWidth(key) + 1, text: does, color: lit ? palette.fg : soft}];
      })};
    }
    const lit = !!line.sessionId && index === chosen, right = width - 2 - displayWidth(line.right), end = line.right ? right - 3 : width - 2, middle = width >= 56 ? line.middle : '';
    const inks: Ink[] = [{x: 4, text: clipEllipsis(line.left, Math.max(1, (middle ? tab - 3 : end) - 4)), color: lit ? palette.user : line.quiet ? soft : palette.fg, bold: !line.quiet && (!!line.hello || !!line.sessionId || !!line.middle)}];
    if (middle) inks.push({x: tab, text: clipEllipsis(middle, Math.max(1, end - tab)), color: lit ? palette.fg : soft});
    if (line.right) inks.push({x: right, text: line.right, color: lit ? palette.fg : soft});
    if (lit) inks.unshift({x: 2, text: '❯', color: palette.user, bold: true});
    return {inks, ...(lit ? {light: (x: number) => x < 1 ? 0 : Math.max(0, 1 - (x - 2) / (width * 0.6))} : {})};
  });
}

/** The plane can compare two bare pixels directly. Materialize the corresponding text
 * only for a full redraw, an overlay sampling the backdrop, or a plain lines reader. */
function pictureRows(lines: SideSegment[][], source: Int32Array, width: number, height: number, words: Map<number, Ink[]>, list: Layout['list']): void {
  const pixels = source.slice(), plain = new Uint8Array(height);
  Object.defineProperty(lines, 'raster', {value: {pixels, width, plain}});
  for (let y = 0; y < height; y++) {
    if (words.has(y) || (list && y >= list.y - 1 && y < list.y + list.lines.length)) {
      lines[y] = cells(pixels, width, y, words.get(y));
    } else {
      plain[y] = 1;
      let line: SideSegment[] | undefined;
      Object.defineProperty(lines, y, {enumerable: true, get: () => line ??= cells(pixels, width, y)});
    }
  }
}

/** One row of the picture, with words standing directly on it: a cell under a letter takes the middle of its two pixels, and the letter answers to that. */
function cells(pixels: Int32Array, width: number, y: number, inks: readonly Ink[] = []): SideSegment[] {
  const out: SideSegment[] = [], upper = y * 2 * width, lower = upper + width;
  let text = '', color = '', bg = '', bold = false;
  const flush = () => {if (text) out.push({text, color, bg, ...(bold ? {bold: true} : {})}); text = '';};
  const push = (glyph: string, ink: string, under: string, strong: boolean) => {
    if (text && (ink !== color || under !== bg || strong !== bold)) flush();
    color = ink; bg = under; bold = strong; text += glyph;
  };
  if (inks.length === 0) {
    for (let x = 0; x < width; x++) {
      const top = hexOf(pixels[upper + x]!), bottom = hexOf(pixels[lower + x]!);
      if (top === bottom) push(' ', text && bg === top ? color : bottom, top, false);
      else push('▄', bottom, top, false);
    }
    flush();
    return out;
  }
  const letters = new Map<number, {glyph: string; ink: Ink}>();
  for (const ink of inks) [...ink.text].forEach((glyph, index) => {if (glyph !== ' ' && ink.x + index < width) letters.set(ink.x + index, {glyph, ink});});
  for (let x = 0; x < width; x++) {
    const top = hexOf(pixels[upper + x]!), bottom = hexOf(pixels[lower + x]!), letter = letters.get(x);
    if (letter) {const under = mixHex(top, bottom, 0.5); push(letter.glyph, readable(letter.ink.color, under), under, !!letter.ink.bold);}
    else if (top === bottom) push(' ', text && bg === top && !bold ? color : bottom, top, false);
    else push('▄', bottom, top, false);
  }
  flush();
  return out;
}
/** Columns `from` to `to` of a row of single-width glyphs. */
function cut(row: readonly SideSegment[], from: number, to: number): SideSegment[] {
  const out: SideSegment[] = []; let x = 0;
  for (const part of row) {
    const length = part.text.length, a = Math.max(from, x), b = Math.min(to, x + length);
    if (a < b) out.push({...part, text: part.text.slice(a - x, b - x)});
    x += length;
    if (x >= to) break;
  }
  return out;
}
/** The pane's first line: its lower halves over the upper halves of the water behind it. */
function edge(pane: readonly SideSegment[], water: readonly SideSegment[]): SideSegment[] {
  const top: string[] = [], out: SideSegment[] = [];
  for (const part of water) for (let i = 0; i < part.text.length; i++) top.push(part.bg ?? palette.bg);
  let x = 0;
  for (const part of pane) for (let i = 0; i < part.text.length; i++, x++) {
    const last = out.at(-1), color = part.color ?? palette.fg, bg = top[x] ?? palette.bg;
    if (last && last.color === color && last.bg === bg) out[out.length - 1] = {...last, text: last.text + '▄'};
    else out.push({text: '▄', color, bg});
  }
  return out;
}
