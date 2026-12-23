import type {QueryPage} from '../application-commands.js';
import type {TabRow} from '../runtime/command-surface.js';
import type {ActorTelemetryV1, EvalReportSummaryV1, EvalTaskSideResultV1, LatencyHistogramV1,
  ProgramVerificationV1, TelemetrySummaryV1, UsageSummaryV1} from '../runtime/workbench-contracts.js';
import type {CommandContextDeps} from './command-context.js';
import type {EvalConfirmation, EvalProgress} from './workbench-evals.js';
import {amount, duration, latencyBound, rate, tokens} from './workbench-format.js';
import {capabilityLibrary} from './workbench-activity.js';
import {toolRows} from './workbench-growth.js';
import {row, tabContent} from './tab-rows.js';
import {workbenchSnapshot, type ActorWorkbenchSnapshot, type TeamWorkbenchSnapshot, type WorkbenchMemory,
  type WorkbenchProgram, type WorkbenchSkill, type WorkbenchView} from './workbench-model.js';

export const actorTabs = ['Overview', 'Programs', 'Knowledge', 'Growth'] as const;
export const teamTabs = ['Overview', 'Assets', 'Telemetry', 'Evals'] as const;
export type WorkbenchTarget = {kind: 'actor' | 'asset' | 'fold'; id: string}
  | {kind: 'eval'; id: string; action: 'quick' | 'full' | 'confirm' | 'back' | 'cancel'}
  | {kind: 'eval'; id: string; action: 'replay'; runId: string};
export interface WorkbenchBlock {
  readonly rows: readonly TabRow[];
  readonly narrow?: readonly TabRow[];
  readonly target?: WorkbenchTarget;
  readonly details?: readonly TabRow[];
  readonly warning?: boolean;
}
const section = (...rows: TabRow[]): WorkbenchBlock => ({rows});
const link = (id: string, label: string, warning = false): WorkbenchBlock =>
  ({rows: [row.text(label)], target: {kind: 'asset', id}, warning});
const fold = (id: string, label: string, details: TabRow[], warning = false): WorkbenchBlock =>
  ({rows: [row.text(label)], target: {kind: 'fold', id}, details, warning});
const value = (n?: number) => n ?? '—';
const optional = (label: string, n?: number) => n === undefined ? [] : [row.field(label, n)];
const amounts = (u: UsageSummaryV1) => u.costs.map(amount).join(' · ');
export const cost = (u?: UsageSummaryV1) => u ? [
  ...u.costs.map(b => amount(b) + ' estimated' + (b.partialCount ? ' (' + b.partialCount + ' partial)' : '') +
    (b.zeroCostCount ? ' (' + b.zeroCostCount + ' free)' : '')),
  ...(u.unpricedCalls ? [u.unpricedCalls + ' unpriced'] : []),
].join(' · ') || '—' : '—';
const tokenSplit = (u: UsageSummaryV1) => tokens(u.inputTokens) + ' in · ' + tokens(u.outputTokens) + ' out';
export const hit = (u?: UsageSummaryV1) => u?.inputTokens ? u.cacheReadTokens / u.inputTokens : undefined;
const total = (u: UsageSummaryV1) => u.inputTokens + u.outputTokens;
const metered = (u: UsageSummaryV1) => total(u) > 0 || u.costs.length > 0 || u.unpricedCalls > 0;
function trend(now: number, previous?: number, percentage = false) {
  if (previous === undefined) return '';
  const delta = percentage ? Math.round((now - previous) * 1000) / 10 : now - previous;
  if (!delta) return '';
  return (delta > 0 ? ' ↑' : ' ↓') + (percentage ? Math.abs(delta) + 'pp' : tokens(Math.abs(delta)));
}
function metric(id: string, label: string, primary: string, details: TabRow[], wide = primary): WorkbenchBlock {
  return {rows: [row.field(label, wide)], narrow: [row.field(label, primary)],
    ...(details.length ? {target: {id, kind: 'fold'}, details} : {})};
}
export function usageBlocks(u: UsageSummaryV1, previous?: UsageSummaryV1, context: TabRow[] = []): WorkbenchBlock[] {
  const cache = hit(u), count = total(u);
  const blocks = [metric('tokens', 'Tokens', tokens(count), [row.text(tokenSplit(u)),
    ...(u.reasoningTokens === undefined ? [] : [row.field('Reasoning', tokens(u.reasoningTokens))]), ...context],
    tokens(count) + trend(count, previous && metered(previous) && metered(u) ? total(previous) : undefined))];
  if (cache !== undefined) blocks.push(metric('cache', 'Cache hit', rate(cache),
    [row.text(tokens(u.cacheReadTokens) + ' read · ' + tokens(u.cacheWriteTokens) + ' written')], rate(cache) + trend(cache, hit(previous), true)));
  if (u.costs.length) blocks.push(metric('cost', 'Est. cost', u.costs.length > 1 ? u.costs.length + ' currencies' : amounts(u),
    [row.text(cost(u))], amounts(u)));
  else if (u.unpricedCalls) blocks.push(section(row.field('Unpriced calls', u.unpricedCalls)));
  return blocks;
}
const sessions = (count: number) => count + (count === 1 ? ' session' : ' sessions');
const incompleteHistory = (c: TelemetrySummaryV1['coverage']) => c.missingFields.includes('journal') || c.missingFields.includes('session');
export function coverage({coverage: c}: TelemetrySummaryV1): WorkbenchBlock {
  const n = c.sessionsStaleOrPending, missing = c.missingFields.filter(field => field !== 'journal' && field !== 'session').length;
  const included = sessions(c.sessionsIncluded);
  const updating = incompleteHistory(c) ? 'Partial session history' : n ? 'Updating ' + sessions(n) + '…' : '';
  const absent = missing ? missing + (missing === 1 ? ' field missing' : ' fields missing') : '';
  const line = [included, updating, absent].filter(Boolean).join(' · ');
  return {rows: [row.muted(line)], narrow: [row.muted(updating || [included, absent].filter(Boolean).join(' · '))]};
}
const byActor = (counts?: Readonly<Record<string, number>>) => {
  const entries = Object.entries(counts ?? {}).sort((a, b) => b[1] - a[1]);
  return entries.length ? [row.field('By actor', entries.map(([id, n]) => id + ' ×' + n).join(' · '))] : [];
};
export function latency(h?: LatencyHistogramV1): TabRow[] {
  if (!h?.sampleCount) return [];
  const bounds = [h.p50Ms === undefined ? '' : 'P50 ' + latencyBound(h.p50Ms),
    h.p95Ms === undefined ? '' : 'P95 ' + latencyBound(h.p95Ms)].filter(Boolean);
  return bounds.length ? [row.field('Latency', bounds.join(' / ') + ' · n=' + h.sampleCount)] : [];
}
const statuses = {verified: '✓ verified', unverified: 'unverified', changed_since_check: '! changed since check', unknown: ''};
function programRow(p: WorkbenchProgram): WorkbenchBlock {
  const changed = p.verification.status === 'changed_since_check';
  const label = [p.name, statuses[p.verification.status]].filter(Boolean).join(' · ');
  const block = link(p.assetId, label, changed);
  return changed ? {...block, narrow: [row.text(p.name + ' · ! changed')]} : block;
}
const skillLabel = (s: WorkbenchSkill) => s.name + ' · ' + s.scope + (s.pinned ? ' · pinned' : '') + (s.stale ? ' · stale' : '');
const visibility = (s: WorkbenchSkill) => row.field('Visible to', s.visibleActors.join(', ') || '—');
const verification = (v: ProgramVerificationV1) => [
  ...(v.currentRevision ? [row.field('Current revision', v.currentRevision)] : []),
  ...(v.verifiedRevision ? [row.field('Checked revision', v.verifiedRevision)] : []),
  ...(v.checkDigest ? [row.field('Check digest', v.checkDigest)] : []),
  ...(v.verifiedAt ? [row.field('Checked at', v.verifiedAt)] : []),
  ...(v.verifiedBy ? [row.field('Checked by', v.verifiedBy)] : []),
  ...(v.evidenceRef ? [row.field('Evidence', v.evidenceRef)] : []),
];
const memoryRows = (m: WorkbenchMemory) => [
  row.field(m.name, m.scope + ' · ' + m.type),
  ...(m.reason ? [row.field('Reason', m.reason)] : []),
  ...(m.provenance ? [row.field('Provenance', m.provenance)] : []),
  ...(m.learnedBy ? [row.field('Learned by', m.learnedBy)] : []),
  ...(m.date ? [row.field('Date', m.date)] : []),
  ...(m.triggerScope ? [row.field('Trigger scope', m.triggerScope)] : []),
  ...(m.visibleScope ? [row.field('Visible scope', m.visibleScope)] : []),
  ...(m.visibleActors ? [row.field('Visible to', m.visibleActors.join(', '))] : []),
];
const decision = (m: WorkbenchMemory) => m.type === 'decision' || !!m.reason;
const memoryBlock = (m: WorkbenchMemory) => fold('memory:' + m.scope + ':' + m.name, m.name + ' · ' + m.scope, memoryRows(m));
const empty = () => row.muted('No runs recorded.');
export const loadout = (a: ActorWorkbenchSnapshot) => a.programs.length + ' programs · ' + a.skills.length + ' skills · ' + a.rules + ' rules';

function teamOverview(s: TeamWorkbenchSnapshot): WorkbenchBlock[] {
  const latest = s.reports.filter(r => r.replayStatus === 'verified').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const installed = s.programs.filter(p => p.installed).length + (s.partial ? '+' : '');
  const stale = s.skills.filter(skill => skill.stale).length;
  return [
    {rows: [row.field('Shared', installed + ' project programs · ' + s.skills.length + ' skills · ' + s.memory.length + ' memories')],
      narrow: [row.field('Programs', installed), row.field('Skills', s.skills.length), row.field('Memories', s.memory.length)]},
    section(
      ...(stale ? [row.muted(stale + (stale === 1 ? ' stale skill' : ' stale skills') + ' in Assets')] : []),
      ...(latest ? [row.field('Verified eval', latest.tier + ' · Δ ' + value(latest.deltaScore))] : []),
      row.rule('Roster · last 7 days')),
    ...s.actors.map((a): WorkbenchBlock => ({
      target: {kind: 'actor', id: a.actorId},
      narrow: [row.text(a.name + ' · ' + a.state), row.muted(a.highlights[0] || 'No highlights yet')],
      rows: [row.text(a.name + ' · ' + a.role + ' · ' + a.state + ' · ' + a.model), row.muted(loadout(a)),
        row.muted(a.highlights.slice(0, 2).join(' · ') || 'No highlights yet')],
    })),
  ];
}

export interface WorkbenchAsset {
  id: string;
  name: string;
  kind: 'Program' | 'Skill' | 'Decision' | 'Tool';
  scope: string;
  status: string;
  count?: number | undefined;
  byActor?: Readonly<Record<string, number>> | undefined;
  description?: string | undefined;
  skill?: WorkbenchSkill;
  historical?: boolean;
  scriptShare?: number | undefined;
  usage: TabRow[];
  evidence: TabRow[];
}

/** Keep list metrics, per-actor counts and evidence on the same canonical team asset. */
export function assetGroups(s: TeamWorkbenchSnapshot): {label: string; items: WorkbenchAsset[]}[] {
  const stats = s.telemetry?.assets, decisions = s.memory.filter(decision);
  const callsFor = (id: string) => {
    const tool = stats?.tools[id];
    return tool ? tool.topLevelNonScriptCalls + tool.scriptSubCalls : 0;
  };
  return [
    {label: 'Programs', items: s.programs.map(p => {
      const t = stats?.programs[p.assetId];
      return {kind: 'Program', name: p.name, id: p.assetId, scope: p.installed ? 'project' : 'project history',
        status: t?.threw && p.verification.status !== 'changed_since_check' ? '✗ errors' : statuses[p.verification.status],
        count: t && t.returned + t.threw + t.blocked, byActor: t?.byActor,
        usage: t ? [row.text(t.returned + ' returned · ' + t.threw + ' threw · ' + t.blocked + ' blocked'),
          row.text(t.viaAutoma + ' via Automa · ' + sessions(t.sessionCount)), ...latency(t.latency)] : [],
        evidence: [...(t?.threw && statuses[p.verification.status] ? [row.field('Verification', statuses[p.verification.status])] : []),
          ...verification(p.verification), ...(t?.revisions ?? []).flatMap(r => [row.field('Revision', r.revision),
          row.text(r.returned + ' returned · ' + r.threw + ' threw · ' + r.blocked + ' blocked · ' + r.viaAutoma + ' via Automa · ' + sessions(r.sessionCount))])]};
    })},
    {label: 'Skills', items: s.skills.map(skill => {
      const t = stats?.skills[skill.assetId], origin = t?.provenance;
      return {kind: 'Skill', skill, historical: skill.current === false, description: skill.description, name: skill.name, id: skill.assetId, scope: skill.scope + (skill.pinned ? ' · pinned' : ''),
        status: skill.stale ? '! stale' : '', count: t?.activations, byActor: t?.byActor,
        usage: [...optional('Activations', t?.activations), ...(t?.lastUsedAt ? [row.field('Last used', t.lastUsedAt.slice(0, 16).replace('T', ' ') + ' UTC')] : [])],
        evidence: [visibility(skill), ...(skill.triggerScope ? [row.field('Trigger scope', skill.triggerScope)] : []),
          ...(origin?.reason ? [row.field('Reason', origin.reason)] : []),
          ...(origin?.sourceRef ? [row.field('Provenance', origin.sourceRef)] : []),
          ...(origin?.recordedAt ? [row.field('Date', origin.recordedAt)] : [])]};
    })},
    {label: 'Decisions', items: decisions.map(m => ({
      kind: 'Decision', name: m.name, id: 'memory:' + m.scope + ':' + m.name, scope: m.scope,
      status: '', usage: [], evidence: memoryRows(m).slice(1),
    }))},
    {label: 'Tools', items: [...s.tools].sort((a, b) => callsFor(b.assetId) - callsFor(a.assetId)).map(({name, assetId, description, current}) => {
      const t = stats?.tools[assetId], o = t?.outcomes, count = callsFor(assetId);
      return {kind: 'Tool', historical: current === false, description, name, id: assetId, scope: assetId.startsWith('tool:mcp:') ? 'MCP · ' + assetId.split(':')[2] : 'built-in',
        status: o && (o.failed || o.timeout) ? '✗ errors' : '', count, byActor: t?.byActor,
        scriptShare: t && count ? t.scriptSubCalls / count : undefined,
        usage: t ? [...toolRows(t), ...latency(t.latency)] : [], evidence: []};
    })},
  ];
}

function assets(s: TeamWorkbenchSnapshot): WorkbenchBlock[] {
  return assetGroups(s).flatMap(({label, items}) => [
    section(row.rule(label === 'Tools' ? 'Tools · 7d' : label),
      ...(label === 'Programs' && s.partial ? [row.muted('Partial project listing.')] : []),
      ...(!items.length ? [row.muted('No ' + label.toLowerCase() + ' recorded.')] : [])),
    ...items.map(a => {
      const calls = a.usage[0];
      const info = a.kind === 'Tool' ? calls?.kind === 'field' && calls.value :
        a.kind === 'Program' ? a.status : [a.scope, a.status.replace(/^! /, '')].filter(Boolean).join(' · ');
      return fold(a.id, [a.name, info].filter(Boolean).join(' · '),
        [...(a.description ? [row.text(a.description)] : []), row.field('Asset', a.id), ...a.usage, ...byActor(a.byActor), ...a.evidence,
          ...(a.skill?.revision ? [row.field('SHA-256', a.skill.revision),
            ...optional('This revision', s.telemetry?.assets.skills[a.id]?.byRevision?.[a.skill.revision])] : [])], a.status.startsWith('!'));
    }),
  ]);
}

function dashboard(t?: TelemetrySummaryV1): WorkbenchBlock[] {
  if (!t) return [section(row.muted('No telemetry yet.'))];
  if (!t.coverage.sessionsIncluded) {
    const pending = !incompleteHistory(t.coverage) && t.coverage.sessionsStaleOrPending;
    return [section(row.muted(pending ? 'Indexing ' + sessions(pending) + ' in the background…' : 'No metered sessions in this window yet.')),
      ...(t.coverage.missingFields.length ? [coverage(t)] : [])];
  }
  const team = t.team, direct = team.totalTopLevelNonScriptCalls, subs = team.totalScriptSubCalls;
  return [coverage(t), ...usageBlocks(team.usage), section(row.rule('Execution')),
    {rows: [row.field('Calls', direct + ' direct · ' + subs + ' in Script')],
      narrow: [row.field('Direct', direct), row.field('In Script', subs)]},
    section(...(direct + subs ? [row.field('Script coverage', rate(subs / (direct + subs)))] : [])),
    ...executionDetails(t)];
}

export function executionDetails(t: TelemetrySummaryV1, library = 'Assets'): WorkbenchBlock[] {
  const team = t.team;
  const errors = Object.values(t.assets.tools).filter(tool => tool.outcomes.failed || tool.outcomes.timeout)
    .sort((a, b) => b.outcomes.failed + b.outcomes.timeout - a.outcomes.failed - a.outcomes.timeout).slice(0, 5);
  const stale = Object.values(t.assets.skills).filter(skill => skill.stale);
  return [section(...optional('Dispatch OK', team.dispatchSucceeded), ...optional('Dispatch failed', team.dispatchFailed),
    ...optional('Prosoche', team.prosocheInterventions), row.rule('Top errors')),
    ...errors.map(({name, outcomes: o}) => ({
      rows: [row.field(name, o.failed + ' failed · ' + o.timeout + ' timeout')],
      narrow: [row.field(name, o.failed + o.timeout + ' errors')],
    })),
    section(...(!errors.length ? [row.muted('None reported.')] : []), row.rule('Stale skills')),
    {rows: stale.length ? stale.slice(0, 5).map(skill => row.text(skill.name + ' · ' + skill.scope)) : [row.muted('None reported.')], warning: !!stale.length},
    ...(stale.length > 5 ? [section(row.muted('+' + (stale.length - 5) + ' more in ' + library))] : [])];
}

function evalSide(label: string, side?: EvalTaskSideResultV1): TabRow[] {
  if (!side) return [row.field(label, '—', 'muted')];
  return [row.field(label, value(side.score) + ' · ' + side.passedChecks + '/' + side.totalChecks + ' checks' +
    (side.usage ? ' · ' + cost(side.usage) : '')), ...(side.answerHash ? [row.field('SHA-256', side.answerHash)] : [])];
}
export const taskTitles: Readonly<Record<string, string>> = {
  t02: 'Billing repair', t04: 'Config migration', t06: 'Responsive layout', t09: 'Cross-session shipping',
};
export function evalEvidence(r: EvalReportSummaryV1): TabRow[] {
  const b = r.freshBaseline, reused = b.source === 'reused';
  return [
    row.field('Run', r.runId), row.text(r.startedAt + ' · ' + r.fingerprint.provider + '/' + r.fingerprint.model),
    ...(reused && b.reusedFromRunId ? [row.field('Reused from', b.reusedFromRunId)] : []),
    ...(b.usage ? [row.field(reused ? 'Historical baseline' : 'Paired baseline', cost(b.usage))] : []),
    ...(r.personal.usage ? [row.field('Personal cost', cost(r.personal.usage))] : []),
    row.field('Actual run usage', cost(r.actualRunUsage)), row.text(tokenSplit(r.actualRunUsage)),
    ...r.tasks.flatMap(task => [row.heading(task.id.toUpperCase() + ' · ' + (taskTitles[task.id] ?? task.title) + ' · Δ ' + value(task.deltaScore)),
      ...evalSide('fresh', task.fresh), ...evalSide('personal', task.personal)]),
    row.field('Snapshot SHA-256', r.personal.snapshotDigest), row.heading('Imported assets'),
    ...r.personal.importedAssets.map(a => row.field(a.assetId, a.digest)),
    ...(!r.personal.importedAssets.length ? [row.muted('None imported.')] : [])
  ];
}

function report(r: EvalReportSummaryV1, replay: boolean): WorkbenchBlock[] {
  const b = r.freshBaseline, reused = b.source === 'reused', fresh = reused ? 'fresh*' : 'fresh';
  const title = r.tier === 'quick' ? 'Quick (T04+T09)' : 'Full';
  return [section(row.rule(title), row.field('Replay', r.replayStatus),
    row.field(fresh, value(b.meanScore) + (reused ? ' · reused' : ' · paired')),
    row.field('personal', value(r.personal.meanScore) + (r.deltaScore === undefined ? '' : ' · Δ ' + r.deltaScore))),
    fold('eval:' + r.runId, 'Run details', evalEvidence(r)),
    ...(replay ? [{rows: [row.text('▸ Replay offline')],
      target: {kind: 'eval', action: 'replay', id: 'replay:' + r.runId, runId: r.runId}} as const] : [])];
}

function lastRun(review: EvalConfirmation, snapshot: TeamWorkbenchSnapshot): string {
  if (snapshot.reportsUnavailable) return 'Reports unavailable.';
  // Persisted reports are newest first. The request count covers personal only, even on paired runs.
  const last = snapshot.reports.find(r => r.tier === review.tier && r.fingerprint.provider === review.provider &&
    r.fingerprint.model === review.model);
  if (!last) return 'No previous run';
  const {actualRunUsage: usage, personal: {requests}} = last;
  const spend = usage.unpricedCalls || usage.costs.some(b => b.partialCount) ? cost(usage) : amounts(usage);
  const scope = last.freshBaseline.source === 'paired' ? ' personal' : '';
  return 'Last ' + review.tier + ' run: ' + (spend || '—') +
    (requests === undefined ? '' : ' · ' + requests + scope + (requests === 1 ? ' req' : ' reqs'));
}

export function evalControls(progress: EvalProgress, snapshot: TeamWorkbenchSnapshot, review?: EvalConfirmation): WorkbenchBlock[] {
  const button = (action: 'quick' | 'full' | 'confirm' | 'back' | 'cancel', label: string): WorkbenchBlock =>
    ({target: {kind: 'eval', action, id: 'eval-' + action}, rows: [row.text('▸ ' + label)]});
  if (review && progress.state === 'idle') {
    const {estimate, provider, model, tier, includePrograms} = review;
    const reused = estimate.freshMode === 'reused';
    return [section(row.heading('Isolated · No memory write-back'),
      row.text((tier === 'quick' ? 'Quick' : 'Full') + ' · ' + provider + '/' + model),
      row.field('Tasks', estimate.tasks.map(id => id.toUpperCase()).join(', ')),
      row.text(estimate.tasks.length + ' tasks × ' + (reused ? '1 side (fresh reused)' : '2 sides (paired)')),
      ...(reused && estimate.reusedFreshRunId ? [row.field('Reused from', estimate.reusedFreshRunId)] : []),
      row.text(includePrograms ? 'Includes programs.' : 'Memory and skills only.'),
      row.muted(lastRun(review, snapshot))),
      {rows: [row.text('This sends paid model requests.')], warning: true},
      button('back', 'Back'), button('confirm', 'Confirm and start')];
  }
  const controls: WorkbenchBlock[] = progress.message ? [{rows: [row.text(progress.message)], warning: !!progress.warning}] : [];
  if (progress.state === 'running') controls.push(button('cancel', 'Cancel'));
  if (progress.state === 'idle') controls.push(button('quick', 'Run quick  T04+T09'), button('full', 'Run full   4 tasks'));
  return controls;
}

function growth(t?: ActorTelemetryV1, previous?: ActorTelemetryV1): WorkbenchBlock[] {
  if (!t) return [section(row.muted('No highlights yet'))];
  const context = [...optional('Compactions', t.compactions), ...optional('Offloads', t.offloads),
    ...optional('Rapid same-file rereads', t.rapidSameFileRereads)];
  const efficiency: WorkbenchBlock[] = [];
  const script = t.scriptCoverageRate;
  if (script !== undefined || t.scriptBlocks) {
    const breakdown = t.topLevelNonScriptCalls + ' direct · ' + t.scriptSubCalls + ' in Script';
    const label = script === undefined ? 'Script blocks' : 'Script coverage';
    const primary = script === undefined ? String(t.scriptBlocks) : rate(script);
    efficiency.push(metric('script', label, primary, [row.text(breakdown), row.field('Script blocks', t.scriptBlocks)],
      primary + (script === undefined ? '' : trend(script, previous?.scriptCoverageRate, true))));
  }
  if (t.singleCallStreakCount !== undefined) efficiency.push(metric('streaks', 'Single-call streaks', String(t.singleCallStreakCount),
    [row.muted('≥3 consecutive single-tool turns'), ...optional('Longest', t.longestSingleCallStreak)],
    t.singleCallStreakCount + trend(t.singleCallStreakCount, previous?.singleCallStreakCount)));
  if (t.replayedReasoningTokens !== undefined) efficiency.push(metric('replay', 'Replayed reasoning', tokens(t.replayedReasoningTokens), []));
  if (t.modelWaitMs !== undefined && t.toolMs !== undefined) {
    efficiency.push(metric('time', 'Model wait', duration(t.modelWaitMs), [row.field('Tools', duration(t.toolMs))],
      duration(t.modelWaitMs) + ' · Tools ' + duration(t.toolMs)));
  } else if (t.modelWaitMs !== undefined) efficiency.push(section(row.field('Model wait', duration(t.modelWaitMs))));
  else if (t.toolMs !== undefined) efficiency.push(section(row.field('Tools', duration(t.toolMs))));
  const corrections = [...optional('Interrupts', t.userInterrupts), ...optional('/undo', t.undoCount),
    ...optional('Rework', t.reworkCount), ...optional('Prosoche', t.prosocheInterventions)];
  const blocks = [section(row.rule('Cost · 7d')), ...usageBlocks(t.usage, previous?.usage, context),
    section(row.rule('Efficiency')), ...(efficiency.length ? efficiency : [section(row.muted('None recorded.'))]),
    section(row.rule('Corrections'), ...(corrections.length ? corrections : [row.muted('None recorded.')]))];
  for (const [label, refs] of [['Top tools', t.topTools], ['Top programs', t.topPrograms], ['Top skills', t.topSkills]] as const) {
    if (refs.length) blocks.push(section(row.heading(label)), ...refs.map(ref => link(ref.assetId, ref.name + ' ×' + ref.count +
      (label === 'Top skills' ? ' · ' + ref.assetId.split(':')[1] : ''))));
  }
  return blocks;
}

/** The terminal has a full-width library. Text clients keep one unfolded Knowledge / Assets projection. */
export function capabilityCards(s: TeamWorkbenchSnapshot, actorId: string | null, tab: 'skills' | 'tools', whole = false) {
  const items = capabilityLibrary(s, actorId, tab === 'skills' ? 'skill' : 'tool', whole);
  const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name) || a.assetId.localeCompare(b.assetId));
  return sorted.map((item, i) => {
    const {assetId, name, description, category, public: shared} = item;
    const duplicate = name === sorted[i - 1]?.name || name === sorted[i + 1]?.name;
    const source = assetId.startsWith('tool:mcp:') ? assetId.split(':')[2] : tab === 'skills' ? assetId.split(':')[1] : 'built-in';
    return {id: assetId, owner: 'owner' in item && item.owner || null, category: actorId && tab === 'skills' && shared ? 'Shared' : category || 'Core',
      title: duplicate ? name + ' · ' + source : name,
      description: description?.trim() || 'No description available.'};
  });
}

export function actorBlocks(a: ActorWorkbenchSnapshot, tab: string): WorkbenchBlock[] {
  if (tab === 'growth') return growth(a.telemetry, a.previousWeek);
  if (tab === 'programs') return [
    section(row.rule('Maintained or used'), ...(!a.programs.length ? [row.muted('No programs recorded.')] : [])),
    ...a.programs.map(p => programRow(p)),
    section(row.rule('Recent runs · across sessions'),
      ...(!a.runs ? [row.muted('Run history unavailable.')] : !a.runs.length ? [empty()] : [])),
    ...(a.runs ?? []).map(r => fold('run:' + r.name + ':' + r.revision, r.name + ' · ' + (r.returned + r.threw + r.blocked) + ' runs',
      [row.field('Revision', r.revision), row.text(r.returned + ' returned · ' + r.threw + ' threw · ' + r.blocked + ' blocked · ' +
        r.workers + ' via Automa' + (r.acrossSessions ? ' · returned in multiple sessions' : ''))]))];
  if (tab === 'knowledge' || tab === 'memory') {
    const shared = a.memory.filter(m => !decision(m)), decisions = a.memory.filter(decision);
    return [
      ...(tab === 'memory' ? [] : [section(row.rule('Active skills'), row.muted(a.archived + ' archived · open /skills to manage')),
      ...a.skills.map(skill => ({...link(skill.assetId, skillLabel(skill), !!skill.stale), rows: [row.text(skillLabel(skill)), visibility(skill), ...(skill.description ? [row.text(skill.description)] : []),
        ...(skill.triggerScope ? [row.field('Trigger scope', skill.triggerScope)] : [])]}))]),
      ...(shared.length ? [section(row.rule('Shared memory')), ...shared.map(memoryBlock)] : []),
      ...(decisions.length ? [section(row.rule('Decisions')), ...decisions.map(memoryBlock)] : []),
      section(row.muted('Read-only · open /anamnesis to inspect learned records.'))];
  }
  const environment = [row.field('Project', a.project), row.field('Scratchpad', a.scratchpad),
    row.field('Programs', a.script ? 'Script and Read available' : 'Requires Script and Read'),
    row.rule('MCP · cached inventory'), ...a.servers.map(server => row.field(server.name, server.state + (server.count === undefined ? '' : ' · ' + server.count + ' tools'))),
    row.muted(a.servers.length ? 'Only cached counts are shown.' : 'No servers available.'),
    row.field('Registered tools', a.tools.join(', ') || 'None')];
  return [section(...(tab === 'profile' ? [] : [row.heading(a.name + ' · ' + a.role)]), row.field('Model', a.model)),
    {rows: [row.field('State', a.state + ' · ' + a.permissions + ' permissions'), row.field('Loadout', loadout(a))],
      narrow: [row.field('State', a.state), row.field('Permissions', a.permissions), row.field('Programs', a.programs.length),
        row.field('Skills', a.skills.length), row.field('Rules', a.rules)]},
    tab === 'profile' ? fold('environment:' + a.actorId, 'Environment', environment) : section(row.rule('Environment'), ...environment)];
}

export function workbenchBlocks(view: WorkbenchView, tab: string, summary?: TelemetrySummaryV1,
  progress?: EvalProgress, review?: EvalConfirmation): WorkbenchBlock[] {
  const s = view.snapshot;
  if (!s) return [section(row.muted('Loading project files…'))];
  const status = s.telemetry && (tab === 'growth' || s.telemetry.coverage.sessionsStaleOrPending || s.telemetry.coverage.missingFields.length)
    ? [coverage(s.telemetry)] : [];
  if (view.actorId !== null) {
    const actor = s.actors.find(a => a.actorId === view.actorId);
    if (!actor) throw new Error('Unknown workbench owner');
    return [...status, ...(tab === 'overview' ? [section(row.rule('Recent changes · 7d'), ...(actor.changes ?? []).map(row.bullet))] : []), ...actorBlocks(actor, tab)];
  }
  if (tab === 'assets') return [...status, ...assets(s)];
  if (tab === 'telemetry') return dashboard(summary);
  if (tab === 'evals') {
    if (review && progress?.state === 'idle') return evalControls(progress, s, review);
    return [section(row.heading('Isolated · Read-only snapshot')), ...(progress ? evalControls(progress, s) : []),
      ...(s.reportsUnavailable ? [section(row.muted('Reports unavailable.'))] : s.reports.length
        ? s.reports.flatMap(r => report(r, progress?.state === 'idle')) : [section(empty())])];
  }
  return [...status, ...teamOverview(s)];
}

/** The hub receives the same domain data and an unfolded text projection. */
export function workbenchFrame(actorId: string | null, snapshot?: TeamWorkbenchSnapshot): QueryPage {
  const workbench = {actorId, ...(snapshot ? {snapshot} : {})};
  return {title: 'Workbench · ' + (actorId ?? 'Team'), initialTab: 'overview', workbench,
    tabs: (actorId === null ? teamTabs : actorTabs).map(title => {
      const id = title.toLowerCase();
      const rows = workbenchBlocks(workbench, id, snapshot?.telemetry).flatMap(b => [...b.rows, ...(b.details ?? [])]);
      return {id, title, ...tabContent(rows)};
    })};
}

export async function workbenchPage(deps: CommandContextDeps, actorId: string | null): Promise<QueryPage> {
  return workbenchFrame(actorId, await workbenchSnapshot(deps));
}
