import {accentFor} from '../appearance/accent.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, safeText, segmenter} from '../terminal/text.js';
import {toggleColor, toggleMarker} from './toggle-marker.js';

export type OptionControl =
  | {kind: 'toggle'; checked: boolean; reorderable?: boolean}
  | {kind: 'step'; value: string}
  | {kind: 'page'; value?: string | undefined}
  | {kind: 'text'; value: string; editing: boolean};
export interface OptionRow {
  label: string; control: OptionControl; width: number;
  x?: number; y?: number; pointer?: Pointer | null; windowColor?: string | undefined;
  focused?: boolean; hovered?: boolean; disabled?: boolean; customized?: boolean;
  /** Settings align values to a shared tab stop. Other lists stay right aligned. */
  controlColumn?: number; dirty?: boolean;
}
export interface OptionSegment {text: string; color: string; bold?: boolean}
export interface OptionHits {row: Region; left?: Region; right?: Region; toggle?: Region; edit?: Region}

/** Keep the end of the line and the insertion point visible while typing. */
export function editTail(value: string, width: number): string {
  const clean = safeText(value).replace(/[\n\t]/g, ' ');
  if (displayWidth(clean) <= width) return clean;
  let tail = '', room = width - 1;
  for (const {segment} of Array.from(segmenter.segment(clean)).reverse()) {
    room -= displayWidth(segment);
    if (room < 0) break;
    tail = segment + tail;
  }
  return width > 0 ? '…' + tail : '';
}

/** The cursor, label, gap, custom mark and right-aligned control share a single cell budget.
 * Hidden arrows retain their cells. Only visible controls have individual hit targets. */
export function planOptionRow(input: OptionRow) {
  const {control, x = 0, y = 0, disabled, customized} = input;
  const aligned = input.controlColumn !== undefined;
  const width = Math.max(0, aligned ? input.width : Math.min(72, input.width)), end = x + width;
  const hits: OptionHits = {row: {x0: x, x1: end, y}};
  const segments: OptionSegment[] = [];
  let column = x;
  const append = (text: string, color = palette.fg, bold = false): Region => {
    const x0 = column;
    column += displayWidth(text);
    segments.push({text, color, bold});
    return {x0, x1: column, y};
  };
  // Very small embedded lists omit the control as a unit.
  const stop = input.controlColumn ?? 0;
  const room = aligned ? width - stop - (input.dirty || customized ? 2 : 0) : Math.min(Math.floor(width / 2), width - 5);
  const paired = control.kind === 'step' || (control.kind === 'toggle' && !!control.reorderable && width >= 18);
  const tight = paired && aligned && room < 12;
  const arrows = paired ? (tight ? 2 : 4) : control.kind === 'page' ? 1 : 0;
  const raw = control.kind === 'toggle' ? toggleMarker(control.checked, '✓') + (aligned ? control.checked ? ' On' : ' Off' : '') : control.value ?? '';
  let value = clipEllipsis(raw, room - arrows);
  if (control.kind === 'text') {
    value = control.editing ? editTail(raw, room - 1) + '▌' : value || clipEllipsis('(none)', room);
  } else if (control.kind === 'page' && value) {
    value = clipEllipsis(raw, room - 2) + ' ';
  }
  const fits = room >= arrows + (control.kind === 'toggle' ? 3 : 1);
  if (aligned) hits.row = {...hits.row, x1: x + stop + displayWidth(value) + arrows + (input.dirty || customized ? 2 : 0)};
  const hovered = !disabled && (input.hovered || inRegion(input.pointer ?? null, hits.row));
  const focused = !disabled && !!input.focused, active = focused || hovered;
  const accent = accentFor(input.windowColor);
  const idle = customized && !disabled ? palette.strong : palette.muted;
  const valueColor = active ? accent : idle;
  const look = selectionLook({selected: focused, hovered, windowColor: accent,
    rest: {color: disabled ? palette.muted : palette.fg}});
  const label = clipEllipsis(input.label, aligned ? stop - 3 : fits ? width - 4 - displayWidth(value) - arrows : width - 2);
  append(look.lead.slice(0, width), look.leadColor, focused);
  append(label, look.color, look.bold);
  if (fits) {
    if (aligned) append(' '.repeat(x + stop - column));
    else {
      append(' '.repeat(end - column - displayWidth(value) - arrows - 1));
      append(customized ? '•' : ' ', disabled ? palette.muted : accent);
    }
    if (paired) {
      const left = append(aligned || focused ? '‹' : ' ', valueColor, focused);
      if (aligned || focused) hits.left = left;
      if (!tight) append(' ');
    }
    switch (control.kind) {
      case 'toggle':
        hits.toggle = append(value, toggleColor(control.checked, active, disabled, accent), active);
        break;
      case 'step':
        append(value, valueColor, active);
        break;
      case 'page':
        if (value) append(value, valueColor, active);
        hits.right = append('›', active ? accent : palette.muted, active);
        break;
      case 'text':
        hits.edit = append(value, valueColor, active);
        break;
    }
    if (paired) {
      if (!tight) append(' ');
      const right = append(aligned || focused ? '›' : ' ', valueColor, focused);
      if (aligned || focused) hits.right = right;
    }
    if (aligned) {
      if (input.dirty) append(' *', palette.warning, true);
      else if (customized) append(' •', accent);
    }
  }
  return {segments, hits, hovered};
}
