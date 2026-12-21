/** Local UI projection only. IDs are opaque local handles, never provider identifiers or credentials. */
export interface AccountItem {
  readonly id: string;
  readonly label: string;
  readonly needsLogin?: boolean;
}
export interface AccountView {
  readonly items: readonly AccountItem[];
  readonly selected?: string | undefined;
  readonly defaultId?: string | undefined;
  readonly busy?: boolean;
  readonly locked?: boolean;
}
export type AccountAction = {kind: 'use' | 'default' | 'reauth' | 'logout'; id: string}
  | {kind: 'rename'; id: string; label: string} | {kind: 'add' | 'models' | 'delete'};
export interface AccountStatus {
  readonly label: string;
  readonly next?: string | undefined;
}
