import type {ActorTelemetryV1, ToolTelemetryV1, TelemetrySummaryV1} from '../runtime/workbench-contracts.js';
import type {ActorWorkbenchSnapshot} from './workbench-model.js';
import {rate, duration, tokens} from './workbench-format.js';
import {row} from './tab-rows.js';

// A denial, a skipped operation and a missing result are not failed executions.
function sample(tool: ToolTelemetryV1) {
  const o = tool.outcomes, errors = o.failed + o.timeout;
  return {errors, n: o.succeeded + errors};
}
function total(tools: readonly ToolTelemetryV1[]) {
  return tools.reduce((sum, t) => {
    const {n, errors} = sample(t);
    return {n: sum.n + n, errors: sum.errors + errors};
  }, {n: 0, errors: 0});
}
const fraction = ({n, errors}: ReturnType<typeof total>) => n ? errors + '/' + n : '—';
export function change(now: ReturnType<typeof total>, before: ReturnType<typeof total>) {
  return (before.n && now.n ? fraction(before) + ' → ' : '') + fraction(now);
}

/** Fixed 0–100% scale. A dot is missing exposure, not an error-free day. */
export function errorStrip(tools: readonly ToolTelemetryV1[], generatedAt: string) {
  const last = Math.floor(Date.parse(generatedAt) / 86_400_000);
  const days = new Map<number, {errors: number; n: number}>();
  for (const t of tools) for (const d of t.daily ?? []) {
    const value = days.get(d.day) ?? {errors: 0, n: 0};
    value.n += d.samples;
    value.errors += d.failed + d.timeout;
    days.set(d.day, value);
  }
  if (![...days.values()].some(d => d.n)) return '';
  return Array.from({length: 7}, (_, i) => {
    const d = days.get(last - 6 + i);
    return !d?.n ? '·' : !d.errors ? '─' : '▁▂▃▄▅▆▇█'[Math.ceil(8 * d.errors / d.n) - 1];
  }).join('');
}

export function growthCard(a: ActorWorkbenchSnapshot, summary?: TelemetrySummaryV1) {
  const t = a.telemetry, previous = a.previousWeek?.tools;
  const tools = Object.values(t?.tools ?? {});
  const now = total(tools), before = total(Object.values(previous ?? {}));
  const strip = summary && errorStrip(tools, summary.generatedAt);
  const issues = tools.map(tool => {
    const current = sample(tool), prior = previous?.[tool.assetId];
    const past = prior ? sample(prior) : {n: 0, errors: 0};
    const improved = current.n && past.n && current.errors * past.n < past.errors * current.n;
    return {tool, current, past, improved, label: change(current, past)};
  }).filter(i => i.current.n && (i.current.errors || i.past.errors));
  issues.sort((a,b) => b.current.errors - a.current.errors || b.past.errors - a.past.errors);
  const better = issues.find(i => i.improved);
  const check = issues.find(i => !i.improved);
  const picks = [...new Set([better, check, ...issues])].filter(i => i !== undefined);
  return {strip, now, before, picks, label: change(now, before)};
}

export function actorCount(id: string, actorId: string, t?: TelemetrySummaryV1) {
  return (t?.assets.skills[id] ?? t?.assets.programs[id] ?? t?.assets.tools[id])?.byActor?.[actorId];
}
export function toolRows(t: ToolTelemetryV1) {
  const o = t.outcomes;
  const estimate = t.resultTokens;
  return [row.field('Calls', t.topLevelNonScriptCalls + ' direct · ' + t.scriptSubCalls + ' in Script'),
    row.field('Outcomes', o.succeeded + ' succeeded · ' + o.failed + ' failed · ' + o.denied + ' denied'),
    row.text(o.unexecuted + ' unexecuted · ' + o.skipped + ' skipped · ' + o.timeout + ' timeout'),
    ...(estimate?.mean !== undefined ? [row.field('Direct results', '~' + tokens(estimate.mean) + ' tokens each · n=' + estimate.samples)] : [])];
}
export function traces(t: ToolTelemetryV1) {
  if (!t.recent?.length) return [];
  return [row.rule('Recent calls · UTC'), ...t.recent.flatMap(record => {
    const time = new Date(record.time).toISOString().slice(0, 19).replace('T', ' ');
    const label = [record.outcome, record.actorId, record.worker && 'worker', record.child && 'in Script',
      record.elapsedMs !== undefined && duration(record.elapsedMs), record.resultTokens !== undefined && '~' + tokens(record.resultTokens) + ' tokens'].filter(Boolean);
    return [row.heading(label.join(' · ')), row.text(record.revision ? time + ' · ' + record.revision.slice(0, 10) : time), row.field('Session', record.sessionId),
      ...(record.activityId ? [row.field('Activity', record.activityId)] : []),
      ...(record.callId ? [row.field(record.child ? 'Script call' : 'Call', record.callId)] : [])];
  })];
}
export function comparison(t?: ToolTelemetryV1) {
  if (!t) return '—';
  const s = sample(t);
  return fraction(s) + (s.n ? ' · ' + rate(s.errors / s.n) : '');
}
