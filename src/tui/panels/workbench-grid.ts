import {accentFor} from '../appearance/accent.js';
import {familyPart} from '../appearance/family.js';
import {palette} from '../appearance/theme.js';
import {cabinetTile} from '../retro/cabinet.js';
import {selectionLook, type RowPointer} from '../appearance/selection.js';
import {clipEllipsis, clipLine, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import type {Seg} from './settings-layout.js';

interface GridInput {
  kind: 'skills' | 'tools';
  /** `owner`: whose it is, `null` for everyone's; left out where one window owns the whole grid. */
  items: readonly {title: string; description: string; owner?: string | null | undefined; note?: string | undefined; fresh?: boolean | undefined}[];
  width: number;
  height: number;
  selected: number;
  dimmed?: boolean;
  /** Index of the first visible band of cards, not a terminal line or an item index. */
  offset?: number | undefined;
  windowColor?: string | undefined;
  pointer?: RowPointer | null | undefined;
}
export type GridDirection = 'left' | 'right' | 'up' | 'down' | 'pageUp' | 'pageDown' | 'home' | 'end';

/** One card for a family to draw; `first`: the first one in view of its owner. */
export interface GridTile {
  readonly title: string; readonly description: string; readonly owner?: string | null | undefined; readonly first: boolean;
  /** A word at the right of the top row; `fresh`: it says that the card is new. */ readonly note?: string | undefined; readonly fresh?: boolean | undefined;
  readonly selected: boolean; readonly hovered: boolean; readonly windowColor: string; readonly width: number; readonly height: number;
}
/** Framed cards stand apart; tiles bring their own gap below, fill the width, and one that is cut off below shows that there is more. */
const shape = familyPart({gap: 2, between: 1, skills: 5, tools: 4, low: 0, tile: undefined, widest: (columns: number) => columns === 1 ? 76 : 46 * columns + 2 * (columns - 1)},
  {gap: 1, between: 0, skills: 5, tools: 5, low: 4, tile: cabinetTile, widest: () => Infinity});
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

function card(input: GridInput, index: number, hovered: boolean, width: number, height: number): Seg[][] {
  const {title, description} = input.items[index]!;
  const selected = !input.dimmed && index === input.selected;
  const look = selectionLook({selected, hovered, windowColor: input.windowColor, rest: {color: palette.strong}});
  // When even one complete box cannot fit, keep a selectable title instead of a broken frame.
  if (height < 3 || width < 10) {
    const label = clipLine(look.lead, width) + clipEllipsis(title, width - 2);
    return [[{text: label + ' '.repeat(width - displayWidth(label)), color: look.color, bold: true}]];
  }
  const border = (text: string): Seg => ({text, color: selected ? look.color : palette.borderMuted});
  const label = look.lead + clipEllipsis(title, width - 7) + ' ';
  const rows: Seg[][] = [[border('╭─'), {text: label, color: look.color, bold: true}, border('─'.repeat(width - 3 - displayWidth(label)) + '╮')]];
  const room = width - 4;
  const lines = wrapCells(safeText(description).replace(/\s+/g, ' ').trim(), room, {trim: true});
  for (let i = 0; i < height - 2; i++) {
    const line = lines[i] ?? '';
    const text = i === height - 3 && lines.length > i + 1 ? clipLine(line, room - 1).trimEnd() + '…' : clipEllipsis(line, room);
    rows.push([border('│ '), {text, color: palette.fg}, border(' '.repeat(room - displayWidth(text)) + ' │')]);
  }
  rows.push([border('╰' + '─'.repeat(width - 2) + '╯')]);
  return rows;
}

/** Geometry is shared by navigation, painting and hit-testing. Only wrap visible descriptions. */
export function workbenchGrid(input: GridInput) {
  const {items, width, height, pointer} = input, {gap, between, low, tile, widest, ...rows} = shape();
  const skills = input.kind === 'skills';
  const columns = Math.max(1, Math.min(5, items.length, Math.floor((width + gap) / ((skills ? 38 : 32) + gap))));
  const totalRows = Math.ceil(items.length / columns);
  // Two low bands show more of the cabinet than one tall one over an empty floor.
  const usual = totalRows > 1 && low && height < 2 * rows[input.kind] && height >= 2 * low ? low : rows[input.kind];
  const rowHeight = width < 10 || height < 3 ? 1 : Math.min(height, usual);
  const stride = rowHeight + between;
  const visibleRows = Math.min(totalRows, Math.floor((Math.max(0, height) + between) / stride));
  function focus(index: number, start: number) {
    const selected = clamp(index, items.length - 1);
    const row = Math.floor(selected / columns);
    const offset = clamp(Math.min(row, Math.max(start, row - visibleRows + 1)), totalRows - visibleRows);
    return {selected, offset};
  }
  const {selected, offset} = focus(input.selected, input.offset ?? 0);
  function move(direction: GridDirection) {
    const col = selected % columns;
    const row = Math.floor(selected / columns);
    switch (direction) {
      case 'left': return focus(col ? selected - 1 : selected, offset);
      case 'right': return focus(col + 1 < columns ? selected + 1 : selected, offset);
      case 'home': return focus(0, 0);
      case 'end': return focus(items.length - 1, offset);
      default: {
        const page = direction === 'pageDown' || direction === 'pageUp';
        const delta = (direction === 'up' || direction === 'pageUp' ? -1 : 1) * (page ? visibleRows : 1);
        return focus(clamp(row + delta, totalRows - 1) * columns + col, page ? offset + delta : offset);
      }
    }
  }
  // Distribute remainder cells across columns, including when the final row is incomplete.
  const span = Math.min(width, widest(columns));
  const edge = (column: number) => Math.floor(column * (span + gap) / columns);
  const spare = tile && offset + visibleRows < totalRows ? height - visibleRows * stride : 0, cut = spare > 1 ? spare : 0;
  const painted = Math.max(0, visibleRows * stride - between + cut);
  function hit(x: number, y: number) {
    if (x < 0 || x >= span || y < 0 || y >= painted || y % stride === rowHeight) return undefined;
    const col = Math.ceil((x + 1) * columns / (span + gap)) - 1;
    const index = (offset + Math.floor(y / stride)) * columns + col;
    return x < edge(col + 1) - gap && index < items.length ? index : undefined;
  }
  const hovered = pointer && hit(pointer.x, pointer.y);
  const mixed = items.some(item => item.owner !== items[0]!.owner);
  const lines: Seg[][] = Array.from({length: painted}, () => []);
  for (let i = 0; i < (visibleRows + Number(cut > 0)) * columns; i++) {
    const index = offset * columns + i;
    if (index >= items.length) break;
    const col = i % columns;
    const item = items[index]!, across = edge(col + 1) - edge(col) - gap;
    const cells = tile ? tile({...item, first: mixed && (!i || items[index - 1]!.owner !== item.owner), selected: !input.dimmed && index === selected, hovered: hovered === index,
      windowColor: accentFor(input.windowColor), width: across, height: rowHeight}) : card({...input, selected}, index, hovered === index, across, rowHeight);
    cells.forEach((segments, j) => {
      const line = lines[Math.floor(i / columns) * stride + j];
      if (!line) return;
      if (col && gap) line.push({text: ' '.repeat(gap), color: palette.fg});
      line.push(...segments);
    });
  }
  return {lines, columns, totalRows, visibleRows, selected, offset, hit, move};
}
