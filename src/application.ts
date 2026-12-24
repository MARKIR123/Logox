/**
 * The application container. `createSessionApplication` is a composition root: it constructs the services of one session
 * (stores, registry, model pool, ensemble, command surfaces), hands each service group its dependencies explicitly, and
 * returns the public object the TUI and the tests drive. Behaviour lives in the group modules: `src/app/` (state, status,
 * request assembly, input delivery, restore, command dispatch), `src/commands/` (model selection, pages, provider page,
 * command context) and `src/providers/management.ts`. Statement order below is the startup order; keep it.
 */
import {isFinished, isUnsuccessful, isWorking} from './runtime/activity-status.js';
import {mailboxItems, type MailboxSource} from './runtime/mailbox.js';
import {DIRECTOR_ID, isDirector} from './runtime/director-id.js';
import {InputRejected} from './runtime/input-rejected.js';
import {isOutageWake} from './runtime/outage.js';
import {formatOutageNotice, formatRetryNotice} from './runtime/retry-notice.js';
import type {ResourceOptions} from './resources/manager.js';
import type {ExtensionApproval} from './extensions/mcp.js';
import {TerminalTools} from './extensions/terminal-tools.js';
import {ProjectExtensions, observeTasks, observeExtra} from './extensions/runtime.js';
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {CommandSurfaces} from './commands/surfaces.js';
import type {ResultLine} from './runtime/command-surface.js';
import {join} from 'node:path';
import {z} from 'zod';
import {DynamicEnsemble} from './actors/ensemble.js';
import {ActorCatalog} from './actors/catalog.js';
import {ActorServices} from './actors/services.js';
import {budgetKey} from './actors/recovery.js';
import {roundScope, workingNames} from './runtime/round-scope.js';
import {DeliveryQueue} from './actors/delivery-queue.js';
import {TaskModels, TaskModelLedger} from './actors/task-models.js';
import {runsTaskModel, settledForHarvest, waitsOnPeers} from './actors/facts.js';
import type {Config} from './config/config.js';
import {StateFile, preferenceSchema} from './config/model-preferences.js';
import {applyUiSettings, uiSettings} from './config/ui-settings.js';
import {applyThemePreset} from './config/theme-presets.js';
import {RoundNotifier} from './tui/terminal/notify.js';
import {terminalFocus} from './tui/terminal/focus.js';
import {UsageLedger} from './context/usage.js';
import {ContextManager} from './context/manager.js';
import {formatPlanDigest} from './context/round-memory.js';
import {createAgent} from './kernel/agent.js';
import {cacheLifetimeFor} from './app/cache-lifetime.js';
import {collectProjectReentry, formatRestoreSummary, formatWelcomeBody, summarizeOpenPlan} from './app/reentry.js';
import {memoryReadKey, skillReadKey} from './anamnesis/read-state.js';
import {getScratchpadDir, ensureScratchpadDir, pastedImageDir} from './kernel/scratchpad.js';
import {resolveProviderCapabilities, usesAppendOnlyHistory} from './providers/capabilities.js';
import {ProviderRegistry} from './providers/registry.js';
import {SessionAccount} from './providers/session-account.js';
import {LoginFlow} from './providers/login.js';
import {createProviderManagement} from './providers/management.js';
import type {SharedServices} from './host/shared-services.js';
import {readOnboardingPrefs, markOnboardingDone, markOnboardingSkipped, shouldOfferOnboarding, ONBOARDING_VERSION} from './config/onboarding-preferences.js';
import {ModelPool} from './providers/model-pool.js';
import {ensureProjectBulletin} from './actors/bulletin.js';
import {RuntimeStore} from './runtime/store.js';
import {automaNotice} from './runtime/provenance.js';
import {Journal} from './store/journal.js';
import {SessionManager} from './store/sessions.js';
import type {SubmitDelivery} from './runtime/delivery.js';
export type {SubmitDelivery} from './runtime/delivery.js';
import type {PermissionEngine} from './permissions/engine.js';
import {permissionJournal} from './permissions/journal.js';
import {createApprovalModel} from './permissions/approval-model.js';
import {APPROVAL_MODEL_KEY} from './tools/tool-models.js';
import {Tools} from './tools/tools.js';
import {USER_STOP_REASON, killActiveProcess, killActivityProcesses, killBackgroundJobs, listBackgroundJobs} from './tools/process.js';
import {Prosoche} from './actors/prosoche.js';
import {asksFor} from './runtime/asks.js';
import {createManagedApplication} from './application-sessions.js';
import type {Provider} from './runtime/messages.js';
import {SystemHistory} from './store/system-history.js';
import {previousWeekSummary, readTelemetrySummary, refreshTelemetrySummary} from './store/telemetry-cache.js';
import {takeWorkbenchRefresh} from './commands/workbench-model.js';
import {evalRoot, listEvalReportSummaries} from './store/eval-reports.js';
import type {EvalRunnerFactory, WorkbenchEvals} from './commands/workbench-evals.js';
import {workbenchFrame} from './commands/workbench.js';
import {StatusbarPreferences} from './config/statusbar-preferences.js';
import {ToolRegistry} from './tools/registry.js';
import type {CommandContext} from './commands.js';
import {createModelSelection} from './commands/model-selection.js';
import {createProvidersPage} from './commands/providers-page.js';
import {createCommandContext, workbenchEvalOptions} from './commands/command-context.js';
import {createPages, selectedTheme} from './commands/pages.js';
import {createSessionStatus} from './app/status.js';
import {createRequestAssembly} from './app/request.js';
import {consultColleague} from './app/consultation.js';
import {createPlans} from './app/plans.js';
import {createInput} from './app/input.js';
import {createSubmit} from './app/submit.js';
import {localCommand, type SessionQuery} from './runtime/session-query.js';
import {queryPage} from './application-commands.js';
import {createAnamnesis, type AnamnesisAppOptions} from './app/anamnesis.js';
import {ANAMNESIS_ID} from './anamnesis/model.js';
import {recoverCheckpoints, replaySession} from './app/restore.js';
import {createNotices} from './app/notices.js';
import {createShellJobs} from './app/shell-jobs.js';
import type {SkillUsage} from './resources/skill-usage.js';
import type {SessionState} from './app/state.js';

export interface ApplicationOptions {
  cwd: string;
  /** Allocated by the workspace registry when a base key collides. */
  dataDir?: string;
  shared?: SharedServices;
  evalRunner?: EvalRunnerFactory;
  sessionId?: string;
  resume?: boolean;
  config?: Config;
  provider?: Provider;
  /** Test hook: Director wake delays while a provider is down (default 30 s, 2 min, 5 min). */
  outageDelaysMs?: readonly number[];
  fetcher?: typeof fetch;
  authPath?: string;
  env?: NodeJS.ProcessEnv;
  resourceOptions?: ResourceOptions;
  extensions?: ProjectExtensions;
  approveExtension?: ExtensionApproval;
  statusbarPath?: string;
  /** Test hook: the card clock, the date shown to the model and the headless switch of Anamnesis. */
  anamnesis?: AnamnesisAppOptions;
  /** Test hook: overrides the external editor opener (`openInEditor`) used by `/anamnesis`. */
  editFile?: (path: string) => Promise<{readonly ok: boolean; readonly message: string}>;
  /** False for embedded adapters: no terminal onboarding, notifications or other TTY-only side effects. */
  interactive?: boolean;
  onRepeatLimit?: (reason: string) => void;
  /** False when nothing may appear in the project until an actor writes it (headless runs): the bulletin is then not seeded at startup. */
  seedBulletin?: boolean;
}
export interface SessionApplicationOptions extends ApplicationOptions {
  arrival?: boolean;
  evals: WorkbenchEvals;
  sessionId: string;
  /** The project data folder holding `state/` (see `src/config/project-data.ts:projectDataDir()`). */
  dataDir: string;
  config: Config;
  registry: ProviderRegistry;
  preferences: StateFile<z.infer<typeof preferenceSchema>>;
  permissions: PermissionEngine;
  tools: Tools;
  usage: UsageLedger;
  extensions: ProjectExtensions;
  actors: ActorCatalog;
  renameTitle?: import('./anamnesis/service.js').RenameTitle;
  sessionCommand(text: string): Promise<boolean>;
  requestReload?(activityId: string): string;
  beforeTask(): Promise<void>;
  isPersistent(): boolean;
  /** Preferences loaded once by the project host and shared by every session. */
  statusbar?: StatusbarPreferences;
  modelPool?: ModelPool;
  gitStatus: import('./extensions/git-status.js').GitStatusSource;
  uiPreferences: SharedServices['uiPreferences'];
  /** Project skill usage store wired by the host for learned-skill reuse evidence. */
  skillUsage?: SkillUsage;
}
export async function createSessionApplication(options: SessionApplicationOptions) {
  const {cwd, config, preferences, permissions, tools, usage, extensions, actors} = options;
  const interactive = options.interactive !== false;
  const stateDir = join(options.dataDir, 'state'), session = options.sessionId;
  const accounts = await new SessionAccount(options.registry.auth, join(stateDir, 'sessions', session), options.isPersistent).open();
  const registry = options.registry.forSession(() => accounts.current());
  const initialSelection = registry.selection();
  const commands = new AbortController();
  const store = new RuntimeStore(), journal = new Journal(join(stateDir, 'sessions'));
  const deliveries = new DeliveryQueue(session, journal, pastedImageDir(cwd, session));
  const resources = extensions.resources;
  const systems = new SystemHistory(session, store, journal, options.isPersistent);
  const statusbar = options.statusbar ?? new StatusbarPreferences(options.statusbarPath ?? join(options.resourceOptions?.home ?? homedir(), '.logox', 'statusbar.json'));
  const state: SessionState = {closed: false, commandOwner: DIRECTOR_ID, loginOwner: DIRECTOR_ID, pageOwner: DIRECTOR_ID, activeCommandPage: '',
    userName: options.uiPreferences.userName, compactTask: undefined, reloadTask: undefined, permissionTask: undefined};
  const notice = (text: string, kind: Parameters<SystemHistory['emit']>[1] = 'command_result', owner = state.commandOwner, activityId?: string,
    display: NonNullable<Parameters<SystemHistory['emit']>[5]> = {}) => {
    const presentation = display.presentation ?? 'timeline';
    systems.emit(text, kind, owner, activityId, true, {...display, presentation});
    extensions.hooks.emit('notification', {session_id: session});
  };
  const receipt = (text: string, presentation: 'silent' | 'status' | 'panel', title?: string, owner = state.commandOwner) => {
    notice(text, 'command_result', owner, undefined, {presentation, ...(title ? {title} : {})});
    if (presentation === 'panel') surfaces.openResult(title ?? 'Command result', text, {sessionId: session, ownerId: owner});
  };
  const queryResult = async (owner: string, title: string, query: () => Promise<string | {text: string; lines: readonly ResultLine[]} | undefined>) => {
    const id = surfaces.openResult(title, 'Loading...', {sessionId: session, ownerId: owner});
    try {
      const result = await query();
      if (state.closed) return;
      if (result === undefined) {if (surfaces.getSnapshot()?.id === id) surfaces.cancel(); return;}
      const text = typeof result === 'string' ? result : result.text;
      notice(text, 'command_result', owner, undefined, {presentation: 'panel', title});
      surfaces.updateResult(id, text, typeof result === 'string' ? undefined : result.lines);
    } catch (error) {
      if (surfaces.getSnapshot()?.id === id) surfaces.cancel();
      throw error;
    }
  };
  const scratchpad = getScratchpadDir(cwd, session);
  void ensureScratchpadDir(cwd, session);
  permissions.setScratchpadDir(scratchpad, session);
  const directorReports = new Map<string, string>();
  const homeDir = options.resourceOptions?.home ?? homedir();
  const toolRegistry = new ToolRegistry(cwd, homeDir, undefined, () => config.tools.script);
  let statusbarLoadError: string | undefined;
  // Read persisted `events.json` in parallel with startup I/O, but defer replaying it into `store` until `replaySession()`
  // merges it chronologically with the ledgers (otherwise mid-task actor notices prepend ahead of the user's first prompt).
  const [systemEvents] = await Promise.all([
    journal.systemEvents(session),
    toolRegistry.reloadUserConfigs(),
    options.statusbar ? Promise.resolve() : statusbar.load().catch(error => {
      statusbarLoadError = error instanceof Error ? error.message : 'Could not read statusbar preferences; using default layout.';
    }),
  ]);
  tools.setRegistry(toolRegistry, session);
  tools.setActivityProbe(() => store.getSnapshot().activities, session);
  const modelPool = options.modelPool?.forRegistry(registry) ?? new ModelPool(registry, join(homeDir, '.logox', 'models-store.json'));
  const taskModelLedger = new TaskModelLedger(join(stateDir, 'task-models'));
  const taskModels = new TaskModels({registry, ledger: taskModelLedger,
    defaultModel: owner => actors.modelStorage.get(owner) ?? actors.find(owner)?.defaultModel,
    defaultFallbackModel: () => {
      const active = registry.selection();
      if (active && registry.names().includes(active.provider)) return {provider: active.provider, model: active.model};
      return undefined;
    },
    provider: (_selection, provider) => options.provider ?? provider,
    checkpoint: async checkpoint => {
      const activity = store.activities.get(session, checkpoint.activityId);
      if (activity && !isFinished(activity.status)) store.activities.update(session, checkpoint.activityId,
        {taskModel: {initial: checkpoint.initial, actual: checkpoint.actual, inherited: checkpoint.inherited, switched: checkpoint.switched, phase: checkpoint.phase}});
    },
    summaryModel: identity => {
      const policy = actorServices.policy(identity.ownerId);
      if (!policy.summary_provider && !policy.summary_model) return undefined;
      return {provider: policy.summary_provider ?? taskModels.selection(identity).provider,
        model: policy.summary_model ?? taskModels.selection(identity).model};
    },
  });
  if (options.seedBulletin !== false) void ensureProjectBulletin(cwd);
  const changing = () => !!state.compactTask || modelSelection.isSelecting() || !!state.reloadTask || !!state.permissionTask;
  const busy = () => ensemble.isBusy() || changing();
  const requireIdle = (allowActiveTasks = false) => {
    if (changing() || !allowActiveTasks && ensemble.isBusy()) throw new Error('Tasks are running. Wait for completion or cancel before this change.');
  };
  // The plans of this session (`<project>/.logox/plans/`): read before anything asks for them, so a resumed session finds its plan.
  const plans = createPlans({session, cwd, store, journal, actors, notice: text => notice('[Plan] ' + text, 'task_notice', DIRECTOR_ID),
    cancel: (activityId, reason) => {ensemble.cancel(activityId, 'director_cancel', reason);}});
  await plans.load();
  const actorServices = new ActorServices({onRework: (owner, id) => systems.recordAction('rework', owner, id),
    sessionId: session, catalog: actors, registry, resources, journal, config, deliveries, toolRegistry, plans,
    historySessions: SessionManager.forData(options.dataDir, cwd),
    learningSource: (kind, name) => anamnesis.lifecycle.learningSource(kind, name),
    consult: (to, question, context) => consultColleague({cwd, actors, taskModels, resources, tools, contexts, snapshot: store.getSnapshot(),
      memories: anamnesis.lifecycle.memoryIndex(), configureMeter: sessionStatus.configureMeter}, to, question, context),
    notice: text => notice(text, 'task_notice', DIRECTOR_ID),
    ...(options.outageDelaysMs ? {outageDelaysMs: options.outageDelaysMs} : {}),
    // The wait is process state: status line only, never a timeline row.
    outageNotice: (text, _first, networkNotice) => notice(text, 'task_notice', DIRECTOR_ID, undefined, {presentation: 'status', networkNotice}),
    // A live-only marker (never persisted): the timeline hides the wait notices before it, and a replayed session hides them all.
    outageEnded: () => {
      const networkNotice = {kind: 'outage_ended'} as const;
      systems.emit(formatOutageNotice(networkNotice), 'task_notice', DIRECTOR_ID, undefined, false, {presentation: 'silent', networkNotice});
    },
    requireIdle: () => requireIdle(),
    enqueue: (owner, prompt, source, origin) => ensemble.dispatch(owner, prompt, source, origin),
    getActiveTask: (owner) => ensemble.getActiveTask(owner),
    canReceiveMessage: owner => ensemble.canReceiveMessage(owner),
    injectMessage: (target, msg, src, sum, mode, reply = false) => ensemble.injectTaskMessage(target, msg, src, sum, mode, {reply}),
    expectsReply: (from, to) => asksFor(store).owed(session, from).some(ask => ask.from === to),
    cancelTool: (actorId, toolId, reason) => ensemble.cancelTool(actorId, toolId, reason),
    cancelActor: (actorId, scope, toolId, reason, activityId) => ensemble.cancelActor(actorId, scope, toolId, reason, activityId),
    cancelActivity: (activityId, reason) => ensemble.cancel(activityId, 'director_cancel', reason),
    getSnapshot: () => store.getSnapshot(),
    projectDir: cwd,
    pauseBatch: batch => ensemble.pauseBatch(batch),
    resumeBatch: batch => ensemble.resumeBatch(batch),
    resumePaused: (activity, prompt) => ensemble.resumePaused(activity, prompt),
    coordinationPath: join(stateDir, 'actor-coordination', createHash('sha256').update(session).digest('hex') + '.json'),
    ...(options.requestReload ? {requestReload: options.requestReload} : {}),
    authorize: (call, context) => tools.authorizeExtension(call, context, call.name === 'Reload' ? 'unknown' : 'read'),
    modelResolver: (actorId: string) => {
      const identity = {sessionId: session, ownerId: actorId};
      const configured = (isDirector(actorId) ? undefined : actors.modelStorage.get(actorId) ?? actors.find(actorId)?.defaultModel) ?? registry.selection();
      try {
        // A running task reports what it runs with; otherwise the model and effort the next task would start with (so a saved binding shows at once).
        const running = runsTaskModel(store.getSnapshot(), session, actorId);
        const sel = running ? taskModels.selection(identity) : taskModels.idleSelection(actorId);
        const th = running ? taskModels.thinking(identity) : taskModels.thinkingOf(sel);
        return {provider: sel.provider, model: sel.model, effort: th.effort, levels: th.levels};
      } catch {
        // Display remains available before model selection or when a provider is unavailable.
        return configured.model.trim() ? {provider: configured.provider, model: configured.model} : undefined;
      }
    },
    modelPool,
  });
  const contexts = new ContextManager({journal, pricing: config, cwd,
    compacted: identity => systems.recordAction('compaction', identity.ownerId),
    // Plan segments for the routine fold and the cliff compaction: the newest plan's root, the open plan's root and the digest line of an ended plan.
    segments: () => {
      const ended = new Map<string, (compact: boolean) => Promise<string>>();
      for (const plan of plans.inMemory()) {
        if (plan.root && !ended.has(plan.root) && (plan.status === 'closed' || plan.status === 'abandoned')) {
          ended.set(plan.root, async compact => formatPlanDigest(plan, compact ? await plans.evidencePath(plan) : undefined));
        }
      }
      return {planRoot: plans.peek()?.root, openRoot: plans.openPlanRoot(), digest: (root, compact) => ended.get(root)?.(compact)};
    },
    // A cliff compaction is neither requested nor applied while the owner waits on peers: any companion activity of the session for the Director, an open ask for any actor.
    peerWork: identity => waitsOnPeers(store.getSnapshot(), deliveries.snapshot(), identity, asksFor(store)),
    cacheLifetime: identity => {
      const selection = taskModels.selection(identity);
      return cacheLifetimeFor(registry, actors, selection.provider, selection.model, identity.ownerId);
    }, policy: identity => actorServices.policy(identity.ownerId), maxOutput: identity => {
      const selection = taskModels.selection(identity);
      return registry.effectiveMaxTokens(selection.provider, selection.model, selection.effort);
    },
    model: identity => taskModels.model(identity), summarizer: identity => taskModels.summarizer(identity),
    contract: identity => actorServices.contract(identity.ownerId),
    folded: identity => {tools.forgetFileViews(identity.sessionId, identity.ownerId); return actorServices.recordDueFor(identity.ownerId);},
    restored: (identity, files) => tools.noteRestoredReads(identity.sessionId, identity.ownerId, files),
    anchors: async identity => isDirector(identity.ownerId)
      ? (await journal.activeTasks(session)).filter(task => task.source === 'direct' && !isDirector(task.ownerId) &&
          isFinished(task.status)).slice(-16).map(task => ({role: 'user',
          text: `[Direct conversation] ${task.ownerId} (${task.activityId}) · ${task.status}. Use ReadActor for details if needed.`})) : [],
    report: (identity, text) => notice(text, 'task_notice', identity.ownerId, identity.activityId),
    beforeCompact: (identity, tokens) => extensions.hooks.emit('pre_compact', {session_id: identity.sessionId, owner_id: identity.ownerId, tokens}),
    // The activity phase is what the timeline reads for `Compacting context`; the next model round restores its own phase.
    compacting: (identity, active) => {
      const current = identity.activityId ? store.activities.get(identity.sessionId, identity.activityId) : undefined;
      if (!current || !isWorking(current.status)) return;
      if (active) store.activities.update(identity.sessionId, current.activityId, {phase: 'compacting'});
      else if (current.phase === 'compacting') store.activities.update(identity.sessionId, current.activityId, {phase: 'model'});
    },
  });
  const surfaces = new CommandSurfaces((result, completion) => {
    if (result.message && !state.closed) notice(result.message, result.kind ?? 'command_result', completion.ownerId ?? state.commandOwner, undefined,
      // A dismissed surface cannot show feedback: its late failure surfaces in the timeline, its late success stays silent.
      {presentation: !completion.active ? result.kind === 'command_error' ? 'timeline' : 'silent' : result.presentation ?? 'status',
        ...(result.title ? {title: result.title} : {})});
  }, () => ({sessionId: session, ownerId: state.commandOwner}));
  let surfaceError = '';
  const stopSurfaceErrors = surfaces.subscribe(() => {
    const current = surfaces.getSnapshot();
    const error = current && 'error' in current ? current.error : undefined;
    const key = error ? current!.id + ':' + error : '';
    const changed = Boolean(error && key !== surfaceError);
    // Recording the event refreshes the page synchronously; latch before publishing.
    surfaceError = key;
    if (error && changed) notice(error, 'command_error', current?.ownerId ?? state.commandOwner, undefined, {presentation: 'silent'});
  });
  const modelSelection = createModelSelection({config, registry, preferences, homeDir, initial: initialSelection, modelPool, tools, actors, actorServices,
    resources, surfaces, signal: commands.signal, receipt, onOverrideChanged: () => sessionStatus.bumpStatus(), requireIdle, isEnsembleBusy: () => ensemble.isBusy()});
  const authentication = new LoginFlow(registry.auth, async (provider, preserveModel) => {
    const owner = state.loginOwner;
    // A saved key or finished account sign-in always belongs to a provider record.
    await registry.ensureTemplateRecord(provider).catch(() => {});
    if (!preserveModel) {
      try {await modelSelection.saveSelection(registry.candidate(provider));}
      catch {notice('Sign-in saved; model preference was not updated. The current model is unchanged.', 'command_error', owner);}
    }
    await modelPool.syncProvider(provider).catch(() => {});
    receipt('Signed in to ' + provider + '.', 'status', undefined, owner);
  }, (input, init) => registry.fetcher(input, init), undefined, accounts, () => ensemble.isBusy());
  const providers = createProviderManagement({registry, modelPool, actors, actorServices, tools, config, homeDir, env: options.env ?? process.env, authentication,
    signal: commands.signal, selection: modelSelection.current, saveSelection: modelSelection.saveSelection, notice, receipt});
  let loginError = '';
  const stopLoginErrors = authentication.subscribe(() => {
    sessionStatus.refreshSubscriptions();
    const current = authentication.getSnapshot();
    const key = current?.error ? current.provider + ':' + current.error : '';
    const changed = Boolean(current?.error && key !== loginError);
    loginError = key;
    if (current?.error && changed) notice(current.error, 'command_error', state.loginOwner, undefined, {presentation: 'silent'});
  });
  const terminalTools = new TerminalTools();
  const extraTools = [...actorServices.definitionsForValidation(), ...extensions.mcp.definitions()];
  const sessionStatus = createSessionStatus({gitStatus: options.gitStatus, session, cwd, stateDir, config, store, actors, registry, taskModels, contexts, permissions, statusbar, usage});
  const anamnesis = await createAnamnesis({session, cwd, homeDir, stateDir, dataDir: options.dataDir, config, store, journal, actors, registry, provider: options.provider, busy,
    renameTitle: options.renameTitle,
    settled: who => settledForHarvest(store.getSnapshot(), deliveries.snapshot(), who, asksFor(store)),
    configureMeter: sessionStatus.configureMeter, contexts, snapshots: tools.snapshots, history: tools.history, skillUsage: options.skillUsage, resources, options: options.anamnesis,
    postNotice: input => {notices.board.postNotice(input);},
    sessionNotices: () => notices.board.records()});
  surfaces.applyTitle = anamnesis.api.applyTitle;
  const {requestBase, keepAlive, automaContextPolicy, automaJournal} = createRequestAssembly({terminalTools, session, cwd, stateDir, config, state, store, journal, deliveries, tools, toolRegistry, registry,
    modelPool, actors, actorServices, taskModels, contexts, permissions, extensions, plans, terminalReload: !!options.requestReload,
    directorReports, harvest: anamnesis.lifecycle.harvest,
    configureMeter: sessionStatus.configureMeter, memoryPrompt: anamnesis.lifecycle.memoryPromptFor, recall: anamnesis.lifecycle.recall, selfNote: anamnesis.lifecycle.selfNote,

    deliverToTask: (ownerId, activityId, text, summary) => ensemble.injectTaskMessage(ownerId, text, 'automa', summary, 'queue', {activityId, notice: automaNotice(summary)})});
  // The footer's cache widget reads when each cache was last refreshed and how it is kept alive; a keeper change refreshes the footer.
  sessionStatus.options.cache = ownerId => {
    const who = {sessionId: session, ownerId}, state = keepAlive.state(who);
    const harvest = anamnesis.lifecycle.harvest.phase(who);
    return {...(harvest ? {harvest} : {}), ...(state ? {keepAlive: {reason: state.reason, ...(state.nextWarmAt !== undefined ? {nextWarmAt: state.nextWarmAt} : {})}} : {})};
  };
  contexts.cacheClock.onChange = sessionStatus.bumpStatus;
  keepAlive.onChange = sessionStatus.bumpStatus;
  anamnesis.lifecycle.harvest.onChange = sessionStatus.bumpStatus;
  const dumpRequests = process.env.LOGOX_DUMP_REQUESTS === '1';
  const ensemble = new DynamicEnsemble(session, store, journal, observeTasks(extensions.hooks, createAgent({
    onOffload: (owner, id) => systems.recordAction('offload', owner, id),
    cwd, store, tools, context: contexts, taskModels, requestBase, provider: () => options.provider ?? registry.provider(), keepAlive, automaContextPolicy,
    ...(config.kernel.request_fingerprints ? {requestFingerprintFile: (context: {sessionId: string; ownerId: string}) => join(stateDir, 'sessions', context.sessionId, 'requests', context.ownerId + '.fingerprints.jsonl')} : {}),
    ...(dumpRequests ? {requestDumpDir: (context: {sessionId: string; ownerId: string}) => join(stateDir, 'sessions', context.sessionId, 'requests', context.ownerId)} : {}),
    iterations: config.kernel.max_iterations, retries: config.kernel.max_retries, readonlyConcurrency: config.permissions.readonly_concurrency,
    ...(options.onRepeatLimit ? {onRepeatLimit: options.onRepeatLimit} : {}),
    supportsVision: () => true,
    retryProvider: async (context, _error, diagnostic, networkNotice) => {
      // In-loop retries are bounded by `kernel.max_retries` (stream drops and HTTP 429/5xx alike); `actorServices.recovery` budgets task-level handoffs only.
      // The wait is process state: the activity's `Reconnecting (n/m)` (kernel `report`) is its only trace until the request works or the retries run out.
      // The diagnostic is kept on a silent event (`events.json`) for audit; it is never a row.
      notice(formatRetryNotice(networkNotice, 'audit'), 'task_notice', context.ownerId, context.activityId, {presentation: 'silent', diagnostic, networkNotice});
      return true;
    },
    recoverExecution: (context, kind) => actorServices.recovery.execution(budgetKey(context.rootActivityId ?? context.activityId, context.planNode), kind, context.ownerId),
    executionProgress: (context, fingerprint) => actorServices.recovery.progress(budgetKey(context.rootActivityId ?? context.activityId, context.planNode), fingerprint),
    contextUpdated: (context, update) => {if (update.kind === 'task-state' && update.data?.slot === 'ensemble') actorServices.recordStored(context.ownerId);
      // The plan update reached the model: what it said is not news again.
      if (update.kind === 'task-state' && update.data?.slot === 'plan' && typeof update.data.token === 'string') plans.commit(context.ownerId, update.data.token);
      if (update.kind === 'environment-change') notice('Execution environment updated:\n' + update.text, 'environment_change', context.ownerId, context.activityId, {presentation: 'silent'});},

    resources, get extraTools() {return [...extraTools, ...terminalTools.registrations().map(item => item.definition)];},
    previewExtra: call => terminalTools.preview(call),
    extraApprovalHandled: extraTools.map(tool => tool.name),
    executeExtra: observeExtra(extensions.hooks, async (call, context) => {
      if (call.name === 'mcp') return extensions.mcp.execute(call, context, run => tools.withWorkspaceAudit(context, run));
      if (terminalTools.has(call.name)) return terminalTools.execute(call, context);
      return actorServices.execute(call, context);
    }),
  })), {
    concurrency: 'actor', deliveries,
    captureScope: human => accounts.capture(human),
    member: owner => actors.find(owner),
    taskStart: async context => {
      if (context.inputKind !== 'human') return;
      await actorServices.grantExecution(context);
      context.signal.throwIfAborted();
      if (isDirector(context.ownerId)) {
        const pending = actorServices.resumeDirector(context.activityId);
        await actorServices.flush();
        const hint = await actorServices.elapsedResetHint(context);
        if (pending || hint) directorReports.set(context.activityId, [pending, hint].filter(Boolean).join('\n'));
      }
    },
    roundStart: async (context, info) => {
      keepAlive.wake(context);
      let capabilities = options.provider?.capabilities;
      if (!capabilities) try {
        const selection = taskModels.selection(context);
        capabilities = resolveProviderCapabilities(registry.configuredSettings(selection.provider, selection.model));
      } catch { /* Keep the prefix intact when the protocol is unknown. */ }
      await contexts.roundStart(context, await requestBase(context), context.signal, info, usesAppendOnlyHistory(capabilities));
    },
    handoff: result => state.closed ? Promise.resolve() : actorServices.handoff(result),
    directAnchor: async result => {
      const text = `Direct conversation with ${result.ownerId} (${result.activityId}) settled as ${result.status}. Use ReadActor for details if needed.`;
      notice(text, 'task_notice', DIRECTOR_ID);
    },
    settled: async (activityId, status) => {directorReports.delete(activityId); await actorServices.settled(activityId, status);},
    closeWarning: text => notice(text, 'task_notice', DIRECTOR_ID, undefined, {presentation: 'silent'}),
  });
  // Background Shell jobs belong to the session: their exit notice goes into the starting actor's task while it is open, else to the Director.
  const shellJobs = createShellJobs({sessionId: session, nameOf: id => actors.list().find(item => item.id === id)?.name ?? id, closed: () => state.closed,
    deliverToTask: (ownerId, activityId, text, summary, notice) => ensemble.injectTaskMessage(ownerId, text, 'runtime', summary, 'queue', {activityId, notice}),
    notifyDirector: (text, source, notice) => actorServices.notifyDirector(text, source, notice), storeFor: (ownerId, text, source, notice) => actorServices.storeFor(ownerId, text, source, notice)});
  // After long work the Director is asked to look at a companion that seems stuck; nothing is ever stopped (src/actors/prosoche.ts).
  const prosoche = new Prosoche({store, sessionId: session, minutes: () => config.kernel.check_after_minutes,
    parked: ownerId => asksFor(store).isParked(session, ownerId),
    jobs: ownerId => listBackgroundJobs(session).filter(job => job.ownerId === ownerId && job.exitCode === undefined && !job.stopped).map(job => job.id),
    shellFiles: activityId => tools.shellChangedPaths([activityId]),
    nameOf: id => actors.list().find(item => item.id === id)?.name ?? id,
    pending: activityId => actorServices.noticePending(item => item.notice?.kind === 'prosoche' && item.notice.activityId === activityId),
    hasHeld: root => actorServices.hasHeldFor(root), releaseHeldFor: root => actorServices.releaseHeldFor(root),
    notify: (text, source, notice) => state.closed ? Promise.resolve() : actorServices.notifyDirector(text, source, notice)});
  prosoche.start();
  const recovered = await recoverCheckpoints({session, journal, actors, actorServices, taskModels, taskModelLedger, configureMeter: sessionStatus.configureMeter});
  const {checkpoints, owners} = recovered;
  const ui = options.uiPreferences;
  surfaces.sidebarWidthStore = {get: () => ui.get().sidebarWidth, set: width => {void ui.save({sidebarWidth: width}).catch(() => {});}};
  surfaces.sidebarTabsStore = {get: () => ({open: ui.get().sidebarTabs, active: ui.get().sidebarActive}), set: tabs => {void ui.save({sidebarTabs: [...tabs.open], sidebarActive: tabs.active}).catch(() => {});}};
  const providersPage = createProvidersPage({registry, modelPool, management: providers, signal: commands.signal, selection: modelSelection.current,
    isEnsembleBusy: () => ensemble.isBusy(), commandOwner: () => state.commandOwner, refreshPage: () => pages.refreshCurrentPage(),
    saveSelection: modelSelection.saveSelection,
    login: async (name, key) => {
      requireIdle(name === 'openai-auth' && !!accounts.view().items.length);
      state.loginOwner = state.pageOwner;
      const outcome = await providers.loginWizard(state.loginOwner, name, key ? 'replace-key' : 'providers');
      if (outcome !== 'cancelled' && outcome !== 'failed' && outcome !== 'selected') markOnboardingDone(ONBOARDING_VERSION, homeDir);
      return outcome;
    }});
  const telemetryJobs = new Set<Promise<unknown>>();
  const evalReports = () => listEvalReportSummaries(evalRoot(homeDir));
  surfaces.workbenchHistory = id => tools.history.list(id);
  surfaces.workbenchEvals = options.evals.actions(tier =>
    workbenchEvalOptions({cwd, homeDir, selection: modelSelection.current}, tier));
  const ownerIds = [...new Set([...owners, ANAMNESIS_ID])];
  const buildContext = createCommandContext({session, cwd, homeDir, toolRegistry, memoryIndex: anamnesis.lifecycle.memoryIndex, config, state, store, permissions, tools, statusbar, extensions, contexts, taskModels,
    previousWeekSummary, evalReports,
    telemetry: async (window, skills = [], onRefresh) => {
      const query = {dataDir: options.dataDir, home: homeDir, sessionId: session, window, config, ownerIds, cwd,
        skills: skills.map(({name, scope, visibleActors, stale = false}) => ({name, scope, visibleActors, stale}))};
      const cached = readTelemetrySummary(query, telemetryJobs);
      // Join the same job synchronously, including one started by a detached query.
      onRefresh?.(refreshTelemetrySummary(query).catch(() => undefined));
      return cached;
    },
    status: sessionStatus, actors, providersPage, selection: modelSelection.current});
  const pages = createPages({session, cwd, homeDir, config, state, store, surfaces, statusbar, permissions, ui, actors, actorServices, toolRegistry,
    extensions, registry, modelPool, modelSelection, providersPage, status: sessionStatus, buildContext});
  // Store changes and status bumps (usage recorded, subscriptions found) both refresh an open page, so `/usage` grows with the session.
  const stopAccountUpdates = registry.auth.subscribeProfiles(() => {
    void accounts.refresh().then(sessionStatus.refreshSubscriptions, sessionStatus.bumpStatus);
  });
  const stopPageUpdates = sessionStatus.subscribe(() => {if (pages.pageIsOpen()) pages.refreshCurrentPage();});
  // `Notify when done`: a bell or OSC 9 notification when a stretch of work longer than 30 s ends (see `tui/terminal/notify.ts`).
  const roundNotifier = new RoundNotifier({sessionId: session, mode: () => uiSettings().notify, focused: terminalFocus,
    write: data => {if (interactive && process.stdout.isTTY) process.stdout.write(data);}});
  roundNotifier.observe(store.getSnapshot());
  const stopNotifier = store.subscribeTo(['activities'], snapshot => {roundNotifier.observe(snapshot);});
  const approvalModel = createApprovalModel({
    binding: () => tools.modelStorage.get(APPROVAL_MODEL_KEY),
    session: () => {const selected = registry.selection(); return {provider: options.provider ?? registry.provider(), model: JSON.stringify([selected.provider, selected.model])};},
    providerKnown: name => registry.names().includes(name),
    modelKnown: (provider, model) => {const listed = modelPool.snapshot().filter(item => item.provider === provider); return !listed.length || listed.some(item => item.id === model);},
    build: (provider, model) => registry.candidate(provider, model, 'off').provider(),
    notify: text => notice(text, 'task_notice', DIRECTOR_ID, undefined, {presentation: 'status'}),
  });
  const stopPermissions = tools.configurePermissions(session, {
    reviewer: approvalModel.review, approvalModel: approvalModel.label,
    countRequest: context => contexts.meter(context).recordRequest('approval'),
    charge: async (context, amount, model) => {await sessionStatus.configureMeter(context.ownerId); contexts.meter(context).chargeUsage(amount, model, 'approval');},
    changed: () => {if (pages.pageIsOpen()) pages.refreshCurrentPage();},
    retries: () => config.kernel.max_retries,
    persist: permissionJournal(join(stateDir, 'sessions')),
    onFeedback: context => systems.recordAction('feedback', context.ownerId, context.activityId),
  });
  const stopPermissionPolicy = permissions.subscribe(change => {
    // A grant of one session never re-evaluates another session's waits; project/user rules and the mode affect every session.
    if (change.scope === 'session' && change.sessionId !== session) return;
    sessionStatus.bumpStatus();
    for (const request of store.interactions.list()) if (request.status === 'pending' && request.kind === 'permission') {
      store.interactions.cancel(request.requestId, 'Permissions changed; pending actions will be re-evaluated');
    }
    if (pages.pageIsOpen()) pages.refreshCurrentPage();
  });
  // Refresh only reports, retaining the latest telemetry and the currently mounted page's navigation.
  let pendingReports: string | undefined;
  const refreshReports = async () => {
    const open = surfaces.getSnapshot();
    if (open?.kind !== 'page' || !open.workbench || state.closed) return;
    if (!open.workbench.snapshot) {pendingReports = open.id; return;}
    const reports = await evalReports();
    const current = surfaces.getSnapshot();
    if (state.closed || current?.kind !== 'page' || current.id !== open.id || !current.workbench?.snapshot) return;
    const {actorId, snapshot} = current.workbench;
    pages.refreshCurrentPage(workbenchFrame(actorId, {...snapshot, reports, reportsUnavailable: false}));
  };
  const stopEvalUpdates = options.evals.onReports(refreshReports);
  surfaces.subscribe(() => {
    const open = surfaces.getSnapshot();
    if (!open) state.activeCommandPage = '';
    if (open?.kind !== 'page' || !open.workbench?.snapshot) return;
    if (pendingReports === open.id) {pendingReports = undefined; void refreshReports();}
    const {actorId, snapshot} = open.workbench;
    const refresh = takeWorkbenchRefresh(snapshot);
    if (refresh) void refresh.pending.then(fresh => {
      const current = surfaces.getSnapshot();
      if (!fresh || state.closed || current?.kind !== 'page' || current.id !== open.id || !current.workbench?.snapshot) return;
      const {reports, reportsUnavailable} = current.workbench.snapshot;
      pages.refreshCurrentPage(workbenchFrame(actorId, {...refresh.project(fresh), reports, reportsUnavailable: !!reportsUnavailable}));
    });
  });
  const replayed = await replaySession({session, journal, store, ensemble, actors, actorServices, notice, systemEvents, restoreReading: sessionStatus.restoreReading, ...recovered});
  const notices = await createNotices({session, journal, notice});
  // A skill restored twice is one the person keeps needing: suggest pinning it (read notice; the same skill replaces its own notice).
  if (resources.curator) resources.curator.onRestored = ({skill, pinSuggested}) => {
    if (pinSuggested) notices.board.postNotice({kind: 'read', tone: 'info', id: 'skill-pin:' + skill.name,
      parts: [{text: 'Restored ' + skill.name + ' twice — add `pinned: true` to keep it'}, {text: skill.path}]});
  };
  const welcomeTitle = 'Session ' + session;
  const reentryBrief = replayed.hasHistory || !options.arrival ? undefined : await collectProjectReentry({
    cwd,
    dataDir: options.dataDir,
    currentSessionId: session,
    journal,
    unreadAnamnesis: async () => {
      const [memories, learnedSkills, seen] = await Promise.all([
        anamnesis.api.memories(),
        anamnesis.api.learnedSkills(),
        anamnesis.api.readSet(),
      ]);
      const unreadMemories = memories.filter(record => record.scope === 'project' && !seen.has(memoryReadKey(record.scope, record.name))).length;
      const unreadSkills = learnedSkills.filter(skill => skill.scope === 'project' && !seen.has(skillReadKey(skill.name))).length;
      return {memories: unreadMemories, skills: unreadSkills};
    },
  }).catch(() => undefined);
  /** Said again when the first setup changed what it says: the page shows the last one. */
  const welcome = () => {
    const {provider, model} = modelSelection.current();
    systems.emit(welcomeTitle + '\n' + formatWelcomeBody({modelLabel: model ? `${provider}/${model}` : undefined, brief: reentryBrief}).body, 'task_notice', DIRECTOR_ID, undefined, false, {
      presentation: 'welcome',
      ...(reentryBrief?.latestSession ? {reentry: true} : {}),
    });
  };
  welcome();
  if (replayed.hasHistory) {
    const restoreSummary = formatRestoreSummary({...replayed.summary, openPlan: summarizeOpenPlan(plans.active())});
    if (restoreSummary) systems.emit(restoreSummary, 'task_notice', DIRECTOR_ID, undefined, false, {presentation: 'status'});
  }
  if (statusbarLoadError) notice(statusbarLoadError, 'command_error');
  for (const issue of resources.snapshot().issues) notice('Resource failed to load: ' + issue.path + ' · ' + issue.reason, 'command_error');
  // Observe transitions after replay, not differences between round summaries and checkpoints.
  const terminal = new Set(store.getSnapshot().activities.filter(task => isUnsuccessful(task.status)).map(task => task.activityId));
  const recalledActivities = new Set<string>();
  const stopSystemUpdates = store.subscribeTo(['activities'], snapshot => {
    for (const activity of snapshot.activities) {
      if (!isUnsuccessful(activity.status) || terminal.has(activity.activityId)) continue;
      terminal.add(activity.activityId);
      if (isOutageWake(activity) || activity.kind === 'anamnesis' || recalledActivities.has(activity.activityId)) continue;
      notice(activity.status === 'failed' ? 'Execution failed: ' + activity.detail : 'Task stopped.',
        activity.status === 'failed' ? 'model_error' : 'task_notice', activity.ownerId, activity.activityId);
    }
  });
  const input = createInput({session, state, store, ensemble, openPlanRoot: () => plans.openPlanRoot(), systems, notice, beforeTask: async () => {await options.beforeTask(); await accounts.persist();}});
  /** The first setup, at the first start and behind `/setup`. The page behind it shows every choice at once. */
  const setUp = async (owner: string): Promise<void> => {
    state.loginOwner = owner;
    const had = modelSelection.current().model, family = ui.get().themeFamily;
    const outcome = await providers.firstRun(owner, {
      name: () => ui.userName, saveName: name => ui.saveName(name),
      ...(family === 'retro-modern' ? {look: {
        current: () => selectedTheme(ui, family), show: name => {applyThemePreset(name, family);},
        keep: async name => {await ui.save({retroTheme: name}); applyThemePreset(name, family);},
      }} : {}),
      critters: {
        shown: () => ui.get().theater !== 'off', show: on => applyUiSettings({theater: on ? ui.shownTheater : 'off'}),
        keep: on => ui.save({theater: on ? ui.shownTheater : 'off'}),
      },
    });
    const {model} = modelSelection.current();
    if (outcome === 'connected') markOnboardingDone(ONBOARDING_VERSION, homeDir);
    else if (!readOnboardingPrefs(homeDir).completed) markOnboardingSkipped(ONBOARDING_VERSION, homeDir);
    if (model !== had) welcome();
    if (outcome === 'connected') receipt('Setup complete · ' + model, 'status', undefined, owner);
    else receipt('Setup closed. /setup opens it again.', 'status', undefined, owner);
  };
  const submitCommand = createSubmit({onUndo: owner => systems.recordAction('undo', owner), session, cwd, homeDir, state, env: options.env ?? process.env, resourceOptions: options.resourceOptions, store, journal,
    surfaces, authentication, ensemble, permissions, tools, toolRegistry, actors, actorServices, plans, resources, contexts, registry, modelPool, owners,
    memory: {prompt: anamnesis.lifecycle.memoryPrompt, refresh: anamnesis.lifecycle.refreshMemory}, anamnesis: anamnesis.api, ...(options.editFile ? {editFile: options.editFile} : {}), shellJobs, ui, signal: commands.signal, notice, receipt, queryResult, input, modelSelection, providers, pages, buildContext,
    sessionCommand: options.sessionCommand, requireIdle, setUp, foregroundSubmitted: () => anamnesis.lifecycle.foregroundSubmitted()});
  state.userName = ui.userName;
  const stopProfile = ui.onUserName(name => {state.userName = name;});
  return {
    startRecent: reentryBrief?.recent,
    sendPendingNow: input.sendPendingNow, discardPending: input.discardPending,
    /** The mailbox rows of the pending list (held reports, passive informs) and the early release behind `Send now` / `Send all`. */
    mailbox: {items: ownerId => mailboxItems(deliveries.snapshot(), ownerId), revision: () => deliveries.revision(), subscribe: listener => deliveries.subscribe(listener),
      send: (ownerId, ids) => actorServices.releaseMailbox(ownerId, ids)} satisfies MailboxSource,
    projectRoot: cwd, sessionId: session, terminalTools, store, ensemble, journal, automaJournalPath: automaJournal(session), tools, plans, permissions, authentication, surfaces, contexts, extensions, resources, actors, taskModels, statusbar,
    /** The read notices the footer keeps until dismissed: `notices.postNotice({kind: 'read', tone, parts})` (see `runtime/notices.ts:NoticeBoard`). */
    notices: notices.board,
    /** Anamnesis: `runNow`, `memories`, `forget`, `anamnesisModel`, `setAnamnesisModel`, `settings`, `setAuto` (see `app/anamnesis.ts`). */
    anamnesis: anamnesis.api,
    /** The session's background Shell jobs for the footer pill and the jobs page (`app/shell-jobs.ts`). */
    shellJobs,
    status: (owner: string) => {
      const result = sessionStatus.status(owner);
      return result.model?.provider === 'openai-auth' ? {...result, account: accounts.status(owner)} : result;
    }, isBusy: busy, isChanging: changing,
    query: (query: SessionQuery, owner = DIRECTOR_ID) => queryPage(buildContext, query, owner),
    systemNotice: notice,
    // A plugin report is timeline data, not a notification hook, task, or extra model turn.
    externalReport: (report: NonNullable<import('./runtime/system-events.js').SystemEvent['externalReport']>, title: string, body: string, time: number) =>
      systems.emit(body, 'task_notice', DIRECTOR_ID, undefined, true, {externalReport: report, title, presentation: 'timeline', time}),
    getInputQueue: (ownerId?: string) => ({queued: ensemble.queuedInputs(ownerId), steering: deliveries.snapshot().filter(item =>
      item.kind === 'human_steer' && item.status === 'pending' && (!ownerId || item.ownerId === ownerId))}),
    getStatusSnapshot: sessionStatus.revision,
    subscribeStatus: sessionStatus.subscribe,
    isPersistent: () => options.isPersistent(),
    async recordError(error: unknown, owner = DIRECTOR_ID) {
      // A rejected input leaves its draft in the composer and flashes in the footer; it must not leave a permanent timeline row.
      notice(error instanceof Error ? error.message : String(error), 'command_error', owner, undefined, error instanceof InputRejected ? {presentation: 'silent'} : {});
      await systems.flush();
    },
    activate() {
      extensions.hooks.emit('session_start', {session_id: session, model: modelSelection.current().model});
      const isTest = typeof (globalThis as any).IS_REACT_ACT_ENVIRONMENT !== 'undefined' ||
        process.execArgv.some(arg => arg.startsWith('--test'));
      const onboardingPrefs = readOnboardingPrefs(homeDir);
      if (interactive && shouldOfferOnboarding(onboardingPrefs) && !modelSelection.current().model && !checkpoints.length && session !== 'demo' && !isTest && Boolean(process.stdout.isTTY)) {
        if (!ensemble.isBusy() && !authentication.getSnapshot()) void setUp(DIRECTOR_ID).catch(() => {});
      }
    },
    commandContext: (actorId?: string): CommandContext => modelSelection.completionContext(actorId),
    /** A keystroke in the composer: the session is not idle. */
    noteDraft() {anamnesis.lifecycle.noteDraft();},
    /** Stops one running tool call (its child process) without ending the owner's step; false when the call is not cancellable or already done. */
    cancelTool(callId: string): boolean {return killActiveProcess(callId, USER_STOP_REASON, 'user', session);},
    cancel(activityId: string, cancelOptions?: {recall?: boolean}) {if (state.compactTask?.activityId === activityId) state.compactTask.controller.abort(); else {
      const activity = store.activities.get(session, activityId);
      const director = activity?.ownerId === DIRECTOR_ID;
      const recall = Boolean(cancelOptions?.recall);
      if (recall) {
        recalledActivities.add(activityId);
        terminal.add(activityId);
        systems.discardActivity(activityId);
      }
      if (director) actorServices.stopDirector(activityId); else actorServices.stopActor(activityId);
      // Stopping Logox leaves its companions running; the interrupt marker names them so the next message can redirect or cancel them.
      const working = director ? workingNames(roundScope(store.getSnapshot().activities, session).actors, id => actors.list().find(item => item.id === id)?.name ?? id) : [];
      const cancelled = ensemble.cancel(activityId, 'user', working.length ? working.join(', ') : undefined, recall ? {recall: true} : undefined);
      if (recall && !cancelled) {
        store.purgeActivity(session, activityId);
        void journal.excludeActivity(session, activity?.ownerId ?? DIRECTOR_ID, activityId).catch(() => {});
      }
      // Foreground commands die with the user reason; background Shell jobs of the stopped activity go with it.
      killActivityProcesses(activityId, USER_STOP_REASON, 'user', session); killBackgroundJobs(activityId, session);
    }},
    async close() {
      stopProfile(); stopEvalUpdates();
      state.closed = true; shellJobs.dispose(); prosoche.dispose(); actorServices.close(); keepAlive.dispose(); commands.abort(); surfaces.close(); stopPageUpdates(); stopNotifier(); store.interactions.close(); state.compactTask?.controller.abort();
      try {
        const settled = await Promise.allSettled([authentication.close(), ensemble.close(), anamnesis.lifecycle.close(), state.compactTask?.done, state.reloadTask, state.permissionTask, sessionStatus.meterRestore(), sessionStatus.subscriptionsDone(), permissions.flushStats()]);
        const errors = settled.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        await Promise.allSettled([modelSelection.selectionDone(), ...telemetryJobs]);
        for (const flush of [() => actorServices.flush(), () => plans.flush(), () => usage.flush(), () => systems.flush(), () => replayed.heldTail(), () => notices.tail()]) {
          try {await flush();} catch (error) {errors.push(error);}
        }
        if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Session close did not complete');
      } finally {replayed.stopHeld(); sessionStatus.stopGitWatch(); stopPermissionPolicy(); stopPermissions(); stopSystemUpdates(); input.stopPending(); stopSurfaceErrors(); stopLoginErrors(); stopAccountUpdates();}
    },
    async submit(raw: string, source = DIRECTOR_ID, inputDelivery: SubmitDelivery = {mode: 'queue'}): Promise<void> {
      // The user spoke: a running recap or dream stops (and applies nothing) before the task starts.
      // A `/fold` click on a harvest notice is not a message: it never stops a harvest.
      if (raw.trim() && !localCommand(raw) && !/^\/fold(\s|$)/.test(raw.trim())) await anamnesis.lifecycle.foregroundSubmitted();
      await submitCommand(raw, source, inputDelivery);
    },
  };
}

export async function createTerminalApplication(options: ApplicationOptions) {
  return createManagedApplication(options, createSessionApplication, true);
}

export async function createApplication(options: ApplicationOptions) {
  return createManagedApplication(options, createSessionApplication);
}
