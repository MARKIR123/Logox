import type {QueryPage} from '../application-commands.js';
import type {TabRow} from '../runtime/command-surface.js';
import type {ActorTelemetryV1, EvalReportSummaryV1, EvalTaskSideResultV1, LatencyHistogramV1,
  ProgramVerificationV1, TelemetrySummaryV1, UsageSummaryV1} from '../runtime/workbench-contracts.js';
import type {CommandContextDeps} from './command-context.js';
import {row, tabContent} from './tab-rows.js';
import {workbenchSnapshot, type ActorWorkbenchSnapshot, type TeamWorkbenchSnapshot, type WorkbenchMemory,
  type WorkbenchProgram, type WorkbenchSkill, type WorkbenchView} from './workbench-model.js';

export const actorTabs = ['Overview', 'Programs', 'Knowledge', 'Growth'] as const;
export const teamTabs = ['Overview', 'Assets', 'Telemetry', 'Evals'] as const;
export type WorkbenchTarget = {kind: 'actor' | 'asset' | 'fold'; id: string};
export interface WorkbenchBlock {
  readonly rows: readonly TabRow[];
  readonly target?: WorkbenchTarget;
  readonly details?: readonly TabRow[];
  readonly warning?: boolean;
}
const section = (...rows: TabRow[]): WorkbenchBlock => ({rows});
const link = (id: string, label: string, warning = false): WorkbenchBlock =>
  ({rows: [row.text(label)], target: {kind: 'asset', id}, warning});
const fold = (id: string, label: string, details: TabRow[], warning = false): WorkbenchBlock =>
  ({rows: [row.text(label)], target: {kind: 'fold', id}, details, warning});
const value = (n?: number) => n ?? 'unknown';
const rate = (n?: number) => n === undefined ? 'unknown' : (100 * n).toFixed(1) + '%';
const cost = (usage?: UsageSummaryV1) => !usage ? 'unknown' :
  (usage.costs.map(b => b.currency + ' ' + b.estimated + ' estimated' +
    (b.partialCount ? ' (' + b.partialCount + ' partial)' : '') + (b.zeroCostCount ? ' (' + b.zeroCostCount + ' free)' : '')).join(' · ') || 'unknown') +
  ' · ' + usage.unpricedCalls + ' unpriced';
const usageRows = (u: UsageSummaryV1): TabRow[] => [
  row.field('Tokens', u.inputTokens + ' in · ' + u.outputTokens + ' out · ' + value(u.reasoningTokens) + ' reasoning'),
  row.field('Cache', u.cacheReadTokens + ' read · ' + u.cacheWriteTokens + ' written · ' +
    rate(u.inputTokens ? u.cacheReadTokens / u.inputTokens : undefined) + ' hit'),
  row.field('Costs', cost(u)),
];
const coverage = ({coverage: c}: TelemetrySummaryV1) =>
  row.text('Coverage · ' + c.sessionsIncluded + ' sessions · ' + c.sessionsStaleOrPending + ' pending or stale' +
    (c.missingFields.length ? ' · unknown: ' + c.missingFields.join(', ') : ''));
const byActor = (counts?: Readonly<Record<string, number>>) =>
  row.field('By actor', Object.entries(counts ?? {}).map(([id, n]) => id + ' ×' + n).join(' · ') || 'unknown');
const latency = (h?: LatencyHistogramV1) => row.field('Latency', 'P50 ' + value(h?.p50Ms) + ' / P95 ' + value(h?.p95Ms) + ' ms · n=' + value(h?.sampleCount));
const programLabel = (p: WorkbenchProgram) => p.name + ' · ' + p.verification.status + ' · revision ' + (p.verification.currentRevision?.slice(0, 12) ?? 'unknown');
const skillLabel = (s: WorkbenchSkill) => s.name + ' · ' + s.scope + (s.pinned ? ' · pinned' : '') +
  (s.stale ? ' · stale' : s.stale === undefined ? ' · stale unknown' : '');
const visibility = (s: WorkbenchSkill) => row.field('Visible to', s.visibleActors.join(', ') || 'unknown');
const verification = (v: ProgramVerificationV1) => [
  row.field('Status', v.status), row.field('Current revision', v.currentRevision ?? 'unknown'),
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
const empty = () => row.muted('No runs recorded.');
const loadout = (a: ActorWorkbenchSnapshot) => a.programs.length + ' programs · ' + a.skills.length + ' skills · ' + a.rules + ' rules';

function teamOverview(s: TeamWorkbenchSnapshot): WorkbenchBlock[] {
  const latest = s.reports.filter(r => r.replayStatus === 'verified').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  return [
    section(row.field('Shared', s.programs.filter(p => p.installed).length + (s.partial ? '+' : '') + ' project programs · ' +
      s.skills.length + ' skills · ' + s.memory.length + ' memories'),
      ...(latest ? [row.field('Verified eval', latest.runId + ' · ' + latest.tier + ' · Δ ' + value(latest.deltaScore))] : []),
      row.rule('Roster · last 7 days')),
    ...s.actors.map((a): WorkbenchBlock => ({
      target: {kind: 'actor', id: a.actorId},
      rows: [row.text(a.name + ' · ' + a.role + ' · ' + a.state + ' · ' + a.model), row.muted(loadout(a)),
        row.muted(a.highlights.slice(0, 2).join(' · ') || 'Growth unknown')],
    })),
  ];
}

function assets(s: TeamWorkbenchSnapshot): WorkbenchBlock[] {
  const stats = s.telemetry?.assets, decisions = s.memory.filter(decision);
  return [
    section(row.rule('Tools · 7d')),
    ...s.tools.map(({name, assetId}) => {
      const t = stats?.tools[assetId], o = t?.outcomes;
      return fold(assetId, name + (t ? ' · ' + t.topLevelNonScriptCalls + ' top-level · ' + t.scriptSubCalls + ' Script sub-calls' : ''),
        [row.field('Asset', assetId), ...(o ? [
          row.text(o.succeeded + ' succeeded · ' + o.failed + ' failed · ' + o.denied + ' denied'),
          row.text(o.unexecuted + ' unexecuted · ' + o.skipped + ' skipped · ' + o.timeout + ' timeout'),
        ] : [row.muted('Calls and outcomes unknown')]), latency(t?.latency), byActor(t?.byActor)]);
    }),
    section(row.rule('Programs'), ...(s.partial ? [row.muted('Partial project listing.')] : []), ...(!s.programs.length ? [empty()] : [])),
    ...s.programs.map(p => {
      const t = stats?.programs[p.assetId];
      return fold(p.assetId, programLabel(p), [row.field('Asset', p.assetId), ...verification(p.verification),
        ...(t ? [row.text(t.returned + ' returned · ' + t.threw + ' threw · ' + t.blocked + ' blocked · ' + t.viaAutoma + ' via Automa · ' + t.sessionCount + ' sessions'),
          ...t.revisions.flatMap(r => [row.field('Revision', r.revision),
            row.text(r.returned + ' returned · ' + r.threw + ' threw · ' + r.blocked + ' blocked · ' + r.viaAutoma + ' via Automa · ' + r.sessionCount + ' sessions')])] : [row.muted('Team totals and revisions unknown.')]),
        latency(t?.latency), byActor(t?.byActor)], p.verification.status === 'changed_since_check');
    }),
    section(row.rule('Skills'), ...(!s.skills.length ? [row.muted('No skills listed.')] : [])),
    ...s.skills.map(skill => {
      const t = stats?.skills[skill.assetId], origin = t?.provenance;
      return fold(skill.assetId, skillLabel(skill), [row.field('Asset', skill.assetId), visibility(skill),
        row.field('Activations', value(t?.activations)), byActor(t?.byActor),
        ...(t?.lastUsedAt ? [row.field('Last used', t.lastUsedAt)] : []),
        ...(skill.triggerScope ? [row.field('Trigger scope', skill.triggerScope)] : []),
        ...(origin?.reason ? [row.field('Reason', origin.reason)] : []),
        ...(origin?.sourceRef ? [row.field('Provenance', origin.sourceRef)] : []),
        ...(origin?.recordedAt ? [row.field('Date', origin.recordedAt)] : [])], skill.stale);
    }),
    section(row.rule('Decisions'), ...(!decisions.length ? [row.muted('No decisions recorded.')] : [])),
    ...decisions.map(m => fold('decision:' + m.scope + ':' + m.name, m.name + ' · ' + m.scope, memoryRows(m))),
  ];
}

function dashboard(t?: TelemetrySummaryV1): WorkbenchBlock[] {
  if (!t) return [section(row.muted('Telemetry unknown. No summary available.'))];
  const team = t.team, direct = team.totalTopLevelNonScriptCalls, subs = team.totalScriptSubCalls;
  const errors = Object.values(t.assets.tools).filter(tool => tool.outcomes.failed || tool.outcomes.timeout)
    .sort((a, b) => b.outcomes.failed + b.outcomes.timeout - a.outcomes.failed - a.outcomes.timeout).slice(0, 5);
  const stale = Object.values(t.assets.skills).filter(skill => skill.stale);
  return [{rows: [coverage(t)], warning: !!(t.coverage.sessionsStaleOrPending || t.coverage.missingFields.length)},
    section(...usageRows(team.usage), row.rule('Execution'),
      row.field('Calls', direct + ' top-level non-Script · ' + subs + ' Script sub-calls'),
      row.field('Script coverage', rate(direct + subs ? subs / (direct + subs) : undefined)),
      row.field('Dispatch', value(team.dispatchSucceeded) + ' succeeded · ' + value(team.dispatchFailed) + ' failed'),
      row.field('Prosoche', value(team.prosocheInterventions)), row.rule('Top errors'),
      ...errors.map(tool => row.field(tool.name, tool.outcomes.failed + ' failed · ' + tool.outcomes.timeout + ' timeout')),
      ...(!errors.length ? [row.muted('None reported.')] : []), row.rule('Stale skills')),
    {rows: stale.length ? stale.map(skill => row.text(skill.name + ' · ' + skill.scope)) : [row.muted('None reported.')], warning: !!stale.length}];
}

function evalSide(label: string, side?: EvalTaskSideResultV1): TabRow[] {
  if (!side) return [row.field(label, 'unknown')];
  return [row.field(label, value(side.score) + ' · ' + side.passedChecks + '/' + side.totalChecks + ' checks · ' + cost(side.usage)),
    ...(side.answerHash ? [row.field('SHA-256', side.answerHash)] : [])];
}
function reportRows(r: EvalReportSummaryV1): TabRow[] {
  const b = r.freshBaseline, reused = b.source === 'reused', fresh = reused ? 'fresh*' : 'fresh';
  return [row.rule((r.tier === 'quick' ? 'Quick (T04+T09)' : 'Full') + ' · ' + r.runId), row.field('Replay', r.replayStatus),
    row.text(r.startedAt + ' · ' + r.fingerprint.provider + '/' + r.fingerprint.model),
    row.field(fresh, value(b.meanScore) + (reused ? ' · reused from ' + (b.reusedFromRunId ?? 'unknown') : ' · paired')),
    row.field('personal', value(r.personal.meanScore) + ' · Δ ' + value(r.deltaScore)),
    row.field(reused ? 'Historical baseline' : 'Paired baseline', cost(b.usage)),
    row.field('Personal cost', cost(r.personal.usage)), row.field('Actual run usage', cost(r.actualRunUsage)),
    row.text(r.actualRunUsage.inputTokens + ' in · ' + r.actualRunUsage.outputTokens + ' out'),
    ...r.tasks.flatMap(task => [row.heading(task.id + ' · ' + task.title + ' · Δ ' + value(task.deltaScore)),
      ...evalSide(fresh, task.fresh), ...evalSide('personal', task.personal)]),
    row.field('Snapshot SHA-256', r.personal.snapshotDigest), row.heading('Imported assets'),
    ...r.personal.importedAssets.map(a => row.field(a.assetId, a.digest)),
    ...(!r.personal.importedAssets.length ? [row.muted('None imported.')] : [])];
}

function growth(t?: ActorTelemetryV1): WorkbenchBlock[] {
  if (!t) return [section(row.muted('Growth unknown. No summary available.'))];
  const blocks = [section(row.rule('Usage · 7d'), ...usageRows(t.usage),
    row.field('Top-level non-Script calls', t.topLevelNonScriptCalls),
    row.field('Script', t.scriptBlocks + ' blocks · ' + t.scriptSubCalls + ' sub-calls · ' + rate(t.scriptCoverageRate) + ' coverage'),
    row.field('Single-call streaks', value(t.singleCallStreakCount) + ' · longest ' + value(t.longestSingleCallStreak)),
    row.field('Replayed reasoning tokens', value(t.replayedReasoningTokens)),
    row.field('Model wait (ms)', value(t.modelWaitMs)), row.field('Tools (ms)', value(t.toolMs)),
    row.field('Compactions', value(t.compactions)), row.field('Offloads', value(t.offloads)),
    row.field('Rapid same-file rereads', value(t.rapidSameFileRereads)), row.field('/undo', value(t.undoCount)),
    row.field('User interrupts', value(t.userInterrupts)), row.field('Prosoche', value(t.prosocheInterventions)),
    row.field('Rework', value(t.reworkCount)))];
  for (const [label, refs] of [['Top tools', t.topTools], ['Top programs', t.topPrograms], ['Top skills', t.topSkills]] as const) {
    if (refs.length) blocks.push(section(row.rule(label)), ...refs.map(ref => link(ref.assetId, ref.name + ' ×' + ref.count + ' · ' + ref.assetId)));
  }
  return blocks;
}

function actorBlocks(a: ActorWorkbenchSnapshot, tab: string): WorkbenchBlock[] {
  if (tab === 'growth') return growth(a.telemetry);
  if (tab === 'programs') return [
    section(row.rule('Maintained or used'), ...(!a.programs.length ? [row.muted('No programs recorded.')] : [])),
    ...a.programs.map(p => link(p.assetId, programLabel(p), p.verification.status === 'changed_since_check')),
    section(row.rule('Recent runs · across sessions'), row.muted('Past revisions · one result per Script and revision'),
      ...(!a.runs ? [row.muted('Run history unavailable.')] : !a.runs.length ? [empty()] : []),
      ...(a.runs ?? []).flatMap(r => [row.heading(r.name + ' · ' + r.revision.slice(0, 12)),
        row.text(r.returned + ' returned · ' + r.threw + ' threw · ' + r.blocked + ' blocked · ' + r.workers + ' via Automa' + (r.acrossSessions ? ' · returned in multiple sessions' : ''))]))];
  if (tab === 'knowledge') return [
    section(row.rule('Active skills'), row.muted(a.archived + ' archived · open /skills to manage')),
    ...a.skills.map(skill => ({warning: !!skill.stale, rows: [row.text(skillLabel(skill)), visibility(skill),
      ...(skill.triggerScope ? [row.field('Trigger scope', skill.triggerScope)] : [])]})),
    section(row.rule('Shared memory'), ...a.memory.filter(m => !decision(m)).flatMap(memoryRows),
      row.rule('Decisions'), ...a.memory.filter(decision).flatMap(memoryRows),
      row.muted('Read-only · open /anamnesis to inspect learned records.'))];
  return [section(row.heading(a.name + ' · ' + a.role), row.field('Model', a.model),
    row.field('State', a.state + ' · ' + a.permissions + ' permissions'), row.field('Loadout', loadout(a)),
    row.rule('Recent growth · 7d'), ...(a.highlights.length ? a.highlights.slice(0, 6).map(row.bullet) : [row.muted('Growth unknown')]),
    row.rule('Environment'), row.field('Project', a.project), row.field('Scratchpad', a.scratchpad),
    row.field('Programs', a.script ? 'Script and Read available' : 'Requires Script and Read'),
    row.rule('MCP · cached inventory'), ...a.servers.map(server => row.field(server.name, server.state + (server.count === undefined ? '' : ' · ' + server.count + ' tools'))),
    row.muted(a.servers.length ? 'Only cached counts are shown.' : 'No servers available.'),
    row.field('Registered tools', a.tools.join(', ') || 'None'), row.muted('Snapshot at open. Reopen to refresh.'))];
}

export function workbenchBlocks(view: WorkbenchView, tab: string, summary?: TelemetrySummaryV1): WorkbenchBlock[] {
  const s = view.snapshot;
  if (!s) return [section(row.muted('Loading project files…'))];
  if (view.actorId !== null) {
    const actor = s.actors.find(a => a.actorId === view.actorId);
    if (!actor) throw new Error('Unknown workbench owner');
    return actorBlocks(actor, tab);
  }
  if (tab === 'assets') return assets(s);
  if (tab === 'telemetry') return dashboard(summary);
  if (tab === 'evals') return [section(row.heading('Isolated · Read-only snapshot'),
    ...(s.reportsUnavailable ? [row.muted('Reports unavailable.')] : s.reports.length ? s.reports.flatMap(reportRows) : [empty()]))];
  return teamOverview(s);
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
