import {isThemeColorKey, palette} from '../appearance/theme.js';
import type {Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {meterBarSegments, type MeterBarInput} from './meter-bar.js';
import type {PaneTier} from './split-pane.js';

export interface KpiItem {
  label: string;
  value: string;
  color?: string;
  bold?: boolean;
  meter?: Omit<MeterBarInput, 'label' | 'labelWidth' | 'value'>;
  /** Only interactive items need an ID. */
  id?: string;
}
type Segment = {text: string; color: string; bold?: boolean};

/** Row-major. Each column has its own colon position. Hits use local, half-open cell coordinates. */
export function planKpiGrid(items: readonly KpiItem[], width: number, tier: PaneTier) {
  const rows: Segment[][] = [], hits: {id: string; region: Region}[] = [];
  if (tier === 'floor' || width <= 0) return {rows, hits};
  const gap = 4, columns = tier === 'split' && width >= gap + 8 ? 2 : 1;
  const span = Math.floor((width - gap * (columns - 1)) / columns);
  // Prefer a complete short value to a long label. Leave at least half the span for the label when both are long.
  const reserve = [1, 1];
  items.forEach(({value}, i) => {
    const col = i % columns;
    reserve[col] = Math.max(reserve[col]!, Math.min(displayWidth(value), Math.floor(span / 2)));
  });
  const labels = items.map((item, i) => clipEllipsis(item.label.replace(/:$/, ''), span - reserve[i % columns]! - 2));
  const widths = [0, 0];
  labels.forEach((label, i) => {widths[i % columns] = Math.max(widths[i % columns]!, displayWidth(label));});
  items.forEach((item, i) => {
    const col = i % columns, x0 = col * (span + gap), y = Math.floor(i / columns);
    const row = rows[y] ??= [], label = labels[i]!, labelWidth = widths[col]!;
    if (col) {
      const used = row.reduce((n, part) => n + displayWidth(part.text), 0);
      row.push({text: ' '.repeat(x0 - used), color: palette.muted});
    }
    const prefix = labelWidth ? label + ' '.repeat(labelWidth - displayWidth(label)) + ': ' : '';
    row.push({text: prefix, color: palette.muted});
    const room = span - displayWidth(prefix), value = clipEllipsis(item.value, room);
    const meter = item.meter, available = room - displayWidth(value) - 1;
    let end = x0 + displayWidth(prefix) + displayWidth(value);
    if (meter && tier !== 'compact' && available >= 4 && meter.cells >= 4) {
      const cells = Math.min(meter.cells, available);
      for (const {text, tone} of meterBarSegments({...meter, cells})) {
        row.push({text, color: isThemeColorKey(tone) ? palette[tone as keyof typeof palette] : tone});
      }
      row.push({text: ' ', color: palette.muted});
      end += cells + 1;
    }
    row.push({text: value, color: item.color ?? palette.fg, bold: !!item.bold});
    if (item.id && end > x0) hits.push({id: item.id, region: {y, x0, x1: end}});
  });
  return {rows, hits};
}
