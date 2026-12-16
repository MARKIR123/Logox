// Active tabs use bold window colour. Reserve the cursor for the focused list row.
import {accentFor} from '../appearance/accent.js';
import {hoverStyle} from '../appearance/hover.js';
import {palette} from '../appearance/theme.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';

export interface TabRowItem {readonly id: string; readonly label: string}
export interface TabRowSegment {text: string; color: string; bold?: boolean}
export interface TabRowRegion {readonly id: string; readonly region: Region; readonly previousX?: number}

/** The whole compact label advances except for a visible previous arrow. */
export function compactTabStep(tab: TabRowRegion, x: number): -1 | 1 {
  return x === tab.previousX ? -1 : 1;
}
export interface TabRowInput {
  readonly tabs: readonly TabRowItem[];
  /** Id of the selected tab. */
  readonly active: string;
  /** The window colour (`useAccent()`); undefined falls back to the theme accent. */
  readonly windowColor: string | undefined;
  /** Cells available to the strip. */
  readonly width: number;
  /** Screen row and left edge of the strip, for the hit regions. */
  readonly y?: number;
  readonly x0?: number;
  readonly pointer?: Pointer | null;
  /** Extra blank cells between tabs, after each tab's own two trailing cells (default 0). */
  readonly gap?: number;
}
export interface TabRowResult {
  readonly segments: TabRowSegment[];
  /** One region per tab including its padding. In the narrow form a click on the single region with id `''` steps to the next tab. */
  readonly regions: TabRowRegion[];
  readonly narrow: boolean;
}

/** Four cells between labels. Collapse to one stepping control when the strip cannot fit. */
export function tabRow(input: TabRowInput): TabRowResult {
  const {tabs, windowColor, pointer = null} = input, width = Math.max(1, input.width), y = input.y ?? 0, x0 = input.x0 ?? 0, gap = input.gap ?? 0;
  const activeColor = accentFor(windowColor);
  const total = tabs.reduce((sum, tab) => sum + 2 + displayWidth(tab.label) + 2, 0) + gap * Math.max(0, tabs.length - 1);
  const segments: TabRowSegment[] = [], regions: TabRowRegion[] = [];
  if (total > width) {
    const at = Math.max(0, tabs.findIndex(tab => tab.id === input.active));
    const counter = ' · ' + (at + 1) + '/' + tabs.length;
    const arrows = width > counter.length + 4;
    const suffix = arrows ? counter + ' ‹ ›' : width > counter.length ? counter : '';
    const label = clipEllipsis(tabs[at]?.label ?? '', width - suffix.length);
    segments.push({text: label, color: activeColor, bold: true}, {text: suffix, color: palette.muted});
    const x1 = x0 + displayWidth(label + suffix);
    regions.push({id: '', region: {y, x0, x1}, ...(arrows ? {previousX: x1 - 3} : {})});
    return {segments, regions, narrow: true};
  }
  let x = x0;
  tabs.forEach((tab, index) => {
    const active = tab.id === input.active, cell = 2 + displayWidth(tab.label) + 2;
    const region: Region = {y, x0: x, x1: x + cell};
    const hovered = !active && inRegion(pointer, region);
    const look = active ? {color: activeColor, bold: true} : hoverStyle(hovered, windowColor, {color: palette.muted});
    segments.push({text: '  ', color: palette.muted},
      {text: tab.label, color: look.color ?? palette.muted, ...(look.bold ? {bold: true} : {})}, {text: '  ', color: palette.muted});
    regions.push({id: tab.id, region});
    x += cell;
    if (gap > 0 && index < tabs.length - 1) {segments.push({text: ' '.repeat(gap), color: palette.muted}); x += gap;}
  });
  return {segments, regions, narrow: false};
}
