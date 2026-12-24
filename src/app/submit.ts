/**
 * The command dispatcher behind `Application.submit`: admission rules (what blocks input while a save, reload, compaction
 * or login is running), steering of a running task, then the slash commands (`/login`, `/permissions`, `/model`, `/name`,
 * `/settings`, `/reload`, `/providers`, `/compact`, `/undo`, `/doctor`, `/cast`, custom templates), `@actor` routing and
 * plain prompts. Commands whose behaviour belongs to a service group delegate to it (model forms, pages, provider wizard);
 * this module only decides which one runs. It holds no state of its own: the in-flight tasks live in the session state.
 */
import {isWorking} from '../runtime/activity-status.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {ActorCatalog} from '../actors/catalog.js';
import type {DynamicEnsemble} from '../actors/ensemble.js';
import type {ActorServices} from '../actors/services.js';
import {createCommandTabsFor, queryPage, type QueryPage} from '../application-commands.js';
import {toolCallAssetId} from '../runtime/telemetry.js';
import {workbenchFrame} from '../commands/workbench.js';
import {localCommand} from '../runtime/session-query.js';
import {validAttachments} from '../context/images.js';
import type {SubmitDelivery} from '../runtime/delivery.js';
import {submitDeliverySchema} from '../runtime/delivery.js';
import type {CommandContextBuilder} from '../commands/command-context.js';
import type {ModelSelection} from '../commands/model-selection.js';
import type {Pages} from '../commands/pages.js';
import type {CommandSurfaces} from '../commands/surfaces.js';
import {loadConfig} from '../config/config.js';
import {effortSchema} from '../config/model-preferences.js';
import {markOnboardingDone, ONBOARDING_VERSION} from '../config/onboarding-preferences.js';
import type {UiPreferences} from '../config/ui-settings.js';
import {sanitizeUserName, USER_NAME_MAX_CELLS} from '../config/user-profile.js';
import type {ContextManager} from '../context/manager.js';
import type {ResourceOptions, Resources} from '../resources/manager.js';
import {reloadResources} from '../resources/reload.js';
import {agentRequestBase} from '../kernel/agent.js';
import {getActorScratchpadDir} from '../kernel/scratchpad.js';
import type {LoginFlow} from '../providers/login.js';
import type {ProviderManagement} from '../providers/management.js';
import type {ModelPool} from '../providers/model-pool.js';
import type {ProviderRegistry} from '../providers/registry.js';
import {permissionDecisionSchema, permissionModeSchema, permissionScopeSchema, type PermissionEngine} from '../permissions/engine.js';
import type {ResultLine} from '../runtime/command-surface.js';
import {isDirector} from '../runtime/director-id.js';
import {InputRejected} from '../runtime/input-rejected.js';
import {leadingActorMention} from '../runtime/actor-mention.js';
import {permissionModes} from '../runtime/permission-mode.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {Journal} from '../store/journal.js';
import type {ToolRegistry} from '../tools/registry.js';
import type {Tools} from '../tools/tools.js';
import {palette} from '../tui/appearance/theme.js';
import {createAnamnesisCommand} from '../commands/anamnesis-page.js';
import {createTasksCommand} from '../commands/tasks-page.js';
import {createJobsCommand} from '../commands/jobs-page.js';
import type {ShellJobs} from './shell-jobs.js';
import {createPlanPages} from '../commands/plan-page.js';
import type {PlanBoard} from '../store/plans.js';
import {activityCosts} from '../runtime/delegations.js';
import type {AnamnesisApi} from './anamnesis.js';
import type {InputDelivery} from './input.js';
import type {Notice, Receipt, SessionState} from './state.js';

export interface SubmitDeps {
  onUndo?(ownerId: string): void;
  session: string; cwd: string; homeDir: string; state: SessionState; env: NodeJS.ProcessEnv; resourceOptions: ResourceOptions | undefined;
  store: RuntimeStore; journal: Journal; surfaces: CommandSurfaces; authentication: LoginFlow; ensemble: DynamicEnsemble;
  permissions: PermissionEngine; tools: Tools; toolRegistry: ToolRegistry; actors: ActorCatalog; actorServices: ActorServices;
  /** The session's plan board behind the team stage (`/team`) and the Programme page. */
  plans: PlanBoard;
  resources: Resources; contexts: ContextManager; registry: ProviderRegistry; modelPool: ModelPool;
  /** Every owner the session has a ledger for; `/undo` walks them. */
  owners: readonly string[];
  /** The static memory prompt section: `/compact` builds its prefix with it and `/reload` reads it again. */
  memory: {prompt(): string; refresh(): Promise<void>};
  /** The Anamnesis API behind `/anamnesis`. */
  anamnesis: AnamnesisApi;
  /** Optional external-editor override for `/anamnesis` (tests). */
  editFile?: ((path: string) => Promise<{readonly ok: boolean; readonly message: string}>) | undefined;
  /** The session's background Shell jobs behind `/jobs`. */
  shellJobs: ShellJobs;
  ui: UiPreferences;
  signal: AbortSignal;
  notice: Notice; receipt: Receipt;
  queryResult(owner: string, title: string, query: () => Promise<string | {text: string; lines: readonly ResultLine[]} | undefined>): Promise<void>;
  input: Pick<InputDelivery, 'beginTask' | 'dispatchInput' | 'ownerIsBusy'>;
  /** The four pages of the first setup, opened again. */
  setUp(owner: string): Promise<void> | void;
  modelSelection: Pick<ModelSelection, 'isSelecting' | 'saveSelection' | 'saveEffort' | 'impact' | 'openThinking' | 'openModels' | 'modelCommand' | 'typedBinding' | 'rememberProvider' | 'markedList' | 'current'>;
  providers: Pick<ProviderManagement, 'wizardRows' | 'loginWizard' | 'removeProvider'>;
  pages: Pick<Pages, 'openSettings' | 'openTheme' | 'openEnsemble' | 'pageActions'>;
  buildContext: CommandContextBuilder;
  sessionCommand(text: string): Promise<boolean>;
  requireIdle(): void;
  foregroundSubmitted(): Promise<void>;
}

export function createSubmit(deps: SubmitDeps) {
  const {session, cwd, homeDir, state, env, resourceOptions, store, journal, surfaces, authentication, ensemble, permissions, tools, toolRegistry,
    actors, actorServices, plans, resources, contexts, registry, modelPool, owners, memory, anamnesis, shellJobs, ui, signal, notice, receipt, queryResult, input, modelSelection,
    providers, pages, buildContext, sessionCommand, requireIdle, setUp} = deps;
  const {beginTask, dispatchInput, ownerIsBusy} = input;
  /** Without a model a message has nowhere to go: say so before it leaves the composer. A member with a model of its own can still be asked. */
  const requireModel = (owner: string) => {
    if (modelSelection.current().model || !isDirector(owner) && actors.find(owner)?.defaultModel?.model) return;
    throw new InputRejected('No model is connected yet. Run /setup to connect one.');
  };
  const anamnesisCommand = createAnamnesisCommand({surfaces, anamnesis, registry, modelPool, receipt, env, ...(deps.editFile ? {editFile: deps.editFile} : {})});
  const jobsCommand = createJobsCommand({surfaces, shellJobs});
  const tasksCommand = createTasksCommand({surfaces, store, session, actors, deliveries: () => actorServices.deliveries.snapshot(), journalPath: () => tools.automa?.journalPath?.(session),
    costs: async () => activityCosts((await Promise.all(owners.map(owner => journal.load(session, owner).catch(() => [])))).flat())});
  createPlanPages({surfaces, board: plans, tasks: tasksCommand, actors, store, session, workTitle: id => tasksCommand.titleOf(id)});
  /** `/providers check` and `/check-provider`: one request against the session provider, reported in a result panel. */
  const checkProvider = async (source: string) => {
    if (ensemble.isBusy()) throw new InputRejected('Tasks are running. Wait or cancel before checking provider.');
    const selection = registry.selection();
    await queryResult(source, 'Provider check', async () => {
      const result = await registry.check(signal);
      return 'Provider check succeeded: ' + selection.provider + ' / ' + selection.model + '\n' + result.text + '\nLatency: ' + result.elapsedMs + ' ms';
    });
  };
  // Claim the surface before the scan. A late answer cannot replace a new command or reopen a dismissed card.
  async function showWorkbench(source: string, page: Promise<QueryPage>, team: boolean, assetId?: string) {
    state.pageOwner = source;
    state.activeCommandPage = '';
    const actorId = team ? null : source;
    const frame = workbenchFrame(actorId);
    surfaces.openWorkbench({...frame, workbench: {actorId, ...(team && {focusActorId: source}), ...(assetId && {assetId})}},
      buildContext(source).telemetry);
    const loading = surfaces.getSnapshot();
    try {
      const ready = await page;
      if (surfaces.getSnapshot() === loading && !signal.aborted) surfaces.updateWorkbench(ready);
    } catch (error) {
      if (surfaces.getSnapshot() === loading) surfaces.close();
      throw error;
    }
  }
  surfaces.inspectTool = async (messageId, child) => {
    if (state.closed || surfaces.getSnapshot() || authentication.getSnapshot()) return false;
    const message = store.getSnapshot().messages.findLast(m => m.id === messageId);
    if (message?.sessionId !== session || message.kind !== 'tool' || !actors.find(message.ownerId)) return false;
    const call = child === undefined ? message.step?.call : message.step?.script?.[child]?.call;
    const assetId = call && toolCallAssetId(call, child !== undefined);
    if (!assetId) return false;
    const owner = message.ownerId;
    state.commandOwner = owner;
    await showWorkbench(owner, buildContext(owner).workbench!(false), false, assetId);
    return true;
  };
  function busyReason(): string | undefined {
    if (state.permissionTask) return 'Permissions are saving, please wait...';
    if (modelSelection.isSelecting()) return 'Model settings are saving, please try again shortly...';
    if (state.reloadTask) return 'Resources are reloading, please wait...';
    if (state.compactTask) return 'Context is compacting, please wait or cancel...';
    return undefined;
  }
  async function beforeEnsembleChange() {
    const blocked = busyReason();
    if (blocked) return blocked;
    await deps.foregroundSubmitted();
    return state.closed ? 'The session is closed.' : busyReason();
  }
  return async function submit(raw: string, source: string, inputDelivery: SubmitDelivery): Promise<void> {
    const text = raw.trim();
    if (!text || state.closed) return;
    const delivery = submitDeliverySchema.parse(inputDelivery);
    // Both trimming and @ routing remove a prefix. Never search for a tag to rediscover its position.
    const attachmentsFor = (body: string) => {
      if (!delivery.attachments?.length) return;
      const removed = raw.length - raw.trimStart().length + text.length - body.length;
      const refs = validAttachments(body, delivery.attachments.map(a => ({...a, start: a.start - removed})));
      return refs.length ? refs : undefined;
    };
    if (delivery.mode === 'steer' && /^[@/]/.test(text)) throw new InputRejected('Steering cannot execute commands or actor-routing syntax. Use Queue instead.');
    const local = localCommand(text);
    const blocked = !local && busyReason();
    if (blocked) throw new InputRejected(blocked);
    if (authentication.getSnapshot()) throw new InputRejected('Authentication is in progress, please complete or cancel first');
    // Sidebar visibility belongs to the terminal. It never replaces the current pane.
    if (local?.kind === 'team' || local?.kind === 'sidebar') return tasksCommand[local.kind](local.argument);
    if (!local && /^\/gallery(?:\s|$)/i.test(text)) throw new InputRejected('Unknown gallery address. Try /gallery or /gallery components/cards/edit.');
    const previousSurface = surfaces.getSnapshot();
    if (previousSurface) {
      if (text.startsWith('/') || previousSurface.kind === 'result' && previousSurface.ownerId && previousSurface.ownerId !== source) {
        surfaces.close();
      } else {
        throw new InputRejected('Please close the current command pane first');
      }
    }
    state.commandOwner = source;
    if (local?.kind === 'gallery') return surfaces.openGallery(local.address);
    if (local?.kind === 'notices') return surfaces.openNotices();
    if (local?.kind === 'jobs') return jobsCommand.open();
    if (local?.kind === 'ensemble' || local?.kind === 'skills') {
      state.pageOwner = source;
      return pages.openEnsemble(source, local.kind === 'skills' ? 'skills' : undefined, beforeEnsembleChange);
    }
    if (local?.kind === 'query') {
      const {query} = local;
      const page = queryPage(buildContext, query, source);
      if (page instanceof Promise) return showWorkbench(source, page, query !== 'workbench me');
      if (query === 'help') receipt(page.tabs[0]!.lines.join('\n'), 'panel', page.title, source);
      else {
        state.pageOwner = source;
        state.activeCommandPage = text;
        surfaces.openPage(page.title, page.tabs, page.initialTab);
      }
      return;
    }
    if (delivery.mode === 'steer') {
      const target = store.activities.get(session, delivery.activityId);
      if (!target || !isWorking(target.status)) throw new InputRejected('The steering target is no longer active. The draft was not queued.');
      if (target.ownerId !== source) throw new InputRejected('The steering target does not match the selected Actor window.');
      await beginTask();
      if (!await ensemble.injectTaskMessage(target.ownerId, text, 'steered', undefined, 'queue',
        {activityId: delivery.activityId, inputKind: 'human', kind: 'human_steer', attachments: attachmentsFor(text)})) {
        throw new Error('The steering target is no longer available. The draft was not queued.');
      }
      return;
    }
    if (/^\/(new|resume|rename|clear|rewind)(?:\s|$)/.test(text) && await sessionCommand(text)) return;
    if (text === '/setup' || text === '/login' || text.startsWith('/login ')) {
      if (ensemble.isBusy() && (text !== '/login openai-auth' || !authentication.accounts?.view().items.length)) {
        throw new InputRejected('Tasks are running. Wait or cancel before logging in.');
      }
      // The command is done once the page is open: the composer is free again, and a page put aside does not hold it.
      if (text === '/setup') {void setUp(source); return;}
      state.loginOwner = source;
      const target = text.startsWith('/login ') ? text.slice(7).trim() : '';
      // A known provider jumps to its key flow, account flow or edit menu in the wizard; any other name is an error.
      if (target && !(await providers.wizardRows()).some(row => row.name === target)) throw new Error("Unknown provider '" + target + "'. Run /login to choose a provider or add a custom endpoint.");
      const outcome = await providers.loginWizard(source, target || undefined);
      if (outcome === 'selected') return;
      if (outcome === 'cancelled') {
        notice('Login wizard closed without changes.', 'command_result', source, undefined, {presentation: 'silent'});
      } else if (outcome !== 'failed') {
        markOnboardingDone(ONBOARDING_VERSION, homeDir);
        receipt('Provider changes saved.', 'status', undefined, source);
      }
      return;
    }
    if (text === '/permissions mode') {
      void surfaces.openPicker({title: 'Permission Mode', description: 'Explicit deny is shared across all 3 tiers; pending actions will be re-evaluated', current: permissions.mode},
        async () => ({items: Object.entries(permissionModes).map(([id, mode]) => ({id, label: id, description: mode.description, color: palette[mode.colorToken]}))}),
        async id => {await permissions.setMode(permissionModeSchema.parse(id)); return {message: 'Permission mode: ' + id, presentation: 'status'};});
      return;
    }
    if (text.startsWith('/permissions ')) {
      state.permissionTask = (async () => {
        const parts = text.slice(13).trim().split(/\s+/);
        if (parts[0] === 'mode') {if (parts.length !== 2) throw new InputRejected('Usage: /permissions mode default|auto|creative'); await permissions.setMode(permissionModeSchema.parse(parts[1]));}
        else if (parts[0] === 'revoke' && parts.length === 2) await permissions.revoke(parts[1]!, session);
        else if (parts[0] === 'add' && parts.length >= 5) await permissions.add({scope: permissionScopeSchema.parse(parts[1]), decision: permissionDecisionSchema.parse(parts[2]), tool: z.string().min(1).parse(parts[3]), pattern: parts.slice(4).join(' ')}, session);
        else throw new Error('Run /permissions to view usage');
        receipt('Permissions updated.', 'status', undefined, source);
      })();
      try {await state.permissionTask;} finally {state.permissionTask = undefined;}
      return;
    }
    // `/model anamnesis [model [effort] | inherit]`: Anamnesis is no actor, so its binding goes through the Anamnesis page's API.
    const anamnesisModel = /^\/model\s+anamnesis(?:\s+([\s\S]*))?$/i.exec(text);
    if (anamnesisModel) {
      const spec = anamnesisModel[1]?.trim() ?? '';
      if (!spec) {await anamnesisCommand.openModel(); return;}
      if (['inherit', 'follow', 'logox'].includes(spec.toLowerCase())) {await anamnesis.setAnamnesisModel(undefined); receipt('Anamnesis follows Logox.', 'status', undefined, source); return;}
      const binding = modelSelection.typedBinding(spec);
      await anamnesis.setAnamnesisModel(binding);
      receipt('Anamnesis model set to: ' + binding.provider + '/' + binding.model + (binding.effort ? ' · ' + binding.effort : ''), 'status', undefined, source);
      return;
    }
    if (text.startsWith('/model ') || text === '/model') {
      await modelSelection.modelCommand(text, source);
      return;
    }
    if (text === '/critters') {
      try {await ui.toggleTheater();}
      catch {throw new Error('Could not save the critter setting; it is unchanged.');}
      return;
    }
    if (text === '/name' || text.startsWith('/name ')) {
      const arg = text.slice(5).trim();
      if (!arg) {
        receipt(state.userName ? 'Preferred name: ' + state.userName : 'No preferred name set (shown as You). Use /name <new name> to set one.', 'status', undefined, source);
        return;
      }
      const reset = arg === '--reset';
      const next = reset ? undefined : sanitizeUserName(arg);
      if (!reset && !next) throw new InputRejected('Usage: /name <new name> | /name --reset');
      try {await ui.saveName(next);}
      catch {throw new Error('Could not save the preferred name; it is unchanged.');}
      receipt(state.userName ? 'Preferred name set to ' + state.userName + '.' + (sanitizeUserName(arg) !== arg ? ' (Limited to ' + USER_NAME_MAX_CELLS + ' cells, control characters removed.)' : '') : 'Preferred name cleared.', 'status', undefined, source);
      return;
    }
    state.pageOwner = source;
    if (text === '/settings' || text === '/animations') {pages.openSettings(); return;}
    if (text === '/theme') {pages.openTheme(); return;}
    const anamnesisArgs = /^\/anamnesis(?:\s+([\s\S]*))?$/i.exec(text);
    if (anamnesisArgs) {await anamnesisCommand.command(anamnesisArgs[1] ?? '', source); return;}
    const pageSpec = createCommandTabsFor(text, buildContext());
    if (pageSpec) {
      state.activeCommandPage = text;

      surfaces.openPage(pageSpec.title, pageSpec.tabs, pageSpec.initialTab, pages.pageActions(pageSpec.tabs.filter(tab => tab.toggles).length <= 1)); return;
    }
    if (text === '/reload') {
      requireIdle();
      state.reloadTask = queryResult(source, 'Resource reload', async () => {
        const programsChanged = await toolRegistry.reloadUserConfigs();
        const report = await reloadResources(resources, () => loadConfig(cwd, {}, env,
          resourceOptions?.home, resourceOptions?.boundary, undefined, tools.options.dataDir), programsChanged);
        if (report.prefixChanged) contexts.invalidatePrefix();
        const actorState = await actors.reload(); await memory.refresh(); contexts.invalidatePrefix();
        for (const issue of actorState.issues) notice('Actor failed to load: ' + issue.path + ' · ' + issue.reason, 'command_error', source);
        return report.text;
      });
      try {await state.reloadTask;} finally {state.reloadTask = undefined;}
      return;
    }
    const effortCommand = /^\/(?:effort|thinking|think)(?:\s+(\S+))?$/.exec(text);
    if (effortCommand) {
      if (!effortCommand[1]) {modelSelection.openThinking(); return;}
      const effort = effortSchema.safeParse(effortCommand[1]);
      if (!effort.success) throw new InputRejected('Thinking effort: auto/off/low/medium/high/max; see /effort');
      await modelSelection.saveEffort(effort.data); receipt('Thinking effort: ' + effort.data + ' (saved)' + modelSelection.impact(), 'status', undefined, source); return;
    }
    if (text === '/models') {
      const provider = modelSelection.current().provider;
      await queryResult(source, 'Available models', async () => {
        const models = await registry.models(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
        modelSelection.rememberProvider(provider, models);
        return modelSelection.markedList(provider, models) || 'Provider returned empty model list';
      }); return;
    }
    if (text.startsWith('/providers ')) {
      const parts = text.replace(/^\/providers\s+/, '').trim().split(/\s+/);
      if (parts[0] === 'check') {await checkProvider(source); return;}
      if (parts[0] === 'unregister' || parts[0] === 'logout') {
        if (ensemble.isBusy()) throw new InputRejected('Tasks are running. Wait or cancel before unregistering provider.');
        const target = parts[1];
        if (!target) throw new InputRejected('Usage: /providers unregister <name>');
        if (target === 'openai-auth') throw new InputRejected('Use /login openai-auth to sign out of one account, or /providers to confirm removing all ChatGPT logins.');
        await providers.removeProvider(target, source);
        receipt("Provider '" + target + "' unregistered successfully.", 'status', undefined, source); return;
      }
      if (ensemble.isBusy()) throw new InputRejected('Tasks are running. Wait or cancel before switching provider.');
      if (!parts[0] || parts.length > 2) throw new InputRejected('Usage: /providers <name> [model]');
      await modelSelection.saveSelection(registry.candidate(parts[0], parts[1]));
      receipt('Current provider: ' + modelSelection.current().provider + '\nModel: ' + (modelSelection.current().model || 'Select with /model'), 'status', undefined, source); return;
    }
    if (text === '/check-provider') {await checkProvider(source); return;}
    const fold = /^\/fold(?:\s+(keep|restore)(?:\s+([a-z][a-z0-9_-]*))?)?$/.exec(text);
    if (fold) {
      if (!fold[1]) throw new InputRejected('Usage: /fold keep|restore [actor]');
      const identity = {sessionId: session, ownerId: fold[2] ?? source};
      receipt(await (fold[1] === 'keep' ? contexts.keepFullContext(identity) : contexts.restoreFullContext(identity)), 'status', undefined, source);
      return;
    }
    if (text === '/compact') {
      requireIdle();
      const activityId = randomUUID(), controller = new AbortController();
      store.activities.create({sessionId: session, activityId, ownerId: source, kind: isDirector(source) ? 'director' : 'actor',
        title: 'Compact', status: 'running', stage: 'Compacting context', detail: 'Preserving raw journal without executing tools'});
      const operation = (async () => {
        try {
          const role = actors.find(source);
          const identity = {sessionId: session, ownerId: source, activityId};
          const base = await agentRequestBase(cwd, source, actorServices.tools(source), resources,
            role ? {prompt: role.prompt, compression: role.compression, visibility: {actorId: source, skills: role.skills}} : undefined, true, getActorScratchpadDir(cwd, session, source),
            undefined, toolRegistry, undefined, memory.prompt());
          await contexts.prepare(identity, contexts.requestBase(identity, base), controller.signal, true);
          controller.signal.throwIfAborted();
          store.activities.update(session, activityId, {status: 'completed', stage: 'Compacted'});
        } catch (error) {
          store.activities.update(session, activityId, {status: controller.signal.aborted ? 'cancelled' : 'failed',
            stage: controller.signal.aborted ? 'Aborted' : 'Compaction failed', detail: error instanceof Error ? error.message : String(error)});
          notice(controller.signal.aborted ? 'Compaction cancelled. Raw records preserved.' : 'Compaction failed: ' + (error instanceof Error ? error.message : String(error)),
            controller.signal.aborted ? 'task_notice' : 'command_error', source, activityId);
        } finally {state.compactTask = undefined;}
      })();
      state.compactTask = {activityId, controller, done: operation};
      await operation;
      return;
    }
    if (text === '/undo') {
      if (ensemble.isBusy()) throw new InputRejected('Tasks are running. Wait or cancel before undoing.');
      await queryResult(source, 'File undo', async () => {
        const activities = new Set((await journal.activeTasks(session)).map(task => task.activityId));
        for (const owner of owners) for (const entry of await journal.load(session, owner)) if (entry.activityId) activities.add(entry.activityId);
        const paths = await tools.snapshots.undo([...activities], session);
        if (!paths.length) {receipt('No file changes to undo', 'status', undefined, source); return undefined;}
        deps.onUndo?.(source);
        return 'Undone:\n' + paths.join('\n');
      }); return;
    }
    if (text === '/doctor') {
      const {runDoctorChecks, doctorLines} = await import('../doctor.js');
      await queryResult(source, 'Logox Doctor', async () => {
        const lines = doctorLines(await runDoctorChecks(cwd, homeDir));
        return {text: lines.map(line => line.text).join('\n'), lines};
      });
      return;
    }
    if (text.startsWith('/cast ')) {
      const prompt = text.slice(6).trim();
      if (!prompt) throw new InputRejected('Please specify a task prompt for actors');
      await beginTask();
      ensemble.dispatchBatch((['aletheia', 'techne', 'kalon'] as const).map(ownerId => ({ownerId, prompt}))); return;
    }
    let commandKey: string | undefined;
    if (text.startsWith('/')) {
      const visibility = {actorId: source, skills: actors.find(source)?.skills ?? []};
      const method = resources.command(text, visibility);
      if (method?.command.skill && !method.skill) throw new InputRejected('The command skill is unavailable to this actor. Check /skills.');
      // Restoring an archived skill is not an invocation.
      const name = text.slice(1).split(/\s/, 1)[0]!.toLowerCase();
      // A skill the person retired in `/skills` is restored only there (the curator refuses it here with that reason).
      const archived = !method && resources.archivedFor(visibility).find(item => item.name === name);
      if (archived && resources.curator) {
        try {await resources.curator.restore(archived.name);}
        catch (error) {throw new InputRejected('Could not restore ' + archived.name + ': ' + (error instanceof Error ? error.message : 'failed'));}
        receipt('Restored skill ' + archived.name + '; it is available to the Skill tool again.', 'status', undefined, source); return;
      }
      if (!method) throw new InputRejected('Unknown command. Run /help to view available commands.');
      commandKey = method.key;
    }
    if (text.startsWith('@')) {
      const mention = leadingActorMention(text);
      if (!mention || !actors.find(mention.owner)) throw new InputRejected('Unknown actor name. Use /ensemble to view available members, then switch or message with @<actor> [message].');
      const {owner, body} = mention;
      surfaces.requestWindow(owner);
      if (!body) return;
      requireModel(owner);
      await beginTask();
      if (ownerIsBusy(owner)) {
        // The target is mid-round: hold the message above the composer (not in the timeline) until the round ends or Send now steers it.
        store.addPending({sessionId: session, ownerId: owner, windowId: owner, text: body, attachments: attachmentsFor(body)});
        return;
      }
      await dispatchInput(owner, body, isDirector(owner) ? owner : 'direct', attachmentsFor(body));
      return;
    }
    requireModel(source);
    await beginTask();
    if (ownerIsBusy(source)) {
      // The target is mid-round: hold the message above the composer (not in the timeline) until the round ends or Send now steers it.
      store.addPending({sessionId: session, ownerId: source, windowId: source, text, attachments: attachmentsFor(text), commandKey});
      return;
    }
    await dispatchInput(source, text, isDirector(source) ? source : 'direct', attachmentsFor(text), commandKey);
  };
}
