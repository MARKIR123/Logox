import {ActorModelStorage} from '../actors/actor-models-storage.js';
import {StatusbarPreferences} from '../config/statusbar-preferences.js';
import {ModelPool} from '../providers/model-pool.js';
import {HttpTransports} from '../providers/transport.js';
import {ChildBudget} from './child-budget.js';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {assertActorProfiles, seedActorProfiles} from '../actors/profiles.js';
import {loadUiPreferences} from '../commands/pages.js';
import {WorkbenchEvals, type EvalRunnerFactory} from '../commands/workbench-evals.js';
import type {Config} from '../config/config.js';
import type {UiPreferences} from '../config/ui-settings.js';
import {PermissionModeStore, UserRuleStore} from '../permissions/user-stores.js';
import {AuthStorage} from '../providers/auth.js';
import {CustomProviderStorage} from '../providers/custom-storage.js';
import {createEvalRunnerControl} from '../runtime/eval-runner.js';
import {evalRoot} from '../store/eval-reports.js';

export interface SharedServicesOptions {
  home?: string;
  config?: Config;
  authPath?: string;
  statusbarPath?: string;
  interactive?: boolean;
  evalRunner?: EvalRunnerFactory;
}

export interface SharedServices {
  readonly home: string;
  readonly actorModels: ActorModelStorage;
  readonly modelPool: ModelPool;
  readonly statusbar: StatusbarPreferences;
  readonly statusbarIssue: string | undefined;
  readonly childBudget: ChildBudget;
  readonly transports: HttpTransports;
  readonly authStorage: AuthStorage;
  readonly customProviders: CustomProviderStorage;
  readonly permissionMode: PermissionModeStore;
  readonly userRules: UserRuleStore;
  readonly uiPreferences: UiPreferences;
  readonly evals: WorkbenchEvals;
  ensureProfiles(): Promise<void>;
  close(): Promise<void>;
}

/** Owned by the process host, or by a standalone project when no owner was supplied. */
export async function createSharedServices(options: SharedServicesOptions = {}): Promise<SharedServices> {
  const home = options.home ?? homedir(), root = join(home, '.logox');
  const permissionMode = new PermissionModeStore(join(root, 'permission-mode.json'), options.config?.permissions.mode);
  const userRules = new UserRuleStore(join(root, 'user-permissions.json'));
  const transports = new HttpTransports(home);
  const statusbar = new StatusbarPreferences(options.statusbarPath ?? join(root, 'statusbar.json'));
  let statusbarIssue: string | undefined;
  await Promise.all([permissionMode.load(), userRules.load(), statusbar.load().catch(error => {
    statusbarIssue = error instanceof Error ? error.message : 'Could not read statusbar preferences; using default layout.';
  })]);
  const uiPreferences = await loadUiPreferences(home, options.config, options.interactive);
  const evals = new WorkbenchEvals(options.evalRunner ?? (changed => createEvalRunnerControl(evalRoot(home), changed)));
  let closing: Promise<void> | undefined;
  let profiles: Promise<void> | undefined;
  return {
    home, permissionMode, userRules, uiPreferences, evals, statusbar, statusbarIssue, transports,
    actorModels: new ActorModelStorage(join(root, 'actor-models.json')),
    modelPool: new ModelPool(undefined, join(root, 'models-store.json')),
    childBudget: new ChildBudget(),
    // Hosts starting together must not load a partially copied set of user profiles.
    ensureProfiles() {
      // A package manager may skip install scripts, so the first start puts the missing ones in place. It never writes over a file that is there.
      return profiles ??= seedActorProfiles(home).then(() => assertActorProfiles(home)).catch(error => {profiles = undefined; throw error;});
    },
    authStorage: new AuthStorage(options.authPath ?? join(root, 'auth.json')),
    customProviders: new CustomProviderStorage(join(root, 'custom-providers.json')),
    close: () => closing ??= Promise.all([evals.close(), transports.close()]).then(() => {}),
  };
}
