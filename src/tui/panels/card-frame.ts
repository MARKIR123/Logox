/**
 * Reusable rounded-corner card renderer (`╭ ╮ ╰ ╯`) for scrollable card lists in the panels layer.
 * Every card is `CARD_HEIGHT` (5) rows tall and exactly `width` display cells wide. Unread cards draw their frame in a distinct
 * accent colour with bold `NEW!` in the top-right corner; read cards use the muted border colour. Switches are instant (no fade).
 */
import stringWidth from 'string-width';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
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
  /** Accent colour used for an unread frame and its `NEW!` corner badge (defaults to `palette.accent`). */
  readonly unreadColor?: string;
  /** Hover highlight colour (defaults to `palette.accent`). */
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
  const unreadColor = input.unreadColor ?? palette.accent;
  const hoverColor = input.hoverColor ?? palette.accent;
  const unread = Boolean(input.unread);
  const selected = Boolean(input.selected);
  const hovered = Boolean(input.hovered);

  const borderColor = hovered ? hoverColor : unread ? unreadColor : selected ? palette.fg : palette.borderMuted;
  const borderBold = hovered || (selected && unread);
  const bg = selected ? mixHex(hoverColor, palette.bg, 0.12) : undefined;
  const withBg = (seg: Seg): Seg => bg ? {...seg, bg} : seg;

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
    withBg({text: ' ', color: palette.fg}),
    ...(prefix ? [withBg(prefix)] : []),
    withBg(content),
    withBg({text: ' ', color: palette.fg}),
    rightEdge(),
  ];

  const titleColor = hovered ? hoverColor : (selected || unread) ? palette.strong : palette.fg;
  const markerColor = hovered ? hoverColor : unread ? unreadColor : hoverColor;
  const titleRow = innerRow(
    prefixWidth ? {text: selected ? '❯ ' : '  ', color: markerColor, bold: selected} : null,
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
