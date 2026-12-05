/** Public data behind `/anamnesis`: plain values only, so the renderer never reads stores or files directly. */
export type AnamnesisTabId = 'memory' | 'skills' | 'controls';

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
  readonly memories: readonly AnamnesisMemoryItem[];
  readonly skills: readonly AnamnesisSkillItem[];
  readonly controls: readonly AnamnesisControlRow[];
  readonly initialTab?: AnamnesisTabId;
  /** Item id to open immediately on `initialTab` (e.g. from clicking a harvest card). */
  readonly initialOpen?: string;
  /** Control row id to focus on the `controls` tab (e.g. returning from `/model anamnesis`). */
  readonly initialControl?: AnamnesisControlId;
}
