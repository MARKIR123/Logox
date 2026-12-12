// The one tab strip (docs/DESIGN-PRINCIPLES.md principle 3): the selected tab is `❯ ` plus its label in the window colour, bold, exactly like a selected list row;
// the others keep a blank two-cell slot and a muted label; hovering an unselected tab lights its label alone (`hoverStyle`). Pure: segments plus hit regions.
import stringWidth from 'string-width';
import {accentFor} from '../appearance/accent.js';
import {hoverStyle} from '../appearance/hover.js';
import {SELECT_BLANK, SELECT_LEAD} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipLine} from '../terminal/text.js';

export interface TabRowItem {readonly id: string; readonly label: string}
export interface TabRowSegment {text: string; color: string; bold?: boolean}
export interface TabRowRegion {readonly id: string; readonly region: Region}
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
  /** One region per tab (lead, label and trailing cells). In the narrow form a single region with id `''` covers the strip: a click steps to the next tab. */
  readonly regions: TabRowRegion[];
  readonly narrow: boolean;
}

/** One `❯ Label  ` slot per tab, or `❯ Tab · 2/4` in one run when the slots do not fit `width`. */
export function tabRow(input: TabRowInput): TabRowResult {
  const {tabs, windowColor, pointer = null} = input, width = Math.max(1, input.width), y = input.y ?? 0, x0 = input.x0 ?? 0, gap = input.gap ?? 0;
  const activeColor = accentFor(windowColor);
  const total = tabs.reduce((sum, tab) => sum + 2 + stringWidth(tab.label) + 2, 0) + gap * Math.max(0, tabs.length - 1);
  const segments: TabRowSegment[] = [], regions: TabRowRegion[] = [];
  if (total > width) {
    const at = Math.max(0, tabs.findIndex(tab => tab.id === input.active));
    const label = clipLine((tabs[at]?.label ?? '') + ' · ' + (at + 1) + '/' + tabs.length, Math.max(1, width - 2));
    segments.push({text: SELECT_LEAD, color: activeColor, bold: true}, {text: label, color: activeColor, bold: true});
    regions.push({id: '', region: {y, x0, x1: x0 + Math.min(width, 2 + stringWidth(label))}});
    return {segments, regions, narrow: true};
  }
  let x = x0;
  tabs.forEach((tab, index) => {
    const active = tab.id === input.active, cell = 2 + stringWidth(tab.label) + 2;
    const region: Region = {y, x0: x, x1: x + cell};
    const hovered = !active && inRegion(pointer, region);
    const look = active ? {color: activeColor, bold: true} : hoverStyle(hovered, windowColor, {color: palette.muted});
    segments.push({text: active ? SELECT_LEAD : SELECT_BLANK, color: active ? activeColor : palette.muted, ...(active ? {bold: true} : {})},
      {text: tab.label, color: look.color ?? palette.muted, ...(look.bold ? {bold: true} : {})}, {text: '  ', color: palette.muted});
    regions.push({id: tab.id, region});
    x += cell;
    if (gap > 0 && index < tabs.length - 1) {segments.push({text: ' '.repeat(gap), color: palette.muted}); x += gap;}
  });
  return {segments, regions, narrow: false};
}
