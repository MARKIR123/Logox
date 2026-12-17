// Scroller hover preview: round meta line, floating preview card and hover-row preview resolution.
import {formatElapsed, formatFinishTime} from '../appearance/animation.js';
import {canvasBg, mixHex} from '../appearance/colors.js';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import type {ScrollerOverlay, SideSegment} from '../terminal/terminal-plane.js';
import {clipEllipsis, displayWidth as stringWidth} from '../terminal/text.js';
import {clampInt, currentRoundIndex, type ScrollerIndex, type ScrollerRound} from './scroller-geometry.js';
import {openScrollerLens, scrollerHitAt, type ScrollerLens} from './scroller-lens.js';
import {reflowSynopsis} from './scroller-text.js';

const PREVIEW_CLICK_HINT = 'Click to jump';
const MAX_SYNOPSIS_LINES = 2;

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
  opts: {
    readonly scrollerX: number;
    readonly hoverY: number;
    readonly height: number;
    readonly totalRounds?: number | undefined;
    readonly isCurrent?: boolean | undefined;
    readonly now?: number | undefined;
    readonly windowColor?: string | undefined;
  },
): ScrollerOverlay | undefined {
  const {scrollerX, hoverY, height, totalRounds, isCurrent = false, now = Date.now()} = opts;
  if (height < 4 || scrollerX < 20) return undefined;
  const maxCardWidth = Math.min(48, scrollerX - 2);
  if (maxCardWidth < 18) return undefined;
  const innerWidth = maxCardWidth - 4; // `│ ` + inner + ` │`

  // Title: `Round X / N` (with `· Current` when active viewport round), degrading gracefully on narrow cards.
  const baseTitle = totalRounds && totalRounds > 0
    ? `Round ${round.index + 1} / ${totalRounds}`
    : `Round ${round.index + 1}`;
  const currentSuffix = ' · Current';
  const maxTitleSpace = Math.max(4, maxCardWidth - 5); // `╭─ ` + title + ` ╮`
  let showCurrent = isCurrent;
  if (showCurrent && stringWidth(baseTitle + currentSuffix) > maxTitleSpace) {
    showCurrent = false;
  }
  const displayBaseTitle = clipEllipsis(baseTitle, maxTitleSpace);
  const titleTagWidth = stringWidth(displayBaseTitle) + (showCurrent ? stringWidth(currentSuffix) : 0) + 2; // leading + trailing space

  // 1. User's prompt: strictly ONE line, clipped with an ellipsis.
  const promptLine = clipEllipsis(round.prompt || '(No prompt)', innerWidth);
  // 3. Muted footer: work time + timestamp on the left, subtle `Click to jump` on the right when room allows.
  const metaText = roundMetaLine(round, now);
  const hintWidth = stringWidth(PREVIEW_CLICK_HINT);
  const hasFooter = Boolean(metaText) || innerWidth >= hintWidth;
  const desiredFooterWidth = metaText
    ? stringWidth(metaText) + 2 + hintWidth
    : hintWidth;
  // 2. Concise reflowed synopsis (when present): CJK-aware, up to 2 lines, separated from prompt by a 1-line breathing gap.
  const fixedRows = 3 + (hasFooter ? 1 : 0); // top border + prompt + optional footer + bottom border
  const remainingRows = Math.max(0, height - fixedRows);
  const useBreathingGap = remainingRows >= 2;
  const maxSynopsisBudget = remainingRows >= 2
    ? Math.min(MAX_SYNOPSIS_LINES, remainingRows - 1)
    : Math.min(MAX_SYNOPSIS_LINES, remainingRows);
  const synopsisLines = round.synopsis?.trim() && maxSynopsisBudget > 0
    ? reflowSynopsis(round.synopsis, innerWidth, maxSynopsisBudget)
    : [];

  // Size card tightly to its content (minimum 22 cols, capped at `maxCardWidth`).
  const widest = Math.max(
    titleTagWidth + 1,
    stringWidth(promptLine),
    ...synopsisLines.map(line => stringWidth(line)),
    metaText ? stringWidth(metaText) : 0,
    desiredFooterWidth <= innerWidth ? desiredFooterWidth : 0,
  );
  const cardWidth = Math.min(maxCardWidth, Math.max(22, widest + 4));
  const contentWidth = cardWidth - 4;
  // Re-reflow synopsis at final `contentWidth` if tighter than `innerWidth` so lines fill cleanly without extra raggedness.
  const fittedSynopsis = synopsisLines.length > 0 && contentWidth < innerWidth
    ? reflowSynopsis(round.synopsis!, contentWidth, maxSynopsisBudget)
    : synopsisLines;

  const showBreathingGap = fittedSynopsis.length > 0 && useBreathingGap;
  const totalLines = fixedRows + (showBreathingGap ? 1 : 0) + fittedSynopsis.length;
  if (totalLines > height) return undefined;

  const x = Math.max(2, scrollerX - cardWidth);
  const y = Math.max(0, Math.min(height - totalLines, hoverY - Math.floor(totalLines / 2)));
  const anchorRow = clampInt(hoverY - y, 0, totalLines - 1);

  // Airy card style: carry the page/timeline background (`canvasBg()`), never `palette.surface`,
  // while still writing explicit spaces across the whole card rectangle so timeline text underneath never shows through.
  const bg = canvasBg();
  const bgOpt = bg ? {bg} : {};
  const borderColor = palette.borderMuted;
  const titleColor = accentFor(opts.windowColor);
  const synopsisColor = mixHex(palette.fg, palette.muted, 0.3);
  const hintColor = palette.borderMuted;

  const padRow = (segs: readonly SideSegment[], rowIdx: number): SideSegment[] => {
    const used = segs.reduce((sum, s) => sum + stringWidth(s.text), 0);
    const pad = Math.max(0, contentWidth - used);
    const rightBorder = rowIdx === anchorRow ? ' ├' : ' │';
    return [
      {text: '│ ', color: borderColor, ...bgOpt},
      ...segs.map(s => ({...bgOpt, ...s})),
      ...(pad > 0 ? [{text: ' '.repeat(pad), ...bgOpt}] : []),
      {text: rightBorder, color: borderColor, ...bgOpt},
    ];
  };

  const titleDashes = Math.max(0, cardWidth - 3 - titleTagWidth);
  const topRight = anchorRow === 0 ? '┬' : '╮';
  const topRow: SideSegment[] = [
    {text: '╭─', color: borderColor, ...bgOpt},
    {text: ` ${displayBaseTitle}`, color: titleColor, ...bgOpt, bold: true},
    ...(showCurrent ? [
      {text: ' · ', color: palette.muted, ...bgOpt},
      {text: 'Current', color: titleColor, ...bgOpt},
    ] : []),
    {text: ' ', color: titleColor, ...bgOpt},
    {text: '─'.repeat(titleDashes) + topRight, color: borderColor, ...bgOpt},
  ];

  const lines: SideSegment[][] = [topRow];
  lines.push(padRow([{text: clipEllipsis(promptLine, contentWidth), color: palette.fg, bold: true}], lines.length));

  if (showBreathingGap) {
    lines.push(padRow([], lines.length));
  }
  for (const sl of fittedSynopsis) {
    lines.push(padRow([{text: clipEllipsis(sl, contentWidth), color: synopsisColor}], lines.length));
  }

  if (hasFooter) {
    const footerSegs: SideSegment[] = [];
    if (metaText && stringWidth(metaText) + 2 + hintWidth <= contentWidth) {
      const gap = contentWidth - stringWidth(metaText) - hintWidth;
      footerSegs.push(
        {text: metaText, color: palette.muted},
        {text: ' '.repeat(gap)},
        {text: PREVIEW_CLICK_HINT, color: hintColor},
      );
    } else if (metaText) {
      footerSegs.push({text: clipEllipsis(metaText, contentWidth), color: palette.muted});
    } else if (hintWidth <= contentWidth) {
      const gap = contentWidth - hintWidth;
      if (gap > 0) footerSegs.push({text: ' '.repeat(gap)});
      footerSegs.push({text: PREVIEW_CLICK_HINT, color: hintColor});
    }
    lines.push(padRow(footerSegs, lines.length));
  }

  const bottomRight = anchorRow === lines.length ? '┴' : '╯';
  lines.push([{text: '╰' + '─'.repeat(Math.max(0, cardWidth - 2)) + bottomRight, color: borderColor, ...bgOpt}]);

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
  const current = currentRoundIndex(index, start, viewportHeight);
  const overlay = buildPreviewCard(hit.round, {
    scrollerX,
    hoverY,
    height,
    totalRounds: index.rounds.length,
    isCurrent: hit.round.index === current,
    now,
    windowColor: opts.windowColor,
  });
  return overlay ? {round: hit.round, overlay} : undefined;
}
