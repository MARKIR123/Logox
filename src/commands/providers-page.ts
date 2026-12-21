/** Provider actions target a named connection; only the terminal owns browsing focus. */
import {ProviderError} from '../providers/http.js';
import {presets} from '../config/config.js';
import type {LoginWizardOutcome} from '../providers/login-wizard.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {ModelPool} from '../providers/model-pool.js';
import {displayModelNames, formatContextWindow} from '../config/model-preferences.js';
import {marksText} from '../providers/model-marks.js';
import type {ProviderManagement} from '../providers/management.js';
import type {CommandResult, ProviderRow} from '../runtime/command-surface.js';

export interface ProvidersPageDeps {
  registry: ProviderRegistry; modelPool: ModelPool; management: Pick<ProviderManagement, 'providerUsers' | 'usersLabel' | 'removeProvider'>;
  signal: AbortSignal;
  /** The session selection, used to pick the first viewed provider. */
  selection(): {provider: string; model: string};
  login(provider: string | undefined, directKey: boolean): Promise<LoginWizardOutcome>;
  saveSelection(next: ProviderRegistry): Promise<void>;
  isEnsembleBusy(): boolean;
  /** The window a logout is attributed to. */
  commandOwner(): string;
  refreshPage(): void;
}

/** Never echo raw endpoints, keys, or provider response bodies in a page snapshot. */
function failureReason(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'Request timed out';
  if (!(error instanceof ProviderError)) return 'Request failed';
  const status = error.diagnostic?.status;
  const reason = {authentication: 'Check credentials', quota: 'Quota reached', temporary: 'Service or network unavailable',
    capacity: 'Context limit reached', model_missing: 'Model unavailable', protocol: 'Invalid request or response'}[error.category];
  return status && status >= 400 ? reason + ' (HTTP ' + status + ')' : reason;
}

export function createProvidersPage(deps: ProvidersPageDeps) {
  const {registry, modelPool, management, signal, selection, isEnsembleBusy, commandOwner, refreshPage} = deps;
  const providerStatuses = new Map<string, Pick<ProviderRow, 'status' | 'state' | 'checkedAt' | 'lastError'>>();
  let editing = false;
  const rows = (): ProviderRow[] => {
    const pool = modelPool.snapshot(), active = selection();
    return registry.names().map(name => {
      const models = pool.filter(m => m.provider === name);
      const labels = displayModelNames(models.map(m => m.id));
      const url = new URL(registry.candidate(name).selection().baseUrl);
      const current = active.provider === name && !!active.model;
      const account = !!presets[name]?.account;
      return {kind: 'provider', name, current, baseUrl: url.origin + url.pathname, account,
        auth: account ? 'Account' : 'API key / endpoint', ...(current ? {currentModel: active.model} : {}),
        ...(providerStatuses.get(name) ?? {state: 'idle', status: 'Not tested'}),
        models: models.map(m => ({id: m.id, current: current && active.model === m.id, name: labels.get(m.id) ?? m.id, window: formatContextWindow(m.window),
          thinking: m.thinkingLevels?.filter(l => l !== 'auto').join(' / ') || '—', offline: !!m.isOffline,
          marks: marksText(modelPool.marks.marks(name, m.id))}))};
    });
  };
  const action = async (target: string): Promise<CommandResult> => {
    if (editing) return {};
    const [name, current, ...rest] = target.split(':');
    if (target !== 'connect' && (!current || !registry.names().includes(current))) return {};
    if (target === 'connect' || name === 'login' || name === 'key') {
      editing = true;
      try {
        const result = await deps.login(current, name === 'key');
        if (result === 'cancelled') return {};
        if (result === 'failed') return {message: 'Provider operation failed.', kind: 'command_error', presentation: 'status'};
        if (current) providerStatuses.delete(current);
        else providerStatuses.clear();
        refreshPage();
        return {message: result === 'selected' ? 'Account selected for the next turn.' : 'Providers updated.', presentation: 'status'};
      } finally {editing = false;}
    }
    if (!current) return {};
    if (name === 'use') {
      const model = rest.join(':');
      if (!model || !modelPool.snapshot().some(m => m.provider === current && m.id === model)) {
        return {message: 'Model unavailable. Refresh the list.', kind: 'command_error', presentation: 'status'};
      }
      await deps.saveSelection(registry.candidate(current, model));
      refreshPage();
      return {message: 'Current model: ' + current + ' / ' + model, presentation: 'status'};
    }
    if (providerStatuses.get(current)?.state === 'busy') return {};
    if (name === 'test') {
      providerStatuses.set(current, {state: 'busy', status: 'Testing connection...'});
      refreshPage();
      const start = Date.now();
      try {
        const candidate = registry.candidate(current);
        await candidate.check(signal);
        const elapsed = Date.now() - start;
        providerStatuses.set(current, {state: 'ok', checkedAt: Date.now(), status: 'Connected · ' + elapsed + ' ms'});
        refreshPage();
        return {message: "Provider '" + current + "' connected (" + elapsed + "ms)", presentation: 'status'};
      } catch (error) {
        providerStatuses.set(current, {state: 'error', checkedAt: Date.now(), status: 'Connection failed', lastError: failureReason(error)});
        refreshPage();
        return {message: "Provider '" + current + "' connection failed", kind: 'command_error', presentation: 'status'};
      }
    }
    if (name === 'refresh') {
      const previous = providerStatuses.get(current);
      providerStatuses.set(current, {state: 'busy', status: 'Refreshing models...'});
      refreshPage();
      try {
        const pool = await modelPool.syncProvider(current, signal);
        const count = pool.filter(m => m.provider === current).length;
        // An enabled model list can be local. Only Test verifies the connection.
        providerStatuses.set(current, previous?.checkedAt ? previous : {state: 'idle', status: count + ' models synced · Not tested'});
        refreshPage();
        return {message: "Refreshed " + count + " models from '" + current + "'", presentation: 'status'};
      } catch (error) {
        providerStatuses.set(current, {state: 'error', status: 'Sync failed · List unchanged', lastError: failureReason(error)});
        refreshPage();
        return {message: "Failed to refresh models from '" + current + "'", kind: 'command_error', presentation: 'status'};
      }
    }
    if (name === 'logout') {
      if (isEnsembleBusy()) return {message: 'Tasks are running. Wait or cancel before unregistering provider.', kind: 'command_error', presentation: 'status'};
      const using = management.usersLabel(management.providerUsers(current));
      const prompt = current === 'openai-auth' ? 'Remove openai-auth and ALL saved ChatGPT logins across sessions?'
        : "Log out of provider '" + current + "' and remove its credentials?";
      return {confirm: {action: 'confirm_logout:' + current, prompt: prompt + (using.length ? ' In use by: ' + using.join(', ') + '.' : '')}};
    }
    if (name === 'confirm_logout') {
      if (isEnsembleBusy()) return {message: 'Tasks are running. Wait or cancel before unregistering provider.', kind: 'command_error', presentation: 'status'};
      await management.removeProvider(current, commandOwner());
      providerStatuses.delete(current);
      refreshPage();
      return {message: "Logged out provider '" + current + "'", presentation: 'status'};
    }
    return {};
  };
  return {rows, action};
}
export type ProvidersPage = ReturnType<typeof createProvidersPage>;
