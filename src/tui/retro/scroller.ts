/**
 * The scroller of the timeline as a sliver of glass, the same as the pale edge of the sidebar. At rest only the piece that stands for the view is there, and it
 * moves by half rows. Under the pointer the channel it runs in comes up, with a light for every round, and the round under the pointer opens a pane to the left.
 * Positions, the lens and every hit come from the shared layout.
 */
import {accentFor} from '../appearance/accent.js';
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import type {ScrollerOverlay, SideSegment} from '../terminal/terminal-plane.js';
import type {ScrollerShell} from '../timeline/scroller.js';
import {scrollerPreviewAt} from '../timeline/scroller-preview.js';
import {glassPane} from './glass.js';
import {glaze, gridOf} from './glaze.js';
import {drawSheet, glassLook} from './sheet.js';

/** The preview without its frame: the words keep their cells, the box they stood in becomes a pane, and its last row is half as high. */
function pane(card: ScrollerOverlay, windowColor: string): ScrollerOverlay {
  const {width} = card, height = card.lines.length, grid = gridOf(card.lines, width);
  grid.forEach((row, y) => row.forEach((cell, x) => {
    const frame = cell && (x === 0 || x === width - 1 || (y === 0 || y === height - 1) && /[─╭╮╰╯┬┴]/.test(cell.text));
    row[x] = !cell || frame ? undefined : {...cell, bg: undefined};
  }));
  // The title stood one cell further in, behind the corner.
  grid[0]!.shift(); grid[0]!.push(undefined);
  // By day a pane of full colour would shout over the page.
  const look = {...glassLook('frosted', 'solid', windowColor), rim: 0}, share = isLightTheme() ? 0.5 : 0.85;
  const lines = drawSheet(glassPane(() => undefined, {x: 0, y: 0, width, height: height * 2}, look).map(row => row.map(color => mixHex(color, palette.bg, share))), width, glaze(grid), look);
  lines[height - 1] = lines[height - 1]!.map(part => ({text: '▀'.repeat(part.text.length), color: part.bg ?? palette.bg, bg: palette.bg}));
  return {...card, lines};
}

export const retroScroller: ScrollerShell = ({thumb, nodes, activeLens, morphLens, isHovered, showHover, clampedLevel}, input) => {
  const {index, start, height, viewportHeight = height, width, scrollerX, hoverY, now} = input, light = isLightTheme(), accent = accentFor(input.windowColor);
  const level = showHover ? clampedLevel : 0, over = (color: string, share: number) => mixHex(color, palette.bg, share);
  const channel = over(palette.muted, 0.2 * level), body = over(accent, (light ? 0.36 : 0.4) + 0.36 * level);
  const card = scrollerPreviewAt({index, start, height, viewportHeight, scrollerX, hoverY, lens: activeLens, now, windowColor: input.windowColor})?.overlay;
  const overlay = card && pane(card, accent);
  // Half rows, except while the lens bends the channel.
  const last = Math.max(1, index.totalRows - viewportHeight), top = morphLens && level > 0 ? thumb.top * 2 : Math.round(Math.max(0, Math.min(1, start / last)) * (height - thumb.size) * 2), end = top + thumb.size * 2;
  const lines = Array.from({length: height}, (_, y): SideSegment[] => {
    const upper = y * 2 >= top && y * 2 < end, lower = y * 2 + 1 >= top && y * 2 + 1 < end, node = level > 0 ? nodes.get(y) : undefined, here = isHovered && hoverY === y;
    const joined = here && overlay && y >= overlay.y && y < overlay.y + overlay.lines.length;
    const lead: SideSegment[] = width < 2 ? [] : [joined ? {text: ' '.repeat(width - 1), bg: overlay.lines[y - overlay.y]!.at(-1)!.bg ?? palette.bg} : {text: ' '.repeat(width - 1)}];
    // Where the person is pointing is theirs, as every `❯`.
    if (here && node) return [...lead, {text: ' ', bg: palette.user}];
    const ground = (inside: boolean) => inside ? body : level > 0 ? channel : undefined;
    if (node) {
      const near = !morphLens || y >= morphLens.lensTop && y < morphLens.lensTop + morphLens.lensSize, rest = upper ? body : channel;
      return [...lead, {text: '▀', color: mixHex(palette.strong, rest, (near ? 0.62 : 0.3) * level), bg: ground(lower) ?? palette.bg}];
    }
    const a = ground(upper), b = ground(lower);
    if (a === b) return [...lead, {text: ' ', ...(a ? {bg: a} : {})}];
    return [...lead, a ? {text: '▀', color: a, ...(b ? {bg: b} : {})} : {text: '▄', color: b!}];
  });
  return {lines, ...(overlay ? {overlay} : {})};
};
