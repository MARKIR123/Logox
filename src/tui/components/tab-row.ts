import {accentFor} from '../appearance/accent.js';
import {hoverStyle} from '../appearance/hover.js';
import {TAB_HOVER_INTENSITY, type RuleLight} from '../appearance/lighting.js';
import {tabLead} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';

// Active is a value. Focus identifies the region that owns the next arrow.
interface NavigationKey {
  upArrow?: boolean; downArrow?: boolean; leftArrow?: boolean; rightArrow?: boolean; return?: boolean;
}

/** Call after text fields and modal children. A hidden strip has no focus stop. */
export function tabNavigation(key: NavigationKey, focused: boolean, atTop: boolean) {
  if (!focused) return key.upArrow && atTop ? 'tabs' : undefined;
  if (key.downArrow || key.return) return 'body';
  if (key.leftArrow) return 'prev';
  if (key.rightArrow) return 'next';
  if (key.upArrow) return 'stay';
  return undefined;
}

export interface TabRowItem {readonly id: string; readonly label: string}
export interface TabRowSegment {text: string; color: string; bold?: boolean}
export interface TabRowRegion {readonly id: string; readonly region: Region; readonly previousX?: number}
export interface TabRowSpan {
  /** Local half-open column span `[x0, x1)` relative to the strip's left edge `x0`. */
  readonly x0: number;
  readonly x1: number;
}

/** The whole compact label advances except for a visible previous arrow. */
export function compactTabStep(tab: TabRowRegion, x: number): -1 | 1 {
  return x === tab.previousX ? -1 : 1;
}
export interface TabRowInput {
  readonly tabs: readonly TabRowItem[];
  /** Id of the selected tab. */
  readonly active: string;
  /** Show the keyboard cursor without shifting the hit regions or light spans. */
  readonly focused?: boolean | undefined;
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
  /** Local column span of the active tab's label (relative to `x0`), for tactile specular divider lighting. */
  readonly activeSpan?: TabRowSpan | undefined;
  /** Local column span of a hovered inactive tab's label (relative to `x0`), if any. */
  readonly hoveredSpan?: TabRowSpan | undefined;
}

/** Converts a laid-out tab strip into specular hairline lights (active crest + gentler hovered pool). */
export function tabRowLights(strip: Pick<TabRowResult, 'activeSpan' | 'hoveredSpan'> | undefined): readonly RuleLight[] {
  if (!strip) return [];
  const lights: RuleLight[] = [];
  if (strip.activeSpan) lights.push({x0: strip.activeSpan.x0, x1: strip.activeSpan.x1, intensity: 1});
  if (strip.hoveredSpan) lights.push({x0: strip.hoveredSpan.x0, x1: strip.hoveredSpan.x1, intensity: TAB_HOVER_INTENSITY});
  return lights;
}

/** Four cells between labels. Collapse to one stepping control when the strip cannot fit. */
export function tabRow(input: TabRowInput): TabRowResult {
  const {tabs, windowColor, pointer = null} = input, width = Math.max(1, input.width), y = input.y ?? 0, x0 = input.x0 ?? 0, gap = input.gap ?? 0;
  const activeColor = accentFor(windowColor);
  const total = tabs.reduce((sum, tab) => sum + 2 + displayWidth(tab.label) + 2, 0) + gap * Math.max(0, tabs.length - 1);
  const segments: TabRowSegment[] = [], regions: TabRowRegion[] = [];
  if (total > width) {
    const at = Math.max(0, tabs.findIndex(tab => tab.id === input.active));
    const counter = (input.focused ? ' ↓ ' : ' · ') + (at + 1) + '/' + tabs.length;
    const arrows = width > counter.length + 4;
    const suffix = arrows ? counter + ' ‹ ›' : width > counter.length ? counter : '';
    const label = clipEllipsis(tabs[at]?.label ?? '', width - suffix.length);
    const labelWidth = displayWidth(label);
    segments.push({text: label, color: activeColor, bold: true}, {text: suffix, color: palette.muted});
    const x1 = x0 + displayWidth(label + suffix);
    regions.push({id: '', region: {y, x0, x1}, ...(arrows ? {previousX: x1 - 3} : {})});
    return {segments, regions, narrow: true, ...(labelWidth > 0 ? {activeSpan: {x0: 0, x1: labelWidth}} : {})};
  }
  let x = x0;
  let activeSpan: TabRowSpan | undefined;
  let hoveredSpan: TabRowSpan | undefined;
  tabs.forEach((tab, index) => {
    const labelWidth = displayWidth(tab.label);
    const active = tab.id === input.active, cell = 2 + labelWidth + 2;
    const region: Region = {y, x0: x, x1: x + cell};
    const hovered = !active && inRegion(pointer, region);
    const look = active ? {color: activeColor, bold: true} : hoverStyle(hovered, windowColor, {color: palette.muted});
    const span: TabRowSpan = {x0: x - x0 + 2, x1: x - x0 + 2 + labelWidth};
    if (active && labelWidth > 0) activeSpan = span;
    else if (hovered && labelWidth > 0) hoveredSpan = span;
    segments.push(active && input.focused ? {text: tabLead(), color: activeColor, bold: true} : {text: '  ', color: palette.muted},
      {text: tab.label, color: look.color ?? palette.muted, ...(look.bold ? {bold: true} : {})}, {text: '  ', color: palette.muted});
    regions.push({id: tab.id, region});
    x += cell;
    if (gap > 0 && index < tabs.length - 1) {segments.push({text: ' '.repeat(gap), color: palette.muted}); x += gap;}
  });
  return {segments, regions, narrow: false, ...(activeSpan ? {activeSpan} : {}), ...(hoveredSpan ? {hoveredSpan} : {})};
}
