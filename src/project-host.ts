/**
 * Project-level services shared by every session of one project: identity/config, provider registry, journal, actors, the
 * permission engine, usage, extensions and the tool set. A session runtime is built on top by `createSessionApplication`;
 * the terminal and `SessionHub` use the same host so their wiring cannot drift.
 *
 * The host owns only project-wide state. Session state (runtime store, queue, timers, tools registrations) belongs to the
 * session application and is released with it.
 */
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {GitStatusSource} from './extensions/git-status.js';
import {ActorCatalog} from './actors/catalog.js';
import {createSharedServices, type SharedServices} from './host/shared-services.js';
import {resolveWorkspaceDataDir} from './host/workspace-registry.js';
import {samePath} from './config/project-data.js';
import {loadConfig} from './config/config.js';
import type {StatusbarPreferences} from './config/statusbar-preferences.js';
import {ProviderRegistry} from './providers/registry.js';
import {Journal} from './store/journal.js';
import {SessionManager} from './store/sessions.js';
import {Tools} from './tools/tools.js';
import {PermissionEngine} from './permissions/engine.js';
import {StateFile, preferenceSchema} from './config/model-preferences.js';
import {UsageLedger} from './context/usage.js';
import {recordToolEditions} from './tools/tool-editions.js';
import {SkillUsage} from './resources/skill-usage.js';
import {SkillCurator} from './resources/skill-curator.js';
import {ProjectExtensions, observeTools} from './extensions/runtime.js';
import type {ExtensionApproval} from './extensions/mcp.js';
import type {ApplicationOptions} from './application.js';
import type {createSessionApplication} from './application.js';

export type SessionApplicationFactory = typeof createSessionApplication;
export type SessionApplication = Awaited<ReturnType<SessionApplicationFactory>>;

export interface HostSessionOptions {
  sessionId: string;
  onTitleChange?(): Promise<void>;
  sessionCommand(text: string): Promise<boolean>;
  requestReload?(activityId: string): string;
  beforeTask(): Promise<void>;
  isPersistent(): boolean;
  /** Disables terminal-only onboarding and notifications. */
  interactive?: boolean;
}

/** Everything one session needs from the project, plus the session factory. */
export class ProjectHost {
  private closed = false;
  private closeTask: Promise<void> | undefined;
  /** Diagnostics emitted before a session exists (extensions, usage). */
  noticeSink: (text: string) => void = () => {};
  private constructor(
    readonly options: ApplicationOptions,
    private readonly factory: SessionApplicationFactory,
    readonly cwd: string,
    readonly manager: SessionManager,
    readonly dataDir: string,
    readonly config: Awaited<ReturnType<typeof loadConfig>>,
    readonly registry: ProviderRegistry,
    readonly journal: Journal,
    readonly actors: ActorCatalog,
    readonly preferences: StateFile<z.infer<typeof preferenceSchema>>,
    readonly permissions: PermissionEngine,
    readonly usage: UsageLedger,
    readonly extensions: ProjectExtensions,
    readonly tools: Tools,
    readonly statusbar: StatusbarPreferences,
    readonly shared: SharedServices,
    readonly notices: readonly string[],
    private readonly ownsExtensions: boolean,
    readonly skillUsage: SkillUsage,
  ) {
    this.modelPool = shared.modelPool.forRegistry(registry);
    this.foreground = !options.shared;
    this.gitStatus = new GitStatusSource(cwd);
    this.stopGitWatch = statusbar.subscribe(() => this.updateGitPolling());
    this.updateGitPolling();
  }
  readonly modelPool: SharedServices['modelPool'];
  readonly gitStatus: GitStatusSource;
  private readonly stopGitWatch: () => void;
  private foreground: boolean;
  setForeground(enabled: boolean) {
    this.foreground = enabled;
    this.updateGitPolling();
  }
  private updateGitPolling() {
    this.gitStatus.setPolling(this.foreground && this.statusbar.getSnapshot().modules.some(m => m.id === 'git' && m.enabled));
  }
  get ui() {return this.shared.uiPreferences;}
  get evals() {return this.shared.evals;}

  static async open(options: ApplicationOptions, factory: SessionApplicationFactory): Promise<ProjectHost> {
    const home = options.shared?.home ?? options.resourceOptions?.home ?? homedir();
    if (options.shared && options.resourceOptions?.home && !samePath(home, options.resourceOptions.home)) {
      throw new Error('Shared services must use the project host user home');
    }
    if (options.shared && !options.resourceOptions?.home) options = {...options, resourceOptions: {...options.resourceOptions, home}};
    const dataDir = options.dataDir ?? await resolveWorkspaceDataDir(options.cwd, home);
    const manager = await SessionManager.open(options.cwd, {dataDir}), cwd = manager.project;
    if (options.sessionId !== undefined && !options.sessionId.trim()) throw new Error('Session ID must not be empty');
    let registry: ProviderRegistry | undefined, extensions: ProjectExtensions | undefined, usage: UsageLedger | undefined;
    let host: ProjectHost | undefined, shared: SharedServices | undefined, engine: PermissionEngine | undefined;
    try {
      const config = options.config ?? await loadConfig(cwd, {}, options.env ?? process.env, options.resourceOptions?.home, options.resourceOptions?.boundary, undefined, dataDir);
      shared = options.shared ?? await createSharedServices({...options, home, config});
      const providers = registry = new ProviderRegistry(config, options.env ?? process.env, options.fetcher, shared.authStorage, shared.customProviders, shared.transports);
      const journal = new Journal(join(manager.directory, 'sessions'));
      const actors = new ActorCatalog(cwd, {home}, shared.actorModels);
      const preferences = new StateFile(join(manager.directory, 'model-preferences.json'), preferenceSchema);
      const permissions = engine = new PermissionEngine(cwd, config.permissions.mode, join(dataDir, 'permissions.json'),
        undefined, undefined, {modeStore: shared.permissionMode, userRuleStore: shared.userRules});
      const notices: string[] = [];
      const ledger = usage = new UsageLedger(join(manager.directory, 'usage'), text => host?.noticeSink(text) ?? notices.push(text));
      const approveExtension: ExtensionApproval = options.approveExtension ?? ((request, context) => {
        const tools = host?.tools;
        if (!tools) return Promise.reject(new Error('Project host is not ready'));
        return tools.authorizeExtension({id: request.callId, name: 'mcp:' + request.server + ':' + request.tool, arguments: JSON.stringify(request.arguments)},
          context, request.action === 'list' ? 'read' : 'unknown');
      });
      const projectExtensions = extensions = options.extensions ?? new ProjectExtensions(cwd, config, options.resourceOptions, approveExtension,
        text => host?.noticeSink(text) ?? notices.push(text), shared.childBudget);
      const tools = observeTools(new Tools(cwd, undefined, permissions, {home, dataDir}), projectExtensions.hooks);
      // Queue observations before publication. The first version lookup and project shutdown join pending writes.
      projectExtensions.resources.onSkillScanned = async (skill, pkg) => {void tools.history.skill(skill, pkg);};
      const skillUsage = new SkillUsage({home, cwd, dataDir, resources: projectExtensions.resources});
      tools.onSkillRead = (path, context, evidence, skill, complete) => skillUsage.read(path,
        {sessionId: context.sessionId, activityId: context.activityId, actorId: context.ownerId}, evidence, skill, complete);
      tools.mcpReadOnly = (server, name, scope) => projectExtensions.mcp.readOnlyHint(server, name, scope);
      tools.shellAutoBackgroundMs = () => config.kernel.shell_auto_background_seconds * 1000;
      const curator = projectExtensions.resources.curator = new SkillCurator({usage: skillUsage, resources: projectExtensions.resources,
        onError: error => host?.noticeSink('Skill curator: ' + (error instanceof Error ? error.message : 'failed'))});
      tools.skills = {visible: actorId => projectExtensions.resources.skillsFor({actorId}), uses: skills => skillUsage.entriesFor(skills),
        // A skill the person retired in `/skills` is neither listed nor restored here: only their explicit restore there brings it back.
        archived: actorId => projectExtensions.resources.archivedFor({actorId}).filter(skill => !curator.isRetired(skill.source === 'user' ? 'user' : 'project', skill.name)),
        restore: name => curator.restore(name)};
      projectExtensions.resources.usage = skills => skillUsage.entriesFor(skills);
      const {statusbar, statusbarIssue} = shared;
      await Promise.all([
        providers.syncCustom(),
        shared.ensureProfiles().then(() => actors.load()),
        permissions.load(),
        options.extensions ? Promise.resolve() : projectExtensions.initialize(),
      ]);
      recordToolEditions(tools.history);
      host = new ProjectHost(options, factory, cwd, manager, dataDir, config, providers, journal, actors, preferences, permissions, ledger,
        projectExtensions, tools, statusbar, shared, statusbarIssue ? [...notices, statusbarIssue] : notices, options.extensions === undefined, skillUsage);
      return host;
    } catch (error) {
      engine?.dispose();
      if (!options.shared) try {await shared?.close();} catch {}
      try {if (!options.extensions) await extensions?.close();} catch {}
      try {await registry?.close();} catch {}
      try {await usage?.flush();} catch {}
      throw error;
    }
  }

  /** Every owner this project knows for a session, used by history/rewind listings. */
  async owners(sessionId: string): Promise<string[]> {
    return [...new Set([...this.actors.list().map(actor => actor.id), ...(await this.journal.tasks(sessionId)).map(task => task.ownerId)])];
  }

  /** True when the project has a catalog entry, ledger or task record for the id. */
  async hasHistory(sessionId: string): Promise<boolean> {
    if (await this.manager.info(sessionId)) return true;
    const entries = (await Promise.all((await this.owners(sessionId)).map(owner => this.journal.load(sessionId, owner)))).flat();
    return entries.length > 0 || (await this.journal.activeTasks(sessionId)).length > 0;
  }

  async createSession(options: HostSessionOptions): Promise<SessionApplication> {
    if (this.closed) throw new Error('Project host is closed');
    this.skillUsage.recordDay();
    // Once per session start, after the active day is recorded: idle skills turn stale or move to .archive/ (never deleted).
    try {
      const run = await this.extensions.resources.curator?.run();
      if (run?.archived.length) this.noticeSink('Archived ' + run.archived.length + ' unused skill' + (run.archived.length === 1 ? '' : 's') + ': ' + run.archived.join(', ') + '. Restore them from /skills.');
    } catch (error) {this.noticeSink('Skill curator: ' + (error instanceof Error ? error.message : 'failed'));}
    // Every fresh session opens on the start page, which is the way back into the recent ones.
    const arrival = options.interactive !== false && this.options.interactive !== false;
    return this.factory({...this.options, arrival, cwd: this.cwd, config: this.config, sessionId: options.sessionId, dataDir: this.dataDir,
      registry: this.registry, evals: this.evals, tools: this.tools, preferences: this.preferences, permissions: this.permissions, usage: this.usage,
      extensions: this.extensions, actors: this.actors, sessionCommand: options.sessionCommand, beforeTask: options.beforeTask,
      renameTitle: async (title, source) => {
        const result = await this.manager.rename(options.sessionId, title, source);
        if (result === 'applied') await options.onTitleChange?.();
        return result;
      },
      ...(options.requestReload ? {requestReload: options.requestReload} : {}),
      isPersistent: options.isPersistent, modelPool: this.modelPool, statusbar: this.statusbar, gitStatus: this.gitStatus, uiPreferences: this.ui, skillUsage: this.skillUsage,
      ...(options.interactive === undefined ? {} : {interactive: options.interactive})});
  }

  async close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    const task = (async () => {
      this.closed = true;
      const failures: unknown[] = [];
      this.stopGitWatch();
      try {await this.gitStatus.close();} catch (error) {failures.push(error);}
      try {await this.permissions.flushStats();} catch (error) {failures.push(error);}
      this.permissions.dispose();
      if (!this.options.shared) try {await this.shared.close();} catch (error) {failures.push(error);}
      try {await this.skillUsage.idle();} catch (error) {failures.push(error);}
      await this.tools.history.idle();
      try {await this.usage.flush();} catch (error) {failures.push(error);}
      if (this.ownsExtensions) try {await this.extensions.close();} catch (error) {failures.push(error);}
      try {await this.registry.close();} catch (error) {failures.push(error);}
      if (failures.length) throw new AggregateError(failures, 'Some project services did not close');
    })();
    this.closeTask = task;
    try {return await task;}
    catch (error) {
      if (this.closeTask === task) this.closeTask = undefined;
      throw error;
    }
  }
}

