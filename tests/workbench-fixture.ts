import type {ActorWorkbenchSnapshot, TeamWorkbenchSnapshot} from '../src/commands/workbench-model.js';
import type {EvalReportSummaryV1, TelemetrySummaryV1, UsageSummaryV1} from '../src/runtime/workbench-contracts.js';

/** Synthetic summaries only. No filesystem access, task content, runner or model. */
export function workbenchFixture(): TeamWorkbenchSnapshot {
  const usage = (inputTokens: number, estimated: number): UsageSummaryV1 => ({
    inputTokens, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5,
    costs: [{currency: 'USD', estimated, partialCount: 0, zeroCostCount: 0}], unpricedCalls: 1,
  });
  const tool = {public: true, current: true, assetId: 'tool:mcp:demo:render', name: 'render'};
  const program = {assetId: 'program:design/render', name: 'design/render'};
  const skill = {public: true, current: true, assetId: 'skill:project:lighting', name: 'lighting', scope: 'project' as const,
    visibleActors: ['techne'], stale: true, triggerScope: 'src/ui/**'};
  const verification = {status: 'changed_since_check' as const, currentRevision: 'new-revision', verifiedRevision: 'old-revision'};
  const programs = [{...program, installed: true, verification}];
  const generatedAt = '2026-06-03T10:00:00Z';
  const telemetry: TelemetrySummaryV1 = {
    schemaVersion: 1, generatedAt, window: {label: '7d'}, coverage: {sessionsIncluded: 3, sessionsStaleOrPending: 2, missingFields: ['offloads']},
    team: {usage: {...usage(200, 4), costs: [...usage(200, 4).costs, {currency: 'EUR', estimated: 3, partialCount: 1, zeroCostCount: 0}]},
      totalTopLevelNonScriptCalls: 8, totalScriptSubCalls: 4, dispatchFailed: 1, dispatchSucceeded: 3},
    actors: {techne: {actorId: 'techne', usage: usage(100, 2), topLevelNonScriptCalls: 2, scriptBlocks: 1,
      scriptSubCalls: 2, scriptCoverageRate: 0.5, undoCount: 0,
      topTools: [{...tool, count: 2}], topPrograms: [{...program, count: 2}], topSkills: [{...skill, count: 1}]}},
    assets: {
      tools: {[tool.assetId]: {...tool, topLevelNonScriptCalls: 7, scriptSubCalls: 3, byActor: {techne: 2, kalon: 8},
        outcomes: {succeeded: 6, failed: 1, denied: 1, unexecuted: 0, skipped: 1, timeout: 1},
        latency: {boundsVersion: 1, counts: [3, 3, 2, 0, 0, 0, 0, 0, 0, 0], p50Ms: 100, p95Ms: 250, sampleCount: 8}}},
      programs: {[program.assetId]: {...program, verification, returned: 3, threw: 0, blocked: 1, viaAutoma: 2, sessionCount: 2,
        revisions: [{revision: 'old-revision', returned: 3, threw: 0, blocked: 1, viaAutoma: 2, sessionCount: 2}], byActor: {techne: 2, kalon: 2}}},
      skills: {[skill.assetId]: {...skill, activations: 1, byActor: {techne: 1}}},
    },
  };
  const report: EvalReportSummaryV1 = {
    schemaVersion: 1, runId: 'quick-demo', tier: 'quick', startedAt: generatedAt,
    fingerprint: {model: 'model', provider: 'demo', endpointHash: 'a', promptConfigHash: 'b', cliHash: 'c',
      runnerHash: 'd', graderHash: 'e', taskKeys: {T04: 'f', T09: 'g'}, environment: 'fixture', protocol: 'demo'},
    freshBaseline: {source: 'reused', reusedFromRunId: 'baseline-demo', usage: usage(300, 9), meanScore: 70},
    personal: {snapshotDigest: 'a'.repeat(64), meanScore: 80, usage: usage(100, 2),
      importedAssets: [{kind: 'program', ...program, digest: 'b'.repeat(64)}]},
    actualRunUsage: usage(100, 2), deltaScore: 10, replayStatus: 'verified', evidenceRef: 'fixture',
    tasks: ['T04', 'T09'].map(id => ({id, title: 'Sample', taskKey: id, deltaScore: 10,
      fresh: {score: 70, passedChecks: 7, totalChecks: 10}, personal: {score: 80, passedChecks: 8, totalChecks: 10}})),
  };
  const memory = [{scope: 'project' as const, type: 'decision' as const, name: 'layout', reason: 'Readable',
    provenance: 'review', date: '2026-06-01', triggerScope: 'src/**'}];
  const actors = ['logox', 'aletheia', 'techne', 'kalon'].map((actorId, i): ActorWorkbenchSnapshot => ({
    actorId, name: actorId[0]!.toUpperCase() + actorId.slice(1), role: ['Director', 'Scout', 'Builder', 'Aesthete'][i]!,
    model: 'model', state: 'Ready', permissions: 'default', project: '/project', scratchpad: '/scratch/' + actorId,
    rules: 1, script: true, tools: ['Read'], servers: [], archived: 0, memory, highlights: [],
    ...(actorId === 'techne' ? {skills: [skill], programs, telemetry: telemetry.actors.techne!, highlights: ['4 calls · 20.0% cache hit']} :
      {skills: [], programs: []}),
  }));
  return {actors, tools: [tool], programs, partial: false, skills: [skill], memory, telemetry, reports: [report]};
}
