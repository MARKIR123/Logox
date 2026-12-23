import {useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Box, Text, useInput} from 'ink';
import {actorBlocks, assetGroups, cost, coverage, evalControls, evalEvidence, executionDetails, hit, latency, taskTitles,
  usageBlocks, workbenchBlocks, type WorkbenchAsset, type WorkbenchBlock, type WorkbenchTarget} from '../../commands/workbench.js';
import {workbenchActivity} from '../../commands/workbench-activity.js';
import {actorCount, comparison, errorStrip, growthCard, toolRows, traces} from '../../commands/workbench-growth.js';
import {amount, rate, tokens} from '../../commands/workbench-format.js';
import {row, rowText} from '../../commands/tab-rows.js';
import type {ActorWorkbenchSnapshot, TeamWorkbenchSnapshot, WorkbenchProviders, WorkbenchView} from '../../commands/workbench-model.js';
import type {EvalConfirmation, EvalProgress, WorkbenchEvalActions} from '../../commands/workbench-evals.js';
import type {ActorTelemetryV1, EvalReportSummaryV1, TelemetrySummaryV1} from '../../runtime/workbench-contracts.js';
import {summarizeDailyActivity, telemetryRange} from '../../runtime/telemetry.js';
import {ownerColor, ownerStyle} from '../appearance/actor-style.js';
import {expandedTint} from '../appearance/colors.js';
import {selectionLook, tabLead} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {planActivityHeatmap} from '../components/activity-heatmap.js';
import {planGroupHeader} from '../components/group-header.js';
import {planKpiGrid, type KpiItem} from '../components/kpi-grid.js';
import {meterBarSegments} from '../components/meter-bar.js';
import {PanelFrame, footerParts, hitFooter, planPanelFrame, type FooterAction} from '../components/panel-frame.js';
import {SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {planSplitPane, resolvePaneTier, type PaneTier} from '../components/split-pane.js';
import {compactTabStep, tabNavigation, tabRow, tabRowLights, type TabRowSegment} from '../components/tab-row.js';
import {inRegion, useAccent, useMouse, usePointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, wrapCells} from '../terminal/text.js';
import {FOLD_MARK_COLS, foldMarkText} from '../timeline/fold-mark.js';
import {tabDisplay} from './tabbed-page.js';
import {encodeSegs} from './settings-layout.js';
import {WorkbenchHistory, type VersionSource} from './workbench-history.js';
import type {GridDirection} from './workbench-grid.js';
import type {InsightTarget} from './workbench-insights.js';
import {libraryScope, planLibrary, wholeCabinet, type Bookmark, type LibraryPosition} from './workbench-library.js';

const actorTabs = ['Overview', 'Skills', 'Tools', 'Programs', 'Knowledge', 'Growth'];
const teamTabs = ['Overview', 'Skills', 'Tools', 'Assets', 'Telemetry', 'Evals'];

const windows = ['7d', '30d', 'all', 'session'] as const;
type WindowLabel = typeof windows[number];
interface Position extends LibraryPosition {
  actorId: string | null; tab: string; assetId?: string; detail?: boolean; previewOffset?: number;
}
type Target = WorkbenchTarget | {kind: 'dossier'; id: string; asset: WorkbenchAsset}
  | {kind: 'reference'; id: string; assetId: string}
  | {kind: 'history'; id: string; run: EvalReportSummaryV1};
type Cell = TabRowSegment & {fixed?: boolean};
type Hit = {region: Region; day: number; description: string} | {region: Region; window: WindowLabel};
interface Line {
  cells: readonly Cell[];
  target?: Target;
  continuation?: boolean;
  description?: string;
  fold?: boolean;
  expanded?: boolean;
  hits?: Hit[];
  replay?: string;
}
interface Layout {width: number; tier: PaneTier; accent: string; expanded: ReadonlySet<string>}
const cell = (text: string, color: string = palette.fg, bold = false): Cell => ({text, color, bold});
const muted = (text: string) => cell(text, palette.muted);
const line = (text = '', color?: string, bold = false): Line => ({cells: [cell(text, color, bold)]});
const wrapped = (text: string, width: number, color?: string) => wrapCells(text, width).map(part => line(part, color));
const group = ({width, accent}: Layout, label: string, active = false, count?: number): Line =>
  ({cells: planGroupHeader({label, active, width, windowColor: accent, ...(count === undefined ? {} : {count})}).segments});
const pad = (text: string, width: number) => {
  const clipped = clipEllipsis(text, width);
  return clipped + ' '.repeat(Math.max(0, width - displayWidth(clipped)));
};
function meter({width, accent}: Layout, label: string, ratio: number | undefined, value: string,
  labelWidth = 12, color = accent, cells = 14): Line {
  const size = Math.min(cells, width - labelWidth - 2 - displayWidth(value));
  if (ratio === undefined || size < 4) return {cells: [muted(pad(label, labelWidth) + ' '), cell(value)]};
  return {cells: meterBarSegments({ratio, cells: size, tone: color, label, labelWidth, value}).map(({text, tone}) =>
    cell(text, tone === 'line' ? palette.line : tone === 'muted' ? palette.muted : tone))};
}
function ranked(ctx: Layout, items: {name: string; count: number}[], limit = items.length) {
  const sorted = items.sort((a, b) => b.count - a.count).slice(0, limit);
  const max = sorted[0]?.count ?? 0, digits = String(max).length;
  const labelWidth = Math.min(ctx.width - 14 - digits, 26, Math.max(10, ...sorted.map(i => displayWidth(i.name))));
  return sorted.map(item => meter(ctx, item.name, max ? item.count / max : 0, String(item.count).padStart(digits), labelWidth));
}

function blockLines(blocks: readonly WorkbenchBlock[], ctx: Layout, stats?: ActorTelemetryV1): Line[] {
  const {width, accent, expanded} = ctx;
  const lines: Line[] = [];
  for (const {rows, narrow, details, target, warning} of blocks) {
    const open = !!(target && details && expanded.has(target.id));
    const cols = Math.max(1, width - (target ? 2 : 0) - (details ? FOLD_MARK_COLS : 0));
    const primary = width < 48 ? narrow ?? rows : rows;
    const start = lines.length;
    for (const item of primary) {
      if (item.kind === 'rule' && item.title) {
        if (lines.length && ctx.tier !== 'compact') lines.push(line());
        lines.push(group(ctx, item.title, true));
        continue;
      }
      const ratio = target?.id === 'cache' ? hit(stats?.usage) : target?.id === 'script' ? stats?.scriptCoverageRate : undefined;
      const short = item.kind === 'field' && displayWidth(item.label) + 2 > Math.floor(cols / 2) && displayWidth(rowText(item)) <= cols;
      const body = ratio !== undefined && item.kind === 'field' && cols >= 42
        ? [meter({...ctx, width: cols}, item.label, ratio, item.value, 16, target?.id === 'cache' ? palette.success : accent, 10).cells]
        : tabDisplay({id: '', title: '', lines: [], rows: [short ? row.text(rowText(item)) : item]}, cols, accent);
      for (const cells of body) lines.push({cells: warning ? cells.map(c => ({...c, color: palette.warning})) : cells,
        ...(target && {target, continuation: lines.length > start, description: rowText(item), expanded: open})});
    }
    if (details && lines.length > start) lines.at(-1)!.fold = true;
    if (open) for (const cells of tabDisplay({id: '', title: '', lines: [], rows: details}, width - 2, accent)) {
      lines.push({cells: [muted('  '), ...cells], expanded: true});
    }
  }
  return lines;
}

const calls = (t: ActorTelemetryV1) => t.topLevelNonScriptCalls + t.scriptSubCalls;
const percent = (ratio?: number) => ratio === undefined ? '—' : rate(ratio);
const identity = (a: ActorWorkbenchSnapshot) => [ownerStyle(a.actorId)?.symbol, a.name].filter(Boolean).join(' ');
function roster(s: TeamWorkbenchSnapshot, ctx: Layout): Line[] {
  const compact = ctx.tier !== 'split', lines = [group(ctx, 'ROSTER · 7D', true)];
  for (const a of s.actors) {
    const t = a.telemetry, error = a.state === 'Failed', busy = a.state === 'Running';
    const target = {kind: 'actor', id: a.actorId} as const;
    const description = a.name + ' · ' + a.role + ' · ' + a.state + ' · ' + a.model;
    if (!compact && lines.length > 1) lines.push(line());
    lines.push({target, description, cells: [
      {...cell(error || busy ? '● ' : '  ', error ? palette.error : ctx.accent), fixed: true},
      cell(clipEllipsis(identity(a) + ' · ' + a.role, ctx.width - 4), ownerColor(a.actorId), true),
    ]});
    if (!compact) {
      lines.push({target, description, continuation: true, cells: [muted('  ' + clipEllipsis(a.model, ctx.width - 4))]});
      if (ctx.width >= 30) lines.push({target, description, continuation: true, cells: [muted('  ' + a.skills.length + ' skills  ·  '),
        cell(t ? calls(t) + ' calls' : 'No activity', t ? ownerColor(a.actorId) : palette.muted)]});
    }
  }
  if (!compact && s.telemetry && (s.telemetry.coverage.sessionsStaleOrPending || s.telemetry.coverage.missingFields.length)) {
    lines.push(line(), ...blockLines([coverage(s.telemetry)], ctx));
  }
  return lines;
}
function actorPreview(a: ActorWorkbenchSnapshot, s: TeamWorkbenchSnapshot, ctx: Layout, interactive = false): Line[] {
  const {width} = ctx;
  const {now, before, strip, picks, label} = growthCard(a, s.telemetry);
  const partial = s.telemetry?.coverage.sessionsStaleOrPending || s.telemetry?.coverage.missingFields.some(f => f === 'journal' || f === 'session');
  const lead = identity(a) + (interactive ? ' · ' + a.role : '') + (partial ? ' · partial' : '');
  const wide = !interactive && width >= 112;
  const lines = [line(clipEllipsis(lead + (wide ? ' · ' + a.role : ''), width), ownerColor(a.actorId), true)];
  const changes = a.changes ?? [];
  const tone = ownerColor(a.actorId);
  const space = width >= 54;
  if (space) {
    lines.push({cells: [cell(String(a.skills.length), tone, true), muted(' skills     '),
      cell(String(s.tools.filter(tool => tool.current && tool.visibleActors?.includes(a.actorId)).length), tone, true), muted(' tools     '),
      cell(String(a.programs.length), tone, true), muted(' programs')]}, line());
  }
  const headerRows = lines.length;
  if (interactive || wide) lines.push(group(ctx, 'LAST 7 DAYS', true));
  if (changes.length) lines.push(...wrapped(changes[0]!, width, palette.fg));
  if (now.n) {
    if (ctx.tier === 'split') lines.push(line());
    const diff = now.errors * before.n - before.errors * now.n;
    const direction = diff < 0 ? '↓' : diff > 0 ? '↑' : '=';
    const prior = before.n ? rate(before.errors / before.n) + ' ' + direction + ' ' : '';
    lines.push(...wrapped('Error rate ' + prior + rate(now.errors / now.n), width, before.n && diff < 0 ? palette.success : palette.strong));
    lines.push(...wrapped('Errors ' + label, width, palette.muted));
    if (strip) lines.push({cells: [cell(strip, ctx.accent), muted('  daily rate · 7d UTC')]});
    const shown = picks.slice(0, interactive || wide ? 4 : 2);
    const small = (n: number) => n > 0 && n < 10;
    if (small(now.n) || small(before.n)) lines.push(line('Small sample: <10 runs', palette.muted));
    for (const {tool, improved, label, current, past} of shown) {
      const thin = small(current.n) || small(past.n);
      const description = tool.name + ' · ' + tool.assetId + ' · errors ' + label + (thin ? ' · small sample' : '');
      const tag = improved ? 'Lower ' : 'Check ';
      const room = width - displayWidth(tag + label) - (interactive ? 3 : 1);
      const note = thin && room >= 16 ? ' · small' : '';
      const cells = [cell(tag, improved ? palette.success : palette.warning),
        cell(clipEllipsis(tool.name, Math.max(2, room - displayWidth(note)))), muted(' ' + label + note)];
      const target = {kind: 'asset', id: tool.assetId} as const;
      lines.push({description, cells, ...(interactive && {target})});
    }
    lines.push(...wrapped(before.n ? 'Prior 7d → last 7d · errors/runs' : 'Last 7d · no prior sample', width, palette.muted));
    if (interactive) lines.push(...wrapped('Errors include timeouts. Denials and skips excluded.' + (strip ? ' · no sample, ─ zero.' : ''), width, palette.muted));
  } else lines.push(line('No measured runs · 7d', palette.muted));
  if (changes.length > 1) {
    const tail = changes.slice(1, interactive ? 5 : 3);
    lines.push(line(), group(ctx, 'MORE CHANGES'), ...tail.flatMap(text => wrapped(text, width)));
    if (interactive && changes.length > 5) lines.push(...blockLines([{target: {kind: 'fold', id: 'changes:' + a.actorId},
      rows: [row.text('Show ' + (changes.length - 5) + ' more')], details: changes.slice(5).map(row.text)}], ctx));
  }
  const activity = workbenchActivity(s, a.actorId, 'skill');
  const stories = [
    ...activity.crossed.slice(0, 2).map(r => ({...r, day: r.readDay, note: r.from + ' → ' + r.to})),
    ...activity.learned.slice(0, 4).map(r => ({...r, note: 'Learned'})),
  ].sort((a, b) => b.day - a.day);
  const beside = wide && stories.length > 0;
  const gutter = 5;
  const historyX = Math.floor(width * .48) + gutter;
  const historyWidth = beside ? width - historyX : width;
  const history: Line[] = beside ? [] : lines;
  if (stories.length) {
    if (!beside) history.push(line());
    history.push(group(ctx, 'SKILL HISTORY', true));
    if (space) history.push(line());
    for (const [i, story] of stories.entries()) {
      const description = dateFormat.format(story.day * dayMs) + ' · ' + story.note + ' · ' + story.name;
      const target = {kind: 'reference', id: 'story:' + i + ':' + story.assetId, assetId: story.assetId} as const;
      const cells = space ? [muted(pad(dateFormat.format(story.day * dayMs), 7)), cell('  ◇  ', tone),
        cell(clipEllipsis(story.name, historyWidth - 14 - displayWidth(story.note) - 3), palette.strong, true), muted('   ' + story.note)] :
        [cell(clipEllipsis(description, width - 2))];
      history.push({cells, description, ...(interactive && {target})});
    }
  }
  // Only read-only previews share a row. Never truncate a long change or drop a hit target to make it fit.
  if (beside) {
    const section = lines.slice(headerRows);
    const widths = section.map(l => l.cells.reduce((n, c) => n + displayWidth(c.text), 0));
    if (widths.some(n => n > historyX - gutter)) lines.push(line(), ...history);
    else history.forEach((story, i) => {
      const left = section[i]?.cells ?? [];
      lines[headerRows + i] = {cells: [...left, muted(' '.repeat(historyX - (widths[i] ?? 0))), ...story.cells]};
    });
  }
  const t = a.telemetry;
  const refs = t ? [...t.topSkills, ...t.topPrograms, ...t.topTools].filter(r => !picks.some(i => i.tool.assetId === r.assetId)) : [];
  if (refs.length) {
    lines.push(line(), group(ctx, 'USED · 7D'));
    const visible = refs.slice(0, wide ? 12 : interactive || space ? 6 : 4);
    const longest = Math.max(...visible.map(r => displayWidth(r.name)));
    if (space) lines.push(line());
    for (const r of visible) {
      const kind = r.assetId.split(':')[0];
      const past = (kind === 'skill' ? s.skills : kind === 'tool' ? s.tools : []).find(item => item.assetId === r.assetId)?.current === false;
      const label = r.name + ' ×' + r.count + ' · ' + kind + (kind === 'skill' ? ' · ' + r.assetId.split(':')[1] : '') + (past ? ' · history' : '');
      const target = {kind: 'asset', id: r.assetId} as const;
      const cells = [cell(clipEllipsis(label, width - (interactive ? 2 : 0)))];
      const start = Math.min(width - 14, Math.max(wide ? Math.floor(width * .48) + gutter : 40, longest + 26));
      if (space && displayWidth(label) < start - 1) {
        const peak = Math.max(1, ...visible.filter(v => v.assetId.split(':')[0] === kind).map(v => v.count));
        cells.push(muted(' '.repeat(start - displayWidth(label))), ...meterBarSegments({cells: Math.min(wide ? 44 : 24, width - start - 2),
          ratio: r.count / peak, tone}).map(m => cell(m.text, m.tone === 'line' ? palette.line : m.tone)));
      }
      lines.push({cells, description: label, ...(interactive && {target})});
    }
  }
  return lines;
}

function badge(status: string, short = false): Cell {
  const mark = status[0], color = mark === '✓' ? palette.success : mark === '!' ? palette.warning : mark === '✗' ? palette.error : palette.muted;
  return {...cell(short ? (mark && '✓!✗'.includes(mark) ? mark : ' ') : status, color), fixed: true};
}
function assetList(groups: ReturnType<typeof assetGroups>, partial: boolean, ctx: Layout) {
  const lines: Line[] = [];
  function entry(asset: WorkbenchAsset) {
    const metric = asset.count === undefined ? '—' : '×' + asset.count;
    lines.push({target: {kind: 'dossier', id: asset.id, asset}, description: [asset.name, asset.kind, asset.scope, asset.status].filter(Boolean).join(' · '),
      cells: [badge(asset.status, true), cell(' ' + pad(asset.name, ctx.width - 5 - displayWidth(metric))), muted(' ' + metric)]});
  }
  for (const {label, items} of groups) {
    const history = label === 'Skills' || label === 'Tools';
    const shown = history ? items.filter(item => item.historical) : items;
    if (!shown.length) continue;
    if (lines.length && ctx.tier !== 'compact') lines.push(line());
    lines.push(group(ctx, (history ? 'HISTORY · ' : '') + label.toUpperCase(), true, shown.length));
    if (partial && label === 'Programs') lines.push(line('Partial project listing.', palette.warning));
    shown.forEach(entry);
  }
  return lines;
}
function assetHead(asset: WorkbenchAsset, ctx: Layout): Line[] {
  const skill = asset.skill;
  const meta = [asset.kind, asset.scope, asset.historical && 'history only', skill?.learnedBy && 'Learned by ' + skill.learnedBy,
    skill?.learnedAt?.slice(0, 10), skill?.stale && 'stale'].filter(Boolean).join(' · ');
  const description = asset.description?.trim();
  const lines = [...wrapped(asset.name, ctx.width, palette.strong), ...wrapped(meta, ctx.width, ctx.accent)];
  if (!description) return lines;
  const parts = wrapCells(description, ctx.width, {trim: true});
  if (parts.length <= 3) return [...lines, ...parts.map(text => line(text))];
  const id = 'description:' + asset.id, open = ctx.expanded.has(id);
  return [...lines, ...(!open ? [line(parts[0]!), line(parts[1]!)] : []),
    {target: {kind: 'fold', id}, fold: true, expanded: open, cells: [muted(open ? 'Collapse description' : 'Full description')]},
    ...(open ? parts.map(text => line(text)) : [])];
}

function skillEvidence(asset: WorkbenchAsset, ctx: Layout, s: TeamWorkbenchSnapshot, actorId?: string): Line[] {
  const skill = asset.skill;
  if (!skill) return [];
  const stats = s.telemetry?.assets.skills[asset.id];
  const revisions = actorId ? stats?.byActorRevision?.[actorId] : stats?.byRevision;
  const missing = actorId ? revisions?.unknown : stats?.unknownRevision;
  const current = skill.revision;
  const ids = Object.keys(revisions ?? {}).filter(id => id !== 'unknown' && id !== current);
  if (current) ids.unshift(current);
  const lines: Line[] = [];
  if (ids.length || missing) {
    lines.push(line(), group(ctx, 'VERSIONS'));
    const details = ids.map(id => row.field(id === current ? 'Scanned SHA-256' : 'Observed SHA-256', id));
    if (ids.length) {
      const label = current ? 'Scanned · ' + current.slice(0, 10) : 'Observed versions · ' + ids.length;
      const id = 'versions:' + asset.id;
      lines.push(...blockLines([{target: {kind: 'fold', id}, rows: [row.text(label)], details}], ctx));
    }
    const counts = ids.flatMap(id => revisions?.[id] ? [id.slice(0, 10) + ' ×' + revisions[id]] : []);
    if (missing) counts.push('Unknown ×' + missing);
    if (counts.length) lines.push(...wrapped('Used · 7d   ' + counts.join('   '), ctx.width));
    if (counts.length > 1) lines.push(...wrapped('One activation can include several versions.', ctx.width, palette.muted));
  }
  if (asset.evidence.length) lines.push(line(), ...blockLines([{rows: asset.evidence}], ctx));
  return lines;
}

function scopedDossier(asset: WorkbenchAsset, ctx: Layout, s: TeamWorkbenchSnapshot, actorId: string, tab: string): Line[] {
  if (tab === 'team') return dossier(asset, ctx, s);
  const actor = s.actors.find(a => a.actorId === actorId);
  const person = actor?.name ?? actorId;
  const t = actor?.telemetry?.tools?.[asset.id], teamTool = s.telemetry?.assets.tools[asset.id];
  const prior = actor?.previousWeek?.tools?.[asset.id];
  const count = actorCount(asset.id, actorId, s.telemetry), prev = actorCount(asset.id, actorId, s.previousWeek);
  const isTool = asset.kind === 'Tool';
  const metric = asset.kind === 'Skill' ? 'Activations' : isTool ? 'Calls' : 'Runs';
  const body = (rows: WorkbenchBlock['rows']) => blockLines([{rows}], ctx);
  const head = assetHead(asset, ctx);
  if (tab === 'compare') return [...head, line(), group(ctx, metric.toUpperCase() + ' · 7D'),
    ...body([row.field(person, count ?? '—'), row.field('Team', asset.count ?? '—')]),
    ...(isTool ? [line(), group(ctx, 'ERRORS / RUNS'), ...body([row.field(person, comparison(t)), row.field('Team', comparison(teamTool))])] : []),
    line(), ...wrapped('Team includes ' + person + '. A dash means no sample.', ctx.width, palette.muted),
    ...wrapped('id: ' + asset.id, ctx.width, palette.muted)];
  const strip = t && s.telemetry && errorStrip([t], s.telemetry.generatedAt);
  const history = prev !== undefined && count !== undefined ? prev + ' → ' + count + ' (prior → last 7d)' : count;
  return [...head, group(ctx, person + ' · 7D'),
    ...body([history !== undefined ? row.field(metric, history) : row.muted('No recorded use by ' + person + '.'),
      ...(t ? [row.field('Errors / runs', comparison(t)), ...(prior ? [row.field('Prior 7d', comparison(prior))] : [])] : [])]),
    ...(strip ? [line(strip + '  daily error rate', ctx.accent)] : []),
    ...(t ? body([...toolRows(t), ...latency(t.latency)]) : []),
    ...skillEvidence(asset, ctx, s, actorId),
    ...wrapped('id: ' + asset.id, ctx.width, palette.muted),
    ...(t ? body(traces(t)) : []),
    ...(asset.kind === 'Program' && asset.evidence.length ? [line(), group(ctx, 'TEAM EVIDENCE'), ...body(asset.evidence)] : [])];
}

function dossier(asset: WorkbenchAsset, ctx: Layout, s: TeamWorkbenchSnapshot): Line[] {
  const t = s.telemetry?.assets.tools[asset.id];
  const actors = ranked(ctx, Object.entries(asset.byActor ?? {}).map(([name, count]) => ({name, count})));
  const rows = (rows: WorkbenchBlock['rows']) => blockLines([{rows}], ctx);
  const details = rows(asset.usage.slice(0, 1));
  if (asset.scriptShare !== undefined) details.push(meter(ctx, 'Script share', asset.scriptShare, rate(asset.scriptShare)));
  if (t) {
    details.push(...rows([row.field('Errors / runs', comparison(t))]));
    const strip = s.telemetry && errorStrip([t], s.telemetry.generatedAt);
    if (strip) details.push(line(strip + '  daily error rate', ctx.accent));
  }
  details.push(...rows(asset.usage.slice(1)));
  return [
    ...(asset.kind === 'Skill' || asset.kind === 'Tool' ? assetHead(asset, ctx) : [
      ...wrapped(asset.name, ctx.width, palette.strong),
      {cells: [cell(asset.kind + '  ', ctx.accent, true), badge(asset.status)]}, ...rows([row.field('Scope', asset.scope)])]),
    ...(asset.kind === 'Decision' ? [] : [line(), group(ctx, 'USAGE · 7D'),
      ...(details.length ? details : [line('No usage recorded.', palette.muted)]),
      line(), group(ctx, 'BY ACTOR'), ...(actors.length ? actors : [line('No breakdown recorded.', palette.muted)])]),
    ...(asset.skill ? skillEvidence(asset, ctx, s) : rows(asset.evidence)),
    line(), ...wrapped('id: ' + asset.id, ctx.width, palette.muted), ...(t ? rows(traces(t)) : []),
  ];
}

const dayMs = 86_400_000;
const dateFormat = new Intl.DateTimeFormat('en-US', {month: 'short', day: 'numeric', timeZone: 'UTC'});
const score = (n?: number) => n === undefined ? '—' : n.toFixed(1);
const delta = (n?: number) => (n !== undefined && n > 0 ? '+' : '') + score(n);
const verification = (r: EvalReportSummaryV1) => r.replayStatus === 'verified' ? '✓ verified' :
  r.replayStatus === 'mismatch' ? '✗ mismatch' : 'unverified';
const runName = (r: EvalReportSummaryV1) => (r.tier === 'quick' ? 'Quick' : 'Full') + ' · ' + dateFormat.format(Date.parse(r.startedAt));
function evalList(s: TeamWorkbenchSnapshot, ctx: Layout, progress?: EvalProgress): Line[] {
  const lines = [group(ctx, 'RUN', true)];
  if (progress) lines.push(...blockLines(evalControls(progress, s), ctx));
  else lines.push(line('Isolated · Read-only snapshot', palette.muted));
  lines.push(line(), group(ctx, 'HISTORY · V1', true));
  if (s.reportsUnavailable || !s.reports.length) lines.push(line(s.reportsUnavailable ? 'Reports unavailable.' : 'No runs recorded.', palette.muted));
  else for (const run of s.reports) {
    const change = delta(run.deltaScore).padStart(6), result = score(run.personal.meanScore).padStart(5);
    lines.push({target: {kind: 'history', id: 'eval:' + run.runId, run},
      description: runName(run) + ' · ' + (run.freshBaseline.source === 'reused' ? 'Reused fresh baseline' : 'Paired run') + ' · ' + verification(run),
      cells: [cell(pad(runName(run), ctx.width - 16)), cell(result + ' ', palette.strong),
        cell(change + ' ', (run.deltaScore ?? 0) < 0 ? palette.warning : palette.success), badge(verification(run), true)]});
  }
  return lines;
}
function runPreview(r: EvalReportSummaryV1, s: TeamWorkbenchSnapshot, ctx: Layout, replay: boolean): Line[] {
  const {freshBaseline: fresh, personal, actualRunUsage: actual} = r;
  const reused = fresh.source === 'reused', source = s.reports.find(item => item.runId === fresh.reusedFromRunId);
  const baseline = reused ? 'fresh (reused' + (source ? ' ' + dateFormat.format(Date.parse(source.startedAt)) : '') + ')' : 'paired';
  const pairedCounts = r.tasks.map(t => t.fresh?.requests);
  const complete = !reused && pairedCounts.length && pairedCounts.every(n => n !== undefined);
  const requests = personal.requests === undefined ? '' : ' · ' +
    (personal.requests + (complete ? pairedCounts.reduce((a, b) => a + b, 0) : 0)) + (reused || complete ? ' reqs' : ' personal reqs');
  const comparison = (label: string, n?: number) => meter(ctx, label, n === undefined ? undefined : n / 100,
    score(n).padStart(5), 9, label === 'personal' ? ctx.accent : palette.muted);
  const heading = runName(r) + ' · ' + baseline, status = verification(r);
  const title = displayWidth(heading + status) + 2 <= ctx.width
    ? [{cells: [cell(heading + '  ', palette.strong, true), badge(status)]}]
    : [...wrapped(heading, ctx.width, palette.strong), {cells: [badge(status)]}];
  const lines: Line[] = [...title, ...wrapped(cost(actual) + requests, ctx.width),
    ...wrapped(r.fingerprint.provider + '/' + r.fingerprint.model, ctx.width, palette.muted),
    line(), group(ctx, 'SCORE COMPARISON'), comparison('fresh', fresh.meanScore), comparison('personal', personal.meanScore),
    line(), group(ctx, 'TASKS')];
  for (const t of r.tasks) {
    const name = t.id.toUpperCase() + ' ' + (taskTitles[t.id.toLowerCase()] ?? t.title);
    const values = score(t.fresh?.score) + ' → ' + score(t.personal?.score) +
      (t.personal ? '  ' + t.personal.passedChecks + '/' + t.personal.totalChecks : '');
    lines.push({cells: [cell(pad(name, ctx.width - displayWidth(values) - 1)), muted(' ' + values)]});
  }
  lines.push(line(), group(ctx, 'CARRIED ASSETS'));
  for (const a of personal.importedAssets) lines.push(...wrapped(a.assetId, ctx.width));
  if (!personal.importedAssets.length) lines.push(line('None imported.', palette.muted));
  if (replay) {
    const hint = 're-verify saved answers (r)';
    lines.push(line(), {replay: r.runId, cells: [cell('▸ Replay offline', ctx.accent, true), muted(ctx.width >= 45 ? '  ' + hint : ' (r)')]});
  }
  lines.push(line(), group(ctx, 'RUN DETAILS'), ...blockLines([{rows: evalEvidence(r)}], ctx));
  return lines;
}

function periodLine(ctx: Layout, window: WindowLabel, focused: boolean): Line {
  const cells: Cell[] = [], hits: Hit[] = [];
  const labels = ctx.width >= 49 ? ['Last 7 days', 'Last 30 days', 'All time', 'Session'] : ['7d', '30d', 'All', 'Session'];
  let x = 0;
  windows.forEach((id, i) => {
    if (i) {cells.push(muted(' ')); x++;}
    const label = (focused && id === window ? tabLead() : '  ') + labels[i]!;
    hits.push({window: id, region: {y: 0, x0: x, x1: x + label.length}});
    cells.push(id === window ? cell(label, ctx.accent, true) : muted(label));
    x += label.length;
  });
  return {cells, hits};
}
function telemetryLines(s: TeamWorkbenchSnapshot, ctx: Layout, window: WindowLabel, summary: TelemetrySummaryV1 | undefined,
  loading: boolean, selectedDay?: number, periodFocus = false): Line[] {
  const {width, tier, accent} = ctx, lines: Line[] = [];
  // The session reader only knows about its own days. Keep the calendar on the project snapshot.
  const source = s.telemetry;
  // Allow one extra week per five columns above the narrowest single-column viewport.
  const map = source?.daily && planActivityHeatmap({daily: source.daily, width: Math.min(width, 32 + Math.floor((width - 44) / 5)),
    tier, todayUtcDay: Math.floor(Date.parse(source.generatedAt) / dayMs), accentHex: accent, bgHex: palette.bg,
    lineHex: palette.line, mutedHex: palette.muted, ...(selectedDay !== undefined && {selectedDay})});
  if (map) {
    lines.push(group(ctx, 'ACTIVITY · ' + map.weeks + ' WEEKS · UTC'));
    map.rows.forEach((cells, y) => lines.push({cells, hits: map.hits.filter(h => h.row === y).map(h => ({
      day: h.day, region: h.region, description: dateFormat.format(h.day * dayMs) + ' · ' + h.calls + ' calls · ' +
        h.sessions + (h.sessions === 1 ? ' session' : ' sessions') + ' · UTC day',
    }))}));
    lines.push(line());
  }
  lines.push(periodLine(ctx, window, periodFocus));
  if (loading) return [...lines, line('Loading telemetry…', palette.muted)];
  if (!summary?.coverage.sessionsIncluded) {
    return [...lines, ...blockLines(workbenchBlocks({actorId: null, snapshot: s}, 'telemetry', summary), ctx)];
  }
  const {team, daily} = summary, {usage: u, totalTopLevelNonScriptCalls: direct, totalScriptSubCalls: subs} = team;
  const now = Date.parse(summary.generatedAt), {from, to} = telemetryRange(summary.window, now);
  const activity = daily && summarizeDailyActivity(daily.filter(p => p.day * dayMs >= from && p.day * dayMs <= to), Math.floor(now / dayMs));
  const best = Object.values(summary.actors).sort((a, b) => calls(b) - calls(a))[0];
  const who = best && calls(best) ? (s.actors.find(a => a.actorId === best.actorId)?.name ?? best.actorId) + ' (' + calls(best) + ' calls)' : '—';
  const cache = hit(u), script = direct + subs ? subs / (direct + subs) : undefined;
  const ratio = (label: string, n: number | undefined, tone: string): KpiItem =>
    ({label, value: percent(n), ...(n !== undefined && {meter: {ratio: n, cells: 10, tone}, color: tone})});
  const left = [{label: 'Most active', value: who, color: accent, bold: true},
    {label: 'Sessions', value: String(summary.coverage.sessionsIncluded)},
    {label: 'Active days', value: activity ? String(activity.activeDays) : '—'},
    {label: 'Current streak', value: activity ? activity.currentStreak + ' days' : '—'}];
  const right = [{label: 'Total tokens', value: tokens(u.inputTokens + u.outputTokens), bold: true},
    {label: 'Est. cost', value: tier === 'compact' && u.costs.length > 1 ? u.costs.length + ' currencies' : u.costs.map(amount).join(' · ') || '—'},
    ratio('Cache hit', cache, palette.success), ratio('In Script', script, accent)];
  const items = tier === 'split' ? left.flatMap((item, i) => [item, right[i]!]) : [...left, ...right];
  lines.push(...planKpiGrid(items, width, tier).rows.map(cells => ({cells})));
  const peak = activity?.busiestDay, highlights = [
    peak && 'Busiest day ' + dateFormat.format(peak.day * dayMs) + ' · ' + peak.calls + ' calls',
    cache !== undefined && 'Cache served ' + rate(cache) + ' of input',
  ].filter(Boolean);
  lines.push(line(), line(clipEllipsis(direct + ' direct · ' + subs + ' in Script · ' + tokens(u.inputTokens) + ' in · ' + tokens(u.outputTokens) + ' out', width), palette.muted));
  if (highlights.length) lines.push(line('✦ ' + (displayWidth(highlights.join(' · ')) + 2 <= width ? highlights.join(' · ') : highlights[0]), accent));
  lines.push(...blockLines([coverage(summary)], ctx));
  const open = ctx.expanded.has('usage');
  lines.push({target: {kind: 'fold', id: 'usage'}, expanded: open, fold: true, cells: [cell('Usage details')], description: 'Tokens, cache reads and estimated costs by currency.'});
  if (open) lines.push(...blockLines(usageBlocks(u).map(b => ({rows: b.details ?? b.rows})), ctx));
  lines.push(...blockLines(executionDetails(summary, 'Skills'), ctx));
  return lines;
}

function viewport(lines: Line[], rows: number, width: number, requested: number) {
  const max = Math.max(0, lines.length - rows);
  const offset = Math.min(max, Math.max(0, requested));
  const thumb = scrollThumb({rows, total: lines.length, offset});
  return {offset, max, thumb, width, visible: lines.slice(offset, offset + rows)};
}
type Viewport = ReturnType<typeof viewport>;
function planLines(ctx: Layout, rows: number, draw: (layout: Layout) => Line[]) {
  const lines = draw(ctx);
  return lines.length > rows ? draw({...ctx, width: ctx.width - SCROLL_BAR_COLS}) : lines;
}

function Cells({cells, accent, highlight = false, hover}: {cells: readonly Cell[]; accent: string; highlight?: boolean; hover?: Hit | undefined}) {
  let x = 0;
  return cells.map((part, i) => {
    const active = !part.fixed && (highlight || hover?.region.x0 === x);
    x += displayWidth(part.text);
    return <Text key={i} color={active ? accent : part.color} bold={active || !!part.bold}>{part.text}</Text>;
  });
}

const noSubscription = () => () => {};
const noProgress = () => undefined;
export function WorkbenchPage({view, telemetry, history, evals, width, height, motion = true, onClose}: {
  view: WorkbenchView; telemetry?: WorkbenchProviders['telemetry']; width: number; height: number; motion?: boolean; onClose(): void;
  history?: WorkbenchProviders['history']; evals?: WorkbenchEvalActions | undefined;
}) {
  const [pos, go] = useState<Position>({actorId: view.actorId, tab: view.assetId ? 'personal' : 'overview',
    ...(view.assetId ? {assetId: view.assetId} : view.focusActorId ? {cursor: view.focusActorId} : {})});
  const [parent, saveParent] = useState<Position>({actorId: null, tab: 'overview'});
  const [origin, saveOrigin] = useState<Position>();
  const [versions, showVersions] = useState<VersionSource>();
  const [menu, showMenu] = useState<number>();
  const [expanded, expand] = useState<ReadonlySet<string>>(new Set());
  const [window, setWindow] = useState<WindowLabel>('7d');
  const [summaries, setSummaries] = useState<Partial<Record<WindowLabel, TelemetrySummaryV1 | null>>>({});
  const requested = useRef(new Set<WindowLabel>());
  const progress = useSyncExternalStore(evals?.subscribe ?? noSubscription, evals?.snapshot ?? noProgress);
  const [estimate, setReview] = useState<EvalConfirmation>();
  const review = estimate?.ready === progress ? estimate : undefined;
  const estimateRequest = useRef(0);
  const {actorId, tab, assetId} = pos, team = actorId === null, picking = menu !== undefined;
  const snapshot = view.snapshot, actors = snapshot?.actors ?? [];
  const owner = actors.findIndex(a => a.actorId === actorId);
  const accent = useAccent(), pointer = usePointer();
  const [day, selectDay] = useState<number>();
  const [keyboard, setKeyboard] = useState(false);
  const [tabFocus, focusTabs] = useState(false);
  const onTabs = tabFocus && !picking && !review;
  const tier = resolvePaneTier(width, height), calendar = tab === 'telemetry';
  const library = tab === 'skills' || tab === 'tools' ? tab : undefined;
  const master = team && !library && !assetId && !calendar && !review && !!snapshot;
  const detail = master && !!pos.detail && tier !== 'split';
  const panes = planSplitPane({columns: width, rows: height, mode: 'preview', focus: detail ? 'right' : 'left',
    ...(tab === 'overview' ? {} : {minLeft: 34, maxLeft: 39})});
  const split = master && !!panes.divider;
  const stacked = master && !detail && !split && tab === 'overview' && !!actors.length;
  const direct = !!assetId && !origin;
  const localBack = library && (pos.from ? 'Reference' : pos.pinned !== undefined ? '7 days' : pos.focus ? 'Cards' : undefined);
  const frameOptions = {width, height, tabDivider: true, tabs: true, contextFooter: ' ', onClose,
    ...((!team && !direct) || detail || origin || review || picking || localBack ? {onBack: () => back(), backLabel: picking ? 'Back' : localBack ?? (
      origin?.tab === 'skills' ? 'Skills' : origin?.tab === 'tools' ? 'Tools' : origin?.actorId ?? 'Team')} : {})};
  const frame = planPanelFrame(frameOptions);
  const {columns, padding: x0} = frame;
  const gap = !split && height >= 20 ? 1 : 0, top = frame.bodyY + gap, rows = Math.max(1, frame.bodyHeight - gap);
  const leftWidth = split ? panes.left!.x1 - x0 : assetId ? Math.min(104, columns) : columns;
  const rightWidth = split ? width - panes.right!.x0 - x0 : columns;
  const rightX = split ? panes.right!.x0 : x0;
  const tabs = (assetId ? ['Personal', 'Team', 'Compare'] : team ? teamTabs : actorTabs).map(label => ({id: label.toLowerCase(), label}));
  const places = useRef(new Map<string, Bookmark>());
  const place = (id: string | null, page: string, category = '') => JSON.stringify([id, page, category]);
  const scope = useMemo(() => snapshot && library ? libraryScope(snapshot, actorId, library, pos.pinned) : undefined,
    [snapshot, actorId, library, pos.pinned, wholeCabinet()]);
  const panel = useMemo(() => scope && !picking && tier !== 'floor' ? planLibrary(scope, pos, columns, rows, accent,
    pointer && !keyboard ? {x: pointer.x - x0, y: pointer.y - top} : null, !onTabs) : undefined,
    [scope, picking, tier, pos, onTabs, columns, rows, accent, pointer, keyboard, x0, top]);
  const grid = panel?.grid, cards = panel?.cards ?? [];
  function remember() {
    if (!panel) return;
    places.current.set(place(actorId, tab), panel.bookmark);
    places.current.set(place(actorId, tab, panel.bookmark.category), panel.bookmark);
  }
  function chooseCategory(category: string, focus?: string) {
    remember();
    go({actorId, tab, category, focus, pinned: pos.pinned, ...places.current.get(place(actorId, tab, category))});
  }
  const stepCategory = (n: number) => {if (panel) chooseCategory(panel.step(n));};
  function locate(target: InsightTarget) {
    if (!panel) return;
    if (target.kind === 'day') {
      go({...pos, pinned: target.day === pos.pinned ? undefined : target.day, focus: target.key, from: undefined});
      return;
    }
    const card = scope?.find(target.assetId);
    if (!card) return;
    remember();
    go({actorId, tab, cursor: card.id, category: card.category, pinned: pos.pinned,
      from: {...panel.bookmark, focus: target.key}});
  }
  const moveCard = (direction: GridDirection) => {
    if (!panel || !grid) return;
    const arrow = direction === 'left' || direction === 'right' || direction === 'up' || direction === 'down';
    if (arrow) {
      const categories = rows > 1 && (scope?.categories.length ?? 0) > 1;
      if (panel.categoryFocus && (direction === 'left' || direction === 'right')) {
        const id = panel.neighbour(direction === 'left' ? -1 : 1);
        if (id) chooseCategory(id, 'category');
        return;
      }
      if (panel.categoryFocus && direction === 'down') return go({...pos, focus: undefined});
      const fromCards = !panel.selected && !panel.categoryFocus && direction === 'up' && grid.selected < grid.columns;
      if (panel.selected || panel.categoryFocus || fromCards) {
        const target = fromCards && categories ? 'category' : panel.insights.move(direction)?.key;
        if (target) go({...pos, ...panel.bookmark, focus: target});
        else if (direction === 'up') focusTabs(true);
        else if (direction === 'down') go({...pos, focus: categories ? 'category' : undefined});
        return;
      }
    }
    const next = grid.move(direction);
    go({...pos, cursor: cards[next.selected]!.id, offset: next.offset, focus: undefined});
  };
  const openCard = (index: number) => {
    const card = cards[index];
    if (!grid || !card) return;
    saveOrigin({...pos, cursor: card.id, offset: grid.offset, focus: undefined});
    const member = actorId ?? card.owner ?? view.focusActorId ?? actors[0]?.actorId ?? null;
    go({actorId: member, tab: team ? 'team' : 'personal', assetId: card.id});
  };
  const chooseTab = (id: string) => {
    if (id !== tab) {
      estimateRequest.current++;
      setReview(undefined);
      remember();
      go({actorId, tab: id, ...(assetId ? {assetId} : places.current.get(place(actorId, id)))});
      if (!assetId) saveOrigin(undefined);
    }
    showMenu(undefined);
  };
  const stepTab = (step: number) => chooseTab(tabs[(tabs.findIndex(t => t.id === tab) + tabs.length + step) % tabs.length]!.id);
  const chooseWindow = (label: WindowLabel) => {
    setWindow(label);
    go({actorId, tab, focus: 'period', offset: Math.max(0, periodIndex - rows + 1)});
    if (label !== '7d' && !requested.current.has(label) && telemetry) {
      requested.current.add(label);
      // Key results by requested window. A slower read cannot replace a later selection.
      const show = (summary?: TelemetrySummaryV1) => setSummaries(old => ({...old, [label]: summary ?? null}));
      let pending: Promise<TelemetrySummaryV1 | undefined> | undefined;
      void telemetry({label}, snapshot?.skills, job => {pending = job;}).catch(() => undefined).then(async cached => {
        show(cached);
        const fresh = await pending?.catch(() => undefined);
        if (fresh) show(fresh);
      });
    }
  };
  const stepWindow = (step: number) => chooseWindow(windows[(windows.indexOf(window) + windows.length + step) % windows.length]!);
  const summary = window === '7d' ? snapshot?.telemetry : summaries[window] ?? undefined;
  const loading = !!telemetry && tab === 'telemetry' && window !== '7d' && !(window in summaries);
  const groups = useMemo(() => snapshot && (tab === 'assets' || assetId) ? assetGroups(snapshot) : [], [snapshot, tab, assetId]);
  const lines = useMemo(() => planLines({width: leftWidth, accent, tier, expanded}, rows, ctx => {
    if (picking && snapshot) return roster(snapshot, ctx);
    if (snapshot && library) return cards.length ? [] : [line('No ' + library + ' available.', palette.muted)];
    if (assetId && snapshot) {
      const asset = groups.flatMap(g => g.items).find(item => item.id === assetId);
      if (!asset) return [line('No record for this asset.'), ...wrapped(assetId, ctx.width, palette.muted)];
      return actorId ? scopedDossier(asset, ctx, snapshot, actorId, tab) : dossier(asset, ctx, snapshot);
    }
    if (tab === 'overview' && snapshot && actors[owner]) {
      const actor = actors[owner];
      return [...actorPreview(actor, snapshot, ctx, true), line(), group(ctx, 'PROFILE'),
        ...blockLines(actorBlocks(actor, 'profile'), ctx)];
    }
    if (snapshot && team) {
      if (tab === 'overview') return roster(snapshot, ctx);
      if (tab === 'assets') return assetList(groups, snapshot.partial, ctx);
      if (calendar) return telemetryLines(snapshot, ctx, window, summary, loading, day, !onTabs && pos.focus === 'period');
      if (!review) return evalList(snapshot, ctx, progress);
    }
    return blockLines(workbenchBlocks({...view, actorId}, tab === 'knowledge' ? 'memory' : tab, summary, progress, review), ctx, actors[owner]?.telemetry);
  }), [leftWidth, accent, tier, expanded, rows, picking, snapshot, team, tab, groups, library, cards, calendar, window, summary,
    loading, day, onTabs, pos.focus, review, progress, view, actorId, assetId, actors, owner]);
  const targets = useMemo(() => lines.flatMap((line, start) =>
    line.target && !line.continuation ? [{target: line.target, start}] : []), [lines]);
  const current = picking ? targets[menu] : targets.find(t => t.target.id === pos.cursor) ?? targets[0];
  const focus = current?.target;
  const listRows = stacked ? Math.min(actors.length + 1, Math.max(1, Math.floor(rows * .42))) : rows;
  const left = viewport(lines, listRows, leftWidth, picking ? (current?.start ?? 0) - Math.floor(rows / 2) :
    pos.offset ?? (pos.cursor ? Math.max(0, (current?.start ?? 0) - listRows + 2) : 0));
  const {offset} = left;
  const run = focus?.kind === 'history' ? focus.run : undefined;
  const canReplay = !!run && !!evals && progress?.state === 'idle';
  const preview = useMemo(() => planLines({width: rightWidth, accent, tier, expanded}, rows, ctx => {
    if (!snapshot || (!split && !detail && !stacked)) return [];
    if (focus?.kind === 'actor') {
      const actor = snapshot.actors.find(a => a.actorId === focus.id);
      return actor ? actorPreview(actor, snapshot, ctx) : [];
    }
    if (focus?.kind === 'dossier') return dossier(focus.asset, ctx, snapshot);

    const shown = run ?? snapshot.reports[0];
    return shown && !snapshot.reportsUnavailable ? runPreview(shown, snapshot, ctx, canReplay) : [];
  }), [rightWidth, accent, tier, expanded, rows, snapshot, split, detail, stacked, focus, run, canReplay]);
  const right = viewport(preview, stacked ? Math.max(1, rows - listRows) : rows, rightWidth, pos.previewOffset ?? 0);
  const dayHits = useMemo(() => calendar ? lines.flatMap((l, index) =>
    l.hits?.flatMap(h => 'day' in h ? [{...h, index}] : []) ?? []) : [], [calendar, lines]);
  const selected = dayHits.find(h => h.day === day);
  const visible = (index: number) => index >= offset && index < offset + listRows;
  const periodIndex = calendar ? lines.findIndex(l => l.hits?.some(h => 'window' in h)) : -1;
  const period = pos.focus === 'period' && visible(periodIndex);
  const browsingDays = !period && pos.focus !== 'usage' && dayHits.some(h => visible(h.index));
  const dayFocus = browsingDays && selected && visible(selected.index) ? selected : undefined;
  const pointDay = (hit: typeof dayHits[number]) => {
    selectDay(hit.day);
    go({actorId, tab, offset: Math.max(0, Math.min(offset, hit.index), hit.index - rows + 1)});
  };
  const scrollPreview = (n: number) => go({...pos, previewOffset: Math.max(0, Math.min(n, right.max))});
  const scroll = (n: number) => {
    const next = Math.max(0, Math.min(n, left.max));
    const shown = targets.filter(t => t.start >= next && t.start < next + rows);
    const chosen = n > offset ? shown.at(-1) : shown[0];
    go({actorId, tab, ...(assetId && {assetId}), offset: next, ...(chosen && !review && {cursor: chosen.target.id})});
  };
  const move = (step: number) => {
    if (detail) return scrollPreview(right.offset + step);
    if (picking) return showMenu(Math.max(0, Math.min(actors.length - 1, menu + step)));
    if (period && step < 0 && dayHits.length) return pointDay(dayHits.filter(h => h.index === dayHits.at(-1)!.index).at(-1)!);
    if (period && step > 0) return go({actorId, tab, focus: 'usage', offset: Math.min(left.max, offset + 1)});
    if (calendar && pos.focus === 'usage' && step < 0 && visible(periodIndex)) return go({...pos, focus: 'period'});
    if (browsingDays) {
      const next = dayFocus ? dayHits.find(h => h.index === dayFocus.index + step && h.region.x0 === dayFocus.region.x0) :
        dayHits.filter(h => h.index === dayHits[0]!.index).at(-1);
      if (next) return pointDay(next);
      if (step > 0) return go({actorId, tab, focus: 'period', offset: Math.max(0, periodIndex - rows + 1)});
      return focusTabs(true);
    }
    if (!current || calendar || (step < 0 && current === targets[0]) || (step > 0 && current === targets.at(-1))) {
      return go({...pos, offset: Math.max(0, Math.min(left.max, offset + step))});
    }
    const next = targets[targets.indexOf(current) + step]!;
    let end = next.start;
    while (lines[end + 1]?.continuation) end++;
    go({actorId, tab, ...(assetId && {assetId}), cursor: next.target.id, offset: Math.min(next.start, Math.max(offset, end - listRows + 1))});
  };
  const switchActor = (id: string) => {
    showMenu(undefined);
    if (library) {
      remember();
      const here = {...pos, ...panel?.bookmark};
      if (team) saveParent(here);
      const saved = places.current.get(place(id, tab));
      go({actorId: id, tab, ...(saved ?? (!team && here.cursor ? {cursor: here.cursor} : {}))});
    } else go({actorId: id, tab: team ? 'overview' : assetId && tab === 'team' ? 'personal' : tab, ...(assetId && {assetId})});
  };
  const stepActor = (delta: number) => {
    const from = owner < 0 ? (delta > 0 ? -1 : 0) : owner;
    if (actors.length) switchActor(actors[(from + actors.length + delta) % actors.length]!.actorId);
  };
  const toggleMenu = () => {
    if (!picking) remember();
    showMenu(picking || !actors.length ? undefined : Math.max(0, owner));
  };
  function back() {
    estimateRequest.current++;
    if (review) {setReview(undefined); go({actorId, tab, cursor: 'eval-' + review.tier});}
    else if (picking) showMenu(undefined);
    else if (direct) onClose();
    else if (origin) {go(origin); saveOrigin(undefined);}
    else if (detail) go({actorId, tab, offset, ...(focus && {cursor: focus.id})});
    else if (library && pos.from) go({actorId, tab, pinned: pos.pinned, ...pos.from});
    else if (library && pos.pinned !== undefined) go({...pos, pinned: undefined, focus: undefined});
    else if (library && pos.focus) go({...pos, focus: undefined});
    else if (!team) {remember(); go(parent);}
    else onClose();
  }
  function replay() {
    if (canReplay) void evals.replay(run.runId);
  }
  function activate(target: Target) {
    const here = {actorId, tab, cursor: target.id, offset, ...(assetId && {assetId})};
    if (target.kind === 'eval' && evals) {
      if (target.action === 'back') return back();
      go({actorId, tab});
      setReview(undefined);
      if (target.action === 'quick' || target.action === 'full') {
        const request = ++estimateRequest.current;
        void evals.estimate(target.action).then(result => {
          if (request === estimateRequest.current) {
            go({actorId, tab});
            setReview(result);
          }
        });
      } else if (target.action === 'confirm') void review?.confirm();
      else if (target.action === 'cancel') void evals.cancel();
    } else if (target.kind === 'actor') {
      if (team) saveParent(here);
      switchActor(target.id);
    } else if (target.kind === 'asset' || target.kind === 'reference') {
      saveOrigin(here);
      go({actorId, assetId: target.kind === 'reference' ? target.assetId : target.id, tab: 'personal'});
    } else if (target.kind === 'dossier' || target.kind === 'history') {
      go({...here, detail: !split});
    } else {
      const next = new Set(expanded);
      if (next.has(target.id)) next.delete(target.id); else next.add(target.id);
      expand(next);
      const start = targets.find(t => t.target.id === target.id)!.start;
      go({...here, offset: next.has(target.id) ? Math.max(offset, start - Math.max(0, rows - 4)) : offset});
    }
  }
  const enter = () => {
    if (period || dayFocus) return;
    if (panel?.categoryFocus) return go({...pos, focus: undefined});
    if (panel?.selected) return locate(panel.selected);
    if (grid) return openCard(grid.selected);
    if (detail) return;
    if (split && right.max && (focus?.kind === 'history' || focus?.kind === 'dossier')) {
      return scrollPreview(right.offset === right.max ? 0 : right.offset + rows);
    }
    if (current && (visible(current.start) || calendar)) activate(current.target);
    else if (current) go({...pos, offset: Math.max(0, current.start - rows + 1)});
  };
  const strip = tabRow({tabs, active: tab, focused: onTabs, width: columns, windowColor: accent, x0, y: frame.bodyY - 2, pointer});
  const title = picking ? 'Choose member' : (assetId ? 'Asset · ' : 'Workbench · ') +
    (team || (assetId && tab === 'team') ? 'Team' : actors[owner]?.name ?? actorId);
  const latest = snapshot?.reports[0];
  const installed = snapshot?.programs.filter(p => p.installed).length;
  const publicCount = snapshot?.skills.filter(item => item.current && item.public).length;
  const totals = snapshot && team && tab === 'overview' ? installed +
    (snapshot.partial ? '+' : '') + (installed === 1 && !snapshot.partial ? ' program' : ' programs') +
    ' · ' + publicCount + (publicCount === 1 ? ' public skill' : ' public skills') : '';
  const summaryText = totals && latest ? totals + ' · Eval ' + score(latest.personal.meanScore) + ' (' + delta(latest.deltaScore) + ')' : totals;
  const room = frame.titleWidth - displayWidth(title) - 2;
  const role = actors[owner] && !assetId && !picking ? actors[owner]!.role : '';
  const extra = [summaryText, totals, role].find(text => text && displayWidth(text) <= room) ?? '';
  const heading = <Text wrap="truncate"><Text color={actorId && !assetId ? ownerColor(actorId) : palette.strong} bold>{pad(title, frame.titleWidth - displayWidth(extra))}</Text>
    <Text color={palette.muted}>{extra}</Text></Text>;
  const active = detail ? right : left;
  function hitAt(x: number, y: number) {
    const lower = stacked && y >= top + listRows;
    const pane = (split && x >= rightX) || lower ? right : active;
    const local = x - (pane === right ? rightX : x0);
    if (local < 0 || local >= pane.width - Number(!!pane.max)) return;
    const line = pane.visible[y - top - (lower ? listRows : 0)];
    if (!line) return;
    const hit = line.hits?.find(h => local >= h.region.x0 && local < h.region.x1);
    if (line.replay || line.target?.kind === 'eval') {
      const start = line.replay ? 0 : 2;
      if (local < start || local >= start + line.cells.reduce((n, part) => n + displayWidth(part.text), 0)) return;
    }
    return {line, hit};
  }
  const hover = pointer && !keyboard ? hitAt(pointer.x, pointer.y) : undefined;
  const context = onTabs ? 'Choose a tab, then move down to its content.' : picking ? (current ? lines[current.start]?.description ?? '' : '') : panel ? panel.context :
    assetId ? (tab === 'team' ? 'Team' : actors[owner]?.name ?? 'Personal') + '  ›  ' + assetId + (origin ? '   ·   Esc to ' + frame.back?.text.slice(2) : '') : detail && run && progress?.message ? progress.message :
    hover?.hit && 'day' in hover.hit ? hover.hit.description : calendar ?
    period ? '←→ Choose a time window' : dayFocus?.description ?? (dayHits.length ? 'Select a UTC day to inspect activity across sessions.' : 'Usage in the selected window.') :
    review ? 'Review the estimate before starting paid model requests.' :
    (current && lines[current.start]?.description) ??
      (team ? progress?.message ?? 'Select an item to inspect it.' : actors[owner]?.role ?? 'Choose an actor.');
  const inspected = picking ? undefined : focus?.kind === 'dossier' && (split || detail) ? focus.asset :
    assetId ? groups.flatMap(g => g.items).find(item => item.id === assetId) : undefined;
  const versionAction = inspected && inspected.kind !== 'Decision' && history ?
    {label: 'v Versions', run: () => showVersions({asset: inspected, history})} : undefined;
  const actions: FooterAction[] = versionAction ? [versionAction] : [];
  if (grid) {
    actions.push({label: tier === 'compact' ? '←↑↓→' : '←↑↓→ Move', run: () => moveCard('down')},
      {label: tier === 'compact' ? 'Enter' : panel?.categoryFocus ? 'Enter Cards' : !panel?.selected ? 'Enter Details' : panel.selected.kind === 'day' ? 'Enter Pin' : 'Enter Locate', run: enter});
    if (scope && scope.categories.length > 1) actions.push({label: tier === 'compact' ? '[ ]' : '[ ] Category', run: () => stepCategory(1)});
  } else actions.push({label: browsingDays ? '↑↓ Day' : detail || !focus || calendar ? '↑↓ Scroll' : '↑↓ Select', run: () => move(1)});
  if (calendar) actions.push({label: '[ ] Window', run: () => stepWindow(1)});
  const previewRow = split && (focus?.kind === 'history' || focus?.kind === 'dossier');
  if (focus && !detail && !period && !dayFocus && (!previewRow || right.max)) {
    const label = focus.kind === 'fold' ? (expanded.has(focus.id) ? 'Fold' : 'Expand') :
      focus.kind === 'eval' ? 'Choose' : previewRow ? (right.offset === right.max ? 'Top' : 'More') : 'Open';
    actions.push({label: tier === 'compact' && assetId ? 'Enter' : 'Enter ' + label, run: enter});
  }
  if (canReplay) actions.push({label: 'r Replay', run: replay});
  if ((!team || library) && !picking && (!assetId || tier !== 'compact')) actions.push({label: 'm Members', run: toggleMenu});
  if (!library && !team && !picking && actors.length) actions.push({label: '[ ] Actor', run: () => stepActor(1)});
  if (!picking) actions.push({label: 'Tab/Shift+Tab Tabs', run: () => stepTab(1)});
  const adjacentTab = (delta: number) => {
    const next = tabs[tabs.findIndex(t => t.id === tab) + delta];
    if (next) chooseTab(next.id);
  };
  if (onTabs) actions.splice(0, actions.length, {label: '←→ Tabs', run: () => adjacentTab(1)},
    {label: '↓ Enter', run: () => focusTabs(false)});
  const exit = {label: frameOptions.onBack ? 'Esc Back' : 'Esc Close', run: back};
  const labels = () => [...actions, exit].map(a => a.label).join(' · ');
  while (actions.length && displayWidth(labels()) > columns) actions.pop();
  const footer = labels();
  const parts = footerParts(footer, [...actions, exit], width, 0, height, false, frameOptions);
  useInput((input, raw) => {
    const key = {...raw, leftArrow: raw.leftArrow || input === 'a', rightArrow: raw.rightArrow || input === 'd',
      upArrow: raw.upArrow || input === 'w', downArrow: raw.downArrow || input === 's'};
    if ((versions && tier !== 'floor') || key.ctrl || key.eventType === 'release') return;
    setKeyboard(true);
    if (tier === 'floor') {if (key.escape) onClose(); return;}
    if (key.escape) {focusTabs(false); return back();}
    if (key.tab && !picking) return stepTab(key.shift ? -1 : 1);
    const atTop = !grid && !picking && !review && !(period && dayHits.length) && !(pos.focus === 'usage' && periodIndex >= 0) &&
      (!dayFocus || dayFocus.index === dayHits[0]?.index) && (detail ? !right.offset : !offset && (!current || current === targets[0]));
    const nav = tabNavigation(key, onTabs, atTop);
    if (nav === 'tabs' || nav === 'body') return focusTabs(nav === 'tabs');
    if (nav === 'prev' || nav === 'next') return adjacentTab(nav === 'prev' ? -1 : 1);
    if (onTabs) return;
    if (calendar && (key.leftArrow || key.rightArrow)) {
      const by = key.leftArrow ? -1 : 1;
      if (period) {
        const next = windows[windows.indexOf(window) + by];
        if (next) chooseWindow(next);
      } else if (dayFocus) {
        const next = dayHits.find(h => h.index === dayFocus.index && h.day === dayFocus.day + by * 7);
        if (next) pointDay(next);
      }
      return;
    }
    if (grid && (key.leftArrow || key.rightArrow || key.upArrow || key.downArrow || key.pageUp || key.pageDown || key.home || key.end)) {
      moveCard(key.leftArrow ? 'left' : key.rightArrow ? 'right' : key.upArrow ? 'up' : key.downArrow ? 'down' :
        key.pageUp ? 'pageUp' : key.pageDown ? 'pageDown' : key.home ? 'home' : 'end');
    } else if (input === 'v') versionAction?.run();
    else if (key.return) enter();
    else if (picking && !key.upArrow && !key.downArrow && input !== 'm') return;
    else if ((!team || library) && input === 'm') toggleMenu();
    else if (input === 'r') replay();
    else if (key.upArrow || key.downArrow) move(key.upArrow ? -1 : 1);
    else if (input === '[' || input === ']') {
      const step = input === '[' ? -1 : 1;
      if (calendar) stepWindow(step);
      else if (library) {if (scope && scope.categories.length > 1) stepCategory(step);}
      else if (!team) stepActor(step);
    } else if (key.pageDown || key.pageUp) {
      const n = key.pageDown ? rows : -rows;
      if (detail || ((split || stacked) && right.max)) scrollPreview(right.offset + n);
      else scroll(offset + n);
    } else if (key.home || key.end) {
      if (detail) scrollPreview(key.home ? 0 : right.max);
      else scroll(key.home ? 0 : left.max);
    }
  });
  useMouse(event => {
    if (versions && tier !== 'floor') return;
    if (tier === 'floor') {
      if (event.action === 'press' && event.button === 0 && event.y === 0) onClose();
      return;
    }
    setKeyboard(false);
    const hit = hitAt(event.x, event.y);
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      const step = event.action === 'wheel_up' ? -1 : 1;
      focusTabs(false);
      if (picking) return move(step);
      if (event.y === frame.bodyY - 2) stepTab(step);
      else if (panel && event.y === top + panel.categoryY) stepCategory(step);
      else if (grid) moveCard(step < 0 ? 'up' : 'down');
      else if (hit?.hit && 'window' in hit.hit) stepWindow(step);
      else if (detail || (split && event.x >= rightX) || (stacked && event.y >= top + listRows)) scrollPreview(right.offset + step * 3);
      else if (picking || review || master) move(step);
      else scroll(offset + step * 3);
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const part = hitFooter(parts, event);
    if (part?.region) {
      const x = event.x - part.region.x0;
      if (part.text.startsWith('←→')) adjacentTab(x === 0 ? -1 : 1);
      else if (part.text.startsWith('←↑↓→')) moveCard((['left', 'up', 'down', 'right'] as const)[x] ?? 'down');
      else if (part.text.startsWith('↑↓')) move(x === 0 ? -1 : 1);
      else if (part.text.startsWith('Tab/')) stepTab(x >= 4 && x < 13 ? -1 : 1);
      else if (part.text.startsWith('[ ]')) (calendar ? stepWindow : panel && scope && scope.categories.length > 1 ? stepCategory : stepActor)(x === 0 ? -1 : 1);
      else part.run?.();
      return;
    }
    focusTabs(false);
    const clicked = !picking && strip.regions.find(t => inRegion(event, t.region));
    if (clicked) {
      if (clicked.id) chooseTab(clicked.id);
      else stepTab(compactTabStep(clicked, event.x));
      return;
    }
    if (panel) {
      const item = panel.hit(event.x - x0, event.y - top);
      if (item?.target) locate(item.target);
      else if (item?.category) chooseCategory(item.category);
      else if (item?.index !== undefined) openCard(item.index);
      return;
    }
    if (hit?.hit) {
      if ('window' in hit.hit) chooseWindow(hit.hit.window);
      else {selectDay(hit.hit.day); go({...pos, focus: undefined});}
    } else if (hit?.line.replay) replay();
    else if (hit?.line.target) activate(hit.line.target);
  });
  if (tier === 'floor') return <Text wrap="truncate" color={palette.muted}>Widen to 38 columns · Esc Close</Text>;

  if (versions) return <WorkbenchHistory source={versions} width={width} height={height} onClose={onClose} onBack={() => showVersions(undefined)}/>;
  const thumb = panel?.thumb;
  function paint(pane: Viewport, i: number) {
    const item = pane.visible[i];
    const selected = !!item?.target && item.target === focus;
    const over = !!item && hover?.line === item;
    const look = selectionLook({selected, hovered: over, windowColor: accent});
    const bg = item?.expanded ? expandedTint(accent) : undefined;
    return <Box width={pane.width} flexShrink={0}>
      <Box width={pane.width - Number(!!pane.max)} overflow="hidden">
        {item && <Text wrap="truncate" {...(bg && {backgroundColor: bg})}>
          {item.target && <Text color={look.leadColor}>{onTabs || period || dayFocus || item.continuation ? '  ' : look.lead}</Text>}
          <Cells cells={item.cells} accent={accent} hover={over ? hover?.hit : undefined}
            highlight={!!((item.target || item.replay) && (over || (selected && !item.continuation)))}/>
          {item.fold && <Text color={over ? accent : palette.muted}>{foldMarkText(!!item.expanded, over)}</Text>}
        </Text>}
      </Box>
      {pane.thumb[i] && <Text color={pane.thumb[i].color}>{pane.thumb[i].text}</Text>}
    </Box>;
  }
  return <PanelFrame {...frameOptions} title={title} header={heading} tabs={<Text><Cells cells={strip.segments} accent={accent}/></Text>}
    tabLights={tabRowLights(strip)} motion={motion}
    contextFooter={context} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {gap > 0 && <Box height={gap} flexShrink={0}/>}
    {panel ? Array.from({length: rows}, (_, i) => <Box key={i} height={1} flexShrink={0} paddingLeft={panel.inset}>
      <Box width={panel.width}><Text wrap="truncate">{encodeSegs(panel.lines[i] ?? [])}</Text></Box>
      {thumb?.[i - panel.gridY] && <Text color={thumb[i - panel.gridY]!.color}>{thumb[i - panel.gridY]!.text}</Text>}
    </Box>) : Array.from({length: stacked || split ? rows : active.visible.length}, (_, i) =>
      <Box key={i} height={1} flexShrink={0}>
        {stacked && i >= listRows ? paint(right, i - listRows) : paint(active, i)}
        {split && <><Text color={panes.divider!.color}>{' ' + panes.divider!.text + ' '}</Text>{paint(right, i)}</>}
      </Box>)}
  </PanelFrame>;
}
