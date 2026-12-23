/**
 * The sidebar as a pane of glass that slides in from the right. Its pages, positions and hits stay those of the shared layout; the glass takes the place of
 * every frame and rule: a member's box becomes a piece of deeper glass in their colour, and the lines between the boxes stay, because they mean an order.
 * With the keyboard it turns solid, in the colour the composer has when it is typed on (`slab.ts`): only one pane on the screen is solid, the one that listens.
 * Over the conversation it shows the conversation; beside it, the light in it comes from the team itself.
 */
import {themeRevision} from '../../config/theme-palette.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import type {SidebarArea, SidebarShell} from '../panels/sidebar-shell.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {displayWidth} from '../terminal/text.js';
import {readable} from './block.js';
import type {Backdrop, BackdropCell} from './glass.js';
import {glaze, gridOf, same} from './glaze.js';
import {glassLook, glassSheet, type SheetRow} from './sheet.js';
import {slabInk} from './slab.js';

/** How far the shared handle has faded from its resting line to the window's colour, 0..1. */
function near(color: string, windowColor: string): number {
  if (same(color, palette.line)) return 0;
  const channels = (value: string) => [1, 3, 5].map(at => Number.parseInt(value.slice(at, at + 2), 16)), from = channels(palette.line), to = channels(windowColor), own = channels(color);
  const reach = from.reduce((sum, value, at) => sum + Math.abs(to[at]! - value), 0);
  return reach ? Math.min(1, from.reduce((sum, value, at) => sum + Math.abs(own[at]! - value), 0) / reach) : 1;
}

let lastDocked: {
  readonly classic: SidebarArea['classic'];
  readonly width: number;
  readonly windowColor: string;
  readonly focused: boolean;
  readonly level: number;
  readonly theme: number;
  readonly lines: readonly (readonly SideSegment[])[];
} | undefined;

export const retroSidebar: SidebarShell = (facts, {width, classic, overlay, windowColor}) => {
  const theme = themeRevision(), level = facts.focusLevel ?? (facts.focused ? 1 : 0);
  if (!overlay && lastDocked
    && lastDocked.classic === classic
    && lastDocked.width === width
    && lastDocked.windowColor === windowColor
    && lastDocked.focused === facts.focused
    && lastDocked.level === level
    && lastDocked.theme === theme) {
    return {lines: lastDocked.lines};
  }
  const grid = gridOf(classic, width);
  const rows = grid.length;
  const glowCells: (BackdropCell | undefined)[] | undefined = overlay ? undefined : new Array(width * rows);
  if (glowCells) {
    const bg = palette.bg, lineColor = palette.line;
    for (let y = 0; y < rows; y++) {
      const row = grid[y]!, base = y * width;
      for (let x = 0; x < width; x++) {
        const cell = row[x];
        if (cell && !same(cell.color, lineColor) && cell.text.trim()) {
          const mixed = mixHex(cell.color, bg, 0.3);
          glowCells[base + x] = {top: mixed, bottom: mixed};
        }
      }
    }
  }
  // The handle at the left edge becomes the edge of the glass: a sliver one breath lighter, always as wide, that takes on the window's colour while the keyboard or the pointer is on it.
  const edge = grid.map(row => row[0]?.text === '│' ? {x: 0, width: 1, color: mixHex(windowColor, palette.muted, near(row[0].color, windowColor)), share: 0.05 + 0.15 * near(row[0].color, windowColor)} : undefined);
  grid.forEach((row, y) => {
    if (edge[y]) row[0] = undefined;
    // Wherever the person is choosing, the mark is theirs.
    for (let x = 0; x < 4; x++) if (row[x]?.text === '❯') row[x] = {...row[x]!, color: palette.user};
  });
  const solid = {x: 0, width, color: slabInk(windowColor).fill, share: 0.72 * level};
  const sheet = glaze(grid).map((row, y): SheetRow => ({...row, inlays: [...(level ? [solid] : []), ...row.inlays, ...(edge[y] ? [edge[y]] : [])], light: row.chosen.some(x => x < 4) ? facts.focused ? 1 : 0.6 : 0})), clocks = classic.some(line => line.some(part => part.clock !== undefined));
  const paint = (behind: Backdrop) => {
    const painted = glassSheet(behind, {x: 0, y: 0, width}, sheet, {...glassLook(), rim: 0, picture: !overlay});
    return clocks ? painted.map((line, y) => running(line, classic[y]!)) : painted;
  };
  if (overlay) return {lines: classic, paint};
  const glow: Backdrop = (x, y) => x < 0 || x >= width || y < 0 || y >= rows ? undefined : glowCells![y * width + x];
  const lines = paint(glow);
  lastDocked = {classic, width, windowColor, focused: facts.focused, level, theme, lines};
  return {lines};
};

/** A running clock is a placeholder the plane fills in: give its cells back to it as one piece. */
function running(line: readonly SideSegment[], source: readonly SideSegment[]): SideSegment[] {
  let out = [...line], x = 0;
  for (const part of source) {
    const size = displayWidth(part.text);
    if (part.clock !== undefined) {
      const next: SideSegment[] = []; let at = 0, done = false;
      for (const piece of out) {
        const wide = displayWidth(piece.text), from = Math.max(x, at) - at, to = Math.min(x + size, at + wide) - at;
        if (from >= to) {next.push(piece); at += wide; continue;}
        if (from > 0) next.push({...piece, text: piece.text.slice(0, from)});
        const ground = piece.bg ?? palette.bg;
        if (!done) {next.push({...piece, text: part.text, clock: part.clock, color: readable(part.color ?? palette.fg, ground), bg: ground}); done = true;}
        if (to < wide) next.push({...piece, text: piece.text.slice(to)});
        at += wide;
      }
      out = next;
    }
    x += size;
  }
  return out;
}
