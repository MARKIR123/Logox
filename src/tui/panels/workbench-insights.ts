import type {WorkbenchActivity} from '../../commands/workbench-activity.js';
import {selectionLook, type RowPointer} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {planActivityHeatmap} from '../components/activity-heatmap.js';
import {meterBarSegments} from '../components/meter-bar.js';
import {clipEllipsis, displayWidth, safeText} from '../terminal/text.js';
import type {Seg} from './settings-layout.js';

export type InsightTarget = {key: string; label: string} & ({kind: 'day'; day: number} | {kind: 'asset'; assetId: string});
interface Input {
  activity: WorkbenchActivity;
  kind: 'skill' | 'tool';
  actorName?: string | undefined;
  width: number;
  height: number;
  windowColor?: string | undefined;
  pointer?: RowPointer | null | undefined;
  pinned?: number | undefined;
  focus?: string | undefined;
}
type Spot = {x: number; y: number; end: number; target: InsightTarget};
const cell = (text: string, color: string = palette.muted, bold = false): Seg => ({text, color, bold});
const strong = (text: string) => cell(text, palette.strong, true);
const size = (line: Seg[]) => line.reduce((n, s) => n + displayWidth(s.text), 0);
const clean = (s: string) => safeText(s).replace(/\s+/g, ' ').trim();
const date = new Intl.DateTimeFormat('en-US', {month: 'short', day: '2-digit', timeZone: 'UTC'});
const stamp = (day: number) => date.format(day * 86400000);
const title = (s: string) => clean(s.charAt(0).toUpperCase() + s.slice(1));

/** Columns share one hit map. Vertical movement stays in a column, horizontal movement picks the nearest row. */
function navigation(spots: Spot[], focus: string | undefined) {
  const targets = [...new Set(spots.map(s => s.target))];
  const hit = (x: number, y: number) => spots.find(s => y === s.y && x >= s.x && x < s.end)?.target;
  function move(dir: 'left' | 'right' | 'up' | 'down') {
    const here = spots.find(s => s.target.key === focus);
    if (!here) return targets.find(t => t.key.startsWith('rank:')) ?? targets.at(-1);
    const vertical = dir === 'up' || dir === 'down';
    const sign = dir === 'left' || dir === 'up' ? -1 : 1;
    let best: Spot | undefined, distance = Infinity;
    for (const s of spots) {
      const dx = s.x - here.x, dy = s.y - here.y;
      if (s.target === here.target) continue;
      const strip = (here.target.kind === 'day' || s.target.kind === 'day') && here.target.kind !== s.target.kind &&
        spots[0]?.x === 0 && spots[0]?.target.kind === 'day';
      if (vertical ? (dx !== 0 && !strip) || dy * sign <= 0 : dx * sign <= 0 || strip) continue;
      const score = vertical ? Math.abs(dy) + (strip && s.target.kind === 'day' ? -s.x / 16 : 0) : Math.abs(dx) + Math.abs(dy) * 2;
      if (score < distance) {best = s; distance = score;}
    }
    return best?.target;
  }
  return {targets, hit, move};
}

export function workbenchInsights(input: Input) {
  const {activity: a, width, height, pinned, pointer, focus} = input;
  const accent = input.windowColor ?? palette.accent;
  const skills = input.kind === 'skill';
  const lines: Seg[][] = [], spots: Spot[] = [];
  const result = () => ({lines, ...navigation(spots, focus)});
  if (height < 1 || width < 1) return result();
  // Paint left to right. Only the visible part of a reference is clickable, never its trailing gutter.
  function put(x: number, y: number, room: number, parts: Seg[], target?: InsightTarget) {
    if (y >= height || x >= width || room <= 0) return;
    while (lines.length <= y) lines.push([]);
    const line = lines[y]!, gap = x - size(line);
    if (gap > 0) line.push(cell(' '.repeat(gap)));
    let left = Math.min(room, width - x);
    for (const s of parts) {
      if (left <= 0) break;
      const text = displayWidth(s.text) <= left ? s.text : clipEllipsis(s.text.trimStart(), left - (s.text.startsWith(' ') ? 1 : 0));
      if (text !== s.text && s.text.startsWith(' ')) line.push(cell(' '));
      if (text) line.push({...s, text});
      if (text !== s.text) break;
      left -= displayWidth(text);
    }
    if (target) spots.push({x, y, end: size(line), target});
  }
  const period = pinned === undefined ? '7 days' : stamp(pinned);
  const loading = a.status === 'loading';
  const status = a.status === 'ready' ? [] : [cell(loading ? 'Loading…  ' : 'Partial  ', loading ? palette.muted : palette.warning)];
  const totals = [...status, strong(String(a.total)), cell(skills ? ' skills' : ' tools')];
  const usage = loading ? [] : [strong(String(a.used)), cell(` used · ${period}`)];
  const detail = skills ? [...(input.actorName ? [strong(String(a.total - a.shared)), cell(' specialized · '), strong(String(a.shared)), cell(' shared    ')] : []),
    cell(String(a.learned.length), accent, true), cell(' learned from real work')] :
    [strong(String(a.calls)), cell(a.calls === 1 ? ' call · ' : ' calls · '), cell(String(a.errors), a.errors ? palette.warning : palette.strong, true), cell(a.errors === 1 ? ' error' : ' errors')];
  const full = [...totals, cell('    '), ...detail, cell('    '), ...usage];
  put(0, 0, width, !loading && size(full) <= width ? full : [...totals, cell('  '), ...usage]);
  if (loading || height < 3 || width < 18) return result();

  const wide = width >= 98 && skills;
  const roomy = height >= 18;
  const top = roomy ? 3 : height >= 9 ? 2 : 1;
  const body = top + (roomy ? 2 : 1);
  const calendar = width >= 56 && height >= body + 9;
  const heatWidth = calendar ? Math.min(36, Math.max(24, Math.floor(width * .26))) : 0;
  const rankX = calendar ? heatWidth + 3 : 0;
  const storyX = wide ? rankX + Math.floor((width - rankX) / 2) + 2 : 0;
  const rankWidth = wide ? storyX - rankX - 4 : width - rankX;
  const unit = skills ? 'reads' : 'calls';
  function daySpot(day: number, count: number, x: number, y: number, glyph: Seg) {
    const key = `day:${day}`;
    const target: InsightTarget = {key, kind: 'day', day, label: `${stamp(day)} · ${count} ${unit}`};
    const active = key === focus || pointer?.x === x && pointer.y === y;
    put(x, y, 1, [active || pinned === day ? {...glyph, text: pinned === day ? '◆' : '●', bold: true, color: accent} : glyph], target);
    return active ? target.label : undefined;
  }
  if (calendar) {
    const map = planActivityHeatmap({width: heatWidth, todayUtcDay: a.today, accentHex: accent, bgHex: palette.cardBase,
      mutedHex: palette.muted, lineHex: palette.borderMuted, daily: a.daily.map(({day, count}) => ({day, calls: count, sessions: 0, tokens: 0}))})!;
    put(0, top, heatWidth, [strong(skills ? 'Skill use' : 'Tool use'), cell(` · ${map.weeks} weeks`)]);
    put(0, body, heatWidth, map.rows[0]!);
    let hint: string | undefined;
    for (const {day, calls, row, col} of map.hits) {
      const cells = map.rows[row]!;
      if (col === 5) put(0, body + row, heatWidth, [cells[0]!]);
      const label = daySpot(day, calls, col, body + row, cells[col - 4]!);
      if (label && (!hint || pointer?.x === col && pointer.y === body + row)) hint = label;
    }
    const legend = body + (roomy ? 9 : 8);
    if (legend + 1 < height) put(0, legend, heatWidth, map.rows.at(-1)!);
    put(0, Math.min(height - 1, legend + (roomy ? 2 : 1)), heatWidth,
      [cell(hint ?? (pinned === undefined ? 'Hover day · click to pin' : `${period} pinned · Esc clears`))]);
  }
  // Compact screens trade the full calendar for a single strip of the last seven days.
  const strip = !calendar && height >= 5 && width >= 26;
  if (strip) {
    const counts = new Map(a.daily.map(v => [v.day, v.count]));
    const peak = Math.max(1, ...Array.from({length: 7}, (_, i) => counts.get(a.today - i) ?? 0));
    let hint: string | undefined;
    for (let i = 0; i < 7; i++) {
      const day = a.today - 6 + i, count = counts.get(day) ?? 0;
      const label = daySpot(day, count, i * 2, top, cell('·░▒▓█'[Math.ceil(count * 4 / peak)]!, count ? accent : palette.borderMuted));
      if (label && (!hint || pointer?.x === i * 2 && pointer.y === top)) hint = label;
    }
    put(15, top, width - 15, [cell(hint ?? (pinned === undefined ? 'Last 7 days' : `${period} pinned`))]);
  }
  const rankTop = top + Number(strip), first = body + Number(strip);
  const history = skills && (a.learned.length || a.crossed.length);
  const split = !wide && history && height - first >= 5;
  const limit = Math.min(8, split ? Math.floor((height - first) / 2) : height - first);
  const ranks = a.ranked.slice(0, limit);
  put(rankX, rankTop, rankWidth, [strong(pinned === undefined ? 'Most used' : `On ${period}`), cell(pinned === undefined ? ' · 7 days' : ' · Esc for 7 days')]);
  if (!ranks.length) put(rankX, first, rankWidth, [cell(`No ${unit} recorded in this library`)]);
  function link(x: number, y: number, room: number, key: string, item: {assetId: string; name: string},
    parts: (name: Seg) => Seg[], second?: Seg[]) {
    const target: InsightTarget = {kind: 'asset', key, label: clean(item.name), assetId: item.assetId};
    const body = parts(strong(target.label));
    const hovered = pointer && pointer.x >= x && pointer.x < x + room &&
      (pointer.y === y && pointer.x < x + 2 + size(body) || second && pointer.y === y + 1 && pointer.x < x + 2 + size(second));
    const look = selectionLook({selected: focus === key, hovered: !!hovered, windowColor: accent, rest: {color: palette.strong, bold: true}});
    put(x, y, room, [cell(look.lead, look.leadColor), ...body.map(s => s.bold ? {...s, color: look.color} : s)], target);
    if (second) put(x, y + 1, room, [cell('  '), ...second], target);
  }
  ranks.forEach((item, i) => {
    const count = String(item.count).padStart(String(ranks[0]!.count).length);
    const errors = !skills && rankWidth >= 40 ? item.errors ? `  ${item.errors} ${item.errors === 1 ? 'error ' : 'errors'}` : '          ' : '';
    const index = rankWidth >= 26 ? String(i + 1).padStart(2, '0') + '  ' : '';
    const bar = rankWidth >= 34 ? Math.min(18, Math.floor(rankWidth / 4)) : 0;
    const room = Math.max(1, rankWidth - 3 - index.length - count.length - errors.length - (bar ? bar + 2 : 0));
    link(rankX, first + i, rankWidth, `rank:${item.assetId}`, item, name => {
      const text = clipEllipsis(name.text, room);
      const meter = meterBarSegments({cells: bar, ratio: item.count / ranks[0]!.count, tone: i < 3 ? accent : palette.muted});
      return [cell(index), {...name, text}, cell(' '.repeat(room - displayWidth(text) + (bar ? 2 : 0))),
        ...meter.map(m => cell(m.text, m.tone === 'line' ? palette.line : m.tone)), cell(' ' + count, i < 3 ? palette.strong : palette.muted),
        cell(errors, item.errors ? palette.warning : palette.muted)];
    });
  });
  if (skills && (wide || split)) {
    const x = wide ? storyX : rankX, w = width - x;
    let y = wide ? top : first + Math.max(1, ranks.length) + 1;
    const spacious = wide && roomy;
    const reserve = a.crossed.length ? (spacious ? 6 : 2) : 0;
    if (a.learned.length && y + 1 < height - reserve || wide && !history) {
      put(x, y++, w, [strong(input.actorName ? `Learned by ${clean(input.actorName)}` : 'Learned'), cell(' · from real work')]);
      if (spacious) y++;
      if (!a.learned.length) put(x, y++, w, [cell('No learning records')]);
      for (const [i, item] of a.learned.slice(0, 4).entries()) {
        if (y >= height - reserve) break;
        const fresh = item.day <= a.today && item.day >= a.today - 2;
        const category = '  ' + title(item.category);
        link(x, y++, w, `learn:${item.assetId}`, item, name => [cell(stamp(item.day)), cell(i ? '  ○  ' : '  ●  ', accent), name,
          ...(13 + displayWidth(name.text + category) + (fresh ? 5 : 0) <= w ? [cell(category)] : []), ...(fresh && 18 + displayWidth(name.text) <= w ? [strong('  NEW')] : [])]);
        if (spacious && y < height - reserve) {
          if (i + 1 < Math.min(a.learned.length, 4) && y + 1 < height - reserve) put(x, y, w, [cell('          │', palette.borderMuted)]);
          y++;
        }
      }
    }
    if (a.crossed.length && y + 1 < height) {
      put(x, y++, w, [strong('Crossed paths'), ...(w >= 45 ? [cell(' · one learned, another read')] : [])]);
      if (spacious && height - y >= 5) y++;
      for (const item of a.crossed.slice(0, 2)) {
        if (y >= height) break;
        const actors = `${title(item.from)} → ${title(item.to)}`;
        const context = [cell(actors, accent, true), cell(`   learned ${stamp(item.learnedDay)} · read ${stamp(item.readDay)}${item.count > 1 ? ` ×${item.count}` : ''}`)];
        const two = y + 1 < height;
        link(x, y, w, `cross:${item.assetId}:${item.from}:${item.to}`, item, name => two ? [name] : [cell(actors + '  ', accent), name], two ? context : undefined);
        y += two ? spacious ? 3 : 2 : 1;
      }
    }
  }
  return result();
}
