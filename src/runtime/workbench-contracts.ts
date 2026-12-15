/** Frozen v1.1 projections shared by the workbench and the offline evaluation runner. */
export const LATENCY_HISTOGRAM_BOUNDS_V1 = [50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000] as const;

export interface LatencyHistogramV1 {
  readonly boundsVersion: 1;
  readonly counts: readonly number[];
  readonly sampleCount: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
}

export interface CostBucketV1 {
  readonly currency: string;
  readonly estimated: number;
  readonly partialCount: number;
  readonly zeroCostCount: number;
}

export interface UsageSummaryV1 {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheHitRate?: number;
  readonly costs: readonly CostBucketV1[];
  readonly unpricedCalls: number;
}

export interface AssetRefCountV1 {
  readonly assetId: string;
  readonly name: string;
  readonly count: number;
}

export interface ActorTelemetryV1 {
  readonly actorId: string;
  readonly usage: UsageSummaryV1;
  readonly topLevelNonScriptCalls: number;
  readonly scriptBlocks: number;
  readonly scriptSubCalls: number;
  readonly scriptCoverageRate?: number;
  readonly singleCallStreakCount?: number;
  readonly longestSingleCallStreak?: number;
  readonly replayedReasoningTokens?: number;
  readonly modelWaitMs?: number;
  readonly toolMs?: number;
  readonly compactions?: number;
  readonly offloads?: number;
  readonly rapidSameFileRereads?: number;
  readonly undoCount?: number;
  readonly userInterrupts?: number;
  readonly prosocheInterventions?: number;
  readonly reworkCount?: number;
  readonly topTools: readonly AssetRefCountV1[];
  readonly topPrograms: readonly AssetRefCountV1[];
  readonly topSkills: readonly AssetRefCountV1[];
}

export interface ToolTelemetryV1 {
  readonly assetId: string;
  readonly name: string;
  readonly topLevelNonScriptCalls: number;
  readonly scriptSubCalls: number;
  readonly outcomes: {
    readonly succeeded: number;
    readonly failed: number;
    readonly denied: number;
    readonly unexecuted: number;
    readonly skipped: number;
    readonly timeout: number;
  };
  readonly latency: LatencyHistogramV1;
  readonly byActor: Readonly<Record<string, number>>;
}

export interface ProgramRevisionStatsV1 {
  readonly revision: string;
  readonly returned: number;
  readonly threw: number;
  readonly blocked: number;
  readonly viaAutoma: number;
  readonly sessionCount: number;
}

export interface ProgramVerificationV1 {
  readonly status: 'verified' | 'unverified' | 'changed_since_check' | 'unknown';
  readonly verifiedRevision?: string;
  readonly currentRevision?: string;
  readonly checkDigest?: string;
  readonly evidenceRef?: string;
  readonly verifiedAt?: string;
  readonly verifiedBy?: string;
}

export interface ProgramTelemetryV1 {
  readonly assetId: string;
  readonly name: string;
  readonly returned: number;
  readonly threw: number;
  readonly blocked: number;
  readonly viaAutoma: number;
  readonly sessionCount: number;
  readonly revisions: readonly ProgramRevisionStatsV1[];
  readonly byActor?: Readonly<Record<string, number>>;
  readonly verification: ProgramVerificationV1;
  readonly latency?: LatencyHistogramV1;
}

export interface SkillTelemetryV1 {
  readonly assetId: string;
  readonly name: string;
  readonly scope: 'user' | 'project';
  readonly visibleActors: readonly string[];
  readonly triggerScope?: string;
  readonly activations?: number;
  readonly lastUsedAt?: string;
  readonly stale: boolean;
  readonly byActor?: Readonly<Record<string, number>>;
  readonly provenance?: {
    readonly reason?: string;
    readonly sourceRef?: string;
    readonly recordedAt?: string;
  };
}

export interface TelemetryWindowV1 {
  readonly label: 'session' | '7d' | '30d' | 'all' | 'custom';
  readonly from?: string;
  readonly to?: string;
}

export interface TelemetrySummaryV1 {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly window: TelemetryWindowV1;
  readonly coverage: {
    readonly sessionsIncluded: number;
    readonly sessionsStaleOrPending: number;
    readonly missingFields: readonly string[];
  };
  readonly team: {
    readonly usage: UsageSummaryV1;
    readonly totalTopLevelNonScriptCalls: number;
    readonly totalScriptSubCalls: number;
    readonly dispatchSucceeded?: number;
    readonly dispatchFailed?: number;
    readonly prosocheInterventions?: number;
  };
  readonly actors: Readonly<Record<string, ActorTelemetryV1>>;
  readonly assets: {
    readonly tools: Readonly<Record<string, ToolTelemetryV1>>;
    readonly programs: Readonly<Record<string, ProgramTelemetryV1>>;
    readonly skills: Readonly<Record<string, SkillTelemetryV1>>;
  };
}

export interface EvalRunOptionsV1 {
  readonly tier: 'quick' | 'full';
  readonly provider: string;
  readonly model: string;
  readonly endpoint?: string;
  readonly reasoningEffort?: string;
  readonly includePrograms: boolean;
  readonly projectDir?: string;
  readonly userDir?: string;
  readonly seed?: string;
  readonly budget?: string;
}

export interface EvalConditionFingerprintV1 {
  readonly provider: string;
  readonly model: string;
  readonly endpointHash: string;
  readonly reasoningEffort?: string;
  readonly promptConfigHash: string;
  readonly cliHash: string;
  readonly runnerHash: string;
  readonly graderHash: string;
  readonly taskKeys: Readonly<Record<string, string>>;
  readonly seed?: string;
  readonly budget?: string;
  readonly environment: string;
  readonly protocol: string;
}

export interface EvalImportedAssetV1 {
  readonly kind: 'memory' | 'skill' | 'program';
  readonly assetId: string;
  readonly name: string;
  readonly digest: string;
  readonly originRef?: string;
}

export interface EvalTaskSideResultV1 {
  readonly score?: number;
  readonly passedChecks: number;
  readonly totalChecks: number;
  readonly answerHash?: string;
  readonly requests?: number;
  readonly durationMs?: number;
  readonly usage?: UsageSummaryV1;
}

export interface EvalTaskScoreV1 {
  readonly id: string;
  readonly title: string;
  readonly taskKey: string;
  readonly fresh?: EvalTaskSideResultV1;
  readonly personal?: EvalTaskSideResultV1;
  readonly deltaScore?: number;
}

export interface EvalReportSummaryV1 {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly startedAt: string;
  readonly tier: 'quick' | 'full';
  readonly fingerprint: EvalConditionFingerprintV1;
  readonly freshBaseline: {
    readonly source: 'paired' | 'reused';
    readonly reusedFromRunId?: string;
    readonly meanScore?: number;
    readonly usage?: UsageSummaryV1;
  };
  readonly personal: {
    readonly snapshotDigest: string;
    readonly importedAssets: readonly EvalImportedAssetV1[];
    readonly meanScore?: number;
    readonly requests?: number;
    readonly durationMs?: number;
    readonly usage: UsageSummaryV1;
  };
  readonly actualRunUsage: UsageSummaryV1;
  readonly deltaScore?: number;
  readonly replayStatus: 'verified' | 'unverified' | 'mismatch';
  readonly evidenceRef: string;
  readonly tasks: readonly EvalTaskScoreV1[];
}

export interface EvalEstimateV1 {
  readonly estimateFingerprint: string;
  readonly tasks: readonly string[];
  readonly freshMode: 'paired' | 'reused';
  readonly reusedFreshRunId?: string;
  readonly note: string;
}

export interface EvalRunnerControlV1 {
  estimate(options: EvalRunOptionsV1): Promise<EvalEstimateV1>;
  start(options: EvalRunOptionsV1, expectedEstimateFingerprint: string): Promise<{ readonly jobId: string }>;
  status(jobId: string): Promise<{
    readonly state: 'running' | 'completed' | 'failed' | 'cancelled';
    readonly progressText?: string;
    readonly report?: EvalReportSummaryV1;
    readonly error?: string;
  }>;
  cancel(jobId: string): Promise<void>;
  replay(runId: string): Promise<{ readonly ok: boolean; readonly details: readonly string[] }>;
}

export function toolAssetId(name: string, server?: string, tool?: string): string {
  const alias = /^mcp__(.+?)__(.+)$/.exec(name);
  if (alias) return toolAssetId('mcp', alias[1], alias[2]);
  if (name === 'mcp') {
    if (!server || !tool) throw new Error('MCP identity requires both server and tool.');
    return 'tool:mcp:' + server + ':' + tool;
  }
  return 'tool:' + name;
}

export const programAssetId = (name: string): string => 'program:' + name;
export const skillAssetId = (scope: 'user' | 'project', name: string): string => 'skill:' + scope + ':' + name;
