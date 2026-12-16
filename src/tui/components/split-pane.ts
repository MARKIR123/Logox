import {palette} from '../appearance/theme.js';

export const paneTiers = {splitColumns: 90, singleColumns: 50, compactColumns: 38, compactRows: 14} as const;
export type PaneTier = 'split' | 'single' | 'compact' | 'floor';

export function resolvePaneTier(columns: number, rows: number): PaneTier {
  if (columns < paneTiers.compactColumns) return 'floor';
  if (columns < paneTiers.singleColumns || rows < paneTiers.compactRows) return 'compact';
  return columns < paneTiers.splitColumns ? 'single' : 'split';
}

export interface SplitPaneInput {
  columns: number;
  rows: number;
  mode: 'preview' | 'dual';
  focus: 'left' | 'right';
  leftRatio?: number;
  minLeft?: number;
  maxLeft?: number;
}

/** Half-open rectangles local to the supplied area. In one column the focused pane owns the viewport. */
export function planSplitPane({columns, rows, mode, focus, leftRatio = .37, minLeft = 32, maxLeft = 36}: SplitPaneInput) {
  const tier = resolvePaneTier(columns, rows);
  const leftDimmed = mode === 'dual' && focus !== 'left', rightDimmed = mode === 'dual' && focus !== 'right';
  const area = (x0: number, x1: number) => ({x0, x1, y0: 0, y1: rows});
  const single = tier === 'floor' ? null : area(0, columns);
  if (tier !== 'split') return {tier, leftDimmed, rightDimmed, divider: null,
    left: focus === 'left' ? single : null, right: focus === 'right' ? single : null};
  const width = Math.max(1, Math.floor(Math.min(columns - 4, maxLeft, Math.max(minLeft, columns * leftRatio))));
  return {tier, leftDimmed, rightDimmed, left: area(0, width), right: area(width + 3, columns),
    divider: {col: width + 1, text: '│', color: palette.line}};
}
