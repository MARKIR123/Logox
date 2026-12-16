import {clipEllipsis, displayWidth} from '../terminal/text.js';

export interface MeterBarInput<T extends string = string> {
  ratio: number;
  cells: number;
  tone: T;
  emptyTone?: T;
  label?: string;
  /** Width in cells, excluding the space before the bar. */
  labelWidth?: number;
  value?: string;
}

/** Keep tones symbolic for deferred painters such as the team sidebar. */
export function meterBarSegments<const T extends string>({ratio, cells, tone, emptyTone, label, labelWidth, value}: MeterBarInput<T>) {
  const segments: {text: string; tone: T | 'line' | 'muted'}[] = [];
  if (cells >= 4) {
    if (label !== undefined || labelWidth !== undefined) {
      const width = Math.max(0, labelWidth ?? displayWidth(label ?? ''));
      const text = clipEllipsis(label ?? '', width);
      segments.push({text: text + ' '.repeat(width - displayWidth(text) + 1), tone: 'muted'});
    }
    const filled = Math.round(cells * Math.max(0, Math.min(1, ratio || 0)));
    segments.push({text: '━'.repeat(filled), tone}, {text: '─'.repeat(cells - filled), tone: emptyTone ?? 'line'});
  }
  if (value) segments.push({text: (cells >= 4 ? ' ' : '') + value, tone});
  return segments;
}
