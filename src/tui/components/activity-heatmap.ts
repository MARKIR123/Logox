import {mixHex} from '../appearance/theme.js';
import type {Region} from '../terminal/mouse.js';
import type {PaneTier} from './split-pane.js';

interface ActivityPoint {readonly day: number; readonly calls: number; readonly tokens: number; readonly sessions: number}
export interface ActivityHeatmapInput {
  daily: readonly ActivityPoint[];
  /** Available cells in this block, independent of the enclosing screen tier. */
  width: number;
  tier?: PaneTier;
  todayUtcDay: number;
  accentHex: string;
  bgHex: string;
  lineHex: string;
  mutedHex: string;
  hoveredDay?: number;
  selectedDay?: number;
}
type Segment = {text: string; color: string; bold?: boolean};
type DayHit = ActivityPoint & {row: number; col: number; region: Region};
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const weekdays = ['   ', 'Mon', '   ', 'Wed', '   ', 'Fri', '   '];
const utcDate = (day: number) => new Date(day * 86_400_000);

/** Sunday-first calendar ending this week. Future cells are blank and have no hit. */
export function planActivityHeatmap({daily, width, tier, todayUtcDay, accentHex, bgHex, lineHex, mutedHex, hoveredDay, selectedDay}: ActivityHeatmapInput) {
  const weeks = Math.min(16, Math.floor((width - 8) / 2));
  if (weeks < 8 || tier === 'compact' || tier === 'floor') return null;
  const start = todayUtcDay - utcDate(todayUtcDay).getUTCDay() - (weeks - 1) * 7;
  const points = new Map<number, ActivityPoint>();
  let peak = 1;
  for (const point of daily) {
    if (point.day < start || point.day > todayUtcDay) continue;
    points.set(point.day, point);
    peak = Math.max(peak, point.calls);
  }
  const shades = [lineHex, ...[.35, .62, .85].map(ratio => mixHex(accentHex, bgHex, ratio)), accentHex];
  const levels = [...'·░▒▓█'].map((text, i) => ({text, color: shades[i]!}));
  const muted = (text: string) => ({text, color: mutedHex});
  const indent = 5;
  let header = '', lastMonth = -1;
  for (let week = 0; week < weeks; week++) {
    const month = utcDate(Math.min(todayUtcDay, start + week * 7 + 6)).getUTCMonth();
    const col = indent + week * 2;
    if (month !== lastMonth && col > header.length) {
      header = header.padEnd(col) + months[month];
      lastMonth = month;
    }
  }
  const rows: Segment[][] = [[muted(header)]], hits: DayHit[] = [];
  weekdays.forEach((label, weekday) => {
    const row = rows.length, segments: Segment[] = [muted(label + '  ')];
    for (let week = 0; week < weeks; week++) {
      const day = start + week * 7 + weekday, col = indent + week * 2;
      if (day > todayUtcDay) break;
      const point = points.get(day) ?? {day, calls: 0, tokens: 0, sessions: 0};
      const level = Math.ceil(4 * point.calls / peak) || (point.tokens ? 1 : 0);
      const cell = levels[level]!;
      const highlighted = day === (hoveredDay ?? selectedDay);
      segments.push(highlighted ? {...cell, color: accentHex, bold: true} : cell, muted(' '));
      hits.push({...point, row, col, region: {y: row, x0: col, x1: col + 1}});
    }
    rows.push(segments);
  });
  rows.push([muted(' '.repeat(indent) + 'Less'), ...levels.flatMap(cell => [muted(' '), cell]), muted(' More')]);
  return {weeks, rows, hits};
}
