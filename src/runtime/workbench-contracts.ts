/** Frozen v1.1 projections shared by the workbench and the offline evaluation runner. */
export const LATENCY_HISTOGRAM_BOUNDS_V1 = [50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000] as const;

export interface LatencyHistogramV1 {
  readonly boundsVersion: 1;
  readonly counts: readonly number[];          // length = LATENCY_HISTOGRAM_BOUNDS_V1.length + 1
  readonly sampleCount: number;                // 仅计已结束的同类调用
  readonly p50Ms?: number;
  readonly p95Ms?: number;
}

export interface CostBucketV1 {
  readonly currency: string;
  readonly estimated: number;                  // UsageRecord 无实付金额与币种，由 costOf() 重算均属 estimated
  readonly partialCount: number;               // 缺失 cache 费率按 input 折算的记录数
  readonly zeroCostCount: number;
}

export interface UsageSummaryV1 {
  readonly inputTokens: number;                // turnUsageSchema.input 已包含缓存
  readonly outputTokens: number;
  readonly reasoningTokens?: number;           // 缺字段时 undefined
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** ΣcacheRead / Σinput（严禁对单次百分比求平均）；input=0 时 undefined */
  readonly cacheHitRate?: number;
  readonly costs: readonly CostBucketV1[];
  readonly unpricedCalls: number;              // 未知币种/无价目表的调用次数，放在 usage 层
}

export interface AssetRefCountV1 {
  readonly assetId: string;                    // 与 assets.* 主键完全一致
  readonly name: string;
  readonly count: number;
}

export interface ActorTelemetryV1 {
  readonly actorId: string;
  readonly usage: UsageSummaryV1;
  readonly topLevelNonScriptCalls: number;     // 顶层普通工具调用（不含 Script 父项）
  readonly scriptBlocks: number;
  readonly scriptSubCalls: number;
  /** scriptSubCalls / (scriptSubCalls + topLevelNonScriptCalls) */
  readonly scriptCoverageRate?: number;
  /** 连续 ≥3 个“仅发出 1 次工具调用”的回合算 1 段 */
  readonly singleCallStreakCount?: number;
  readonly longestSingleCallStreak?: number;
  readonly replayedReasoningTokens?: number;
  readonly modelWaitMs?: number;
  readonly toolMs?: number;
  readonly compactions?: number;               // 仅来自显式结构化事件；无事件时 undefined
  readonly offloads?: number;
  readonly rapidSameFileRereads?: number;      // 客观线索，不直接判定浪费
  readonly undoCount?: number;                 // 成功 /undo 事件
  readonly userInterrupts?: number;
  readonly prosocheInterventions?: number;
  readonly reworkCount?: number;               // 仅来自运行时显式标记；无证据时 undefined
  /** Windowed actor-only projections. No cross-actor outcomes or averages. */
  readonly daily?: readonly TelemetryDailyPointV1[];
  readonly tools?: Readonly<Record<string, ToolTelemetryV1>>;
  readonly topTools: readonly AssetRefCountV1[];
  readonly topPrograms: readonly AssetRefCountV1[];
  readonly topSkills: readonly AssetRefCountV1[];
}

export interface ToolDayV1 {
  readonly day: number;
  readonly calls: number;
  readonly samples: number; // succeeded + failed + timeout
  readonly failed: number;
  readonly timeout: number;
}

export interface ToolTraceV1 {
  readonly revision?: string | undefined;
  readonly time: number;
  readonly sessionId: string;
  readonly actorId: string;
  readonly child: boolean;
  readonly worker?: boolean | undefined;
  readonly outcome: keyof ToolTelemetryV1['outcomes'];
  readonly elapsedMs?: number | undefined;
  readonly resultTokens?: number | undefined;
  /** The outer Script call for child rows. Worker calls have no timeline target. */
  readonly callId?: string | undefined;
  readonly activityId?: string | undefined;
}

export interface ToolTelemetryV1 {
  readonly daily?: readonly ToolDayV1[];
  readonly recent?: readonly ToolTraceV1[];
  /** Estimated text in settled, executed, non-Script top-level receipts. Not billed tokens. */
  readonly resultTokens?: {readonly samples: number; readonly total: number; readonly mean?: number};
  readonly assetId: string;                    // "tool:<name>" 或 "tool:mcp:<server>:<tool>"
  readonly name: string;
  readonly topLevelNonScriptCalls: number;     // 与 scriptSubCalls 分列，不混加
  readonly scriptSubCalls: number;
  readonly outcomes: {
    readonly succeeded: number;
    readonly failed: number;
    readonly denied: number;                   // 以 step 终态为准，暂停+拒绝不重复计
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
  readonly currentRevision?: string;           // 读页时按需比对当前内容摘要
  readonly checkDigest?: string;
  readonly evidenceRef?: string;
  readonly verifiedAt?: string;
  readonly verifiedBy?: string;
}

export interface ProgramTelemetryV1 {
  readonly assetId: string;                    // "program:<name>"
  readonly name: string;
  readonly returned: number;
  readonly threw: number;
  readonly blocked: number;                    // 与 ProgramRun outcome (returned/threw/blocked) 一致
  readonly viaAutoma: number;
  readonly sessionCount: number;
  readonly revisions: readonly ProgramRevisionStatsV1[];
  readonly byActor?: Readonly<Record<string, number>>;
  readonly verification: ProgramVerificationV1;
  readonly latency?: LatencyHistogramV1;
}

export interface SkillTelemetryV1 {
  readonly assetId: string;                    // "skill:<built-in|user|project>:<name>"
  readonly name: string;
  readonly scope: 'built-in' | 'user' | 'project';
  /** Distinct activities per known revision; one activity may load several versions. */
  readonly byRevision?: Readonly<Record<string, number>>;
  /** Activities with an unversioned read; may overlap known versions. */
  readonly unknownRevision?: number;
  /** Only directly observed pairs. The key 'unknown' has the same meaning as unknownRevision. */
  readonly byActorRevision?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Most distinct sessions with a single known revision per actor, never the sum of revisions. */
  readonly repeatSessions?: Readonly<Record<string, number>>;
  readonly visibleActors: readonly string[];   // 可见角色另列
  readonly triggerScope?: string;              // 如 src/tui/**
  readonly activations?: number;               // 来源：SkillUsage + Skill 工具加载 + skill 文件 Read 去重
  readonly lastUsedAt?: string;
  readonly stale: boolean;
  /** 仅在带 actorId 的去重激活事实可用时填充，否则 undefined（禁止伪造） */
  readonly byActor?: Readonly<Record<string, number>>;
  readonly provenance?: {
    readonly reason?: string;
    readonly sourceRef?: string;
    readonly recordedAt?: string;
  };
}

export interface TelemetryWindowV1 {
  readonly label: 'session' | '7d' | '30d' | 'all' | 'custom';
  readonly from?: string;                      // ISO-8601
  readonly to?: string;
}

export interface TelemetryDailyPointV1 {
  readonly day: number;                       // UTC 日序号，Math.floor(time / 86_400_000)
  readonly calls: number;                     // 普通工具调用 + Script 子调用
  readonly tokens: number;                    // 输入 + 输出，缓存和推理不重复计入
  readonly sessions: number;                  // 当天有记录的不同会话数
}

/** UTC activity in the last 98 days, independent of the seven-day KPI window. */
export interface CapabilityDayV1 {
  readonly day: number;
  readonly assetId: string;
  readonly actorId?: string;
  readonly count: number;
  readonly errors: number;
  /** One skill activation may observe multiple revisions. Never sum this to get count. */
  readonly revisions?: Readonly<Record<string, number>>;
}

export interface TelemetrySummaryV1 {
  readonly capabilityDays?: readonly CapabilityDayV1[];
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly window: TelemetryWindowV1;
  /** 已加载会话的全部已知日期，按 UTC 日序号升序排列，不受 KPI 窗口裁剪。 */
  readonly daily?: readonly TelemetryDailyPointV1[];
  readonly coverage: {
    readonly sessionsIncluded: number;
    readonly sessionsStaleOrPending: number;
    /** 仅用于标注字段确实不存在（展示为 unknown），严禁为旧账本写迁移或回退读取器 */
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
  readonly tier: 'quick' | 'full';             // quick = T04+T09; full = T02+T04+T06+T09
  readonly provider: string;
  readonly model: string;
  readonly endpoint?: string;
  readonly contextWindow?: number;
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
  readonly usage?: UsageSummaryV1;             // 区分历史 fresh 基准成本与本次实耗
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
    readonly reusedFromRunId?: string;         // 仅允许复用完整成功且校验通过的历史 fresh
    readonly meanScore?: number;
    readonly usage?: UsageSummaryV1;           // 历史基准成本单独列明
  };
  readonly personal: {
    readonly snapshotDigest: string;
    readonly importedAssets: readonly EvalImportedAssetV1[];
    readonly meanScore?: number;
    readonly requests?: number;
    readonly durationMs?: number;
    readonly usage: UsageSummaryV1;            // 统一 costs: CostBucketV1[] + unpricedCalls
  };
  readonly actualRunUsage: UsageSummaryV1;     // 本次真实花费（复用 fresh 时不含历史基准花费）
  readonly deltaScore?: number;
  readonly replayStatus: 'verified' | 'unverified' | 'mismatch';
  readonly evidenceRef: string;                // 受信端标识，UI 不传任意路径
  readonly tasks: readonly EvalTaskScoreV1[];
}

export interface EvalEstimateV1 {
  readonly estimateFingerprint: string;        // start() 必须复核此指纹；若复用失效必须拒绝，禁止静默加费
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
  /** 收 runId，由受信后端定位证据目录；UI 绝不传任意文件系统路径 */
  replay(runId: string): Promise<{ readonly ok: boolean; readonly details: readonly string[] }>;
}

/** Built-in canonical names, direct MCP names, or a resolved MCP server/tool pair. */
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
export const skillAssetId = (scope: SkillTelemetryV1['scope'], name: string): string => 'skill:' + scope + ':' + name;
