import {useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Box, Text, useInput} from 'ink';
import {actorTabs, assetGroups, cost, coverage, evalControls, evalEvidence, executionDetails, hit, loadout, taskTitles,
  teamTabs, usageBlocks, workbenchBlocks, type WorkbenchAsset, type WorkbenchBlock, type WorkbenchTarget} from '../../commands/workbench.js';
import {amount, rate, tokens} from '../../commands/workbench-format.js';
import {row, rowText} from '../../commands/tab-rows.js';
import type {ActorWorkbenchSnapshot, TeamWorkbenchSnapshot, WorkbenchProviders, WorkbenchView} from '../../commands/workbench-model.js';
import type {EvalConfirmation, EvalProgress, WorkbenchEvalActions} from '../../commands/workbench-evals.js';
import type {ActorTelemetryV1, EvalReportSummaryV1, TelemetrySummaryV1} from '../../runtime/workbench-contracts.js';
import {summarizeDailyActivity, telemetryRange} from '../../runtime/telemetry.js';
import {ownerColor, ownerStyle} from '../appearance/actor-style.js';
import {expandedTint} from '../appearance/colors.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {planActivityHeatmap} from '../components/activity-heatmap.js';
import {planGroupHeader} from '../components/group-header.js';
import {planKpiGrid, type KpiItem} from '../components/kpi-grid.js';
import {meterBarSegments} from '../components/meter-bar.js';
import {PanelFrame, footerParts, hitFooter, planPanelFrame, type FooterAction} from '../components/panel-frame.js';
import {SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {planSplitPane, resolvePaneTier, type PaneTier} from '../components/split-pane.js';
import {compactTabStep, tabRow, tabRowLights, type TabRowSegment} from '../components/tab-row.js';
import {inRegion, useAccent, useMouse, usePointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, wrapCells} from '../terminal/text.js';
import {FOLD_MARK_COLS, foldMarkText} from '../timeline/fold-mark.js';
import {tabDisplay} from './tabbed-page.js';

const windows = ['7d', '30d', 'all', 'session'] as const;
type WindowLabel = typeof windows[number];
interface Position {
  actorId: string | null; tab: string; cursor?: string; offset?: number; detail?: boolean; previewOffset?: number;
}
type Target = WorkbenchTarget | {kind: 'dossier'; id: string; asset: WorkbenchAsset}
  | {kind: 'history'; id: string; run: EvalReportSummaryV1} | {kind: 'unused'; id: string};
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
  const compact = ctx.tier === 'compact', lines = [group(ctx, 'ROSTER · 7D', true)];
  for (const a of s.actors) {
    const t = a.telemetry, error = a.state === 'Failed', busy = a.state === 'Running';
    const target = {kind: 'actor', id: a.actorId} as const;
    const description = a.name + ' · ' + a.role + ' · ' + a.state + ' · ' + a.model;
    if (!compact && lines.length > 1) lines.push(line());
    lines.push({target, description, cells: [
      {...cell(error || busy ? '● ' : '  ', error ? palette.error : ctx.accent), fixed: true},
      cell(clipEllipsis(identity(a) + ' · ' + a.role, ctx.width - 4), ownerColor(a.actorId), true),
    ]});
    if (!compact) lines.push({target, description, continuation: true, cells: [muted('  ' + (t
      ? calls(t) + ' calls · ' + percent(hit(t.usage)) + ' cache' : 'No activity recorded'))]});
  }
  if (s.telemetry && (s.telemetry.coverage.sessionsStaleOrPending || s.telemetry.coverage.missingFields.length)) {
    lines.push(line(), ...blockLines([coverage(s.telemetry)], ctx));
  }
  return lines;
}
function actorPreview(a: ActorWorkbenchSnapshot, s: TeamWorkbenchSnapshot, ctx: Layout): Line[] {
  const t = a.telemetry, cache = hit(t?.usage), previous = hit(a.previousWeek?.usage);
  const delta = cache !== undefined && previous !== undefined ? (cache - previous) * 100 : 0;
  const growth = [...(a.changes ?? [])];
  if (Math.abs(delta) >= .05) growth.unshift('Cache ' + (delta > 0 ? '+' : '') + delta.toFixed(1) + ' pts vs last week');
  const top = t ? ranked(ctx, [...t.topPrograms, ...t.topTools, ...t.topSkills], 3) : [];
  const max = Math.max(1, ...s.actors.map(actor => actor.telemetry ? calls(actor.telemetry) : 0));
  return [
    line(clipEllipsis(identity(a) + ' · ' + a.role, ctx.width), ownerColor(a.actorId), true),
    line(clipEllipsis('Model    ' + a.model, ctx.width)), line('Loadout  ' + loadout(a)),
    line(), group(ctx, 'PULSE · 7D'),
    meter(ctx, 'Cache hit', cache, percent(cache), 10, palette.success),
    meter(ctx, 'In Script', t?.scriptCoverageRate, percent(t?.scriptCoverageRate), 10),
    meter(ctx, 'Activity', t && calls(t) / max, t ? calls(t) + ' calls' : '—', 10),
    line(), group(ctx, 'RECENT GROWTH'),
    ...(growth.length ? growth.slice(0, 3).flatMap(text => wrapped(text, ctx.width)) : [line('No recent changes recorded.', palette.muted)]),
    line(), group(ctx, 'TOP LOADOUT'), ...(top.length ? top : [line('No usage recorded.', palette.muted)]),
  ];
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
    if (lines.length && ctx.tier !== 'compact') lines.push(line());
    lines.push(group(ctx, label.toUpperCase(), true, items.length));
    if (partial && label === 'Programs') lines.push(line('Partial project listing.', palette.warning));
    const unused: WorkbenchAsset[] = [];
    for (const a of items) {
      if (a.kind === 'Tool' && a.scope === 'built-in' && !a.count) unused.push(a);
      else entry(a);
    }
    if (unused.length) {
      const open = ctx.expanded.has('unused');
      lines.push({target: {kind: 'unused', id: 'unused'}, cells: [muted('+ ' + unused.length + ' unused built-in tools ' + (open ? '▾' : '▸'))],
        description: 'Built-in tools with no recorded calls in the last 7 days.'});
      if (open) unused.forEach(entry);
    }
  }
  return lines;
}
function dossier(asset: WorkbenchAsset, ctx: Layout): Line[] {
  const actors = ranked(ctx, Object.entries(asset.byActor ?? {}).map(([name, count]) => ({name, count})));
  const rows = (rows: WorkbenchBlock['rows']) => blockLines([{rows}], ctx);
  const details = rows(asset.usage.slice(0, 1));
  if (asset.scriptShare !== undefined) details.push(meter(ctx, 'Script share', asset.scriptShare, rate(asset.scriptShare)));
  details.push(...rows(asset.usage.slice(1)));
  return [
    ...wrapped(asset.name, ctx.width, palette.strong),
    {cells: [cell(asset.kind + '  ', ctx.accent, true), badge(asset.status)]},
    ...rows([row.field('Scope', asset.scope)]),
    ...(asset.kind === 'Decision' ? [] : [line(), group(ctx, 'USAGE · 7D'),
      ...(details.length ? details : [line('No usage recorded.', palette.muted)]),
      line(), group(ctx, 'BY ACTOR'), ...(actors.length ? actors : [line('No breakdown recorded.', palette.muted)])]),
    line(), ...wrapped('id: ' + asset.id, ctx.width, palette.muted), ...rows(asset.evidence),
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

function periodLine(ctx: Layout, window: WindowLabel): Line {
  const cells: Cell[] = [], hits: Hit[] = [];
  const labels = ctx.width >= 47 ? ['Last 7 days', 'Last 30 days', 'All time', 'Session'] : ['7d', '30d', 'All', 'Session'];
  let x = 0;
  windows.forEach((id, i) => {
    if (i) {cells.push(muted(' · ')); x += 3;}
    const label = labels[i]!;
    hits.push({window: id, region: {y: 0, x0: x, x1: x + label.length}});
    cells.push(id === window ? cell(label, ctx.accent, true) : muted(label));
    x += label.length;
  });
  return {cells, hits};
}
function telemetryLines(s: TeamWorkbenchSnapshot, ctx: Layout, window: WindowLabel, summary: TelemetrySummaryV1 | undefined,
  loading: boolean, selectedDay?: number): Line[] {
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
  lines.push(periodLine(ctx, window));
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
  lines.push(...blockLines(executionDetails(summary), ctx));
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
export function WorkbenchPage({view, telemetry, evals, width, height, motion = true, onClose}: {
  view: WorkbenchView; telemetry?: WorkbenchProviders['telemetry']; width: number; height: number; motion?: boolean; onClose(): void;
  evals?: WorkbenchEvalActions | undefined;
}) {
  const [pos, go] = useState<Position>({actorId: view.actorId, tab: 'overview'});
  const [parent, saveParent] = useState<Position>({actorId: null, tab: 'overview'});
  const [origin, saveOrigin] = useState<Position>();
  const [menu, showMenu] = useState<number>();
  const [expanded, expand] = useState<ReadonlySet<string>>(new Set());
  const [window, setWindow] = useState<WindowLabel>('7d');
  const [summaries, setSummaries] = useState<Partial<Record<WindowLabel, TelemetrySummaryV1 | null>>>({});
  const requested = useRef(new Set<WindowLabel>());
  const progress = useSyncExternalStore(evals?.subscribe ?? noSubscription, evals?.snapshot ?? noProgress);
  const [estimate, setReview] = useState<EvalConfirmation>();
  const review = estimate?.ready === progress ? estimate : undefined;
  const estimateRequest = useRef(0);
  const {actorId, tab} = pos, team = actorId === null, picking = menu !== undefined;
  const snapshot = view.snapshot, actors = snapshot?.actors ?? [];
  const owner = actors.findIndex(a => a.actorId === actorId);
  const accent = useAccent(), pointer = usePointer();
  const [day, selectDay] = useState<number>();
  const [keyboard, setKeyboard] = useState(false);
  const tier = resolvePaneTier(width, height), calendar = tab === 'telemetry';
  const master = team && !calendar && !review && !!snapshot;
  const detail = master && !!pos.detail && tier !== 'split';
  const panes = planSplitPane({columns: width, rows: height, mode: 'preview', focus: detail ? 'right' : 'left',
    minLeft: 34, maxLeft: 39});
  const split = master && !!panes.divider;
  const frameOptions = {width, height, tabDivider: true, tabs: true, contextFooter: ' ', onClose,
    ...(!team || detail || origin || review ? {onBack: () => back(), backLabel: picking ? 'Back' : origin?.actorId ?? 'Team'} : {})};
  const frame = planPanelFrame(frameOptions);
  const {columns, padding: x0} = frame;
  const gap = height >= 20 ? 1 : 0, top = frame.bodyY + gap, rows = Math.max(1, frame.bodyHeight - gap);
  const leftWidth = split ? panes.left!.x1 - x0 : columns;
  const rightWidth = split ? width - panes.right!.x0 - x0 : columns;
  const rightX = split ? panes.right!.x0 : x0;
  const tabs = (team ? teamTabs : actorTabs).map(label => ({id: label.toLowerCase(), label}));
  const chooseTab = (id: string) => {
    if (id !== tab) {
      estimateRequest.current++;
      setReview(undefined);
      go({actorId, tab: id});
      if (team) saveOrigin(undefined);
    }
    showMenu(undefined);
  };
  const stepTab = (step: number) => chooseTab(tabs[(tabs.findIndex(t => t.id === tab) + tabs.length + step) % tabs.length]!.id);
  const chooseWindow = (label: WindowLabel) => {
    setWindow(label);
    go({actorId, tab});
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
  const groups = useMemo(() => snapshot && tab === 'assets' ? assetGroups(snapshot) : [], [snapshot, tab]);
  const lines = useMemo(() => planLines({width: leftWidth, accent, tier, expanded}, rows, ctx => {
    if (picking && snapshot) return roster(snapshot, ctx);
    if (snapshot && team) {
      if (tab === 'overview') return roster(snapshot, ctx);
      if (tab === 'assets') return assetList(groups, snapshot.partial, ctx);
      if (calendar) return telemetryLines(snapshot, ctx, window, summary, loading, day);
      if (!review) return evalList(snapshot, ctx, progress);
    }
    return blockLines(workbenchBlocks({...view, actorId}, tab, summary, progress, review), ctx, actors[owner]?.telemetry);
  }), [leftWidth, accent, tier, expanded, rows, picking, snapshot, team, tab, groups, calendar, window, summary,
    loading, day, review, progress, view, actorId, actors, owner]);
  const targets = useMemo(() => lines.flatMap((line, start) =>
    line.target && !line.continuation ? [{target: line.target, start}] : []), [lines]);
  const current = picking ? targets[menu] : targets.find(t => t.target.id === pos.cursor) ?? targets[0];
  const focus = current?.target;
  const left = viewport(lines, rows, leftWidth, picking ? (current?.start ?? 0) - Math.floor(rows / 2) :
    pos.offset ?? (pos.cursor ? (current?.start ?? 0) - 1 : 0));
  const {offset} = left;
  const run = focus?.kind === 'history' ? focus.run : undefined;
  const canReplay = !!run && !!evals && progress?.state === 'idle';
  const preview = useMemo(() => planLines({width: rightWidth, accent, tier, expanded}, rows, ctx => {
    if (!snapshot || (!split && !detail)) return [];
    if (focus?.kind === 'actor') {
      const actor = snapshot.actors.find(a => a.actorId === focus.id);
      return actor ? actorPreview(actor, snapshot, ctx) : [];
    }
    if (focus?.kind === 'dossier') return dossier(focus.asset, ctx);
    if (focus?.kind === 'unused') return [group(ctx, 'BUILT-IN TOOLS'), line('No calls recorded in the last 7 days.')];
    const shown = run ?? snapshot.reports[0];
    return shown && !snapshot.reportsUnavailable ? runPreview(shown, snapshot, ctx, canReplay) : [];
  }), [rightWidth, accent, tier, expanded, rows, snapshot, split, detail, focus, run, canReplay]);
  const right = viewport(preview, rows, rightWidth, pos.previewOffset ?? 0);
  const dayHits = useMemo(() => calendar ? lines.flatMap((l, index) =>
    l.hits?.flatMap(h => 'day' in h ? [{...h, index}] : []) ?? []) : [], [calendar, lines]);
  const selected = dayHits.find(h => h.day === day);
  const visible = (index: number) => index >= offset && index < offset + rows;
  const browsingDays = dayHits.some(h => visible(h.index));
  const scrollPreview = (n: number) => go({...pos, previewOffset: Math.max(0, Math.min(n, right.max))});
  const scroll = (n: number) => {
    const next = Math.max(0, Math.min(n, left.max));
    const shown = targets.filter(t => t.start >= next && t.start < next + rows);
    const chosen = n > offset ? shown.at(-1) : shown[0];
    go({actorId, tab, offset: next, ...(chosen && !review && {cursor: chosen.target.id})});
  };
  const move = (step: number) => {
    if (detail) return scrollPreview(right.offset + step);
    if (picking) return showMenu(Math.max(0, Math.min(actors.length - 1, menu + step)));
    if (browsingDays) {
      const start = Math.min(...dayHits.map(h => h.day)), end = Math.max(...dayHits.map(h => h.day));
      if (step > 0 && selected?.day === end) return scroll(dayHits.at(-1)!.index + 1);
      const nextDay = Math.min(end, Math.max(start, (selected?.day ?? end) + step));
      const next = dayHits.find(h => h.day === nextDay)!;
      selectDay(next.day);
      go({...pos, offset: Math.max(0, next.index - rows + 1)});
      return;
    }
    if (!current || calendar || (step < 0 && current === targets[0]) || (step > 0 && current === targets.at(-1))) {
      return go({...pos, offset: Math.max(0, Math.min(left.max, offset + step))});
    }
    const next = targets[targets.indexOf(current) + step]!;
    const end = next.start + Number(lines[next.start + 1]?.continuation === true);
    go({actorId, tab, cursor: next.target.id, offset: Math.min(next.start, Math.max(offset, end - rows + 1))});
  };
  const switchActor = (id: string) => {
    showMenu(undefined);
    go({actorId: id, tab: team ? 'overview' : tab});
  };
  const stepActor = (delta: number) => {
    if (actors.length) switchActor(actors[(owner + actors.length + delta) % actors.length]!.actorId);
  };
  const toggleMenu = () => showMenu(picking || owner < 0 ? undefined : owner);
  function back() {
    estimateRequest.current++;
    if (review) {setReview(undefined); go({actorId, tab, cursor: 'eval-' + review.tier});}
    else if (picking) showMenu(undefined);
    else if (origin) {go(origin); saveOrigin(undefined);}
    else if (detail) go({actorId, tab, offset, ...(focus && {cursor: focus.id})});
    else if (!team) go(parent);
    else onClose();
  }
  function replay() {
    if (canReplay) void evals.replay(run.runId);
  }
  function activate(target: Target) {
    const here = {actorId, tab, cursor: target.id, offset};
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
    } else if (target.kind === 'asset') {
      saveOrigin(here);
      if (target.id.startsWith('tool:') && !snapshot?.telemetry?.assets.tools[target.id]) expand(new Set([...expanded, 'unused']));
      go({actorId: null, tab: 'assets', cursor: target.id, detail: true});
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
    if (detail) return;
    if (split && right.max && (focus?.kind === 'history' || focus?.kind === 'dossier')) {
      return scrollPreview(right.offset === right.max ? 0 : right.offset + rows);
    }
    if (current && (visible(current.start) || calendar)) activate(current.target);
    else if (current) go({...pos, offset: Math.max(0, current.start - rows + 1)});
  };
  const strip = tabRow({tabs, active: tab, width: columns, windowColor: accent, x0, y: frame.bodyY - 2, pointer});
  const title = 'Workbench · ' + (team ? 'Team' : actors[owner]?.name ?? actorId);
  const latest = snapshot?.reports[0];
  const totals = snapshot && team && tab === 'overview' ? snapshot.programs.filter(p => p.installed).length +
    (snapshot.partial ? '+' : '') + ' programs · ' + snapshot.skills.length + ' skills' : '';
  const summaryText = totals && latest ? totals + ' · Eval ' + score(latest.personal.meanScore) + ' (' + delta(latest.deltaScore) + ')' : totals;
  const room = frame.titleWidth - displayWidth(title) - 2;
  const extra = [summaryText, totals].find(text => text && displayWidth(text) <= room) ?? '';
  const heading = <Text wrap="truncate"><Text color={palette.strong} bold>{pad(title, frame.titleWidth - displayWidth(extra))}</Text>
    <Text color={palette.muted}>{extra}</Text></Text>;
  const active = detail ? right : left;
  function hitAt(x: number, y: number) {
    const pane = split && x >= rightX ? right : active;
    const local = x - (pane === right ? rightX : x0);
    if (local < 0 || local >= pane.width - Number(!!pane.max)) return;
    const line = pane.visible[y - top];
    if (!line) return;
    const hit = line.hits?.find(h => local >= h.region.x0 && local < h.region.x1);
    if (line.replay || line.target?.kind === 'eval') {
      const start = line.replay ? 0 : 2;
      if (local < start || local >= start + line.cells.reduce((n, part) => n + displayWidth(part.text), 0)) return;
    }
    return {line, hit};
  }
  const hover = pointer && !keyboard ? hitAt(pointer.x, pointer.y) : undefined;
  const context = detail && run && progress?.message ? progress.message :
    hover?.hit && 'day' in hover.hit ? hover.hit.description : calendar ?
    selected?.description ?? (dayHits.length ? 'Select a UTC day to inspect activity across sessions.' : 'Usage in the selected window.') :
    review ? 'Review the estimate before starting paid model requests.' :
    hover?.line.description ?? (current && lines[current.start]?.description) ??
      (team ? progress?.message ?? 'Select an item to inspect it.' : actors[owner]?.role ?? 'Choose an actor.');
  const actions: FooterAction[] = [];
  actions.push({label: browsingDays ? '↑↓ Day' : detail || !focus || calendar ? '↑↓ Scroll' : '↑↓ Select', run: () => move(1)});
  if (calendar) actions.push({label: '[ ] Window', run: () => stepWindow(1)});
  if (!team && !picking && tier === 'compact') actions.push({label: 'a Actors', run: toggleMenu});
  const previewRow = split && (focus?.kind === 'history' || focus?.kind === 'dossier');
  if (focus && !detail && (!previewRow || right.max)) {
    const label = focus.kind === 'fold' || focus.kind === 'unused' ? (expanded.has(focus.id) ? 'Fold' : 'Expand') :
      focus.kind === 'eval' ? 'Choose' : previewRow ? (right.offset === right.max ? 'Top' : 'More') : 'Open';
    actions.push({label: 'Enter ' + label, run: enter});
  }
  if (canReplay) actions.push({label: 'r Replay', run: replay});
  if (!team && !picking && tier !== 'compact') actions.push({label: 'a Actors', run: toggleMenu});
  if (!picking) actions.push({label: 'Tab/Shift+Tab Tabs', run: () => stepTab(1)});
  const exit = {label: frameOptions.onBack ? 'Esc Back' : 'Esc Close', run: back};
  const labels = () => [...actions, exit].map(a => a.label).join(' · ');
  while (actions.length && displayWidth(labels()) > columns) actions.pop();
  const footer = labels();
  const parts = footerParts(footer, [...actions, exit], width, 0, height, false, frameOptions);
  useInput((input, key) => {
    if (key.ctrl || key.eventType === 'release') return;
    setKeyboard(true);
    if (tier === 'floor') {if (key.escape || key.leftArrow) onClose(); return;}
    if (key.escape || key.leftArrow) back();
    else if (key.return || key.rightArrow || input === ' ') enter();
    else if (!team && input === 'a') toggleMenu();
    else if (input === 'r') replay();
    else if (key.upArrow || key.downArrow) move(key.upArrow ? -1 : 1);
    else if (key.tab) stepTab(key.shift ? -1 : 1);
    else if (input === '[' || input === ']') {
      const step = input === '[' ? -1 : 1;
      if (calendar) stepWindow(step); else if (!team) stepActor(step);
    } else if (key.pageDown || key.pageUp) {
      const n = key.pageDown ? rows : -rows;
      if (detail || (split && right.max)) scrollPreview(right.offset + n);
      else scroll(offset + n);
    } else if (key.home || key.end) {
      if (detail) scrollPreview(key.home ? 0 : right.max);
      else scroll(key.home ? 0 : left.max);
    }
  });
  useMouse(event => {
    if (tier === 'floor') {
      if (event.action === 'press' && event.button === 0 && event.y === 0) onClose();
      return;
    }
    setKeyboard(false);
    const hit = hitAt(event.x, event.y);
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      const step = event.action === 'wheel_up' ? -1 : 1;
      if (event.y === frame.bodyY - 2) stepTab(step);
      else if (hit?.hit && 'window' in hit.hit) stepWindow(step);
      else if (detail || (split && event.x >= rightX)) scrollPreview(right.offset + step * 3);
      else if (picking || review || master) move(step);
      else scroll(offset + step * 3);
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const part = hitFooter(parts, event);
    if (part?.region) {
      const x = event.x - part.region.x0;
      if (part.text.startsWith('↑↓')) move(x === 0 ? -1 : 1);
      else if (part.text.startsWith('Tab/')) stepTab(x >= 4 && x < 13 ? -1 : 1);
      else if (part.text.startsWith('[ ]')) stepWindow(x === 0 ? -1 : 1);
      else part.run?.();
      return;
    }
    const clicked = strip.regions.find(t => inRegion(event, t.region));
    if (clicked) {
      if (clicked.id) chooseTab(clicked.id);
      else stepTab(compactTabStep(clicked, event.x));
      return;
    }
    if (hit?.hit) {
      if ('window' in hit.hit) chooseWindow(hit.hit.window);
      else selectDay(hit.hit.day);
    } else if (hit?.line.replay) replay();
    else if (hit?.line.target) activate(hit.line.target);
  });
  if (tier === 'floor') return <Text wrap="truncate" color={palette.muted}>Widen to 38 columns · Esc Close</Text>;

  function paint(pane: Viewport, i: number) {
    const item = pane.visible[i];
    const selected = !!item?.target && item.target === focus;
    const over = !!item && hover?.line === item;
    const look = selectionLook({selected, hovered: over, windowColor: accent});
    const bg = item?.expanded ? expandedTint(accent) : undefined;
    return <Box width={pane.width} flexShrink={0}>
      <Box width={pane.width - Number(!!pane.max)} overflow="hidden">
        {item && <Text wrap="truncate" {...(bg && {backgroundColor: bg})}>
          {item.target && <Text color={look.leadColor}>{item.continuation ? '  ' : look.lead}</Text>}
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
    {Array.from({length: Math.min(rows, Math.max(active.visible.length, split ? right.visible.length : 0))}, (_, i) =>
      <Box key={i} height={1} flexShrink={0}>
        {paint(active, i)}
        {split && <><Text color={panes.divider!.color}>{' ' + panes.divider!.text + ' '}</Text>{paint(right, i)}</>}
      </Box>)}
  </PanelFrame>;
}
