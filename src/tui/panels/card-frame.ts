/**
 * Reusable rounded-corner card renderer (`╭ ╮ ╰ ╯`) for scrollable card lists in the panels layer.
 * Every card is `CARD_HEIGHT` (5) rows tall and exactly `width` display cells wide. The border means selection only: muted,
 * or the window colour (`hoverColor`) with a `❯` cursor and a title in that colour when selected (as in the pickers, `panels/picker.tsx`), never a
 * background. Unread is told by a bold `NEW!` in the top-right corner in the Anamnesis identity colour (`palette.anamnesis`),
 * never by the border: in most shipped themes that colour is a tint of the accent and would read as selection. Hover keeps
 * the hover colour on the border. Switches are instant (no fade).
 */
import stringWidth from 'string-width';
import {palette} from '../appearance/theme.js';
import {accentFor} from '../appearance/accent.js';
import {selectionLook} from '../appearance/selection.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {Seg} from './settings-layout.js';

export const CARD_HEIGHT = 5;
const NEW_BADGE = ' NEW! ';

export interface CardFrameInput {
  readonly width: number;
  readonly title: string;
  readonly description: string;
  readonly meta: string;
  readonly unread?: boolean;
  readonly selected?: boolean;
  readonly hovered?: boolean;
  /** Colour of the unread `NEW!` corner badge (defaults to `palette.anamnesis`); the border never shows unread. */
  readonly unreadColor?: string;
  /** The window colour: hover, selection and the accent tone (defaults to the theme accent). */
  readonly hoverColor?: string;
}

function padCell(text: string, room: number): string {
  const clipped = clipLine(safeText(text), room);
  const gap = Math.max(0, room - stringWidth(clipped));
  return clipped + ' '.repeat(gap);
}

/** Draws one rounded-corner card as five exact-width styled segment rows. */
export function roundedCard(input: CardFrameInput): Seg[][] {
  const width = Math.max(6, input.width);
  const unreadColor = input.unreadColor ?? palette.anamnesis;
  const hoverColor = accentFor(input.hoverColor);
  const unread = Boolean(input.unread);
  const selected = Boolean(input.selected);
  const hovered = Boolean(input.hovered);

  const borderColor = hovered ? hoverColor : selected ? hoverColor : palette.borderMuted;
  const borderBold = hovered;

  // Top border: unread cards carry ` NEW! ` in the top-right corner when there is room.
  const topRow: Seg[] = unread && width >= 12
    ? [
      {text: '╭' + '─'.repeat(width - 9), color: borderColor, ...(borderBold ? {bold: true} : {})},
      {text: NEW_BADGE, color: unreadColor, bold: true},
      {text: '─╮', color: borderColor, ...(borderBold ? {bold: true} : {})},
    ]
    : [{text: '╭' + '─'.repeat(Math.max(0, width - 2)) + '╮', color: borderColor, ...(borderBold ? {bold: true} : {})}];

  const inner = Math.max(1, width - 4);
  const prefixWidth = inner >= 4 ? 2 : 0;
  const textRoom = Math.max(1, inner - prefixWidth);
  const leftEdge = (): Seg => ({text: '│', color: borderColor, ...(borderBold ? {bold: true} : {})});
  const rightEdge = (): Seg => ({text: '│', color: borderColor, ...(borderBold ? {bold: true} : {})});
  const innerRow = (prefix: Seg | null, content: Seg): Seg[] => [
    leftEdge(),
    {text: ' ', color: palette.fg},
    ...(prefix ? [prefix] : []),
    content,
    {text: ' ', color: palette.fg},
    rightEdge(),
  ];

  const titleColor = selected || hovered ? hoverColor : unread ? palette.strong : palette.fg;
  const select = selectionLook({selected, windowColor: hoverColor});
  const titleRow = innerRow(
    prefixWidth ? {text: select.lead, color: select.leadColor, bold: selected} : null,
    {text: padCell(input.title, textRoom), color: titleColor, bold: true},
  );
  const descRow = innerRow(
    prefixWidth ? {text: '  ', color: palette.fg} : null,
    {text: padCell(input.description, textRoom), color: palette.fg},
  );
  const metaRow = innerRow(
    prefixWidth ? {text: '  ', color: palette.muted} : null,
    {text: padCell(input.meta, textRoom), color: palette.muted},
  );
  const bottomRow: Seg[] = [{text: '╰' + '─'.repeat(Math.max(0, width - 2)) + '╯', color: borderColor, ...(borderBold ? {bold: true} : {})}];

  return [topRow, titleRow, descRow, metaRow, bottomRow];
}

export interface GroupCardRow {
  readonly label: string;
  readonly value: string;
  readonly tone?: 'normal' | 'accent' | 'muted' | 'warning';
  readonly interactive?: boolean;
  readonly selected?: boolean;
  readonly hovered?: boolean;
}

/** Widest a label/value section grows: values stay within reading distance of their labels on wide screens. */
export const GROUP_SECTION_MAX = 72;

/**
 * Draws one unboxed summary section: a bold `Title` row, one row per entry (muted label at the left, value right-aligned within
 * `GROUP_SECTION_MAX` cells) and a blank closing row, so a group is `rows.length + 2` rows tall. Every row is exactly `width` display
 * cells wide. Interactive rows carry the `❯` cursor and highlight instantly on hover or selection; zeros and empty values stay muted.
 */
export function groupSection(input: {
  readonly width: number;
  readonly title: string;
  readonly rows: readonly GroupCardRow[];
  readonly hoverColor?: string;
}): Seg[][] {
  const width = Math.max(4, input.width);
  const hoverColor = accentFor(input.hoverColor);
  const pad = (row: Seg[]): Seg[] => {
    const used = row.reduce((sum, seg) => sum + stringWidth(seg.text), 0);
    return used < width ? [...row, {text: ' '.repeat(width - used), color: palette.fg}] : row;
  };
  const heading = pad([{text: clipLine(safeText(input.title), width), color: palette.strong, bold: true}]);
  const inner = Math.min(width, GROUP_SECTION_MAX);
  const prefixWidth = inner >= 8 ? 2 : 0;
  const contentRoom = Math.max(1, inner - prefixWidth);
  const bodyRows: Seg[][] = input.rows.map(item => {
    const selected = Boolean(item.selected), hovered = Boolean(item.hovered);
    const valText = clipLine(safeText(item.value), Math.max(1, Math.floor(contentRoom * 0.72)));
    const valWidth = stringWidth(valText);
    const labelText = clipLine(safeText(item.label), Math.max(1, contentRoom - valWidth - 1));
    const gap = Math.max(1, contentRoom - stringWidth(labelText) - valWidth);
    const select = selectionLook({selected, hovered, windowColor: hoverColor, rest: {color: item.interactive ? palette.fg : palette.muted}});
    const valueColor = selected || hovered || item.tone === 'accent' ? hoverColor
      : item.tone === 'warning' ? palette.warning
        : item.tone === 'muted' ? palette.muted : palette.strong;
    return pad([
      ...(prefixWidth ? [{text: select.lead, color: select.leadColor, bold: selected}] : []),
      {text: labelText, color: select.color, ...(select.bold ? {bold: true} : {})},
      {text: ' '.repeat(gap), color: palette.fg},
      {text: valText, color: valueColor, ...(item.tone === 'muted' && !selected && !hovered ? {} : {bold: true})},
    ]);
  });
  return [heading, ...bodyRows, pad([])];
}
