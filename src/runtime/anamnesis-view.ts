/** Public data behind `/anamnesis`: plain values only, so the renderer never reads stores or files directly. */
export type AnamnesisTabId = 'overview' | 'memory' | 'skills' | 'controls';
export type AnamnesisHarvestFilter = {readonly kind: 'harvest'; readonly items: readonly string[]};
export type AnamnesisMemoryFilter = 'all' | 'unread' | AnamnesisHarvestFilter;
export type AnamnesisSkillFilter = 'all' | 'unread' | 'unused' | AnamnesisHarvestFilter;

export interface AnamnesisOverviewCostBucket {
  readonly requests: number;
  readonly tokens: number;
  readonly usd?: number;
  readonly partial?: boolean;
}

export interface AnamnesisOverviewTopSkill {
  readonly name: string;
  readonly scope: 'project' | 'user';
  readonly actor: string;
  readonly uses: number;
  readonly sessions: number;
}

export interface AnamnesisOverview {
  readonly library: {
    readonly memoriesTotal: number;
    readonly memoriesProject: number;
    readonly memoriesUser: number;
    readonly memoriesUnread: number;
    readonly skillsTotal: number;
    readonly skillsProject: number;
    readonly skillsUser: number;
    readonly skillsUnread: number;
    readonly archivedTotal: number;
    readonly archivedProject: number;
    readonly archivedUser: number;
  };
  readonly activity: {
    readonly harvestsSession: number;
    readonly harvestsProject: number;
    readonly transcriptSession: number;
    readonly transcriptProject: number;
    readonly lastRunAt?: number;
    readonly memoriesWritten: number;
    readonly skillsCreated: number;
    readonly skillsPatched: number;
    readonly skillsPromoted: number;
    readonly skillsRefused: number;
    readonly recaps: number;
    readonly dreams: number;
    readonly compactionsApplied: number;
    readonly compactionsStaged: number;
    readonly compactionsKept: number;
    readonly compactionsRestored: number;
  };
  readonly use: {
    readonly topUsed: readonly AnamnesisOverviewTopSkill[];
    readonly neverUsed: number;
  };
  readonly cost: {
    readonly sessionHarvest: AnamnesisOverviewCostBucket;
    readonly sessionAnamnesis: AnamnesisOverviewCostBucket;
    readonly sessionTotal: AnamnesisOverviewCostBucket;
    readonly projectTotal: AnamnesisOverviewCostBucket;
    readonly sessionSharePct?: number;
  };
}

export interface AnamnesisTarget {
  readonly kind: 'memory' | 'skill';
  readonly scope: 'project';
  readonly name: string;
  readonly filePath: string;
}

/** One recorded change, previous → latest. Only a restorable comparison carries a token. */
export interface AnamnesisRevision {
  readonly source?: string;
  readonly previous?: string;
  readonly latest?: string;
  readonly diff?: string;
  readonly reason?: string;
  readonly token?: string;
}

export interface AnamnesisMemoryItem {
  /** Stable key: `<scope>/<name>`. */
  readonly id: string;
  readonly name: string;
  readonly scope: 'project' | 'user';
  readonly type: 'user' | 'feedback' | 'project' | 'reference';
  readonly description: string;
  readonly content: string;
  readonly filePath: string;
  readonly actor?: string;
  readonly learnedAt?: string;
  readonly unread: boolean;
}

export interface AnamnesisSkillItem {
  /** Stable key: skill name (slug). */
  readonly id: string;
  readonly name: string;
  readonly scope: 'project' | 'user';
  readonly actor: string;
  readonly category?: string;
  readonly description: string;
  readonly body: string;
  readonly filePath: string;
  readonly learnedAt?: string;
  readonly learnedBy?: string;
  readonly uses: number;
  readonly unread: boolean;
}

export type AnamnesisControlId = 'recap' | 'dream' | 'model' | 'auto-recap' | 'auto-dream';

export interface AnamnesisControlRow {
  readonly id: AnamnesisControlId;
  readonly label: string;
  readonly value: string;
  readonly warning?: boolean;
}

export interface AnamnesisData {
  readonly overview?: AnamnesisOverview;
  readonly memories: readonly AnamnesisMemoryItem[];
  readonly skills: readonly AnamnesisSkillItem[];
  readonly controls: readonly AnamnesisControlRow[];
  readonly initialTab?: AnamnesisTabId;
  /** Item id to open immediately on `initialTab` (e.g. from clicking a single-item harvest link or timeline card). */
  readonly initialOpen?: string;
  /** Item ids to filter `initialTab` to on open (e.g. from clicking a multi-item harvest link). */
  readonly initialFilterItems?: readonly string[];
  /** Short status line shown on open (e.g. when a linked memory or skill has since been deleted). */
  readonly initialNotice?: string;
  /** Control row id to focus on the `controls` tab (e.g. returning from `/model anamnesis`). */
  readonly initialControl?: AnamnesisControlId;
}
