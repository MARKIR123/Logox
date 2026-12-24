/**
 * Model request assembly for every actor of a session. Wires the Automa worker environment and the cache keep-alive, and
 * builds the `requestBase` the agent kernel and the context manager call before each round: role prompt, environment
 * baseline and updates, and task-state slots (restriction, pending handoff and the one-off ensemble record). It owns the environment
 * state (what the model was last told about its surroundings); it reads, never writes, the preferred name.
 */
import {join} from 'node:path';
import {consultationHandoff} from './consultation.js';
import {readSkill} from '../tools/SkillTool/SkillTool.js';
import {boardHandoff} from '../actors/bulletin-handoff.js';
import {parseAssignmentForDisplay} from '../tools/orchestration/ActorTool/brief.js';
import type {ActorCatalog} from '../actors/catalog.js';
import type {ActorServices} from '../actors/services.js';
import type {DeliveryQueue} from '../actors/delivery-queue.js';
import type {TaskModels} from '../actors/task-models.js';
import type {Config} from '../config/config.js';
import {minimalThinkingEffort} from '../config/model-preferences.js';
import {turnUsageOf} from '../context/cost.js';
import {estimateText} from '../context/budget.js';
import {messageFrame} from '../runtime/message-frame.js';
import {detectConversationLanguage} from '../context/language.js';
import {EnvironmentState, environmentVersion} from '../context/environment.js';
import type {ContextManager} from '../context/manager.js';
import type {ProjectExtensions} from '../extensions/runtime.js';
import {mcpRegistrations} from '../extensions/runtime.js';
import {agentRequestBase, type AgentAssembly, type createAgent} from '../kernel/agent.js';
import {CacheKeeper} from '../kernel/cache-keepalive.js';
import type {HarvestTiming} from '../kernel/harvest-timing.js';
import {getActorScratchpadDir, ensureActorScratchpadDir} from '../kernel/scratchpad.js';
import type {AutomaContextPolicy} from '../kernel/tool-pacing.js';
import type {PermissionEngine} from '../permissions/engine.js';
import {cacheWait} from '../actors/facts.js';
import {FALLBACK_CAPABILITIES} from '../providers/capabilities.js';
import type {ModelPool} from '../providers/model-pool.js';
import type {ProviderRegistry} from '../providers/registry.js';
import {commandMethod, PENDING_HANDOFF_HEADER, REVOCATION_RESTRICTION, TOOLS_RESTRICTED_RESULT} from '../prompts/runtime/environment.js';
import {asksFor} from '../runtime/asks.js';
import {createRuntimeContextMessage, type RuntimeContextMessage} from '../runtime/context-updates.js';
import {isDirector} from '../runtime/director-id.js';
import {SKIPPED_PERMISSIONS_DESCRIPTION, permissionModes} from '../runtime/permission-mode.js';
import type {RuntimeStore} from '../runtime/store.js';
import {storedMessage, type HistoryEntry, type Journal} from '../store/journal.js';
import {markInterruptedJobs} from '../tools/orchestration/AutomaTool/AutomaTool.js';
import {autoAutomaModel, chooseAutomaModel, DEFAULT_AUTOMA_PROFILE} from '../tools/orchestration/AutomaTool/preset.js';
import type {PlanBoard} from '../store/plans.js';
import type {ToolRegistry} from '../tools/registry.js';
import {AUTOMA_MODEL_KEY, AUTOMA_READ_KEY, AUTOMA_VISION_KEY} from '../tools/tool-models.js';
import type {Tools} from '../tools/tools.js';
import {webSearchBackends, type WebSearchOptions} from '../tools/WebSearchTool/backends.js';
import {WEB_FETCH_EXTRACT_INSTRUCTIONS} from '../tools/WebFetchTool/prompt.js';
import type {SessionState} from './state.js';

export interface RequestAssemblyDeps {
  session: string; cwd: string; stateDir: string; config: Config; state: SessionState;
  terminalTools: import('../extensions/terminal-tools.js').TerminalTools;
  store: RuntimeStore; journal: Journal; deliveries: DeliveryQueue; tools: Tools; toolRegistry: ToolRegistry;
  registry: ProviderRegistry; modelPool: ModelPool; actors: ActorCatalog; actorServices: ActorServices;
  taskModels: TaskModels; contexts: ContextManager; permissions: PermissionEngine; extensions: ProjectExtensions;
  /** The session's plan board: Automa jobs link to its nodes and the Director is told what others changed. */
  plans: PlanBoard;
  terminalReload: boolean;
  /** A completed request starts an independent harvest timer for its owner. */
  harvest: HarvestTiming;
  /** The Director's open task reports by activity id, written by the ensemble hooks and drained here. */
  directorReports: ReadonlyMap<string, string>;
  configureMeter(ownerId: string): Promise<void>;
  /** The memory section of one actor's requests: fixed while its prompt cache can be warm, re-read once `cacheExpired` (see `src/app/anamnesis.ts`). */
  memoryPrompt(ownerId: string, cacheExpired: boolean): Promise<string>;
  /** The `memory-recall` context for this request, when a selection for the actor's current query has settled (`src/anamnesis/recall.ts`). */
  recall(ownerId: string, entries: readonly HistoryEntry[], boardPaths?: readonly string[]): RuntimeContextMessage | undefined;
  /** The thought the actor's last harvest left for its next request, once (`src/anamnesis/self-note.ts`). */
  selfNote(ownerId: string, entries: readonly HistoryEntry[]): Promise<RuntimeContextMessage | undefined>;
  /** Puts a message into a running task's inbox the way a peer message arrives (`EnsembleRuntime.injectTaskMessage()`, queued); false when the task cannot receive it now. */
  deliverToTask(ownerId: string, activityId: string, text: string, summary: string): Promise<boolean>;

}

export function createRequestAssembly(deps: RequestAssemblyDeps) {
  const {session, cwd, stateDir, config, state, store, journal, deliveries, tools, toolRegistry, registry, modelPool, actors, actorServices,
    taskModels, contexts, permissions, extensions, plans, harvest, directorReports, configureMeter, memoryPrompt, recall, selfNote, deliverToTask} = deps;
  const resources = extensions.resources;
  const environment = new EnvironmentState();
  const automaJournal = (sessionId: string) => join(stateDir, 'sessions', sessionId, 'subagents', 'automa.jsonl');
  void markInterruptedJobs(automaJournal(session));
  // A gateway that mirrors another vendor's catalog (`[catalogs.<provider>]`) gets that catalog's tier and vision defaults.
  for (const store of new Set([tools.marks, modelPool.marks])) store.configure({catalogs: config.catalogs});
  const chooseWorker = (route: 'read' | 'code', preferred: string | undefined) => {
    const session = registry.selection(), pool = modelPool.snapshot();
    return chooseAutomaModel({dedicated: tools.modelStorage.get(route === 'code' ? AUTOMA_MODEL_KEY : AUTOMA_READ_KEY), preferred, session, pool,
      expand: name => modelPool.resolveShorthand(name, session.provider),
      auto: () => autoAutomaModel({route, session, pool, tier: (provider, model) => tools.marks.marks(provider, model).tier, price: (provider, model) => tools.marks.price(provider, model)})});
  };
  type RequestContext = Parameters<ReturnType<typeof createAgent>>[1];
  const searchOptions = async (context: RequestContext, resolveNative = true): Promise<WebSearchOptions> => {
    const selected = taskModels.selection(context), identity = selected.provider + '/' + selected.model;
    const native = resolveNative && ['auto', 'native'].includes(config.web.backend)
      ? await registry.webSearchSettings(selected.provider, selected.model).catch(() => undefined) : undefined;
    return {config: config.web, fetcher: registry.fetcher, exaKey: registry.webSearchKey(), native,
      onRequest: () => contexts.meter(context).recordRequest('web'), onUsage: usage => contexts.meter(context).chargeUsage(usage, identity, 'web')};
  };
  const webSearchAvailable = async (context: RequestContext): Promise<boolean> => {
    if (webSearchBackends(await searchOptions(context, false)).length > 0) return true;
    return webSearchBackends(await searchOptions(context)).length > 0;
  };
  tools.setWebEnvironment(session, {
    available: webSearchAvailable,
    search: searchOptions,
    humanInput(context) {
      const root = context.rootActivityId ?? context.activityId;
      const frame = messageFrame(store.getSnapshot());
      const humanMessages = frame.forActivities(new Set([root, context.activityId])).filter(message => message.sessionId === context.sessionId && message.role === 'user' &&
        message.inputKind === 'human' && (message.activityId === context.activityId || message.activityId === root));
      return [...humanMessages.map(message => message.text), ...context.humanInputs?.() ?? []].join('\n');
    },
    async extract(context, input) {
      const route = chooseWorker('read', undefined);
      const capacity = registry.capacity(route.provider, route.model);
      const limit = Math.min(40_000, capacity.window - estimateText(input.question) - 2048);
      if (limit < 1500) return undefined;
      const model = registry.candidate(route.provider, route.model, 'off').provider();
      const meter = contexts.meter(context);
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]);
      const request = {system: WEB_FETCH_EXTRACT_INSTRUCTIONS, tools: [], thinking: false as const, maxTokens: 768,
        messages: [{role: 'user' as const, text: JSON.stringify({question: input.question, source: input.url, passages: pagePassages(input.content, input.question, limit)})}]};
      meter.recordRequest('web');
      const turn = await model.respond(request, () => {}, signal);
      meter.chargeUsage(turn.usage, route.provider + '/' + route.model, 'web');
      return turn.stop === 'complete' && !turn.message.toolCalls?.length ? turn.message.text : undefined;
    },
  });
  const automaContextPolicy = (context: Parameters<ReturnType<typeof createAgent>>[1]): AutomaContextPolicy | undefined => {
    const mode = config.automa.context_signal;
    if (mode === 'off') return undefined;
    const dispatcher = taskModels.selection(context);
    const profile = actorServices.definition(context).automa ?? DEFAULT_AUTOMA_PROFILE;
    const read = chooseWorker('read', profile.styles[profile.default_style]?.model ?? profile.model);
    return {mode, dispatcherModel: dispatcher.provider + '/' + dispatcher.model, readModel: read.provider + '/' + read.model,
      dispatcherPrice: tools.marks.price(dispatcher.provider, dispatcher.model), readPrice: tools.marks.price(read.provider, read.model)};
  };
  tools.setAutomaEnvironment({
    resolveModel: (preferred, vision, route, effort, binding) => {
      const chosen = binding ?? chooseWorker(route, preferred);
      // The one switch besides the route: a job that must look at images leaves a model that cannot see them for the vision fallback (when it can).
      const fallback = !binding && vision && !tools.marks.vision(chosen.provider, chosen.model) ? tools.modelStorage.get(AUTOMA_VISION_KEY) : undefined;
      const switched = Boolean(fallback && tools.marks.vision(fallback.provider, fallback.model));
      const used = switched ? fallback! : chosen;
      const requestedEffort = effort === 'low'
        ? minimalThinkingEffort(registry.configuredSettings(used.provider, used.model).thinkingLevels) ?? 'low'
        : effort ?? used.effort;
      const candidate = registry.candidate(used.provider, used.model, requestedEffort);
      const actual = binding?.route ?? (switched ? 'vision' : route);
      return {provider: candidate.provider(), model: used.provider + '/' + used.model,
        vision: tools.marks.vision(used.provider, used.model), route: actual,
        binding: {provider: used.provider, model: used.model, effort: requestedEffort, route: actual}};
    },
    profile: ownerId => actors.find(ownerId)?.automa,
    actorName: ownerId => actors.find(ownerId)?.name,
    maxParallel: () => config.automa.max_parallel,
    maxPerDispatch: () => config.automa.max_per_dispatch,
    maxRunning: () => config.automa.max_running,
    maxForks: () => config.automa.max_forks_running,
    readonlyConcurrency: () => config.permissions.readonly_concurrency,
    workerDir: sessionId => join(stateDir, 'sessions', sessionId, 'subagents', 'automa'),
    guidelines: () => resources.promptSections().guidelines,
    retries: () => config.kernel.max_retries,
    reasoningSoftCap: model => {
      const slash = model.indexOf('/');
      return slash < 0 ? undefined : registry.configuredSettings(model.slice(0, slash), model.slice(slash + 1)).reasoningSoftCap;
    },

    journalPath: automaJournal,
    countRequest: (context, category) => contexts.meter(context).recordRequest(category),
    charge: (context, amount, model, category) => {void configureMeter(context.ownerId).then(() => contexts.meter(context).chargeUsage(amount, model, category ?? 'automa'));},
    priceUsage: (amount, model) => turnUsageOf(amount, model, config),
    // Results of background jobs reach the dispatcher as peer messages do.
    deliver: (target, text, summary) => deliverToTask(target.ownerId, target.activityId, text, summary),
    plans,
  }, session);
  // A larger Director dispatch is read by a read-only Automa-style check on the code model before any companion starts.
  actorServices.setBriefCheck((input, context) => tools.runBriefCheck(input, context));
  // The shelf clock still handles idle workers. Only activity changes can settle the dispatcher.
  store.subscribeTo(['activities'], () => {void tools.sweepWorkers();});
  const keepAlive = new CacheKeeper({
    clock: contexts.cacheClock,
    enabled: () => config.kernel.cache_keepalive, pricing: config, harvest,
    certain: who => cacheWait(store.getSnapshot(), deliveries.snapshot(), who, asksFor(store)),
    countRequest: who => contexts.meter(who).recordRequest('keepalive'),
    charge: (who, amount, model) => {void configureMeter(who.ownerId).then(() => contexts.meter(who).chargeUsage(amount, model, 'keepalive'));},
  });
  const requestBase = async (context: Parameters<ReturnType<typeof createAgent>>[1],
    assembly: AgentAssembly = {capabilities: FALLBACK_CAPABILITIES, history: []}) => {
    await configureMeter(context.ownerId);
    const role = actorServices.definition(context);
    const model = taskModels.selection(context), thinking = taskModels.thinking(context);
    const policy = actorServices.skills(context);
    const actorScratchpad = getActorScratchpadDir(cwd, context.sessionId, context.ownerId);
    void ensureActorScratchpadDir(cwd, context.sessionId, context.ownerId);
    const permissionRules = permissions.snapshot(session).map(rule => rule.decision + ' ' + rule.tool + ' ' + rule.pattern).join(', ') || 'none';
    const {entries} = await journal.loadHistory(context.sessionId, context.ownerId), history = entries.map(storedMessage);
    const memory = await memoryPrompt(context.ownerId, contexts.cacheExpired(context, entries.findLast(entry => entry.role === 'assistant')?.time));
    let language: ReturnType<typeof detectConversationLanguage>;
    messageFrame(store.getSnapshot()).findLast(message => message.sessionId === context.sessionId && message.role === 'user' &&
      message.inputKind === 'human' && Boolean(language = detectConversationLanguage(message.text)));
    const effective = environment.plan({model: model.provider + '/' + model.model,
      effort: thinking.levels.length > 1 ? thinking.effort : 'unsupported', permission: permissions.skipChecks ? SKIPPED_PERMISSIONS_DESCRIPTION
        : permissions.mode + ' · ' + permissionModes[permissions.mode].description + '\nExplicit rules (still adjudicated per call): ' + permissionRules,
      directory: cwd, scratchpad: actorScratchpad, date: new Date().toISOString().slice(0, 10),
      rules: environmentVersion(resources.prompt(policy).context), services: extensions.mcp.status(context).map(service => service.name + ':' + service.state).sort(),
      ...(language ? {language} : {}), ...(state.userName ? {userName: state.userName} : {})}, history);
    const unavailableTools = [...assembly.unavailableTools ?? []];
    if (!deps.terminalReload) unavailableTools.push('Reload');
    if (!await webSearchAvailable(context)) unavailableTools.push('WebSearch');
    const extra = [...mcpRegistrations(extensions.mcp)];
    if (isDirector(context.ownerId) && !context.via) extra.push(...deps.terminalTools.registrations());
    const base = await agentRequestBase(cwd, context.ownerId, extra,
      resources, {prompt: role.prompt, execution: role.execution, collaboration: role.collaboration,
        compression: role.compression, visibility: policy}, true, undefined, undefined, toolRegistry,
      {...assembly, history, unavailableTools}, memory);
    const contextUpdates: RuntimeContextMessage[] = [...effective.updates, ...base.contextUpdates ?? []];
    const restriction = context.recovery?.exhausted && !context.recovery.key.startsWith('execution:') ? REVOCATION_RESTRICTION : '';
    const pending = directorReports.get(context.activityId);
    await actorServices.flush();
    // After a fold or a restart the actor gets one stored record of the ensemble (never one per request); an identical latest record means it is already there.
    const record = actorServices.restoreRecord(context);
    if (record) {
      if (history.findLast(message => message.role === 'context' && message.kind === 'task-state' && message.data?.slot === 'ensemble')?.text === record) actorServices.recordStored(context.ownerId);
      else contextUpdates.push(createRuntimeContextMessage('task-state', record, {slot: 'ensemble'}));
    }
    // What others changed in the plan since the Director last looked: one update, changed nodes only, and nothing at all when nothing changed.
    const planChange = isDirector(context.ownerId) ? await plans.changesForRequest(context.ownerId) : undefined;
    // Select only from this activity's own prompt or steering, never an old goal, peer report or tool output.
    const goal = !assembly.validationOnly && entries.findLast(entry => entry.activityId === context.activityId && entry.role === 'user' &&
      (entry.inputKind === 'human' || entry.inputKind === 'director'));
    if (goal && goal.inputKind === 'director' && !entries.some(item => item.activityId === context.activityId && item.role === 'assistant')) {
      const prior = consultationHandoff(store.getSnapshot(), context);
      if (prior) contextUpdates.push(createRuntimeContextMessage('task-state', prior, {slot: 'consultation', activityId: context.activityId}));
    }
    const query = goal && (goal.inputKind === 'director' ? parseAssignmentForDisplay(goal.text) : goal.text.trim());
    let subject = query;
    if (goal && context.commandKey && goal.inputKind === 'human' && goal.source !== 'steered') {
      subject = goal.text.trim().replace(/^\/\S+\s*/, '');
      if (!history.some(m => m.role === 'context' && m.data?.slot === 'command' && m.data.activityId === context.activityId)) {
        const method = resources.command(goal.text, policy);
        if (!method || method.key !== context.commandKey) throw new Error('Command changed or became unavailable. Review it before submitting again.');
        const {command, skill, template} = method;
        let body = template;
        if (skill) {
          const result = await readSkill(skill, (path, revision, loaded, pkg) => {
            tools.onSkillRead?.(path, context, revision, loaded);
            return tools.history.skill(loaded, pkg);
          }, false, skill.revision);
          if (result.isError) throw new Error(result.text);
          body = result.text;
        }
        if (!body) throw new Error('Command method unavailable.');
        contextUpdates.push(createRuntimeContextMessage('task-state', commandMethod(command.name, command.source, command.revision, body),
          {slot: 'command', name: command.name, path: command.path, source: command.source, revision: command.revision,
            ...(skill ? {skill: skill.name, skillRevision: skill.revision} : {})}));
      }
    }
    const board = subject && !subject.startsWith('/') ? await boardHandoff(cwd, subject) : undefined;
    if (board) contextUpdates.push(createRuntimeContextMessage('task-state', board.text, {
      slot: 'board:' + board.id, version: board.version, paths: board.paths,
    }));
    const recalled = !assembly.validationOnly && recall(context.ownerId, entries, board?.paths);
    if (recalled) contextUpdates.push(recalled);
    const noted = !assembly.validationOnly && !context.via && await selfNote(context.ownerId, entries);
    if (noted) contextUpdates.push(noted);
    if (planChange) contextUpdates.push(createRuntimeContextMessage('task-state', planChange.text, {slot: 'plan', token: planChange.token}));
    for (const [slot, text] of [['restriction', restriction], ['handoff', pending ? PENDING_HANDOFF_HEADER + '\n' + pending : '']] as const) {
      const previous = history.findLast(message => message.role === 'context' && message.kind === 'task-state' &&
        message.data?.slot === slot && message.data?.activityId === context.activityId);
      if (text || previous?.text) contextUpdates.push(createRuntimeContextMessage('task-state', text || 'No current ' + slot + '.', {slot, activityId: context.activityId}));
    }
    return {...base, contextUpdates, ...(restriction ? {refuseTools: TOOLS_RESTRICTED_RESULT} : {}), ...(role.cacheRetention ? {cacheRetention: role.cacheRetention} : {})};
  };
  return {requestBase, keepAlive, automaContextPolicy, automaJournal};
}

/** Fit an extraction request on small read models, preferring passages that mention the question's terms. */
function pagePassages(content: string, question: string, limit: number): readonly string[] {
  if (estimateText(JSON.stringify(content)) <= limit) return [content];
  const terms = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])];
  const chunks = [];
  for (let start = 0; start < content.length;) {
    const boundary = content.lastIndexOf('\n', start + 5000);
    const end = boundary > start + 2500 ? boundary + 1 : Math.min(start + 5000, content.length);
    const text = content.slice(start, end), lower = text.toLowerCase();
    chunks.push({start, text, score: terms.filter(term => lower.includes(term)).length});
    start = end;
  }
  const included: typeof chunks = [];
  for (const chunk of chunks.sort((a, b) => b.score - a.score || a.start - b.start)) {
    const cost = estimateText(JSON.stringify(chunk.text)) + 4;
    if (cost <= limit) {included.push(chunk); limit -= cost;}
  }
  return included.sort((a, b) => a.start - b.start).map(chunk => chunk.text);
}
