/**
 * Turns finished terminal rows into a sheet of glass without moving a cell: a box with round corners becomes a piece of deeper glass in the colour of its
 * border, a line that only divides disappears, a line that joins two boxes stays, and light falls on the row that carries the `❯`. Pages and the sidebar share it, so
 * their layouts, hits and carets stay the ones the two families have in common.
 */
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {THUMB_GLYPH} from '../components/scroll-thumb.js';
import {isSwitchInk} from '../components/toggle-marker.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {displayWidth, segmenter} from '../terminal/text.js';
import {tileGlass} from './cabinet.js';
import type {Inlay, Ink} from './sheet.js';
import {deep} from './slab.js';
import {lightOver, tabLight} from './tab-light.js';

export interface Cell {readonly text: string; readonly color: string; readonly bg?: string | undefined; readonly bold: boolean; readonly italic?: boolean; readonly underline?: boolean; /** On a cabinet tile. */ readonly tile?: boolean}
export type Grid = (Cell | undefined)[][];
export function gridOf(lines: readonly (readonly SideSegment[])[], width: number): Grid {
  return lines.map(line => {
    const row: (Cell | undefined)[] = new Array(width).fill(undefined); let x = 0;
    for (const part of line) {
      const color = part.color ?? palette.fg, bg = part.bg, bold = !!part.bold, text = part.text;
      if (/^[\x20-\x7e▀▄─│╭╮╰╯━]*$/.test(text)) {
        const limit = Math.min(text.length, width - x);
        for (let k = 0; k < limit; k++) row[x++] = {text: text[k]!, color, bg, bold};
        if (x >= width) return row;
      } else {
        for (const {segment} of segmenter.segment(text)) {
          const size = displayWidth(segment); if (!size) continue;
          if (x + size > width) return row;
          row[x] = {text: segment, color, bg, bold}; x += size;
        }
      }
    }
    return row;
  });
}
export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Frames and dividers are never drawn in a colour that words use, so a line, a box or a table in somebody's text stays as it was written. */
const trim = (cell: Cell | undefined) => !!cell && !cell.bg && ![palette.fg, palette.muted, palette.strong].some(ink => same(ink, cell.color));
const isRule = (cell: Cell | undefined) => (cell?.text === '─' || cell?.text === '━') && trim(cell);

/** Boxes drawn with round corners, found by their corners: the shared layout stays the only one that knows where they are. */
function boxes(grid: Grid): {x: number; y: number; width: number; height: number; color: string}[] {
  const found: {x: number; y: number; width: number; height: number; color: string}[] = [];
  grid.forEach((row, y) => row.forEach((cell, x) => {
    if (cell?.text !== '╭' || !trim(cell)) return;
    let right = x + 1; while (right < row.length && row[right]?.text !== '╮') {if (!row[right] || row[right]!.text === '╭') return; right++;}
    if (right >= row.length || right - x < 3) return;
    let end = y + 1; while (end < grid.length && grid[end]![x]?.text !== '╰') {if (!grid[end]![x]) return; end++;}
    if (end < grid.length && grid[end]![right]?.text === '╯') found.push({x, y, width: right - x + 1, height: end - y + 1, color: cell.color});
  }));
  return found;
}

const word = (cell: Cell | undefined) => !!cell && !!cell.text.trim() && cell.text !== '❯' && cell.text !== '\u00a0';
const channels = (color: string) => [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16));
const apart = (a: string, b: string) => {const to = channels(b); return channels(a).reduce((sum, value, at) => sum + Math.abs(value - to[at]!), 0);};
/** The rule under a strip of tabs says where the open one is: by the light its cells carry, which glides when the tab changes, or by a heavy piece (the sidebar's header, row 1). */
function stripRule(names: readonly (Cell | undefined)[], row: readonly (Cell | undefined)[], y: number): {readonly level: (x: number) => number; readonly color: string} | undefined {
  if (row.some(cell => cell && cell.text.trim() && cell.text !== '│' && !isRule(cell)) || row.filter(isRule).length < row.length * 0.6) return undefined;
  const heavy = y === 1 ? row.findIndex(cell => cell?.text === '━') : -1;
  if (heavy >= 0) {
    let end = heavy; while (row[end]?.text === '━') end++;
    const own = row[heavy]!.color;
    return {level: lightOver(heavy + 1, end - 1), color: same(own, palette.line) ? palette.accent : own};
  }
  const lit = row.filter(cell => isRule(cell) && !same(cell!.color, palette.line));
  // One colour from end to end is an ordinary divider.
  if (new Set(lit.map(cell => cell!.color)).size < 3) return undefined;
  const peak = Math.max(...lit.map(cell => apart(cell!.color, palette.line))), at = (x: number) => isRule(row[x]) ? apart(row[x]!.color, palette.line) / peak : 0;
  // The shared light falls off over many cells; here it stays with its name. `EDGE` lies 2.27 cells outside the name, and only the open tab is that bright. Between two cells it is measured in parts, so a gliding light glides.
  const EDGE = 0.9, OUTSIDE = 2.27;
  let from = 0; while (from < row.length && at(from) < EDGE) from++;
  let to = from; while (to + 1 < row.length && at(to + 1) >= EDGE) to++;
  if (from >= row.length) return undefined;
  const past = (inner: number, outer: number) => (at(inner) - EDGE) / Math.max(0.001, at(inner) - at(outer));
  // The first name of a strip stands so near its end that the light is cut there.
  let first = from; while (first < to && at(first) < 0.965) first++;
  let last = to; while (last > from && at(last) < 0.965) last--;
  const x0 = isRule(row[from - 1]) ? from - past(from, from - 1) + OUTSIDE : first, x1 = isRule(row[to + 1]) ? to + past(to, to + 1) + 1 - OUTSIDE : last + 1;
  const at0 = names.findIndex((cell, x) => word(cell) && cell!.bold && x >= x0 - 2 && x < x1 + 2);
  if (at0 < 0) return {level: lightOver(x0, x1), color: palette.accent};
  // At rest the light is exactly as wide as the name; what was measured says where it is on its way.
  let start = at0, end = at0 + 1;
  const bold = (x: number) => word(names[x]) && names[x]!.bold;
  while (bold(start - 1) || !word(names[start - 1]) && bold(start - 2)) start--;
  while (bold(end) || !word(names[end]) && bold(end + 1)) end++;
  const rests = Math.abs(start + end - x0 - x1) < 3;
  return {level: rests ? lightOver(start, end) : lightOver(x0, x1), color: names[at0]!.color};
}

export interface GlazedRow {readonly inks: Ink[]; readonly inlays: Inlay[]; /** Columns of the row's `❯`. */ readonly chosen: readonly number[]}
/** The grid is consumed: erased cells are what the glass replaces. */
export function glaze(grid: Grid): GlazedRow[] {
  const light = isLightTheme(), rows = grid.map((): {inks: Ink[]; inlays: Inlay[]; chosen: number[]} => ({inks: [], inlays: [], chosen: []}));
  const erase = (x: number, y: number) => {grid[y]![x] = undefined;};
  for (const box of boxes(grid)) {
    const color = light ? deep(box.color, 214, 0.35, 0.6) : deep(box.color, 108, 2, 0.2);
    for (let y = box.y; y < box.y + box.height; y++) {
      const first = y === box.y, last = y === box.y + box.height - 1;
      rows[y]!.inlays.push({x: box.x, width: box.width, color, share: 0.78, ...(first ? {half: 'bottom' as const} : last ? {half: 'top' as const} : {})});
      if (first || last) for (let x = box.x; x < box.x + box.width; x++) erase(x, y); else {erase(box.x, y); erase(box.x + box.width - 1, y);}
    }
  }
  // A long upright line only parts two panes. Short ones are the arrows of a flowchart.
  const wide = grid[0]?.length ?? 0;
  for (let x = 0; x < wide; x++) for (let y = 0; y < grid.length; y++) {
    if (grid[y]![x]?.text !== '│' || !trim(grid[y]![x])) continue;
    let end = y; while (end < grid.length && grid[end]![x]?.text === '│') end++;
    if (end - y >= 6) for (let i = y; i < end; i++) erase(x, i);
    y = end;
  }
  for (let y = 1; y < grid.length; y++) {
    const row = grid[y]!, names = grid[y - 1]!, strip = stripRule(names, row, y);
    if (!strip) continue;
    const mark = names.findIndex(cell => cell?.text === '❯'), lit = tabLight({...strip, width: row.length, focused: mark >= 0});
    if (mark >= 0) {erase(mark, y - 1); if (names[mark + 1]?.text === '\u00a0') erase(mark + 1, y - 1);}
    names.forEach((cell, x) => {if (cell?.bold && strip.level(x) > 0.6) names[x] = {...cell, color: palette.strong};});
    rows[y]!.inks.push(...lit.line); rows[y - 1]!.inlays.push(...lit.pool);
    row.forEach((cell, x) => {if (isRule(cell)) erase(x, y);});
  }
  // A strip with other words right under it has no room for the line: only the light behind the name.
  grid.forEach((row, y) => {
    const mark = row.findIndex((cell, x) => cell?.text === '❯' && row[x + 1]?.text === '\u00a0');
    if (mark < 0) return;
    const gone = (x: number) => !row[x] || row[x]!.text === ' ', from = mark + 2;
    let end = from; while (end < row.length && !(gone(end) && gone(end + 1))) end++;
    rows[y]!.inlays.push(...tabLight({level: lightOver(from, end), width: row.length, color: row[mark]!.color, focused: true, even: true}).pool);
    erase(mark, y); erase(mark + 1, y);
  });
  // The doors of a cabinet: thin glass, so the water goes on behind them.
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const bg = row[x]?.bg, glass = bg ? tileGlass(bg) : undefined;
      if (!bg || !glass) continue;
      const last = rows[y]!.inlays.at(-1), width = displayWidth(row[x]!.text);
      if (last && last.color === bg && last.x + last.width === x) rows[y]!.inlays[rows[y]!.inlays.length - 1] = {...last, width: last.width + width};
      else rows[y]!.inlays.push({x, width, color: bg, share: glass.share, ...(glass.foot ? {half: 'top' as const} : {})});
      const {bg: _, ...cell} = row[x]!;
      row[x] = cell.text === '❯' ? {...cell, text: '❯', tile: true} : cell.text === ' ' ? undefined : cell;
    }
  });
  grid.forEach((row, y) => {
    for (let x = 0; x + 2 < row.length; x++) {
      const mark = row[x + 1]?.text;
      if (row[x]?.text !== '[' || row[x + 2]?.text !== ']' || mark !== '✓' && mark !== '■' && mark !== ' ' || !isSwitchInk(row[x]!.color)) continue;
      // A switch: a small piece of glass, lit when it is on.
      const on = mark !== ' ', color = on ? palette.accent : palette.muted;
      rows[y]!.inlays.push({x, width: 3, color, share: on ? light ? 0.45 : 0.55 : 0.2});
      row[x + 1] = on ? {text: '✓', color: palette.strong, bold: true} : undefined; row[x] = row[x + 2] = undefined;
    }
    // A titled rule is cut in two by its words, and is a divider all the same.
    const across = row.filter(isRule).length >= row.length * 0.6;
    for (let x = 0; x < row.length; x++) {
      if (!isRule(row[x])) continue;
      let end = x; while (end < row.length && isRule(row[end])) end++;
      // A line between boxes turns or ends at a corner; one that touches words or the edge only divides, and the glass needs no dividers.
      const joined = [row[x - 1]?.text, row[end]?.text].some(text => text !== undefined && /[╭╮╰╯┌┐└┘├┤┬┴┼]/.test(text));
      const lit = row.slice(x, end).filter(cell => !same(cell!.color, palette.line));
      if (!joined && across) for (let i = x; i < end; i++) erase(i, y);
      else if (!joined && end - x > 1) {
        // The mark under the open tab stays as a thin light, and so does a gauge, which has more than one colour.
        const gauge = lit.length > 0 && row.slice(0, x).some(cell => cell && cell.text.trim() && !isRule(cell) && cell.text !== '▏');
        if (!gauge) for (let i = x; i < end; i++) if (same(row[i]!.color, palette.line) || !lit.length) erase(i, y); else row[i] = {...row[i]!, text: '▔'};
      }
      x = end;
    }
    row.forEach((cell, x) => {
      if (!cell || cell.text === ' ' && !cell.bg) return;
      // The scroll thumb is a sliver of thicker glass, not a drawn bar.
      if (cell.text === THUMB_GLYPH && trim(cell) && same(cell.color, palette.line)) {rows[y]!.inlays.push({x, width: 1, color: palette.muted, share: light ? 0.3 : 0.35}); return;}
      // A sample of the conversation keeps the page it is drawn on; any other fill is a tint of the glass.
      if (cell.bg) rows[y]!.inlays.push({x, width: displayWidth(cell.text), color: cell.bg, share: same(cell.bg, palette.bg) ? 0.9 : 0.75});
      if (cell.text === ' ') return;
      const last = rows[y]!.inks.at(-1);
      if (last && last.color === cell.color && !!last.italic === !!cell.italic && !!last.underline === !!cell.underline && !!last.bold === cell.bold && last.x + displayWidth(last.text) === x) rows[y]!.inks[rows[y]!.inks.length - 1] = {...last, text: last.text + cell.text};
      else rows[y]!.inks.push({x, text: cell.text, color: cell.color, bold: cell.bold, ...(cell.italic ? {italic: true} : {}), ...(cell.underline ? {underline: true} : {})});
    });
    // A chosen tile is lit as a whole.
    row.forEach((cell, x) => {if (cell?.text === '❯' && !cell.bg && !cell.tile) rows[y]!.chosen.push(x);});
  });
  return rows;
}
