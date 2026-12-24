/**
 * Whole pages as one sheet of frosted glass over the night sea of the start page. A page stands on `pageGlass()` (`appearance/page-ground.ts`); every cell with
 * exactly that colour lets the sea through. Glass at the foot of a conversation lets the conversation through as well: it goes on beneath the pane and
 * moves with every scroll. The page itself is laid out, drawn and clicked as in every family: this works on what Ink has written, in the same frame.
 */
import {themeRevision} from '../../config/theme-palette.js';
import {mixHex} from '../appearance/colors.js';
import {hexLuminance} from '../appearance/lighting.js';
import {glassAt, type Veil} from '../appearance/page-ground.js';
import {palette} from '../appearance/theme.js';
import {InkShadow} from '../terminal/ink-shadow.js';
import {lightened} from '../terminal/plane-light.js';
import {displayWidth, segmenter} from '../terminal/text.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {glaze, gridOf, type Cell, type Grid} from './glaze.js';
import {glassPane, type Backdrop} from './glass.js';
import {drawSheet, glassLook, planRow, type Inlay, type Ink, type RowPlan, type SheetRow} from './sheet.js';
import {pagePane, stirPage, type Pane} from './water.js';

/** The light on the chosen row falls off to the right, so it needs no knowledge of where a column ends. */
const REACH = 56;

/** Rows of a screen `width` × `height` on their glass, from row `top` on. A panel at the foot of the screen gets the water that belongs there. */
export function drawPage(grid: Grid, width: number, height: number, top = 0): SideSegment[][] {
  const rows = glaze(grid).map((row): SheetRow => ({inks: row.inks, inlays: row.inlays,
    ...(row.chosen.length ? {light: (x: number) => Math.max(0, ...row.chosen.map(at => x < at - 1 ? 0 : 1 - (x - at) / REACH))} : {})}));
  return drawSheet(pagePane(width, height).slice(top * 2, (top + grid.length) * 2), width, rows, glassLook());
}

/** How strongly the conversation shines through: its lines and colours are there, its words are not. */
const SHINE = 0.9;
/** Contrast the page's ordinary words keep on the lit pane; the quieter ones follow. Light that would take more is dimmed. */
const READABLE = 6;
/** Rows the blur reaches below a pane. */
const REACH_BELOW = 9;
const parts = (color: string): [number, number, number] => {const v = Number.parseInt(color.slice(1), 16); return [v >> 16, v >> 8 & 255, v & 255];};
let lit: {readonly sea: Pane; readonly behind: Backdrop; readonly key: string; readonly through: Pane; readonly pane: Pane} | undefined;
/** The sea of the page with the light of what lies behind the pane added to it. Without anything behind, only the sea. */
function litPane(sea: Pane, behind: Backdrop, top: number, rows: number, width: number, writing = false): Pane {
  const key = `${top} ${rows} ${width} ${writing} ${themeRevision()}`;
  if (lit && lit.sea === sea && lit.behind === behind && lit.key === key) return lit.pane;
  const look = {...glassLook(writing ? 'sheet' : 'clear', 'clear'), rim: 0}, through = glassPane(behind, {x: 0, y: top * 2, width, height: rows * 2}, look);
  if (lit && lit.sea === sea && lit.through === through) {lit = {...lit, behind, key}; return lit.pane;}
  if (writing) {lit = {sea, behind, key, through, pane: through}; return through;}
  const empty = parts(glassPane(() => undefined, {x: 0, y: 0, width: 1, height: 1}, look)[0]![0]!), sums = new Map<string, string>(), ink = hexLuminance(palette.fg);
  const contrast = (color: string) => {const ground = hexLuminance(color); return (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05);};
  const pane = through.map((row, y) => row.map((color, x) => {
    const water = sea[top * 2 + y]?.[x] ?? palette.bg, key = water + color;
    let sum = sums.get(key);
    if (sum === undefined) {
      const from = parts(water), light = parts(color);
      const at = (share: number) => '#' + from.map((value, i) => Math.max(0, Math.min(255, value + Math.round((light[i]! - empty[i]!) * share))).toString(16).padStart(2, '0')).join('');
      sum = at(SHINE);
      if (contrast(sum) < READABLE) {
        let low = 0, high = SHINE;
        for (let step = 0; step < 5; step++) {const middle = (low + high) / 2; if (contrast(at(middle)) < READABLE) high = middle; else low = middle;}
        sum = at(low);
      }
      sums.set(key, sum);
    }
    return sum;
  }));
  lit = {sea, behind, key, through, pane}; return pane;
}

/** Finished rows of a page the terminal plane paints itself. */
export function pageRows(rows: readonly (readonly SideSegment[])[], width: number, height: number, y: number): SideSegment[][] {return drawPage(gridOf(rows, width), width, height, y);}

interface Look {readonly color: string | undefined; readonly bg: string | undefined; readonly bold: boolean; readonly italic: boolean; readonly underline: boolean}
const channel = (value: string) => Number(value).toString(16).padStart(2, '0');
const looks = new Map<string, Look>();
function lookOf(style: string): Look {
  const known = looks.get(style); if (known) return known;
  let color: string | undefined, bg: string | undefined;
  for (const [, kind, r, g, b] of style.matchAll(/\x1b\[([34]8);2;(\d+);(\d+);(\d+)m/g)) if (kind === '38') color = '#' + channel(r!) + channel(g!) + channel(b!); else bg = '#' + channel(r!) + channel(g!) + channel(b!);
  const has = (code: number) => style.includes(`\x1b[${code}m`), look = {color, bg, bold: has(1), italic: has(3), underline: has(4)};
  if (looks.size > 2000) looks.clear();
  looks.set(style, look); return look;
}
const rgbFgCache = new Map<string, string>();
const rgbBgCache = new Map<string, string>();
function rgb(color: string, ground: boolean): string {
  const cache = ground ? rgbBgCache : rgbFgCache;
  const known = cache.get(color); if (known) return known;
  const v = Number.parseInt(color.slice(1), 16);
  const next = `${ground ? 48 : 38};2;${v >> 16};${v >> 8 & 255};${v & 255}`;
  if (cache.size > 4096) cache.clear();
  cache.set(color, next); return next;
}
const cellStyle = (part: SideSegment) => `\x1b[0${part.bold ? ';1' : ''}${part.italic ? ';3' : ''}${part.underline ? ';4' : ''};${rgb(part.color ?? palette.fg, false)};${rgb(part.bg ?? palette.bg, true)}m`;

function glazedRowSig(row: {readonly inks: readonly Ink[]; readonly inlays: readonly Inlay[]; readonly chosen: readonly number[]}): string {
  let sig = row.chosen.length ? row.chosen.join(',') : '';
  sig += '\x1f';
  for (let i = 0; i < row.inks.length; i++) {
    const ink = row.inks[i]!;
    sig += `${ink.x}:${ink.color}:${ink.bold ? 1 : 0}${ink.italic ? 1 : 0}${ink.underline ? 1 : 0}:${ink.share ?? ''}:${ink.text.length}:${ink.text}\x1e`;
  }
  if (row.inlays.length) {
    sig += '\x1d';
    for (let i = 0; i < row.inlays.length; i++) {
      const inlay = row.inlays[i]!;
      sig += `${inlay.x}:${inlay.width}:${inlay.color}:${inlay.share}:${inlay.half ?? ''}\x1e`;
    }
  }
  return sig;
}

/** What an Ink frame says besides cells: cursor visibility and shape, terminal modes, OSC. */
const ASIDE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[?<=>][\d;]*[a-zA-Z]|\x1b\[\d* q/g;
/** The controls the shadow follows. A frame with any other is passed on as it is. */
const FOLLOWED = /\x1b\[[\d;]*[HfABCDEFGdJKXm]|\x1b[78]/g;

/** One finished row: `line` writes it whole (moving water leaves it out, `cells` say the same), `cells` holds what each column shows, empty for the second half of a wide letter. */
interface Drawn {readonly line?: string; readonly cells: readonly string[]; /** What the row was drawn from, so that moving water only draws the cells it reached. */ readonly plan: RowPlan; readonly top: readonly string[]; readonly bottom: readonly string[]}
/** Only the columns of a row that differ from what stands there. */
function changes(y: number, before: Drawn, after: Drawn): string {
  let out = '', next = -1, style = '';
  for (let x = 0; x < after.cells.length; x++) {
    const cell = after.cells[x]!;
    if (!cell || cell === before.cells[x]) continue;
    const cut = cell.indexOf('m') + 1, look = cell.slice(0, cut);
    if (x !== next) out += `\x1b[${y + 1};${x + 1}H`;
    if (look !== style) out += style = look;
    out += cell.slice(cut); next = after.cells[x + 1] === '' ? x + 2 : x + 1;
  }
  return out;
}

/** Light behind the glass of a row: the page's colours as numbers, upper halves of all columns, then the lower ones. */
type Glow = (y: number) => Uint32Array | undefined;
interface Shone {readonly from: readonly [readonly string[], readonly string[]]; readonly light: Uint32Array; readonly theme: number; readonly to: readonly [readonly string[], readonly string[]]}

export class PageGlass {
  private shone = new Map<number, Shone>();
  /** The two halves of a row of the pane with the light behind them. It is soft already, so it is laid on and not blurred again, and the same light gives the same rows. */
  private shine(y: number, top: readonly string[], bottom: readonly string[], light: Uint32Array): Shone['to'] {
    const known = this.shone.get(y);
    if (known && known.from[0] === top && known.from[1] === bottom && known.light === light && known.theme === themeRevision()) return known.to;
    const half = light.length / 2, page = Number.parseInt(palette.bg.slice(1), 16);
    const lay = (row: readonly string[], from: number) => row.map((color, x) => x < half ? lightened(color, light[from + x]!, page) : color), to = [lay(top, 0), lay(bottom, half)] as const;
    this.shone.set(y, {from: [top, bottom], light, theme: themeRevision(), to}); return to;
  }
  private shadow = new InkShadow();
  private shown = new Map<number, Drawn>();
  private rowSigs = new Map<number, string>();
  private sizeKey = '';
  private theme = -1;
  private sheet: {readonly first: number; readonly rows: ReturnType<typeof glaze>; readonly veils: readonly (Veil | undefined)[]} | undefined;
  private overTalk = false;
  /** Rows without glass as they stand on the screen, and the first row whose whole content the shadow has seen. */
  private plain = new Map<number, string>();
  private knownFrom = Infinity;
  /** The screen no longer shows what was last written: a resize, a clear. */
  invalidate(): void {this.forget();}
  private forget(): void {this.shown.clear(); this.rowSigs.clear(); this.plain.clear();}
  get active(): boolean {return this.shown.size > 0;}

  /**
   * `text` is one finished Ink frame. Returns what the terminal gets after it, nothing when no row is glass. Rows the terminal plane paints itself are `owned` and
   * left alone; `beneath` gives what lies behind the rows down to a given one, while a conversation is on screen.
   */
  after(text: string, width: number, height: number, owned?: (y: number) => boolean, beneath?: (end: number) => Backdrop | undefined, glow?: Glow): string {
    if (!this.read(text, width, height)) return '';
    this.plain.clear();
    return this.settle(this.paint(width, height, true, owned, beneath, glow));
  }

  /**
   * The same frame as `after`, as one text that replaces Ink's: only rows that differ from the screen, already in their final colours. Ink erases and redraws the
   * whole window for a pointer that moved; sent as it is, with the glass painted over it, every such frame would show a bare page first.
   * Undefined when the frame holds something the shadow cannot follow. Then send Ink's text and let `after` paint over it.
   */
  instead(text: string, width: number, height: number, owned?: (y: number) => boolean, beneath?: (end: number) => Backdrop | undefined, glow?: Glow): string | undefined {
    if (/\x1b\[\?(?:1049|47)[hl]/.test(text) || text.replace(ASIDE, '').replace(FOLLOWED, '').includes('\x1b')) return undefined;
    const cleared = /\x1b\[(\d*)(?:;1?)?H\x1b\[[02]?J/.exec(text), from = cleared ? Math.min(this.knownFrom, (Number(cleared[1]) || 1) - 1) : this.knownFrom;
    if (from >= height || this.sizeKey && this.sizeKey !== `${width}x${height}`) return undefined;
    const before = this.shown;
    if (!this.read(text, width, height)) return undefined;
    this.knownFrom = from;
    let out = this.paint(width, height, false, owned, beneath, glow, true);
    const canvas = `\x1b[${rgb(palette.fg, false)};${rgb(palette.bg, true)}m`;
    for (let y = 0; y < height; y++) {
      if (this.shown.has(y)) {this.plain.delete(y); continue;}
      const own = owned?.(y), left = before.has(y);
      if (y < from && !left || own && !left && !this.plain.has(y) || !own && !left && this.plain.has(y) && !this.shadow.intersects(y, 0, width)) continue;
      const row = this.shadow.paintRow(y, width, '\x1b[0m', canvas);
      if (left || this.plain.get(y) !== row) out += row;
      if (own) this.plain.delete(y); else this.plain.set(y, row);
    }
    return this.settle(out, true) + (text.match(ASIDE) ?? []).join('');
  }

  /** Takes one Ink frame in. False when it leaves the screen the glass is on. */
  private read(text: string, width: number, height: number): boolean {
    // The other buffer is another screen, and leaving it is the last thing a program does here.
    if (/\x1b\[\?(?:1049|47)[hl]/.test(text)) {this.forget(); this.knownFrom = Infinity; if (/\x1b\[\?(?:1049|47)l/.test(text)) {this.shadow.reset(); this.sheet = undefined; return false;}}
    this.shadow.endFrame(); this.shadow.write(text);
    const sizeKey = `${width}x${height}`;
    if (this.theme !== themeRevision()) {this.theme = themeRevision(); this.forget();}
    else if (this.sizeKey !== sizeKey) {this.rowSigs.clear();}
    this.sizeKey = sizeKey;
    const first = this.edge(width, height, 1), last = first < 0 ? -1 : this.edge(width, height, -1);
    this.sheet = first < 0 ? undefined : {first, rows: glaze(this.grid(width, first, last)), veils: Array.from({length: last - first + 1}, (_, index) => this.veil(first + index, width))};
    return true;
  }
  /** What moved behind the glass since the last frame, while Ink drew nothing. */
  moved(width: number, height: number, owned?: (y: number) => boolean, beneath?: (end: number) => Backdrop | undefined, glow?: Glow): string {
    return this.sheet && this.theme === themeRevision() && this.sizeKey === `${width}x${height}` ? this.settle(this.paint(width, height, false, owned, beneath, glow)) : '';
  }

  /** The page is on screen and nothing but the sea lies behind it. */
  get afloat(): boolean {return !!this.sheet && this.active && !this.overTalk;}
  /** The water ran on for `ms`: the cells in which it shows. */
  stir(width: number, height: number, ms: number, owned?: (y: number) => boolean): string {
    if (!this.afloat || this.theme !== themeRevision() || this.sizeKey !== `${width}x${height}`) return '';
    stirPage(width, height, ms);
    const {first, rows} = this.sheet!, pane = pagePane(width, height);
    // Only the water moved, so glyph positions and widths cannot change. A group
    // retains its foreground; consecutive matching half-blocks share the full cell.
    const groups = new Map<string, {bg: string; block: string; text: string; next: number; y: number}>();
    let out = '';
    for (let y = first; y < first + rows.length; y++) {
      const before = this.shown.get(y), top = pane[y * 2]!, bottom = pane[y * 2 + 1]!;
      if (!before || owned?.(y) || before.top === top && before.bottom === bottom) continue;
      const cells = before.cells.slice();
      for (let x = 0; x < width; x++) {
        if (before.top[x] === top[x] && before.bottom[x] === bottom[x]) continue;
        const cell = before.plan.cell(x, top[x]!, bottom[x]!);
        if (!cell) continue;
        if (cell.bold || cell.italic || cell.underline) {
          const next = cellStyle(cell) + cell.text;
          if (cells[x] !== next) out += `\x1b[${y + 1};${x + 1}H` + (cells[x] = next);
          continue;
        }
        const fg = cell.color ?? palette.fg, bg = cell.bg ?? palette.bg;
        let group = groups.get(fg);
        const block = cell.text === '▄';
        const next = block && group?.bg === bg ? group.block : cellStyle(cell) + cell.text;
        if (cells[x] === next) continue;
        cells[x] = next;
        if (!group) {
          group = {bg, block: block ? next : cellStyle(cell) + '▄', text: cellStyle(cell), next: -1, y: -1};
          groups.set(fg, group);
        } else if (group.bg !== bg) {
          group.bg = bg; group.block = block ? next : cellStyle(cell) + '▄';
          group.text += `\x1b[${rgb(bg, true)}m`;
        }
        if (group.y !== y) group.text += `\x1b[${y + 1};${x + 1}H`;
        else if (group.next !== x) group.text += `\x1b[${x + 1}G`;
        group.text += cell.text; group.next = cells[x + 1] === '' ? x + 2 : x + 1; group.y = y;
      }
      this.shown.set(y, {cells, plan: before.plan, top, bottom});
    }
    for (const group of groups.values()) out += group.text;
    return this.settle(out);
  }

  private paint(width: number, height: number, ink: boolean, owned?: (y: number) => boolean, beneath?: (end: number) => Backdrop | undefined, glow?: Glow, whole = false): string {
    const before = this.shown, prevSigs = this.rowSigs; this.shown = new Map(); this.rowSigs = new Map();
    let out = '';
    if (this.sheet) {
      const {first, rows, veils} = this.sheet, sea = pagePane(width, height), look = glassLook();
      const behind = beneath?.(first + rows.length + REACH_BELOW);
      const pane = behind ? litPane(sea, behind, first, rows.length, width, veils.some(veil => veil?.writing)) : sea, top = behind ? first : 0;
      this.overTalk = !!behind;
      for (let index = 0; index < rows.length; index++) {
        const y = first + index;
        if (owned?.(y)) continue;
        const gRow = rows[index]!, veil = veils[index], share = veil?.top === undefined ? veil?.share ?? 0 : veil.top + (veil.share - veil.top) * (rows.length > 1 ? (index / (rows.length - 1)) ** 2 : 1), sig = (veil && share ? veil.color + share : '') + glazedRowSig(gRow);
        this.rowSigs.set(y, sig);
        const light = glow?.(y), prevRow = before.get(y);
        let upper = pane[(y - top) * 2]!, lower = pane[(y - top) * 2 + 1]!;
        if (light) [upper, lower] = this.shine(y, upper, lower, light);
        let row: Drawn;
        if (prevRow !== undefined && prevRow.top === upper && prevRow.bottom === lower && prevSigs.get(y) === sig) {
          row = prevRow;
        } else {
          // A page's marks stand inside its margin. The one at the very edge is the composer's prompt, which chooses nothing.
          const chosen = veil?.writing ? [] : gRow.chosen.filter(at => at > 0), sheetRow: SheetRow = {
            inks: gRow.inks,
            inlays: veil && share ? [{x: 0, width, color: veil.color, share}, ...gRow.inlays] : gRow.inlays,
            ...(chosen.length ? {light: (x: number) => {
              let strength = 0;
              for (const at of chosen) if (x >= at - 1) strength = Math.max(strength, 1 - (x - at) / REACH);
              return strength;
            }} : {}),
          };
          const plan = planRow(width, sheetRow, look), [line] = drawSheet([upper, lower], width, [sheetRow], look, [plan]);
          const cells: string[] = [], put = (style: string, text: string) => {
            for (const {segment} of segmenter.segment(text)) {const size = displayWidth(segment); if (size) cells.push(style + segment, ...(size > 1 ? [''] : [])); else if (cells.length) cells[cells.length - 1] += segment;}
          };
          let text = '', style = '';
          for (const part of line!) {const next = cellStyle(part); if (next !== style) text += style = next; text += part.text; put(next, part.text);}
          row = {line: text, cells, plan, top: upper, bottom: lower};
        }
        this.shown.set(y, row);
        // Ink wrote over the row, or nothing is known of it: all of it. Otherwise what is new in it.
        if (!prevRow || ink && this.shadow.intersects(y, 0, width)) out += `\x1b[${y + 1};1H` + (row.line ?? row.cells.join(''));
        else if (prevRow !== row) out += changes(y, prevRow, row);
      }
    }
    if (whole) return out;
    const canvas = `\x1b[${rgb(palette.fg, false)};${rgb(palette.bg, true)}m`;
    for (const y of before.keys()) if (!this.shown.has(y) && y < height && !owned?.(y)) out += this.shadow.paintRow(y, width, '\x1b[0m', canvas);
    return out;
  }
  /** Leaves the cursor and the rendition where Ink left them. */
  private settle(out: string, always = false): string {
    if (!out && !always) return '';
    const {x, y} = this.shadow.cursor;
    return out + '\x1b[0m' + this.shadow.rendition + `\x1b[${y + 1};${x + 1}H`;
  }
  /** The first or last row that holds glass. */
  private edge(width: number, height: number, step: 1 | -1): number {
    for (let y = step > 0 ? 0 : height - 1; y >= 0 && y < height; y += step) if (this.veil(y, width)) return y;
    return -1;
  }
  /** How the glass of a row is veiled, undefined for a row without glass. */
  private veil(y: number, width: number): Veil | undefined {
    for (let x = 0, last: string | undefined; x < width; x++) {
      const bg = this.shadow.bgAt(x, y); if (bg === last) continue;
      const veil = glassAt(last = bg); if (veil) return veil;
    }
    return undefined;
  }
  private grid(width: number, first: number, last: number): Grid {
    return Array.from({length: last - first + 1}, (_, index) => {
      const row: (Cell | undefined)[] = new Array(width).fill(undefined);
      for (let x = 0; x < width; x++) {
        const cell = this.shadow.cellAt(x, first + index); if (!cell?.text) continue;
        const look = lookOf(cell.style), through = look.bg === undefined || !!glassAt(look.bg);
        if (cell.text === ' ' && through) continue;
        row[x] = {text: cell.text, color: look.color ?? palette.fg, bg: through ? undefined : look.bg, bold: look.bold, italic: look.italic, underline: look.underline};
      }
      return row;
    });
  }
}
