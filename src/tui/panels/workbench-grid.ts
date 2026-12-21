import {palette} from '../appearance/theme.js';
import {selectionLook, type RowPointer} from '../appearance/selection.js';
import {clipEllipsis, clipLine, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import type {Seg} from './settings-layout.js';

interface GridInput {
  kind: 'skills' | 'tools';
  items: readonly {title: string; description: string}[];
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

const gap = 2;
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
  const {items, width, height, pointer} = input;
  const skills = input.kind === 'skills';
  const columns = Math.max(1, Math.min(5, items.length, Math.floor((width + gap) / ((skills ? 38 : 32) + gap))));
  const totalRows = Math.ceil(items.length / columns);
  const rowHeight = width < 10 || height < 3 ? 1 : Math.min(height, skills ? 5 : 4);
  const stride = rowHeight + 1;
  const visibleRows = Math.min(totalRows, Math.floor((Math.max(0, height) + 1) / stride));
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
  const span = Math.min(width, columns === 1 ? 76 : 46 * columns + gap * (columns - 1));
  const edge = (column: number) => Math.floor(column * (span + gap) / columns);
  function hit(x: number, y: number) {
    if (x < 0 || x >= span || y < 0 || y >= visibleRows * stride || y % stride === rowHeight) return undefined;
    const col = Math.ceil((x + 1) * columns / (span + gap)) - 1;
    const index = (offset + Math.floor(y / stride)) * columns + col;
    return x < edge(col + 1) - gap && index < items.length ? index : undefined;
  }
  const hovered = pointer && hit(pointer.x, pointer.y);
  const lines: Seg[][] = Array.from({length: Math.max(0, visibleRows * stride - 1)}, () => []);
  for (let i = 0; i < visibleRows * columns; i++) {
    const index = offset * columns + i;
    if (index >= items.length) break;
    const col = i % columns;
    const cells = card({...input, selected}, index, hovered === index, edge(col + 1) - edge(col) - gap, rowHeight);
    cells.forEach((segments, j) => {
      const line = lines[Math.floor(i / columns) * stride + j]!;
      if (col) line.push({text: ' '.repeat(gap), color: palette.fg});
      line.push(...segments);
    });
  }
  return {lines, columns, totalRows, visibleRows, selected, offset, hit, move};
}
