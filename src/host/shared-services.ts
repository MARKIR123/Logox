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
  interactive?: boolean;
  evalRunner?: EvalRunnerFactory;
}

export interface SharedServices {
  readonly home: string;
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
  await Promise.all([permissionMode.load(), userRules.load()]);
  const uiPreferences = await loadUiPreferences(home, options.config, options.interactive);
  const evals = new WorkbenchEvals(options.evalRunner ?? (changed => createEvalRunnerControl(evalRoot(home), changed)));
  let closing: Promise<void> | undefined;
  let profiles: Promise<void> | undefined;
  return {
    home, permissionMode, userRules, uiPreferences, evals,
    // Hosts starting together must not load a partially copied set of user profiles.
    ensureProfiles() {
      return profiles ??= (resolve(home) === resolve(homedir()) ? assertActorProfiles(home)
        : seedActorProfiles(home).then(() => {})).catch(error => {profiles = undefined; throw error;});
    },
    authStorage: new AuthStorage(options.authPath ?? join(root, 'auth.json')),
    customProviders: new CustomProviderStorage(join(root, 'custom-providers.json')),
    close: () => closing ??= evals.close(),
  };
}
