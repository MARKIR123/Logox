// Scroller hover preview: round meta line, floating preview card and hover-row preview resolution.
import {formatElapsed, formatFinishTime} from '../appearance/animation.js';
import {canvasBg} from '../appearance/colors.js';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import type {ScrollerOverlay, SideSegment} from '../terminal/terminal-plane.js';
import {displayWidth as stringWidth} from '../terminal/text.js';
import type {ScrollerIndex, ScrollerRound} from './scroller-geometry.js';
import {openScrollerLens, scrollerHitAt, type ScrollerLens} from './scroller-lens.js';
import {clipEllipsis} from '../terminal/text.js';
import {reflowSynopsis} from './scroller-text.js';

/**
 * Format the muted footer line of a preview card: round work time and completion timestamp,
 * using the exact same values and format as the round footer (`3m 12s · 14:32`, date only when not today).
 */
export function roundMetaLine(round: ScrollerRound, now = Date.now()): string {
  if (round.finishedAt && round.finishedAt > 0) {
    return `${formatElapsed(round.durationMs, 'spaced')} · ${formatFinishTime(round.finishedAt, now)}`;
  }
  if (round.durationMs > 0) return formatElapsed(round.durationMs, 'spaced');
  return '';
}

/** Build the floating preview card rendered in the overlay plane to the left of the scroller. */
export function buildPreviewCard(
  round: ScrollerRound,
  opts: {readonly scrollerX: number; readonly hoverY: number; readonly height: number; readonly now?: number | undefined; readonly windowColor?: string | undefined},
): ScrollerOverlay | undefined {
  const {scrollerX, hoverY, height, now = Date.now()} = opts;
  if (height < 4 || scrollerX < 20) return undefined;
  const maxCardWidth = Math.min(48, scrollerX - 2);
  if (maxCardWidth < 18) return undefined;
  const innerWidth = maxCardWidth - 4; // `│ ` + inner + ` │`

  // 1. User's prompt: strictly ONE line, clipped with an ellipsis.
  const promptLine = clipEllipsis(round.prompt || '(No prompt)', innerWidth);
  // 3. Muted line: work time and timestamp matching the round footer.
  const metaText = roundMetaLine(round, now);
  // 2. Model's round synopsis (preceded by a thin muted rule when present): reflowed to card width, CJK-aware, up to 4 lines.
  const maxSynopsisBudget = Math.max(0, Math.min(4, height - 4 - (metaText ? 1 : 0)));
  const synopsisLines = round.synopsis?.trim() && maxSynopsisBudget > 0
    ? reflowSynopsis(round.synopsis, innerWidth, maxSynopsisBudget)
    : [];

  // Size card tightly to its content (minimum 22 cols, capped at `maxCardWidth`).
  const titleTag = ` Round ${round.index + 1} `;
  const widest = Math.max(
    stringWidth(titleTag) + 2,
    stringWidth(promptLine),
    ...synopsisLines.map(line => stringWidth(line)),
    metaText ? stringWidth(metaText) : 0,
  );
  const cardWidth = Math.min(maxCardWidth, Math.max(22, widest + 4));
  const contentWidth = cardWidth - 4;
  // Re-reflow synopsis at final `contentWidth` if tighter than `innerWidth` so lines fill cleanly without extra raggedness.
  const fittedSynopsis = synopsisLines.length > 0 && contentWidth < innerWidth
    ? reflowSynopsis(round.synopsis!, contentWidth, maxSynopsisBudget)
    : synopsisLines;
  // No surface fill: card cells carry the page/timeline background (`canvasBg()`), never `palette.surface`,
  // while still writing explicit spaces across the whole card rectangle so timeline text underneath never shows through.
  const bg = canvasBg();
  const bgOpt = bg ? {bg} : {};
  const borderColor = palette.borderMuted;
  const titleColor = accentFor(opts.windowColor);

  const padRow = (segs: readonly SideSegment[]): SideSegment[] => {
    const used = segs.reduce((sum, s) => sum + stringWidth(s.text), 0);
    const pad = Math.max(0, contentWidth - used);
    return [
      {text: '│ ', color: borderColor, ...bgOpt},
      ...segs.map(s => ({...bgOpt, ...s})),
      ...(pad > 0 ? [{text: ' '.repeat(pad), ...bgOpt}] : []),
      {text: ' │', color: borderColor, ...bgOpt},
    ];
  };

  const titleDashes = Math.max(0, cardWidth - 3 - stringWidth(titleTag));
  const lines: SideSegment[][] = [
    [
      {text: '╭─', color: borderColor, ...bgOpt},
      {text: titleTag, color: titleColor, ...bgOpt, bold: true},
      {text: '─'.repeat(titleDashes) + '╮', color: borderColor, ...bgOpt},
    ],
    padRow([{text: clipEllipsis(promptLine, contentWidth), color: palette.fg, ...bgOpt, bold: true}]),
  ];
  if (fittedSynopsis.length > 0) {
    lines.push(padRow([{text: '─'.repeat(contentWidth), color: palette.muted, ...bgOpt}]));
    for (const sl of fittedSynopsis) {
      lines.push(padRow([{text: clipEllipsis(sl, contentWidth), color: palette.fg, ...bgOpt}]));
    }
  }
  if (metaText) {
    lines.push(padRow([{text: clipEllipsis(metaText, contentWidth), color: palette.muted, ...bgOpt}]));
  }
  lines.push([{text: '╰' + '─'.repeat(Math.max(0, cardWidth - 2)) + '╯', color: borderColor, ...bgOpt}]);

  if (lines.length > height) return undefined;

  const x = Math.max(2, scrollerX - cardWidth);
  const y = Math.max(0, Math.min(height - lines.length, hoverY - Math.floor(lines.length / 2)));
  return {x, y, width: cardWidth, lines};
}

/** Resolve the active preview card and target round for a hovered scroller row (shared by paint and card hit-testing). */
export function scrollerPreviewAt(opts: {
  readonly index: ScrollerIndex;
  readonly start: number;
  readonly height: number;
  readonly viewportHeight?: number | undefined;
  readonly scrollerX: number;
  readonly hoverY: number | null;
  readonly lens?: ScrollerLens | undefined;
  readonly now?: number | undefined;
  readonly windowColor?: string | undefined;
}): {readonly round: ScrollerRound; readonly overlay: ScrollerOverlay} | undefined {
  const {index, start, height, viewportHeight = height, scrollerX, hoverY, lens, now} = opts;
  if (hoverY === null || hoverY < 0 || hoverY >= height) return undefined;
  const resolvedLens = lens && lens.height === height && lens.roundCount === index.rounds.length
    ? lens
    : openScrollerLens(index, height, hoverY);
  const hit = scrollerHitAt(index, start, height, hoverY, viewportHeight, resolvedLens);
  if (!hit.round) return undefined;
  const overlay = buildPreviewCard(hit.round, {scrollerX, hoverY, height, now, windowColor: opts.windowColor});
  return overlay ? {round: hit.round, overlay} : undefined;
}
