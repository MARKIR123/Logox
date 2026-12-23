/**
 * Builds the data record the tabbed command pages (`createCommandTabsFor`) render from: permissions, statusbar, session
 * status and context and token rows, configuration, usage, providers and the command list. Pure assembly over the
 * services it is given; it holds no state and writes nothing. The window being shown is read from the shared session
 * state (`pageOwner`) at build time.
 */
import {stat} from 'node:fs/promises';
import {join} from 'node:path';
import {isOpen} from '../runtime/activity-status.js';
import type {EvalRunOptionsV1} from '../runtime/workbench-contracts.js';
import type {TaskModels} from '../actors/task-models.js';
import type {ApplicationCommandContext} from '../application-commands.js';
import type {SessionState} from '../app/state.js';
import type {SessionStatus} from '../app/status.js';
import {commandHelp} from '../commands.js';
import {DEFAULT_MAX_TOKENS, modelSettings, type Config} from '../config/config.js';
import type {StatusbarPreferences} from '../config/statusbar-preferences.js';
import type {ContextManager} from '../context/manager.js';
import {planUsageRows, sessionUsageRows, usageTotalRows, type UsagePageInput} from '../context/usage.js';
import type {ActorCatalog} from '../actors/catalog.js';
import {DIRECTOR_ID} from '../runtime/director-id.js';
import type {ProjectExtensions} from '../extensions/runtime.js';
import type {PermissionEngine} from '../permissions/engine.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {TabLine} from '../runtime/command-surface.js';
import type {StageStatus} from '../runtime/stage-status.js';
import {permissionModes} from '../runtime/permission-mode.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {Tools} from '../tools/tools.js';
import {palette} from '../tui/appearance/theme.js';
import type {ProvidersPage} from './providers-page.js';
import {row} from './tab-rows.js';
import {workbenchPage} from './workbench.js';
import type {WorkbenchSources} from './workbench-model.js';

export interface CommandContextDeps extends WorkbenchSources {
  session: string; config: Config; state: SessionState;
  store: RuntimeStore; permissions: PermissionEngine; tools: Tools; statusbar: StatusbarPreferences; extensions: ProjectExtensions;
  contexts: ContextManager; taskModels: TaskModels; status: Pick<SessionStatus, 'status' | 'sessionUsageRecords' | 'options'>;
  actors: Pick<ActorCatalog, 'list' | 'find'>;
  providersPage: Pick<ProvidersPage, 'rows'>;
  /** The session selection (provider, model, base URL). */
  selection(): ReturnType<ProviderRegistry['selection']>;
}

export type CommandContextBuilder = (owner?: string) => ApplicationCommandContext;

/** Resolve inputs only on explicit estimate. Keep this selection for confirmation and start. */
export async function workbenchEvalOptions({cwd, homeDir, selection}: Pick<CommandContextDeps, 'cwd' | 'homeDir' | 'selection'>,
  tier: EvalRunOptionsV1['tier']): Promise<EvalRunOptionsV1> {
  const {provider, model, baseUrl} = selection();
  if (!provider || !model) throw Error('Select a provider and model before estimating.');
  const projectDir = join(cwd, '.logox'), userDir = join(homeDir, '.logox');
  const present = (path: string) => stat(path).then(s => s.isDirectory()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw Error('Cannot read evaluation inputs.');
  });
  const [project, user] = await Promise.all([present(projectDir), present(userDir)]);
  return {tier, provider, model, includePrograms: true, ...(baseUrl ? {endpoint: baseUrl} : {}),
    ...(project ? {projectDir} : {}), ...(user ? {userDir} : {})};
}

export function createCommandContext(deps: CommandContextDeps): CommandContextBuilder {
  const {session, config, state, store, permissions, tools, statusbar, extensions, contexts, taskModels, status, providersPage, selection} = deps;
  const resources = extensions.resources;
  const contextRows = (ownerId: string, shown: StageStatus): TabLine[] => {
    const identity = {sessionId: session, ownerId};
    const reading = contexts.status(identity), usage = shown.usage;
    let window = 'Unknown, configure model context_window';
    try {window = String(taskModels.model(identity).window) + ' tokens';} catch {}
    const totals = (value: {input: number; output: number; cached: number} | undefined) =>
      value ? value.input + ' in / ' + value.output + ' out / ' + value.cached + ' cached' : 'none recorded';
    return [row.field('Model context window', window),
      ...(reading ? [row.field('Context in use', (reading.estimated ? '~' : '') + reading.input + ' tokens' + (reading.estimated ? ' (estimate)' : ' (provider-reported)') + (reading.input > reading.window ? ' · over the window' : '')),
        row.field('Compaction threshold', reading.high + ' tokens; target ' + reading.low + ' tokens'), row.field('Output limit', reading.output + ' tokens')]
        : [row.field('Context in use', 'No history yet')]),
      row.field('Tokens (this window)', totals(usage?.window)), row.field('Tokens (session, all windows)', totals(usage?.session)),
      row.muted('Input excludes cache reads; cached counts cache reads. Includes task, summary, approval and Automa usage.')];
  };
  const opened = Date.now();
  /** Everything the `/usage` tabs are built from: each actor's meter in roster order (Director first, then companions, then any other owner that spent), the session start and the subscription providers. */
  const usageInput = (): UsagePageInput => {
    const meters = contexts.sessionMeters(session), known = [DIRECTOR_ID, ...deps.actors.list().map(item => item.id).filter(id => id !== DIRECTOR_ID)];
    const ids = [...known, ...[...meters.keys()].filter(id => !known.includes(id))];
    let startedAt = opened;
    for (const message of store.getSnapshot().messages) if (message.time !== undefined) startedAt = Math.min(startedAt, message.time);
    return {owners: ids.map(id => ({id, name: deps.actors.find(id)?.name ?? (id === 'anamnesis' ? 'Anamnesis' : id), records: meters.get(id)?.usageRecords() ?? []})), config, now: Date.now(),
      startedAt, subscriptions: status.options.subscriptions?.() ?? new Set<string>()};
  };
  return (pageOwner = state.pageOwner): ApplicationCommandContext => {
    // Synchronous page builders pull only their own data. In particular a prompt or /help
    // should never walk the transcript, price every turn or assemble provider controls.
    let reading: StageStatus | undefined;
    const current = () => reading ??= status.status(pageOwner);
    return {
      session,
      pageOwner,
      workbench: team => workbenchPage(deps, team ? null : pageOwner),
      telemetry: deps.telemetry,
      get permissions() {return {
        mode: permissions.mode,
        description: permissionModes[permissions.mode].description,
        modes: Object.entries(permissionModes).map(([id, mode]) => ({id, description: mode.description})),
        color: palette[permissionModes[permissions.mode].colorToken],
        page: {
          mode: {current: permissions.mode, options: Object.entries(permissionModes).map(([id, mode]) => ({id, description: mode.description}))},
          rules: permissions.snapshot(session).map(rule => ({id: rule.id, scope: rule.scope, decision: rule.decision, tool: rule.tool, pattern: rule.pattern, hits: rule.hits ?? 0,
            ...rule.lastHit ? {lastHit: rule.lastHit} : {}})),
          stats: tools.permissionGuard({sessionId: session}).stats(),
          userScope: permissions.userScopeAvailable,
        },
        lines: [
          ...tools.permissionGuard({sessionId: session}).rows(),
          row.field('Readonly concurrency', config.permissions.readonly_concurrency),
          row.field('Cumulative approval tokens', status.sessionUsageRecords().filter(record => record.category === 'approval').reduce((sum, record) => sum + record.input + record.output, 0) + ' tokens'),
        ],
        readonly_concurrency: config.permissions.readonly_concurrency,
        approvalTokens: status.sessionUsageRecords().filter(record => record.category === 'approval').reduce((sum, record) => sum + record.input + record.output, 0),
      };},
      get statusbarModules() {return statusbar.getSnapshot().modules;},
      get statusbarAppearance() {
        const {style, colorScheme, gaugeCells, modelMarks} = statusbar.getSnapshot();
        return {style, colorScheme, gaugeCells, modelMarks};
      },
      get statusbarStatus() {return current();},
      get statusLines() {
        const shown = current(), snapshot = resources.snapshot(), automaModel = tools.modelStorage.get('automa');
        return [
          row.field('Session', session + ' · Role: ' + pageOwner),
          row.rule(),
          row.field('Provider', shown.model?.provider ?? 'None'),
          row.field('Model', shown.model?.model || 'None selected'),
          row.field('Thinking effort', shown.effort + (shown.effortError ? ' (' + shown.effortError + ')' : '')),
          row.field('Permission mode', permissions.mode),
          row.field('Execution state', shown.state),
          row.field('Active tasks', store.getSnapshot().activities.filter(a => isOpen(a.status)).length),
          ...(shown.git ? [row.field('Git', shown.git.branch + (shown.git.dirty ? ' · ' + shown.git.dirty + ' changed' : '') + (shown.git.ahead ? ' · ahead ' + shown.git.ahead : '') + (shown.git.behind ? ' · behind ' + shown.git.behind : ''))] : []),
          ...(automaModel ? [row.field('Automa code model', automaModel.provider + '/' + automaModel.model)] : []),
          ...(tools.modelStorage.get('automa-read') ? [row.field('Automa read model', tools.modelStorage.get('automa-read')!.provider + '/' + tools.modelStorage.get('automa-read')!.model)] : []),
          row.blank(),
          row.rule('Context & Tokens'),
          ...contextRows(pageOwner, shown),
          row.blank(),
          row.rule('Resources & Environment'),
          ...(snapshot.guidelines.length ? [row.text('Project rules loaded from:'), ...snapshot.guidelines.map(item => row.bullet(item.path))] : [row.field('Project rules', 'none loaded')]),
          row.field('Skills', snapshot.skills.length + ' · Template commands: ' + snapshot.commands.length),
          ...snapshot.issues.map(item => row.bullet(item.kind + ': ' + item.path + ' · ' + item.reason)),
          ...extensions.mcp.status({sessionId: session, ownerId: pageOwner}).map(item => row.bullet('MCP ' + item.name + ': ' + item.state)),
        ];
      },
      get configLines() {
        const settings = selection(), shown = current(), automaModel = tools.modelStorage.get('automa'), readModel = tools.modelStorage.get('automa-read');
        return [
          row.field('Provider', shown.model?.provider ?? settings.provider),
          row.field('Model', shown.model?.model || 'None selected'),
          row.field('Thinking effort', shown.effort + (shown.effortError ? ' (' + shown.effortError + ')' : '')),
          row.field('Base URL', settings.baseUrl),
          row.field('Automa code model', automaModel ? automaModel.provider + '/' + automaModel.model + ' (dedicated)' : 'Auto (cheapest T2 of ' + settings.provider + ')'),
          row.field('Approval model', tools.modelStorage.get('approval') ? tools.modelStorage.get('approval')!.provider + '/' + tools.modelStorage.get('approval')!.model : 'session model'),
          row.field('Automa read model', readModel ? readModel.provider + '/' + readModel.model + ' (dedicated)' : 'Auto (cheapest T1 of ' + settings.provider + ')'),
          row.blank(),
          row.rule('Execution Limits'),
          row.field('Temperature', config.provider.temperature),
          row.field('Max tokens', config.provider.max_tokens !== undefined ? config.provider.max_tokens : (() => {try {return modelSettings(config).maxTokens + ' (auto)';} catch {return DEFAULT_MAX_TOKENS + ' (auto)';}})()),
          row.field('Request timeout', config.provider.timeout + 's'),
          ...(config.kernel.max_iterations > 0 ? [row.field('Max loop iterations', config.kernel.max_iterations)] : []),
          row.field('Max connection retries', config.kernel.max_retries),
          row.blank(),
          row.rule('Instructions'),
          row.text('Switch via /model or /providers; use /settings to customize themes and preferences.'),
        ];
      },
      get usageLines() {return [
        row.field('Session', session),
        ...usageTotalRows(status.sessionUsageRecords(), config),
        row.blank(),
        row.muted('Details: /usage'),
      ];},
      get usagePage() {
        const input = usageInput(), plan = planUsageRows({...input, selected: [current().model?.provider ?? ''].filter(Boolean)});
        return {session: sessionUsageRows(input), ...(plan ? {plan} : {})};
      },
      get providersLines() {return providersPage.rows();},
      get commandsLines() {return [...commandHelp().split('\n').map(line => row.text(line)), ...resources.commandsFor({actorId: pageOwner, skills: deps.actors.find(pageOwner)?.skills ?? []}).map(item => row.text(item.usage + ': ' + item.description))];},
    };
  };
}
