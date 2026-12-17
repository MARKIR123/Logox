import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';

export const permissionModeSchema = z.enum(['default', 'auto', 'creative']);
/** Mode used when neither the config nor the project file names one. */
export const DEFAULT_PERMISSION_MODE: z.infer<typeof permissionModeSchema> = 'auto';
/** The rule reason recorded for every call of a run whose permission checks are skipped (`PermissionEngine.skipChecks`). */
export const SKIPPED_CHECKS_REASON = 'Permission checks are skipped for this headless run (--dangerously-skip-permissions).';
export const permissionScopeSchema = z.enum(['session', 'project', 'user']);
export const permissionDecisionSchema = z.enum(['allow', 'ask', 'deny']);
export const permissionRuleSchema = z.strictObject({
  id: z.string().min(1), scope: permissionScopeSchema, decision: permissionDecisionSchema,
  tool: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:-]*$/), pattern: z.string().min(1).max(2000),
  /** Evaluation statistics: how often this rule decided a call, and when last. Persisted for project and user rules. */
  hits: z.number().int().min(0).optional(), lastHit: z.number().int().min(0).optional(),
});
export type PermissionRule = z.infer<typeof permissionRuleSchema>;
export type PermissionScope = z.infer<typeof permissionScopeSchema>;
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>;
export type PermissionMode = z.infer<typeof permissionModeSchema>;
export type NewPermissionRule = Omit<PermissionRule, 'id' | 'hits' | 'lastHit'>;
/** What changed in the authorization state; session-scoped changes name their session so other sessions can ignore them. */
export type PermissionChange = {readonly scope: PermissionScope | 'mode'; readonly sessionId?: string};
const modeFileSchema = z.strictObject({version: z.literal(1), mode: permissionModeSchema});
const userFileSchema = z.strictObject({version: z.literal(1), rules: z.array(permissionRuleSchema)});

/** Serializes file updates with their notifications, including reloads and failures. */
class SerialUpdates {
  private tail: Promise<void> = Promise.resolve();
  protected run(action: () => Promise<void>): Promise<void> {
    const operation = this.tail.then(action);
    this.tail = operation.catch(() => {});
    return operation;
  }
}

export class PermissionModeStore extends SerialUpdates {
  private readonly file: StateFile<z.infer<typeof modeFileSchema>>;
  private readonly listeners = new Map<(mode: PermissionMode) => void, (() => void) | undefined>();
  private ready?: Promise<void>;
  constructor(path: string, private mode: PermissionMode = DEFAULT_PERMISSION_MODE) {
    super();
    this.file = new StateFile(path, modeFileSchema);
  }
  load(): Promise<void> {
    return this.ready ??= this.run(async () => {
      const saved = await this.file.read().catch(() => undefined);
      if (saved) this.mode = saved.mode;
    });
  }
  get(): PermissionMode {return this.mode;}
  subscribe(listener: (mode: PermissionMode) => void, guard?: () => void): () => void {
    this.listeners.set(listener, guard);
    return () => {this.listeners.delete(listener);};
  }
  set(mode: PermissionMode): Promise<void> {
    return this.run(async () => {
      for (const guard of this.listeners.values()) guard?.();
      await this.file.save({version: 1, mode: permissionModeSchema.parse(mode)});
      this.mode = mode;
      for (const notify of this.listeners.keys()) {
        try {notify(mode);} catch { /* A failed observer cannot prevent propagation of a committed choice. */ }
      }
    });
  }
}

function checked(rules: PermissionRule[]): PermissionRule[] {
  if (rules.some(rule => rule.scope !== 'user')) throw new Error('User permission file scope mismatch; original file preserved');
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) throw new Error('Duplicate permission rule ID; original file preserved');
  return rules;
}

/** Each engine keeps its own pending hit counts. Only committed copies cross the host boundary. */
export class UserRuleStore extends SerialUpdates {
  private readonly file: StateFile<z.infer<typeof userFileSchema>>;
  private rules: PermissionRule[] = [];
  private readonly listeners = new Set<() => void>();
  private ready?: Promise<void>;
  constructor(path: string) {
    super();
    this.file = new StateFile(path, userFileSchema);
  }
  get(): PermissionRule[] {return this.rules.map(rule => ({...rule}));}
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {this.listeners.delete(listener);};
  }
  private publish(rules: PermissionRule[]): void {
    this.rules = rules.map(rule => ({...rule}));
    for (const notify of this.listeners) {
      try {notify();} catch { /* Continue updating the remaining hosts. */ }
    }
  }
  load(): Promise<void> {
    return this.ready ??= this.run(async () => {this.rules = checked((await this.file.read())?.rules ?? []);});
  }
  reload(): Promise<void> {
    return this.run(async () => this.publish(checked((await this.file.read())?.rules ?? [])));
  }
  update(change: (rules: PermissionRule[]) => PermissionRule[], committed: () => void): Promise<void> {
    return this.run(async () => {
      let next: PermissionRule[] = [];
      await this.file.update(current => {
        next = checked(change(checked(current?.rules ?? [])));
        return {version: 1, rules: next};
      });
      committed();
      this.publish(next);
    });
  }
}
