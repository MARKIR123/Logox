import {isFinished} from '../runtime/activity-status.js';
import {skippedForSteer} from '../runtime/steer.js';
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ThinkingEffort} from '../config/model-preferences.js';
import type {Activity} from '../runtime/contracts.js';
import {inside, overreach, overreachNote, patternHolder, patternsOverlap} from './ownership.js';
import {realpath} from 'node:fs/promises';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {z} from 'zod';
import {ToolModelStorage, type ToolModel, type ToolModelMap} from './tool-models.js';
import {modelMarkStore, type ModelMarkStore} from '../providers/model-marks.js';
import {PermissionEngine, shellWords, type PermissionTarget} from '../permissions/engine.js';
import type {Denial} from '../runtime/contracts.js';
import {PermissionGuard, type GuardOptions} from '../permissions/guard.js';
import {shellImpact} from '../permissions/shell.js';
import {isMemoryRecord, pathDanger, riskyPath} from '../permissions/paths.js';
import type {ActorContext} from '../actors/ensemble.js';
import type {ToolCall, ToolDefinition, TurnUsage} from '../runtime/messages.js';
import {Snapshots, bytesOrMissing} from './snapshots.js';
import {canonicalPathSync, projectDataDir} from '../config/project-data.js';
import {DEFAULT_WEB_CONFIG} from '../config/config.js';
import {argumentFixes, invalidToolJson, permissionDenied, toolArgumentsObject, toolUnavailable} from './tool-errors.js';
import {builtins, schemas, type ToolName} from './catalog.js';
import type {ToolRegistry} from './registry.js';
import {pathArg, toolAliases, canonicalToolName, type ToolResult, type CanonicalToolName} from './types.js';
import {filePathOf} from './aliases.js';
import {executeRead} from './ReadTool/ReadTool.js';
import {executeSkill, type SkillLibrary} from './SkillTool/SkillTool.js';
import {executeWrite} from './WriteTool/WriteTool.js';
import {boardWriteNote} from '../actors/bulletin-handoff.js';
import {executeEdit} from './EditTool/EditTool.js';
import {executeGlob} from './GlobTool/GlobTool.js';
import {executeGrep} from './GrepTool/GrepTool.js';
import {executeShell, refusedForegroundSleep, stoppedBeforeStart, shellTimeoutResult} from './ShellTool/ShellTool.js';
import {withCommand} from './facts.js';
import {executeShellJob} from './ShellJobTool/ShellJobTool.js';
import {executeAskUserQuestion} from './AskUserQuestionTool/AskUserQuestionTool.js';
import {executeWebFetch} from './WebFetchTool/WebFetchTool.js';
import {explicitlyRequestedOrigin, WebFetchClient, webUrl} from './WebFetchTool/http.js';
import {executeWebSearch} from './WebSearchTool/backends.js';
import {actorSchema, type ActorArgs, type TaskSpec} from './orchestration/ActorTool/ActorTool.js';
import {ACTOR_DESCRIPTION, ACTOR_TOOL_NAME, briefCheckOutsideRoot} from './orchestration/ActorTool/prompt.js';
import {BRIEF_CHECK_TIMEOUT_MS, type BriefCheckInput, type BriefCheckOutcome} from './orchestration/ActorTool/brief-check.js';
import {runBriefCheck} from './orchestration/ActorTool/brief-check-run.js';
import {within} from './orchestration/AutomaTool/paths.js';
import {craftActorSchema, type CraftActorArgs} from './orchestration/CraftActorTool/CraftActorTool.js';
import {CRAFT_ACTOR_DESCRIPTION, CRAFT_ACTOR_TOOL_NAME} from './orchestration/CraftActorTool/prompt.js';
import {readActorSchema, type ReadActorArgs} from './orchestration/ReadActorTool/ReadActorTool.js';
import {READ_ACTOR_DESCRIPTION, READ_ACTOR_TOOL_NAME} from './orchestration/ReadActorTool/prompt.js';
import {listActorsSchema, executeListActors, type ListActorsArgs} from './coordination/ListActorsTool/ListActorsTool.js';
import {LIST_ACTORS_DESCRIPTION, LIST_ACTORS_TOOL_NAME} from './coordination/ListActorsTool/prompt.js';
import {cancelActorSchema, executeCancelActor, type CancelActorArgs} from './orchestration/CancelActorTool/CancelActorTool.js';
import {CANCEL_ACTOR_DESCRIPTION, CANCEL_ACTOR_TOOL_NAME} from './orchestration/CancelActorTool/prompt.js';
import {reloadSchema} from './coordination/ReloadTool/ReloadTool.js';
import {RELOAD_DESCRIPTION} from './coordination/ReloadTool/prompt.js';
import {planSchema, executePlan, formatPlanValidationError, type PlanArgs} from './coordination/PlanTool/PlanTool.js';
import {normalizeToolInput} from './normalize.js';
import {PLAN_DESCRIPTION, PLAN_TOOL_NAME} from './coordination/PlanTool/prompt.js';
import {automaSchema, executeAutomaDispatch, normalizeAutomaInput, type AutomaArgs} from './orchestration/AutomaTool/AutomaTool.js';
import {runAutoma} from './orchestration/AutomaTool/dispatch.js';
import {WorkerHost, type AutomaEnvironment, type WebEnvironment} from './orchestration/AutomaTool/worker-host.js';
import {type BackgroundBoard} from '../runtime/background-jobs.js';
import {ProgramHistory, programName} from '../store/program-usage.js';
import {observeSkillEdit} from '../resources/skill-package-watch.js';
import {decodeText} from './file-encoding.js';
import {toolRevision} from './tool-editions.js';
import {AssetHistory} from '../store/asset-history.js';
import {executeScript, scriptSchema} from './ScriptTool/ScriptTool.js';
import {grantTools, isExclusiveCommand, pathDenial} from './orchestration/AutomaTool/grant.js';
import {getActorScratchpadDir, getScratchpadDir, isScratchpadPath} from '../kernel/scratchpad.js';
import {AUTOMA_DESCRIPTION, AUTOMA_TOOL_NAME, FORK_NOT_HERE, FORK_REFUSAL, FORK_REFUSED_TOOLS} from './orchestration/AutomaTool/prompt.js';
import {gitStatusSchema, executeGitStatus, type GitStatusArgs} from './protocol/_GitStatusTool/_GitStatusTool.js';
import {GIT_STATUS_DESCRIPTION, GIT_STATUS_TOOL_NAME} from './protocol/_GitStatusTool/prompt.js';
import {TOOL_CANCELLED_TEXT} from '../prompts/runtime/interruption.js';
import {beginWorkspaceAudit} from './ShellTool/workspace-diff.js';
import {registerActiveProcess, type StopSource} from './process.js';

export {
  pathArg,
  scriptSchema,
  executeScript,
  toolAliases,
  canonicalToolName,
  type ToolResult,
  type CanonicalToolName,
  automaSchema,
  executeAutomaDispatch,
  type AutomaArgs,
  AUTOMA_DESCRIPTION,
  AUTOMA_TOOL_NAME,
  gitStatusSchema,
  executeGitStatus,
  type GitStatusArgs,
  GIT_STATUS_DESCRIPTION,
  GIT_STATUS_TOOL_NAME,
  actorSchema,
  type ActorArgs,
  type TaskSpec,
  ACTOR_DESCRIPTION,
  ACTOR_TOOL_NAME,
  craftActorSchema,
  type CraftActorArgs,
  CRAFT_ACTOR_DESCRIPTION,
  CRAFT_ACTOR_TOOL_NAME,
  readActorSchema,
  type ReadActorArgs,
  READ_ACTOR_DESCRIPTION,
  READ_ACTOR_TOOL_NAME,
  listActorsSchema,
  executeListActors,
  type ListActorsArgs,
  LIST_ACTORS_DESCRIPTION,
  LIST_ACTORS_TOOL_NAME,
  cancelActorSchema,
  executeCancelActor,
  type CancelActorArgs,
  CANCEL_ACTOR_DESCRIPTION,
  CANCEL_ACTOR_TOOL_NAME,
  reloadSchema,
  RELOAD_DESCRIPTION,
  planSchema,
  executePlan,
  type PlanArgs,
  PLAN_DESCRIPTION,
  PLAN_TOOL_NAME,
  type AutomaEnvironment,
  ToolModelStorage,
  type ToolModel,
  type ToolModelMap,
};
export {schemas, descriptions, type ToolName} from './catalog.js';

export const toolDefinitions: readonly ToolDefinition[] = (
  ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Shell', 'ShellJob', 'AskUserQuestion', 'WebFetch', 'WebSearch', 'Automa'] as const
).map(name => builtins[name].definition);

export function formatToolValidationError(tool: string, issues: readonly z.ZodIssue[], input?: unknown): string | undefined {
  if ((canonicalToolName(tool) ?? tool) === 'Plan') return formatPlanValidationError(issues, input);
  return argumentFixes(canonicalToolName(tool) ?? tool, issues, input);
}

export function validateToolCall(call: ToolCall): {valid: true; data: unknown} | {valid: false; error: string; plain?: true} {
  const canonical = canonicalToolName(call.name);
  if (!canonical || !Object.hasOwn(schemas, canonical)) {
    return {valid: false, error: `Unknown tool: ${call.name}. Available tools: ${Object.keys(schemas).join(', ')}`};
  }
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return {valid: false, error: invalidToolJson(call.name)};
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {valid: false, error: toolArgumentsObject(args)};
  }
  if ('archived_arguments' in args && typeof (args as any).archived_arguments === 'string') {
    const archivePath = (args as any).archived_arguments;
    if (existsSync(archivePath)) {
      try {
        const payload = JSON.parse(readFileSync(archivePath, 'utf8'));
        if (payload?.call?.arguments) {
          args = typeof payload.call.arguments === 'string' ? JSON.parse(payload.call.arguments) : payload.call.arguments;
        }
      } catch {}
    }
  }
  const toolName = canonical as ToolName;
  const normalized = toolName === 'Automa' ? normalizeAutomaInput(args) : normalizeToolInput(toolName, args);
  const result = schemas[toolName].safeParse(normalized);
  if (result.success) return {valid: true, data: result.data};
  const fix = formatToolValidationError(toolName, result.error.issues, normalized);
  if (toolName === 'Plan' && fix) return {valid: false, error: fix, plain: true};
  return {
    valid: false,
    error: `Parameter validation failed for tool \`${call.name}\`: ${fix}`,
  };
}

export function validToolCall(call: ToolCall): boolean {
  return validateToolCall(call).valid;
}

async function resolvedPath(path: string): Promise<string> {
  let current = path;
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(await realpath(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (current === parent) throw error;
      missing.push(relative(parent, current));
      current = parent;
    }
  }
}

async function fileVersion(path: string): Promise<string> {
  const bytes = await bytesOrMissing(path);
  return bytes ? String(bytes.length) : 'missing';
}

function refused({source, reason, note, advice}: Denial & {advice?: string}): ToolResult {
  return {text: permissionDenied(note, reason, advice), isError: true, disposition: 'denied', denial: {source, reason, ...(note ? {note} : {})}};
}

export class Tools {
  readonly snapshots: Snapshots;
  readonly modelStorage: ToolModelStorage;
  /** Tier and vision marks of models (`~/.logox/model-tiers.json`); the request path reads the vision mark here. */
  readonly marks: ModelMarkStore;
  /** The user home whose `.logox/memory` folder holds user-level memory records (`permissions/paths.ts:isMemoryRecord()`). */
  private readonly home: string;
  readonly programs: ProgramHistory;
  readonly history: AssetHistory;
  constructor(
    readonly cwd: string,
    private readonly report: (context: ActorContext, text: string) => void = () => {},
    readonly permissions = new PermissionEngine(cwd),
    /** `dataDir` is the project data folder holding `snapshots/`; `snapshots` shares one per-file lock across the sessions of a project. */
    readonly options: {home?: string; dataDir?: string; snapshots?: Snapshots} = {}
  ) {
    const home = this.home = options.home ?? homedir();
    const dataDir = options.dataDir ?? projectDataDir(canonicalPathSync(cwd, true), home);
    this.history = new AssetHistory(dataDir);
    this.programs = new ProgramHistory(dataDir, this.history);
    this.snapshots = options.snapshots ?? new Snapshots(join(dataDir, 'snapshots'), cwd);
    this.modelStorage = new ToolModelStorage(join(home, '.logox', 'tool-models.json'));
    this.marks = modelMarkStore(join(home, '.logox'));
  }

  /** Told the canonical path of every file a Read returned successfully (skill usage counting); an observer's failure never reaches the call. */
  onSkillRead: ((path: string, context: ActorContext, evidence: string | Buffer, skill?: import('../resources/manager.js').SkillResource, complete?: boolean) => void) | undefined;
  /** Known remote observations can share the Script read queue. */
  mcpReadOnly?: (server: string, name: string, scope: Pick<ActorContext, 'sessionId' | 'ownerId'>) => boolean;
  /** Milliseconds a foreground Shell command may run before it moves to the background (0 never); read per call so a `/settings` change applies at once. */
  shellAutoBackgroundMs: (() => number) | undefined;
  /** The skills an actor sees and their use counts, for the `Skill` tool; set by the project host. */
  skills: SkillLibrary | undefined;
  private registry: ToolRegistry | undefined;
  private readonly webFetch = new WebFetchClient();
  /** The per-session Automa and web bookkeeping: environments, worker shelf, limits, held patterns, background board. */
  private readonly host = new WorkerHost();
  setWebEnvironment(sessionId: string, environment: WebEnvironment): void {this.host.setWebEnvironment(sessionId, environment);}
  private readonly registries = new Map<string, ToolRegistry>();
  /** Without a session the registry is the legacy, project-wide one; concurrent sessions must bind their own. */
  setRegistry(registry: ToolRegistry, sessionId?: string): void {
    if (sessionId === undefined) this.registry = registry; else this.registries.set(sessionId, registry);
  }
  private registryFor(sessionId: string): ToolRegistry | undefined {return this.registries.get(sessionId) ?? this.registry;}
  private activities: (() => readonly Activity[]) | undefined;
  private readonly activitiesBySession = new Map<string, () => readonly Activity[]>();
  private readonly overreachNotified = new Set<string>();
  /** When each workspace file was last written through Write or Edit, so a Shell audit never claims a teammate's edit that fell in its window. */
  private readonly toolWrites = new Map<string, number>();
  /** Workspace files foreground Shell commands changed, per activity (headless `changedFiles`). */
  private readonly shellChanges = new Map<string, Set<string>>();
  private readonly detachedShellOutput = new Set<string>();
  /** Headless sessions can hand off a service on successful exit, leaving its output on disk. */
  enableDetachedShellOutput(sessionId: string): void {this.detachedShellOutput.add(sessionId);}
  /** Workspace-relative paths foreground Shell commands of these activities changed. */
  shellChangedPaths(activityIds: readonly string[]): string[] {
    return [...new Set(activityIds.flatMap(id => [...this.shellChanges.get(id) ?? []]))].sort();
  }
  /** A path as the Shell audit names it: relative to the real workspace path (a short 8.3 path or a link would not match git's paths). */
  private workspaceKey(path: string, root: string): string {
    const key = relative(root, path).replaceAll('\\', '/');
    return process.platform === 'win32' ? key.toLowerCase() : key;
  }
  /** Supplies the live activity list so Edit/Write can note edits on files another actor's active assignment owns. */
  setActivityProbe(probe: () => readonly Activity[], sessionId?: string): void {
    if (sessionId === undefined) this.activities = probe; else this.activitiesBySession.set(sessionId, probe);
  }
  private activitiesFor(sessionId: string): (() => readonly Activity[]) | undefined {return this.activitiesBySession.get(sessionId) ?? this.activities;}
  private async withOverreachNote(path: string, context: ActorContext, run: () => Promise<ToolResult>): Promise<ToolResult> {
    const root = await realpath(this.cwd);
    const probe = this.activitiesFor(context.sessionId);
    const owner = probe ? overreach(probe().filter(activity => activity.sessionId === context.sessionId), context.ownerId, path, root) : undefined;
    const result = await run();
    if (!result.isError) this.toolWrites.set(this.workspaceKey(path, root), Date.now());
    if (!owner || result.isError) return result;
    const note = this.overreachOnce(path, owner, context, root);
    return note ? {...result, text: result.text + '\n' + note} : result;
  }
  /** The overreach note for one (editor, file, owning activity), the first time only. */
  private overreachOnce(path: string, owner: NonNullable<ReturnType<typeof overreach>>, context: ActorContext, root: string): string | undefined {
    const key = [context.sessionId, context.ownerId, path, owner.activityId].join('\0');
    if (this.overreachNotified.has(key)) return undefined;
    this.overreachNotified.add(key);
    const file = relative(root, path).replaceAll('\\', '/') || path;
    const actor = owner.ownerId.charAt(0).toUpperCase() + owner.ownerId.slice(1);
    return overreachNote(file, owner, actor);
  }
  /**
   * Runs a foreground Shell command or Playwright code between two workspace states and records what it changed: on the result (`changedFiles`, which the runtime
   * record reads), as a line the model sees, and as overreach notes for files another actor's active assignment owns. Files written through
   * Write or Edit during the command are someone else's and are left out; another actor's command running at the same time cannot be told apart.
   */
  async withWorkspaceAudit(context: ActorContext, run: () => Promise<ToolResult>, toolId?: string): Promise<ToolResult> {
    const started = Date.now();
    const owner = context.via?.workerId ?? context.ownerId;
    // The step already shows as running while the state is taken: a Stop in that window is held here and the command never starts.
    let stopped: {by: StopSource; reason: string} | undefined;
    const release = toolId === undefined ? undefined : registerActiveProcess(toolId, {pid: 0, activityId: context.activityId, toolId, sessionId: context.sessionId,
      kill: (reason = 'Terminated', by = 'system') => {stopped = {by, reason};}});
    let finish: Awaited<ReturnType<typeof beginWorkspaceAudit>>;
    let watched: Awaited<ReturnType<Snapshots['views']['watchShell']>>;
    let root: string;
    try {
      root = await realpath(this.cwd);
      [finish, watched] = await Promise.all([beginWorkspaceAudit(root), this.snapshots.views.watchShell(owner, context.sessionId, context.activityId)]);
    } finally {release?.();}
    if (stopped) return stoppedBeforeStart(stopped.by, stopped.reason);
    if (context.steerPending?.()) return skippedForSteer();
    // A cancelled worker can already have changed the workspace. Settle inside the audit,
    // just like a timeout, so its end receipt survives even if delivery was cancelled.
    const result = await run().catch((error): ToolResult => {
      if (!context.via || !context.signal.aborted) throw error;
      return {text: TOOL_CANCELLED_TEXT, isError: true, disposition: 'error'};
    });
    if (context.signal.aborted && !context.via) return result;
    return finish(result, path => (this.toolWrites.get(process.platform === 'win32' ? path.toLowerCase() : path) ?? 0) < started, async changed => {
      await this.snapshots.views.shellWrote(changed.map(path => join(root, path)), owner, context.sessionId, watched);
      if (!changed.length) return [];
      const recorded = this.shellChanges.get(context.activityId) ?? new Set<string>();
      for (const path of changed) recorded.add(path);
      this.shellChanges.set(context.activityId, recorded);
      const probe = this.activitiesFor(context.sessionId);
      const live = probe ? probe().filter(activity => activity.sessionId === context.sessionId) : [];
      return changed.flatMap(path => {
        const owner = overreach(live, context.ownerId, join(root, path), root);
        const note = owner ? this.overreachOnce(join(root, path), owner, context, root) : undefined;
        return note ? [note] : [];
      });
    });
  }
  private readonly guards = new Map<string, PermissionGuard>();
  private readonly disposedGuards = new WeakSet<PermissionGuard>();
  /** The background jobs of every dispatcher: what is still open, what has not been delivered (`runtime/background-jobs.ts`). The kernel reads it to keep a dispatcher's task open. */
  get background(): BackgroundBoard {return this.host.background;}

  setAutomaEnvironment(environment: AutomaEnvironment, sessionId?: string): void {this.host.setAutomaEnvironment(environment, sessionId, () => this.sweepWorkers());}
  /** The legacy single-session view; with concurrent sessions no one environment is the project default. */
  get automa(): AutomaEnvironment | undefined {return this.host.automa;}
  private automaFor(sessionId: string): AutomaEnvironment | undefined {return this.host.automaFor(sessionId);}
  /** The model-only note for files this actor had read or written that someone else changed since (`file-views.ts:FileViews.collect`); null when none changed. */
  fileChanges(sessionId: string, ownerId: string, activityId?: string): Promise<string | null> {
    return this.snapshots.views.collect(ownerId, sessionId, path => {
      const shown = relative(this.cwd, path);
      return shown && !shown.startsWith('..') ? shown.replaceAll('\\', '/') : path;
    }, activityId);
  }
  /** Forgets what an actor saw of files: its context was folded or compacted, so no content or note is in its view any more. */
  forgetFileViews(sessionId: string, ownerId: string): void {this.snapshots.views.reset(ownerId, sessionId);}
  /** A fold can establish an Edit baseline, never acknowledge a peer write on behalf of a real Read. */
  noteRestoredReads(sessionId: string, ownerId: string, files: readonly import('../context/file-restore.js').RestoredRead[]): void {
    for (const file of files) this.snapshots.views.restore(file.path, file.bytes, ownerId, sessionId, file.ranges);
  }
  /** Releases everything a closed session registered here; other sessions keep their guards, probes, workers and environments. */
  async releaseSession(sessionId: string): Promise<void> {
    this.guards.delete(sessionId); this.registries.delete(sessionId); this.activitiesBySession.delete(sessionId);
    await this.host.releaseSession(sessionId);
  }

  /** Closes the workers of tasks that have settled and parks those idle for too long; cheap when no worker waits. */
  async sweepWorkers(): Promise<void> {
    await this.host.sweep((sessionId, activityId) => {
      const activity = this.activitiesFor(sessionId)?.().find(item => item.sessionId === sessionId && item.activityId === activityId);
      return activity !== undefined && isFinished(activity.status);
    });
  }

  /** A write pattern held by someone other than `ownerId`: a peer's active assignment, or a peer's running job. */
  private patternHolder(ownerId: string, pattern: string, sessionId: string): string | undefined {
    const display = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
    const probe = this.activitiesFor(sessionId);
    const activity = probe ? patternHolder(probe().filter(item => item.sessionId === sessionId), ownerId, pattern, this.cwd) : undefined;
    if (activity) return `${display(activity.ownerId)}'s active assignment "${(activity.taskTitle ?? activity.title).replace(/\s+/g, ' ').trim()}"`;
    for (const dispatch of this.host.dispatches.values()) {
      if (dispatch.sessionId === sessionId && dispatch.ownerId !== ownerId && dispatch.files.some(file => patternsOverlap(file, pattern, this.cwd))) return `a running Automa job of ${display(dispatch.ownerId)}`;
    }
    return undefined;
  }

  private async executeScriptChild(child: ToolCall, context: ActorContext): Promise<ToolResult> {
    const valid = validateToolCall(child);
    return valid.valid ? this.execute(child, context) : {text: valid.error, isError: true, disposition: 'error'};
  }

  /**
   * Grant check for a worker's call. Only workspace writes are scoped here (to the job's `writes`, plus the dispatcher's own scratchpad);
   * reads and commands are left to the permission engine, which judges them under the dispatcher's name exactly as it would the dispatcher's own.
   * Refusals here never reach the permission engine or an approval card.
   */
  private async workerDenial(name: ToolName, parsed: unknown, context: ActorContext): Promise<string | undefined> {
    const grant = context.via!.grant;
    // A fork's tool list is its dispatcher's, so what it may not do is refused here, when it is called, not by a shorter list.
    if (context.via!.fork && ((FORK_REFUSED_TOOLS as readonly string[]).includes(name) || this.registryFor(context.sessionId)?.getMetadata(name)?.category === 'orchestration')) return FORK_REFUSAL;
    if (name === 'Automa' && ((parsed as AutomaArgs).jobs ?? []).some(job => job.fork)) return FORK_NOT_HERE;
    // Ordinary workers and forks can use Script when enabled. Restricted jobs keep their explicit tool list.
    const granted = name === 'Script' && !grant.tools ? this.registryFor(context.sessionId)?.scriptEnabled : grantTools(grant).includes(name);
    if (!granted) return `Tool \`${name}\` is not available to a worker. Available: ${grantTools(grant).join(', ')}.`;
    if (grant.confineToRoot && (name === 'Read' || name === 'Glob' || name === 'Grep')) {
      const root = await realpath(this.cwd);
      const target = filePathOf(parsed);
      if (target) {
        const lexical = resolve(this.cwd, target);
        const canonical = await resolvedPath(lexical);
        if (!within(root, lexical) || !within(root, canonical)) return briefCheckOutsideRoot(target);
      }
      if (name === 'Glob') {
        const pattern = (parsed as {pattern?: string}).pattern;
        if (pattern && (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..'))) return briefCheckOutsideRoot(pattern);
      }
    }
    if (name !== 'Edit' && name !== 'Write') return undefined;
    const target = filePathOf(parsed);
    const lexical = target ? resolve(this.cwd, target) : this.cwd;
    const canonical = await resolvedPath(lexical), root = await realpath(this.cwd);
    const denial = pathDenial(name, grant, {lexical, canonical, root, scratch: getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId)});
    if (denial) return denial;
    const owner = this.activities ? overreach(this.activities(), context.ownerId, canonical, root) : undefined;
    if (!owner) return undefined;
    const actor = owner.ownerId.charAt(0).toUpperCase() + owner.ownerId.slice(1);
    return `Not written: ${relative(root, canonical).replaceAll('\\', '/')} belongs to ${actor}'s active assignment. Report it under "Not verified".`;
  }

  /** The brief check before a larger `Actor` dispatch (`orchestration/ActorTool/brief-check-run.ts:runBriefCheck`); it never throws for a failed run. */
  runBriefCheck(input: BriefCheckInput, context: ActorContext, timeoutMs = BRIEF_CHECK_TIMEOUT_MS): Promise<BriefCheckOutcome> {
    return runBriefCheck({cwd: this.cwd, environment: this.automaFor(context.sessionId), execute: (call, ctx) => this.execute(call, ctx), snapshots: this.snapshots}, input, context, timeoutMs);
  }

  configurePermissions(sessionId: string, options: GuardOptions): () => void {
    const previous = this.guards.get(sessionId);
    const guard = new PermissionGuard(this.permissions, options);
    this.guards.set(sessionId, guard);
    return () => {
      this.disposedGuards.add(guard);
      if (this.guards.get(sessionId) !== guard) return;
      if (previous && !this.disposedGuards.has(previous)) this.guards.set(sessionId, previous);
      else this.guards.delete(sessionId);
    };
  }

  permissionGuard(context: Pick<ActorContext, 'sessionId'>): PermissionGuard {
    let guard = this.guards.get(context.sessionId);
    if (!guard) {
      guard = new PermissionGuard(this.permissions);
      this.guards.set(context.sessionId, guard);
    }
    return guard;
  }

  async authorizeExtension(call: ToolCall, context: ActorContext, effect: PermissionTarget['effect'] = 'unknown'): Promise<boolean> {
    context.signal.throwIfAborted();
    const raw: unknown = JSON.parse(call.arguments);
    const paths: {original: string; canonical: string}[] = [];
    const visit = async (value: unknown): Promise<void> => {
      if (!value || typeof value !== 'object') return;
      for (const [key, item] of Object.entries(value)) {
        if (['path', 'file_path', 'target_file', 'file', 'dir', 'cwd', 'paths'].includes(key)) {
          for (const candidate of Array.isArray(item) ? item : [item]) {
            if (typeof candidate === 'string') {
              const path = await resolvedPath(resolve(this.cwd, candidate));
              if ([path, resolve(this.cwd, candidate)].some(c => c.split(/[\\/]/).some(part => part.toLowerCase() === 'legacy'))) {
                throw new Error('Project conventions forbid reading or modifying legacy materials');
              }
              paths.push({original: resolve(this.cwd, candidate), canonical: path});
            }
          }
        }
        await visit(item);
      }
    };
    await visit(raw);
    const root = await realpath(this.cwd);
    const danger = paths.flatMap(item => [item.original, item.canonical]).map(path => pathDanger(path, effect, [this.cwd, root])).find(Boolean);
    const target: PermissionTarget = {
      tool: call.name,
      paths: paths.flatMap(item => [
        item.original,
        item.canonical,
        relative(this.cwd, item.original).replaceAll('\\', '/'),
        relative(this.cwd, item.canonical).replaceAll('\\', '/'),
      ]),
      effect,
      risky: paths.some(item => !inside(root, item.canonical) || riskyPath(item.original, effect, [this.cwd, root]) || riskyPath(item.canonical, effect, [this.cwd, root])),
      ...(danger ? {danger} : {}),
      ...(raw && typeof raw === 'object' && 'command' in raw && typeof raw.command === 'string' ? {command: raw.command} : {}),
    };
    const guard = this.permissionGuard(context), args = z.record(z.string(), z.json()).parse(raw);
    let policy: string;
    let allowed: boolean;
    do {
      allowed = await guard.authorize(target, args, context);
      policy = guard.policy(context.sessionId);
      context.signal.throwIfAborted();
      for (const path of paths) {
        if ((await resolvedPath(path.original)) !== path.canonical) {
          throw new Error('Extension target path changed during approval');
        }
      }
    } while (allowed && policy !== guard.policy(context.sessionId));
    return allowed;
  }

  async execute(call: ToolCall, context: ActorContext): Promise<ToolResult> {
    const result = await this.dispatch(call, context);
    const revision = !result.unexecuted && toolRevision(call.name);
    return revision ? {...result, toolRevision: revision} : result;
  }

  private async dispatch(call: ToolCall, context: ActorContext): Promise<ToolResult> {
    if (context.callId !== call.id) context = {...context, callId: call.id};
    let normalizedInput: unknown;
    try {
      context.signal.throwIfAborted();
      if (context.steerPending?.()) return skippedForSteer();
      const canonical = canonicalToolName(call.name);
      // Before its arguments are parsed: whatever a fork passes to a dispatching or coordinating tool, the answer is the same refusal.
      if (context.via?.fork && canonical && ((FORK_REFUSED_TOOLS as readonly string[]).includes(canonical) || this.registryFor(context.sessionId)?.getMetadata(canonical)?.category === 'orchestration')) {
        return {text: FORK_REFUSAL, isError: true, disposition: 'denied'};
      }
      if (context.via?.fork && (!canonical || !Object.hasOwn(schemas, canonical))) {
        // A fork sends its dispatcher's whole tool list (extension tools included); the ones only the dispatcher's kernel runs are answered, not thrown.
        return {text: `Tool \`${call.name}\` is not available to a fork. Available: ${grantTools(context.via.grant).join(', ')}.`, isError: true, disposition: 'denied'};
      }
      if (!canonical || !Object.hasOwn(schemas, canonical)) throw new Error('Unknown tool: ' + call.name + '. Use a tool from the current tool list.');
      const registry = this.registryFor(context.sessionId);
      if (registry && !registry.getToolsForActor(context.ownerId).some(tool => tool.name === canonical)) {
        return {text: toolUnavailable(canonical, registry.getToolsForActor(context.ownerId).filter(tool => tool.name !== canonical).map(tool => tool.name)), isError: true, disposition: 'denied'};
      }
      const name = canonical as ToolName;
      let raw: unknown;
      try {raw = JSON.parse(call.arguments);} catch {throw new Error(invalidToolJson(name));}
      const automaNotes: string[] = [];
      normalizedInput = name === 'Automa' ? normalizeAutomaInput(raw, automaNotes) : normalizeToolInput(name, raw);
      const parsed = schemas[name].parse(normalizedInput);

      if (context.via) {
        const denial = await this.workerDenial(name, parsed, context);
        if (denial) return {text: denial, isError: true, disposition: 'denied'};
      }

      if (name === 'Script') {
        if (!registry?.scriptEnabled) return {text: 'Script is disabled.', isError: true, disposition: 'denied'};
        context.startTool?.();
        return await executeScript(schemas.Script.parse(parsed), this.cwd, context, context.scriptTool ?? this.executeScriptChild.bind(this), this.mcpReadOnly, this.programs);
      }

      if (name === 'AskUserQuestion') {
        const args = schemas.AskUserQuestion.parse(parsed);
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'ask_user', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (context.steerPending?.()) return skippedForSteer();
        if (!access.allowed) return refused(access);
        return executeAskUserQuestion(args, context);
      }

      if (name === 'WebFetch') {
        const args = schemas.WebFetch.parse(parsed);
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'web_fetch', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (context.steerPending?.()) return skippedForSteer();
        if (!access.allowed) return refused(access);
        context.startTool?.();
        const web = this.host.webFor(context.sessionId), url = webUrl(args.url);
        const humanInput = web?.humanInput(context) ?? context.humanInputs?.().join('\n');
        const privateOrigin = explicitlyRequestedOrigin(humanInput, url) ? url.origin : undefined;
        return await executeWebFetch(args, context.signal, {cwd: this.cwd, sessionId: context.sessionId, ownerId: context.via?.workerId ?? context.ownerId,
          client: this.webFetch, privateOrigin, ...(web ? {extract: input => web.extract(context, input)} : {})});
      }

      if (name === 'WebSearch') {
        const args = schemas.WebSearch.parse(parsed);
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'web_search', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (context.steerPending?.()) return skippedForSteer();
        if (!access.allowed) return refused(access);
        const web = this.host.webFor(context.sessionId);
        context.startTool?.();
        return await executeWebSearch(args, await web?.search(context) ?? {config: DEFAULT_WEB_CONFIG, fetcher: fetch}, context.signal);
      }

      if (name === 'Automa') {
        const args = schemas.Automa.parse(normalizeAutomaInput(parsed));
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'automa', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (context.steerPending?.()) return skippedForSteer();
        if (!access.allowed) return refused(access);
        context.startTool?.();
        return await runAutoma({
          cwd: this.cwd, host: this.host,
          registry: () => this.registryFor(context.sessionId),
          holder: pattern => this.patternHolder(context.ownerId, pattern, context.sessionId),
          trackWrites: (workerId, listener) => this.snapshots.trackWrites(workerId, listener, context.sessionId),
          executeWorker: (call, principal, observe) => this.execute(call, {...principal,
            scriptTool: async (child, nested) => {
              const start = performance.now();
              const result = await this.executeScriptChild(child, nested);
              await observe?.(child, result, performance.now() - start);
              return result;
            },
          }),
        }, args, context, automaNotes, call);
      }

      if (name === 'Skill') {
        // Reads only skill files Logox already loaded for this actor, so there is nothing to approve.
        const args = schemas.Skill.parse(parsed);
        context.startTool?.();
        return await executeSkill(args, context.ownerId, this.skills, (path, revision, skill, pkg) => {
          this.onSkillRead?.(path, context, revision, skill);
          return this.history.skill(skill, pkg);
        });
      }

      if (name === 'ShellJob') {
        const args = schemas.ShellJob.parse(parsed);
        context.startTool?.();
        return await executeShellJob(args, context.sessionId, context);
      }

      if (name === 'Shell' && context.via && schemas.Shell.parse(parsed).run_in_background) {
        return {text: 'Background jobs are not available to Automa workers; run the command in the foreground.', isError: true, disposition: 'denied'};
      }

      if (name === '_GitStatus') {
        const args = schemas._GitStatus.parse(parsed);
        context.startTool?.();
        return await executeGitStatus(args, this.cwd);
      }

      const fileRun = name === 'Write' || name === 'Edit' ? (parsed as {run?: string}).run : undefined;
      if (fileRun !== undefined && (context.via && !grantTools(context.via.grant).includes('Shell') ||
        registry && !registry.getToolsForActor(context.ownerId).some(tool => tool.name === 'Shell'))) {
        return {text: 'The run parameter requires access to Shell.', isError: true, disposition: 'denied'};
      }
      const targetPath = filePathOf(parsed);
      const originalPath = targetPath ? resolve(this.cwd, targetPath) : this.cwd;
      const path = await resolvedPath(originalPath);
      const root = await realpath(this.cwd);
      // Check the same canonical target the permission engine and Read use, including directory links.
      if (context.scriptProgram && (name !== 'Read' || !inside(join(root, '.logox', 'programs'), path))) {
        return {isError: true, disposition: 'denied', text: 'Project programs must resolve inside .logox/programs/.'};
      }
      if ([path, ...(targetPath ? [resolve(this.cwd, targetPath)] : [])].some(c => c.split(/[\\/]/).some(part => part.toLowerCase() === 'legacy'))) {
        throw new Error('Project conventions forbid reading or modifying legacy materials');
      }
      const preparedVersion = name === 'Write' ? await fileVersion(path) : undefined;
      const shellPaths: {original: string; canonical: string}[] = [];
      if (name === 'Shell') {
        const refusedSleep = refusedForegroundSleep(schemas.Shell.parse(parsed));
        if (refusedSleep) return refusedSleep;
        for (const word of shellWords(schemas.Shell.parse(parsed).command).words.slice(1)) {
          if (word.startsWith('-') || word.startsWith('$')) continue;
          const original = resolve(this.cwd, word);
          // A word the file system cannot even name (a script body, a long literal) is text, not a path: it neither fails the command
          // nor joins the targets. Any other lookup error keeps failing closed below.
          const canonical = await resolvedPath(original).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENAMETOOLONG' || error.code === 'EINVAL') return undefined;
            throw error;
          });
          if (canonical === undefined) continue;
          if ([original, canonical].some(c => c.split(/[\\/]/).some(part => part.toLowerCase() === 'legacy'))) {
            throw new Error('Project conventions forbid reading or modifying legacy materials');
          }
          shellPaths.push({original, canonical});
        }
      }
      const effect: PermissionTarget['effect'] = ['Read', 'Glob', 'Grep', 'WebFetch'].includes(name) || (name === 'Shell' && shellImpact(schemas.Shell.parse(parsed).command).kind === 'safe')
        ? 'read'
        : ['Write', 'Edit'].includes(name) ? 'write' : 'unknown';
      const targets = [originalPath, path, ...shellPaths.flatMap(item => [item.original, item.canonical])];
      const homes = [this.home, await realpath(this.home).catch(() => this.home)];
      const danger = targets.map(p => pathDanger(p, effect, [this.cwd, root], homes)).find(Boolean);
      const targetTool = name.toLowerCase();
      // A Write, Edit or Read of one Markdown record of a memory folder: both spellings (as typed and canonical) must be one, so a link out of the folder is not.
      const memoryRecord = ['Read', 'Write', 'Edit'].includes(name) && effect !== 'unknown' && !shellPaths.length &&
        [originalPath, path].every(p => isMemoryRecord(p, [this.cwd, root], homes));
      const target: PermissionTarget = {
        tool: targetTool,
        effect,
        paths: [
          relative(root, path).replaceAll('\\', '/'),
          path,
          relative(root, originalPath).replaceAll('\\', '/'),
          originalPath,
          ...shellPaths.flatMap(item => [
            item.original,
            item.canonical,
            relative(root, item.original).replaceAll('\\', '/'),
            relative(root, item.canonical).replaceAll('\\', '/'),
          ]),
        ],
        risky: !memoryRecord && (!inside(root, path) || targets.some(p => riskyPath(p, effect, [this.cwd, root], homes)) || shellPaths.some(item => !inside(root, item.canonical))),
        ...(memoryRecord ? {memoryRecord: true as const} : {}),
        ...(danger ? {danger} : {}),
        ...(name === 'Shell' ? {command: schemas.Shell.parse(parsed).command} : {}),
      };
      const guard = this.permissionGuard(context), permissionArgs = JSON.parse(JSON.stringify(parsed)) as Record<string, z.infer<ReturnType<typeof z.json>>>;
      if (fileRun !== undefined) delete permissionArgs.run;
      if (!context.via) this.report(context, name + ' · ' + (targetPath ?? (name === 'Shell' ? schemas.Shell.parse(parsed).command : 'url' in parsed ? (parsed as {url: string}).url : '')));
      let policy: string;
      do {
        const verdict = await guard.authorizeDetailed(target, permissionArgs, context);
        if (context.steerPending?.()) return skippedForSteer();
        if (!verdict.allowed) return refused(verdict);
        policy = guard.policy(context.sessionId);
        context.signal.throwIfAborted();
        for (const item of shellPaths) {
          if ((await resolvedPath(item.original)) !== item.canonical) throw new Error('Shell path changed during approval');
        }
        if ((await resolvedPath(originalPath)) !== path) throw new Error('Target path changed while awaiting approval; please re-request');
        if (preparedVersion !== undefined && preparedVersion !== (await fileVersion(path))) {
          throw new Error('File modified while awaiting approval; changes aborted. Please re-read file and try again.');
        }
      } while (policy !== guard.policy(context.sessionId));

      if (context.steerPending?.()) return skippedForSteer();
      context.startTool?.();

      if (name === 'Read') {
        return await executeRead(schemas.Read.parse(parsed), path, this.snapshots, context.via?.workerId ?? context.ownerId, context.sessionId, context.activityId,
          (bytes, complete) => this.onSkillRead?.(path, context, bytes, undefined, complete), context.signal);
      }
      if (name === 'Write' || name === 'Edit') {
        const owner = context.via?.workerId ?? context.ownerId;
        let saved: Buffer | undefined, skillWrite: {bytes: Buffer; before: Buffer | null} | undefined;
        const source = {sessionId: context.sessionId, activityId: context.activityId, actor: owner, via: 'tool' as const};
        const rel = relative(join(root, '.logox', 'programs'), path).replaceAll('\\', '/');
        const program = rel.endsWith('.js') && rel.length <= 163 && programName.test(rel.slice(0, -3)) ? rel.slice(0, -3) : undefined;
        let observation: Promise<void> | undefined;
        const capture = (bytes: Buffer, before: Buffer | null) => {
          if (memoryRecord && !context.via && isMemoryRecord(path, root)) saved = bytes;
          if (isMemoryRecord(path, root) && !isMemoryRecord(path, undefined, homes)) {
            observation = this.history.memory(basename(path, '.md'), before, bytes, source);
          } else if (basename(path) === 'SKILL.md') skillWrite = {bytes, before};
          if (program) {
            const save = (data: Buffer, event: string, actor?: string) => {
              if (data.length > 512 * 1024) return;
              try {return this.history.program(program, decodeText(data).text.replaceAll('\r\n', '\n'), event, actor);}
              catch {return;} // Not a decodable program; the write is still durable.
            };
            if (before) void save(before, 'Before edit');
            observation = save(bytes, name, owner);
          }
        };
        const write = await this.withOverreachNote(path, context, () => name === 'Write'
          ? executeWrite(schemas.Write.parse(parsed), path, this.snapshots, context.activityId, context.signal, owner, getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId), context.sessionId, context.inScript, capture)
          : executeEdit(schemas.Edit.parse(parsed), path, this.snapshots, context.activityId, context.signal, owner, context.sessionId, context.inScript, capture));
        if (write.isError) return write;
        if (observation) await observation;
        else await observeSkillEdit(path, this.cwd, this.home, this.history, owner, skillWrite && {...skillWrite, source}).catch(() => {});
        const workspaceWrite = inside(root, path) && !isScratchpadPath(path, getScratchpadDir(this.cwd, context.sessionId)) ? {workspaceWrite: true as const} : {};
        const note = saved ? await boardWriteNote(root, path, saved).catch(() => '') : '';
        const file = {...write, ...workspaceWrite, fileWritten: true as const, text: write.text + note};
        if (fileRun === undefined) return file;
        // Re-enter the normal Shell path after the edit lock is released. The step id still owns permission UI, process stop and the log.
        const shell = await this.execute({id: call.id, name: 'Shell', arguments: JSON.stringify({command: fileRun})}, context);
        return withCommand(file, shell);
      }
      if (name === 'Glob') {
        return await executeGlob(schemas.Glob.parse(parsed), path, originalPath, context.signal);
      }
      if (name === 'Grep') {
        const grep = schemas.Grep.parse(parsed);
        return await executeGrep(grep, path, originalPath, this.cwd, context.signal, [this.cwd, root, ...homes]);
      }
      if (name === 'Shell') {
        const args = schemas.Shell.parse(parsed);
        const detachedOutput = !context.via && this.detachedShellOutput.has(context.sessionId);
        const logId = call.id.replace(/[^\w.-]/g, '_').slice(-48) + (detachedOutput ? '-' + randomUUID() : '');
        const run = () => executeShell(args, this.cwd, context.signal, {activityId: context.activityId, toolId: call.id, sessionId: context.sessionId, ownerId: context.ownerId,
          ...(detachedOutput ? {detachedOutput: true as const} : {}),
          logFile: join(getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId), 'shell-' + logId + '.log')},
          context.via || context.inScript ? 0 : this.shellAutoBackgroundMs?.() ?? 0).catch(shellTimeoutResult);
        const exec = () => context.via && isExclusiveCommand(context.via.grant, args.command) ? this.snapshots.withLock('automa-exclusive-command', run) : run();
        if (!args.run_in_background) return await this.withWorkspaceAudit(context, exec, call.id);
        // Only attribute changes up through the startup receipt. Detached activity has no bounded audit window.
        const watched = await this.snapshots.views.watchShell(context.ownerId, context.sessionId, context.activityId);
        if (context.steerPending?.()) return skippedForSteer();
        const result = await exec();
        await this.snapshots.views.shellWrote([], context.ownerId, context.sessionId, watched);
        return result;
      }
      throw new Error('Unhandled tool: ' + name);
    } catch (error) {
      return {
        text: context.signal.aborted
          ? TOOL_CANCELLED_TEXT
          : error instanceof z.ZodError
          ? 'Invalid tool arguments: ' + argumentFixes(canonicalToolName(call.name) ?? call.name, error.issues, normalizedInput)
          : error instanceof Error
          ? error.message
          : String(error),
        isError: true,
        disposition: 'error',
      };
    }
  }
}
