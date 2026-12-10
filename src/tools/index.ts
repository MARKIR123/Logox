import {isFinished} from '../runtime/activity-status.js';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ThinkingEffort} from '../config/model-preferences.js';
import type {Activity} from '../runtime/contracts.js';
import {isDirector} from '../runtime/director-id.js';
import {inside, overreach, overreachNote, patternHolder, patternsOverlap} from './ownership.js';
import {realpath} from 'node:fs/promises';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {z} from 'zod';
import {ToolModelStorage, type ToolModel, type ToolModelMap} from './tool-models.js';
import {modelMarkStore, type ModelMarkStore} from '../providers/model-marks.js';
import {PermissionEngine, shellWords, type PermissionTarget} from '../permissions/engine.js';
import {PermissionGuard, type GuardOptions} from '../permissions/guard.js';
import {shellImpact} from '../permissions/shell.js';
import {isMemoryRecord, pathDanger, riskyPath} from '../permissions/paths.js';
import type {ActorContext} from '../actors/ensemble.js';
import type {ToolCall, ToolDefinition, TurnUsage} from '../runtime/messages.js';
import {Snapshots, bytesOrMissing} from './snapshots.js';
import {projectDataDir} from '../config/project-data.js';
import {DEFAULT_WEB_CONFIG} from '../config/config.js';
import {argumentFixes, invalidToolJson, permissionDenied, toolArgumentsObject, toolUnavailable} from './tool-errors.js';

import type {ToolRegistry} from './registry.js';
import {pathArg, toolAliases, canonicalToolName, type ToolResult, type CanonicalToolName} from './types.js';
import {filePathOf} from './aliases.js';
import {readSchema, executeRead} from './ReadTool/ReadTool.js';
import {READ_DESCRIPTION} from './ReadTool/prompt.js';
import {skillSchema, executeSkill, type SkillLibrary} from './SkillTool/SkillTool.js';
import {SKILL_DESCRIPTION} from './SkillTool/prompt.js';
import {writeSchema, executeWrite} from './WriteTool/WriteTool.js';
import {WRITE_DESCRIPTION} from './WriteTool/prompt.js';
import {editSchema, executeEdit} from './EditTool/EditTool.js';
import {EDIT_DESCRIPTION} from './EditTool/prompt.js';
import {globSchema, executeGlob} from './GlobTool/GlobTool.js';
import {GLOB_DESCRIPTION} from './GlobTool/prompt.js';
import {grepSchema, executeGrep} from './GrepTool/GrepTool.js';
import {GREP_DESCRIPTION} from './GrepTool/prompt.js';
import {shellSchema, executeShell, refusedForegroundSleep, stoppedBeforeStart} from './ShellTool/ShellTool.js';
import {SHELL_DESCRIPTION, WRITE_EDIT_RUN_RESULT} from './ShellTool/prompt.js';
import {shellJobSchema, executeShellJob} from './ShellJobTool/ShellJobTool.js';
import {SHELL_JOB_DESCRIPTION} from './ShellJobTool/prompt.js';
import {askUserQuestionSchema, executeAskUserQuestion} from './AskUserQuestionTool/AskUserQuestionTool.js';
import {ASK_USER_QUESTION_DESCRIPTION} from './AskUserQuestionTool/prompt.js';
import {webFetchSchema, executeWebFetch} from './WebFetchTool/WebFetchTool.js';
import {WEB_FETCH_DESCRIPTION} from './WebFetchTool/prompt.js';
import {explicitlyRequestedOrigin, WebFetchClient, webUrl} from './WebFetchTool/http.js';
import {executeWebSearch, type WebSearchOptions} from './WebSearchTool/backends.js';
import {webSearchSchema} from './WebSearchTool/WebSearchTool.js';
import {WEB_SEARCH_DESCRIPTION} from './WebSearchTool/prompt.js';
import {actorSchema, type ActorArgs, type TaskSpec} from './orchestration/ActorTool/ActorTool.js';
import {ACTOR_DESCRIPTION, ACTOR_TOOL_NAME, BRIEF_CHECK_SYSTEM_PROMPT, BRIEF_CHECK_TURN_CAP_REMINDER, briefCheckOutsideRoot} from './orchestration/ActorTool/prompt.js';
import {BRIEF_CHECK_MAX_TOKENS, BRIEF_CHECK_MAX_TURNS, BRIEF_CHECK_TIMEOUT_MS, inspectBriefCheckWorkspace, renderBriefCheckInput, type BriefCheckInput, type BriefCheckOutcome} from './orchestration/ActorTool/brief-check.js';
import {within} from './orchestration/AutomaTool/paths.js';
import {craftActorSchema, type CraftActorArgs} from './orchestration/CraftActorTool/CraftActorTool.js';
import {CRAFT_ACTOR_DESCRIPTION, CRAFT_ACTOR_TOOL_NAME} from './orchestration/CraftActorTool/prompt.js';
import {readActorSchema, type ReadActorArgs} from './orchestration/ReadActorTool/ReadActorTool.js';
import {READ_ACTOR_DESCRIPTION, READ_ACTOR_TOOL_NAME} from './orchestration/ReadActorTool/prompt.js';
import {listActorsSchema, executeListActors, type ListActorsArgs} from './coordination/ListActorsTool/ListActorsTool.js';
import {LIST_ACTORS_DESCRIPTION, LIST_ACTORS_TOOL_NAME} from './coordination/ListActorsTool/prompt.js';
import {cancelActorSchema, executeCancelActor, type CancelActorArgs} from './orchestration/CancelActorTool/CancelActorTool.js';
import {CANCEL_ACTOR_DESCRIPTION, CANCEL_ACTOR_TOOL_NAME} from './orchestration/CancelActorTool/prompt.js';
import {planSchema, executePlan, formatPlanValidationError, type PlanArgs} from './coordination/PlanTool/PlanTool.js';
import {normalizeToolInput} from './normalize.js';
import {PLAN_DESCRIPTION, PLAN_TOOL_NAME} from './coordination/PlanTool/prompt.js';
import {loadToolsSchema} from './protocol/LoadToolsTool/LoadToolsTool.js';
import {LOAD_TOOLS_DESCRIPTION} from './protocol/LoadToolsTool/prompt.js';
import {projectRulesSection} from '../prompts/boundary.js';
import {planUnknownLinkNode} from '../prompts/runtime/plan.js';
import {workerPromptHash, workerSystem, automaSchema, executeAutomaDispatch, startAutomaDispatch, normalizeAutomaInput, TRUST_LINE, type AutomaArgs, type DispatchOptions, type DispatchRun, type ResolvedAutomaModel} from './orchestration/AutomaTool/AutomaTool.js';
import {WorkerShelf} from './orchestration/AutomaTool/workers.js';
import {BackgroundBoard, type BackgroundDispatch} from '../runtime/background-jobs.js';
import {Semaphore} from '../kernel/semaphore.js';
import {isReadOnlyTool} from './catalog.js';
import {grantTools, isExclusiveCommand, pathDenial, planDispatch, type JobGrant} from './orchestration/AutomaTool/grant.js';
import {DEFAULT_AUTOMA_PROFILE, type AutomaProfile} from './orchestration/AutomaTool/preset.js';
import {getActorScratchpadDir, getScratchpadDir, isScratchpadPath} from '../kernel/scratchpad.js';
import type {ModelTurn} from '../runtime/messages.js';
import {AUTOMA_DESCRIPTION, AUTOMA_TOOL_NAME, BACKGROUND_RECEIPT_SENTENCE, BACKGROUND_UNAVAILABLE, FORK_NOT_HERE, FORK_NO_CONTEXT, FORK_REFUSAL, FORK_REFUSED_TOOLS, WAIT_ALONE, backgroundDeliverySummary, backgroundReceiptLine, forksUncachedLine, waitUnknown} from './orchestration/AutomaTool/prompt.js';
import {forkBase} from './orchestration/AutomaTool/fork.js';
import {looksLikeId, refKey} from './orchestration/AutomaTool/names.js';
import {FALLBACK_CAPABILITIES} from '../providers/capabilities.js';
import {gitStatusSchema, executeGitStatus, type GitStatusArgs} from './protocol/_GitStatusTool/_GitStatusTool.js';
import {GIT_STATUS_DESCRIPTION, GIT_STATUS_TOOL_NAME} from './protocol/_GitStatusTool/prompt.js';
import {TOOL_CANCELLED_TEXT} from '../prompts/runtime/interruption.js';
import {changedBetween, workspaceState} from './ShellTool/workspace-diff.js';
import {shellChangedFilesLine} from './ShellTool/prompt.js';
import {registerActiveProcess, type StopSource} from './process.js';

export {
  pathArg,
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
  planSchema,
  executePlan,
  type PlanArgs,
  PLAN_DESCRIPTION,
  PLAN_TOOL_NAME,
  ToolModelStorage,
  type ToolModel,
  type ToolModelMap,
};

export const schemas = {
  LoadTools: loadToolsSchema,
  Read: readSchema,
  Skill: skillSchema,
  Write: writeSchema,
  Edit: editSchema,
  Glob: globSchema,
  Grep: grepSchema,
  Shell: shellSchema,
  ShellJob: shellJobSchema,
  AskUserQuestion: askUserQuestionSchema,
  WebFetch: webFetchSchema,
  WebSearch: webSearchSchema,
  Actor: actorSchema,
  CraftActor: craftActorSchema,
  ReadActor: readActorSchema,
  ListActors: listActorsSchema,
  CancelActor: cancelActorSchema,
  Plan: planSchema,
  Automa: automaSchema,
  _GitStatus: gitStatusSchema,
} as const;

export type ToolName = keyof typeof schemas;

export const descriptions: Record<ToolName, string> = {
  LoadTools: LOAD_TOOLS_DESCRIPTION,
  Read: READ_DESCRIPTION,
  Skill: SKILL_DESCRIPTION,
  Write: WRITE_DESCRIPTION,
  Edit: EDIT_DESCRIPTION,
  Glob: GLOB_DESCRIPTION,
  Grep: GREP_DESCRIPTION,
  Shell: SHELL_DESCRIPTION,
  ShellJob: SHELL_JOB_DESCRIPTION,
  AskUserQuestion: ASK_USER_QUESTION_DESCRIPTION,
  WebFetch: WEB_FETCH_DESCRIPTION,
  WebSearch: WEB_SEARCH_DESCRIPTION,
  Actor: ACTOR_DESCRIPTION,
  CraftActor: CRAFT_ACTOR_DESCRIPTION,
  ReadActor: READ_ACTOR_DESCRIPTION,
  ListActors: LIST_ACTORS_DESCRIPTION,
  CancelActor: CANCEL_ACTOR_DESCRIPTION,
  Plan: PLAN_DESCRIPTION,
  Automa: AUTOMA_DESCRIPTION,
  _GitStatus: GIT_STATUS_DESCRIPTION,
};

export const toolDefinitions: readonly ToolDefinition[] = (
  ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Shell', 'ShellJob', 'AskUserQuestion', 'WebFetch', 'WebSearch', 'Automa'] as const
).map(name => ({
  name,
  description: descriptions[name],
  parameters: z.toJSONSchema(schemas[name]),
}));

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

/** The brief check reads and searches only; any other tool is refused by the grant. */
const BRIEF_CHECK_TOOLS = ['Read', 'Glob', 'Grep'] as const;
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
const AUTOMA_DEFAULT_PARALLEL = 4;
const AUTOMA_DEFAULT_PER_DISPATCH = 16;
const AUTOMA_DEFAULT_RUNNING = 24;
const AUTOMA_DEFAULT_FORKS = 3;

/** What the application supplies so Automa can run; tests supply fakes. */
export interface AutomaEnvironment {
  /**
   * Picks the model of a job by what it may do, never by guessed difficulty: with `writes` set (the job has a write grant) the code model
   * (`/model automa`, else the cheapest T2), otherwise the read model (`/model automa read`, else the cheapest T1); a style or role `preferred`
   * model applies when no binding does and it resolves; the session model is the last resort.
   * With `vision` set (a job marked `vision: true`) a model that cannot see images is replaced by the vision fallback;
   * the result's `vision` says whether the returned model can see images and `route` which route it came from.
   */
  resolveModel(preferred: string | undefined, vision?: boolean, writes?: boolean, effort?: ThinkingEffort): ResolvedAutomaModel;
  profile?(ownerId: string): AutomaProfile | undefined;
  actorName?(ownerId: string): string | undefined;
  /** Jobs of one dispatch that run at once by default (`[automa] max_parallel`). */
  maxParallel?(): number;
  /** Most jobs one call may carry (`[automa] max_per_dispatch`). */
  maxPerDispatch?(): number;
  /** Workers running at once across the session (`[automa] max_running`); the rest wait as queued. */
  maxRunning?(): number;
  /** Forks one dispatcher runs at once (`[automa] max_forks_running`); the rest queue. */
  maxForks?(): number;
  /** Read-only calls of one worker turn that run side by side (`permissions.readonly_concurrency`). */
  readonlyConcurrency?(): number;
  /** Where parked workers are written: `<dir>/<activityId>/<id>.json` (`state/sessions/<sessionId>/subagents/automa`). */
  workerDir?(sessionId: string): string;
  /** Tests inject the clock that decides when an idle worker is parked. */
  clock?(): number;
  idleParkMs?(): number;
  /** The project rules every actor's prompt carries; workers append them to their own prompt in the same form. */
  guidelines?(context: ActorContext): readonly {path: string; text: string}[] | Promise<readonly {path: string; text: string}[]>;
  /** Provider retries per worker request (the kernel's `max_retries`). */
  retries?(): number;
  reasoningSoftCap?(model: string): number | undefined;
  onReasoningRetry?(context: ActorContext, notice: string): void;
  journalPath?(sessionId: string): string;
  countRequest?(context: ActorContext, category: 'automa' | 'fork'): void;
  charge?(context: ActorContext, usage: ModelTurn['usage'], model: string, category?: 'fork'): void;
  priceUsage?(usage: NonNullable<ModelTurn['usage']>, model: string): TurnUsage | undefined;
  /**
   * Hands the results of background jobs to the dispatcher's running task as one message (the path peer messages take: queued at the next step boundary, never
   * interrupting a tool). False when the task cannot receive it now; the runtime tries again. Without it `mode: "background"` is refused.
   */
  deliver?(target: {readonly sessionId: string; readonly ownerId: string; readonly activityId: string}, text: string, summary: string): Promise<boolean> | boolean;
  /** Results that end within this long of each other are delivered together; tests shorten it (default 3000). */
  coalesceMs?(): number;
  /** The session's plan (`PlanBoard`): a job naming a `node` is checked against it and linked to it when the dispatch starts. Without it `node` is refused. */
  plans?: {check(node: string): string | undefined; link(node: string, link: {readonly automaJob: string}): void};
}

async function fileVersion(path: string): Promise<string> {
  const bytes = await bytesOrMissing(path);
  return bytes ? String(bytes.length) : 'missing';
}

/** Static denial text for the model; the user's note, when given, is appended verbatim as their stated reason. */
interface WebEnvironment {
  available(context: ActorContext): Promise<boolean>;
  search(context: ActorContext): Promise<WebSearchOptions>;
  humanInput(context: ActorContext): string | undefined;
  extract(context: ActorContext, input: {question: string; content: string; url: string}): Promise<string | undefined>;
}
export class Tools {
  readonly snapshots: Snapshots;
  readonly modelStorage: ToolModelStorage;
  /** Tier and vision marks of models (`~/.logox/model-tiers.json`); the request path reads the vision mark here. */
  readonly marks: ModelMarkStore;
  /** The user home whose `.logox/memory` folder holds user-level memory records (`permissions/paths.ts:isMemoryRecord()`). */
  private readonly home: string;
  constructor(
    readonly cwd: string,
    private readonly report: (context: ActorContext, text: string) => void = () => {},
    readonly permissions = new PermissionEngine(cwd),
    /** `dataDir` is the project data folder holding `snapshots/`; `snapshots` shares one per-file lock across the sessions of a project. */
    readonly options: {home?: string; dataDir?: string; snapshots?: Snapshots} = {}
  ) {
    const home = this.home = options.home ?? homedir();
    this.snapshots = options.snapshots ?? new Snapshots(join(options.dataDir ?? projectDataDir(cwd, home), 'snapshots'));
    this.modelStorage = new ToolModelStorage(join(home, '.logox', 'tool-models.json'));
    this.marks = modelMarkStore(join(home, '.logox'));
  }

  /** Told the canonical path of every file a Read returned successfully (skill usage counting); an observer's failure never reaches the call. */
  onSkillRead: ((path: string, context: ActorContext) => void) | undefined;
  /** Milliseconds a foreground Shell command may run before it moves to the background (0 never); read per call so a `/settings` change applies at once. */
  shellAutoBackgroundMs: (() => number) | undefined;
  /** The skills an actor sees and their use counts, for the `Skill` tool; set by the project host. */
  skills: SkillLibrary | undefined;
  private registry: ToolRegistry | undefined;
  private readonly webFetch = new WebFetchClient();
  private readonly web = new Map<string, WebEnvironment>();

  setWebEnvironment(sessionId: string, environment: WebEnvironment): void {
    this.web.set(sessionId, environment);
  }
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
   * Runs a foreground Shell command between two workspace states and records what it changed: on the result (`changedFiles`, which the runtime
   * record reads), as a line the model sees, and as overreach notes for files another actor's active assignment owns. Files written through
   * Write or Edit during the command are someone else's and are left out; another actor's command running at the same time cannot be told apart.
   */
  private async withShellAudit(context: ActorContext, toolId: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
    const started = Date.now();
    const owner = context.via?.workerId ?? context.ownerId;
    // The step already shows as running while the state is taken: a Stop in that window is held here and the command never starts.
    let stopped: {by: StopSource; reason: string} | undefined;
    const release = registerActiveProcess(toolId, {pid: 0, activityId: context.activityId, toolId, sessionId: context.sessionId,
      kill: (reason = 'Terminated', by = 'system') => {stopped = {by, reason};}});
    let before: Awaited<ReturnType<typeof workspaceState>>;
    let watched: Awaited<ReturnType<Snapshots['views']['watchShell']>>;
    let root: string;
    try {
      root = await realpath(this.cwd);
      [before, watched] = await Promise.all([workspaceState(root).catch(() => undefined), this.snapshots.views.watchShell(owner, context.sessionId, context.activityId)]);
    } finally {release();}
    if (stopped) return stoppedBeforeStart(stopped.by, stopped.reason);
    const result = await run();
    if (context.signal.aborted) return result;
    const after = before ? await workspaceState(root).catch(() => undefined) : undefined;
    const changed = before && after ? changedBetween(before, after).filter(path => (this.toolWrites.get(process.platform === 'win32' ? path.toLowerCase() : path) ?? 0) < started) : [];
    await this.snapshots.views.shellWrote(changed.map(path => join(root, path)), owner, context.sessionId, watched);
    if (!changed.length) return before && after && !result.backgroundStarted ? {...result, observedOnly: true} : result;
    const recorded = this.shellChanges.get(context.activityId) ?? new Set<string>();
    for (const path of changed) recorded.add(path);
    this.shellChanges.set(context.activityId, recorded);
    const probe = this.activitiesFor(context.sessionId);
    const live = probe ? probe().filter(activity => activity.sessionId === context.sessionId) : [];
    const notes = changed.flatMap(path => {
      const owner = overreach(live, context.ownerId, join(root, path), root);
      const note = owner ? this.overreachOnce(join(root, path), owner, context, root) : undefined;
      return note ? [note] : [];
    });
    return {...result, changedFiles: changed, text: [result.text, shellChangedFilesLine(changed), ...notes].join('\n')};
  }
  private readonly guards = new Map<string, PermissionGuard>();
  private readonly disposedGuards = new WeakSet<PermissionGuard>();
  private legacyAutoma: AutomaEnvironment | undefined;
  private readonly automas = new Map<string, AutomaEnvironment>();
  /** Finished workers that can still be continued: in memory, or parked on disk; they end with the dispatcher's task. */
  private readonly shelf = new WorkerShelf();
  /** One running-limit semaphore per session (`[automa] max_running`), shared by every dispatcher of it. */
  private readonly slots = new Map<string, Semaphore>();
  /** One fork-limit semaphore per dispatcher (`[automa] max_forks_running`), by `[sessionId, ownerId]`. */
  private readonly forkSlots = new Map<string, Semaphore>();
  /** Write patterns held by running dispatches (wait or background), by `[sessionId, ownerId, n]`. */
  private readonly dispatches = new Map<string, {readonly sessionId: string; readonly ownerId: string; readonly files: readonly string[]}>();
  private dispatchCount = 0;
  /** `[sessionId, ownerId]` of a call that is planning, or running in wait mode: one at a time per actor. */
  private readonly starting = new Set<string>();
  /** The background jobs of every dispatcher: what is still open, what has not been delivered (`runtime/background-jobs.ts`). The kernel reads it to keep a dispatcher's task open. */
  readonly background = new BackgroundBoard();
  /** Per principal: dispatches refused whole, by their normalised arguments, so an identical retry is answered without planning again. */
  private readonly refusals = new Map<string, Map<string, string>>();

  setAutomaEnvironment(environment: AutomaEnvironment, sessionId?: string): void {
    if (sessionId === undefined) this.legacyAutoma = environment; else this.automas.set(sessionId, environment);
    // The shelf keeps sessions apart by id; a legacy environment configures it project-wide.
    if (sessionId === undefined) this.shelf.configure({now: environment.clock, idleParkMs: environment.idleParkMs?.(), dir: environment.workerDir});
    this.shelf.onTick = () => this.sweepWorkers();
  }
  /** The legacy single-session view; with concurrent sessions no one environment is the project default. */
  get automa(): AutomaEnvironment | undefined {
    if (this.legacyAutoma) return this.legacyAutoma;
    return this.automas.size === 1 ? this.automas.values().next().value : undefined;
  }
  private automaFor(sessionId: string): AutomaEnvironment | undefined {return this.automas.get(sessionId) ?? this.legacyAutoma;}
  /** The model-only note for files this actor had read or written that someone else changed since (`file-views.ts:FileViews.collect`); null when none changed. */
  fileChanges(sessionId: string, ownerId: string, activityId?: string): Promise<string | null> {
    return this.snapshots.views.collect(ownerId, sessionId, path => {
      const shown = relative(this.cwd, path);
      return shown && !shown.startsWith('..') ? shown.replaceAll('\\', '/') : path;
    }, activityId);
  }
  /** Forgets what an actor saw of files: its context was folded or compacted, so no content or note is in its view any more. */
  forgetFileViews(sessionId: string, ownerId: string): void {this.snapshots.views.reset(ownerId, sessionId);}
  /** A fold re-attached these files to the actor's request (`context/file-restore.ts`): they count as read at exactly the bytes it was shown, so an Edit right after works and a later outside change is still caught by the stale-read guards. */
  noteRestoredReads(sessionId: string, ownerId: string, files: readonly {path: string; bytes: Uint8Array; shown: number}[]): void {
    for (const file of files) this.snapshots.observe(file.path, file.bytes, ownerId, sessionId, {from: 1, to: file.shown});
  }
  /** Releases everything a closed session registered here; other sessions keep their guards, probes, workers and environments. */
  async releaseSession(sessionId: string): Promise<void> {
    this.guards.delete(sessionId); this.registries.delete(sessionId); this.activitiesBySession.delete(sessionId);
    this.web.delete(sessionId);
    this.automas.delete(sessionId); this.slots.delete(sessionId);
    for (const key of [...this.forkSlots.keys()]) if ((JSON.parse(key) as [string, string])[0] === sessionId) this.forkSlots.delete(key);
    this.background.cancelSession(sessionId);
    for (const key of [...this.dispatches.keys()]) if ((JSON.parse(key) as [string, string])[0] === sessionId) this.dispatches.delete(key);
    for (const key of [...this.starting]) if ((JSON.parse(key) as [string, string])[0] === sessionId) this.starting.delete(key);
    for (const key of [...this.refusals.keys()]) if ((JSON.parse(key) as [string, string])[0] === sessionId) this.refusals.delete(key);
    await this.shelf.closeSession(sessionId);
  }

  /** Closes the workers of tasks that have settled and parks those idle for too long; cheap when no worker waits. */
  async sweepWorkers(): Promise<void> {
    if (!this.shelf.size) return;
    await this.shelf.sweep((sessionId, activityId) => {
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
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.sessionId === sessionId && dispatch.ownerId !== ownerId && dispatch.files.some(file => patternsOverlap(file, pattern, this.cwd))) return `a running Automa job of ${display(dispatch.ownerId)}`;
    }
    return undefined;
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
    if (!grantTools(grant).includes(name)) return `Tool \`${name}\` is not available to a worker. Available: ${grantTools(grant).join(', ')}.`;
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

  /** The single Automa entry: every worker tool call re-enters `execute()` under the principal's identity. */
  private async runAutoma(args: AutomaArgs, context: ActorContext, inputNotes: readonly string[] = [], call?: ToolCall): Promise<ToolResult> {
    const environment = this.automaFor(context.sessionId);
    if (!environment) return {text: 'Automa requires a model provider, and none is configured. Continue with the available tools or ask the user to configure a model.', isError: true};
    const refuse = (text: string): ToolResult => ({text, isError: true, disposition: 'denied'});
    if (args.wait) return args.jobs?.length || args.release?.length ? refuse(WAIT_ALONE) : this.waitForBackground(args.wait, context);
    // Awaited before the one-dispatch check: from that check to `starting.add()` nothing may yield, or two calls of one actor would both pass.
    const rules = projectRulesSection(await environment.guidelines?.(context) ?? []);
    const {sessionId, ownerId, activityId} = context;
    const key = JSON.stringify([sessionId, ownerId]);
    // An identical call that was already refused gets the same answer at once: nothing changed, so nothing can run differently.
    const fingerprint = JSON.stringify(args);
    const refusals = this.refusals.get(key) ?? this.refusals.set(key, new Map()).get(key)!;
    const earlier = refusals.get(fingerprint);
    if (earlier) return refuse('Identical call, refused again without running. ' + earlier);
    const refuseAndRemember = (text: string): ToolResult => {
      if (refusals.size >= 16) refusals.delete(refusals.keys().next().value!);
      refusals.set(fingerprint, text);
      return refuse(text);
    };
    if (!args.jobs?.length && !args.release?.length) return refuseAndRemember('Automa needs `jobs`. Fix: send {"jobs":[{"brief":"Find every caller of parseConfig and list path:line"}]}, or `release` with ids of finished workers.');
    // A worker may be named by its id (`T1`) or by the name it was given (`scout`), in any letter case: `continue`, `release` and `after` are read as ids from here on.
    const followedRefs = [...new Set((args.jobs ?? []).flatMap(job => job.after ?? []).filter(entry => !/^#\d+$/.test(entry)))];
    const refs = [...(args.jobs ?? []).flatMap(job => job.continue ? [job.continue] : []), ...(args.release ?? []), ...followedRefs];
    // The shelf's names are read (parked files included) only when a name is in play.
    const shelfNames = (args.jobs ?? []).some(job => job.name !== undefined) || refs.some(ref => !looksLikeId(ref)) ? await this.shelf.names(sessionId, ownerId, activityId) : new Map<string, string>();
    const idOf = (ref: string): string => looksLikeId(ref) ? ref.trim().charAt(0).toUpperCase() + ref.trim().slice(1) : shelfNames.get(refKey(ref)) ?? ref;
    const aliases = new Map(followedRefs.map(entry => [refKey(entry), idOf(entry)] as const));
    args = {...args, ...(args.jobs ? {jobs: args.jobs.map(job => job.continue ? {...job, continue: idOf(job.continue)} : job)} : {}), ...(args.release ? {release: args.release.map(idOf)} : {})};
    // A fork is a copy of an actor: never inside a worker or a fork, and only where the request behind this call is known.
    const forking = (args.jobs ?? []).some(job => job.fork);
    if (forking && context.via) return refuse(FORK_NOT_HERE);
    if (forking && !context.parentTurn && (args.jobs ?? []).some(job => job.fork && !job.continue)) return refuse(FORK_NO_CONTEXT);
    // A job that names a plan node needs that node in the active plan; the refusal says which ids exist (not remembered: the plan may gain the node next).
    for (const job of args.jobs ?? []) if (job.node) {
      const refusal = environment.plans ? environment.plans.check(job.node) : planUnknownLinkNode(job.node, []);
      if (refusal) return refuse(refusal);
    }
    // The workers this call names are looked up first (a parked one is read back from disk), awaited before the one-dispatch check.
    // A job may follow a finished worker (`after`), so those are looked up too.
    const followed = followedRefs.map(idOf);
    const named = new Set([...(args.jobs ?? []).flatMap(job => job.continue ? [job.continue] : []), ...(args.release ?? []), ...followed]);
    const retained = (await Promise.all([...named].map(id => this.shelf.find(sessionId, ownerId, activityId, id))))
      .flatMap(worker => worker ? [{id: worker.id, ...(worker.name ? {name: worker.name} : {}), grant: worker.grant, system: worker.system, ...(worker.kind === 'fork' ? {fork: true} : {})}] : []);
    await this.shelf.prepare(sessionId, ownerId);
    if (this.starting.has(key)) return refuse('You already have an Automa dispatch in progress; wait for it to return.');
    const background = args.mode === 'background';
    if (background && !environment.deliver) return refuse(BACKGROUND_UNAVAILABLE);
    const profile = environment.profile?.(ownerId) ?? DEFAULT_AUTOMA_PROFILE;
    // The ids the new jobs will get, previewed without taking them: a call refused for its `after` burns none, so the ids the model wrote still hold when it sends the call again.
    const preview = this.shelf.reserve(sessionId, ownerId, (args.jobs ?? []).filter(job => !job.continue).length, false);
    const ids = (args.jobs ?? []).map(job => job.continue ?? preview.shift()!);
    const foreign = new Map<string, string>();
    for (const name of followed) {
      const owner = retained.some(item => item.id === name) ? undefined : this.shelf.ownerOf(sessionId, name);
      if (owner && owner !== ownerId) foreign.set(name, owner);
    }
    // Names a new job may not take: every live or parked worker of this dispatcher, and its background jobs still running.
    const taken = new Map([...shelfNames, ...this.background.names({sessionId, ownerId, activityId})]);
    const plan = planDispatch({jobs: args.jobs ?? [], style: args.style, release: args.release ?? [], profile, cwd: this.cwd, retained, ids, foreign, taken, aliases,
      maxJobs: environment.maxPerDispatch?.() ?? AUTOMA_DEFAULT_PER_DISPATCH,
      scratch: getActorScratchpadDir(this.cwd, sessionId, ownerId), system: workerSystem(rules, args.context),
      holder: pattern => this.patternHolder(ownerId, pattern, sessionId)});
    if (!plan.ok) return refuseAndRemember(plan.error);
    this.starting.add(key);
    const dispatchKey = JSON.stringify([sessionId, ownerId, ++this.dispatchCount]);
    this.dispatches.set(dispatchKey, {sessionId, ownerId, files: plan.jobs.flatMap(job => job.denial ? [] : job.grant.writes)});
    let detached = false;
    try {
      await this.shelf.closeStale(sessionId, ownerId, activityId);
      const note = [...inputNotes, plan.note].filter(Boolean).join('\n');
      const released = plan.release;
      for (const id of released) await this.shelf.close(sessionId, id);
      if (!plan.jobs.length) return {text: [`Released ${released.join(', ') || 'nothing'}.`, note].filter(Boolean).join('\n'), isError: false};
      const name = (environment.actorName?.(ownerId) ?? ownerId.charAt(0).toUpperCase() + ownerId.slice(1));
      const {startTool: _principalStep, reportSwarm, parentTurn: _parentTurn, autoReviewed: _autoReviewed, ...principal} = context;
      const parallel = args.parallel ?? plan.parallel ?? environment.maxParallel?.() ?? AUTOMA_DEFAULT_PARALLEL;
      // The ids were previewed above; taking them is synchronous, so they are the ones the model was told.
      const fresh = this.shelf.reserve(sessionId, ownerId, plan.jobs.filter(job => !job.job.continue).length, true);
      const jobs = plan.jobs.map(job => ({...job, id: job.job.continue ?? fresh.shift()!}));
      for (const job of jobs) if (job.job.node) environment.plans?.link(job.job.node, {automaJob: activityId + '/' + job.id});
      const slots = this.slots.get(sessionId) ?? this.slots.set(sessionId, new Semaphore(() => environment.maxRunning?.() ?? AUTOMA_DEFAULT_RUNNING)).get(sessionId)!;
      // A background dispatch has its own signal: it follows the dispatcher's task and is cancelled with it (`BackgroundBoard.cancelActivity()`), whichever way the task ends.
      const controller = new AbortController();
      // The dispatcher's task was cancelled: its background jobs are cancelled with it and nothing they return is delivered.
      const link = () => {controller.abort(context.signal.reason); this.background.cancelActivity(activityId);};
      if (background) {if (context.signal.aborted) link(); else context.signal.addEventListener('abort', link, {once: true});}
      const signal = background ? controller.signal : context.signal;
      // Forks: this dispatcher's own request, captured by the kernel for this very call; its limit of forks at once; and whether its provider caches prefixes.
      const forkJobs = jobs.filter(job => job.fork);
      let fork: DispatchOptions['fork'], forkNote: string | undefined;
      if (forkJobs.length) {
        const parent = context.parentTurn;
        const forkKey = JSON.stringify([sessionId, ownerId]);
        const forkSlots = this.forkSlots.get(forkKey) ?? this.forkSlots.set(forkKey, new Semaphore(() => environment.maxForks?.() ?? AUTOMA_DEFAULT_FORKS)).get(forkKey)!;
        const capabilities = parent ? await parent.provider.resolveCapabilities?.(signal).catch(() => undefined) ?? parent.provider.capabilities ?? FALLBACK_CAPABILITIES : FALLBACK_CAPABILITIES;
        const caching = capabilities.caching !== 'none';
        fork = {base: parent && call ? forkBase(parent, call.id) : undefined, caching, slots: forkSlots};
        if (parent && !caching) forkNote = forksUncachedLine(parent.model.split('/')[0] || 'this provider');
      }
      const common: DispatchOptions = {
        ...(fork ? {fork} : {}),
        jobs, parallel, swarmName: profile.name, signal, ...(args.continueAct && isDirector(ownerId) ? {continueAct: true} : {}),
        cwd: this.cwd, root: await realpath(this.cwd), sessionId, principal: ownerId, activityId, released,
        resolveModel: environment.resolveModel,
        webSearch: await this.web.get(sessionId)?.available(context) ?? true,
        ...(environment.retries ? {retries: environment.retries()} : {}),
        ...(environment.reasoningSoftCap ? {reasoningSoftCap: environment.reasoningSoftCap} : {}),
        onReasoningRetry: notice => environment.onReasoningRetry?.(context, notice),
        ...(context.onRepeatLimit ? {onRepeatLimit: context.onRepeatLimit} : {}),
        workers: this.shelf, slots, promptHash: workerPromptHash(rules),
        ...(context.stopReason ? {stopCause: context.stopReason} : {}),
        ...(environment.readonlyConcurrency ? {readonlyConcurrency: environment.readonlyConcurrency()} : {}),
        readOnly: call => isReadOnlyTool(call.name),
        executeTool: ({workerId, grant, fork: forked}, call) => this.execute(call, {...principal, signal, via: {label: forked ? `${name}'s fork` : `${name}'s ${profile.name}`, workerId, grant, ...(forked ? {fork: true} : {})}}),
        trackWrites: (workerId, listener) => this.snapshots.trackWrites(workerId, listener, sessionId),
        journalPath: environment.journalPath?.(sessionId),
        ...(reportSwarm ? {onProgress: reportSwarm} : {}),
        ...(environment.priceUsage ? {priceUsage: environment.priceUsage} : {}),
        countRequest: category => environment.countRequest?.(context, category),
        ...(environment.charge ? {charge: (usage: ModelTurn['usage'], model: string, category?: 'fork') => environment.charge!(context, usage, model, category)} : {}),
      };
      if (!background) {
        const result = await executeAutomaDispatch(common);
        const notes = [note, forkNote].filter(Boolean).join('\n');
        return notes ? {...result, text: result.text + '\n\n' + notes} : result;
      }
      const scope = {sessionId, ownerId, activityId};
      let run!: DispatchRun, board!: BackgroundDispatch;
      run = startAutomaDispatch({...common, background: true,
        onResults: results => this.background.ended(board, results.map(result => ({id: result.id, status: result.status, block: result.block})))});
      board = this.background.start(scope, controller, run.initial.map(item => ({id: item.id, ...(item.name ? {name: item.name} : {}), title: item.title, state: item.state})), {
        deliver: (text, delivered) => environment.deliver!(scope, text + '\n\n' + TRUST_LINE, backgroundDeliverySummary(delivered)),
        delivered: delivered => run.markDelivered(delivered),
        ...(environment.coalesceMs ? {coalesceMs: environment.coalesceMs()} : {}),
      });
      // The call is over; the dispatch carries on until its jobs have ended, holding its write patterns until then.
      detached = true;
      void run.done.catch(() => {}).finally(() => {
        context.signal.removeEventListener('abort', link);
        this.dispatches.delete(dispatchKey);
      });
      return {text: [...run.initial.map(item => backgroundReceiptLine(item.id, item.title, item.state, item.after, item.name)), BACKGROUND_RECEIPT_SENTENCE, ...(released.length ? [`Released ${released.join(', ')}.`] : []), ...(note ? [note] : []), ...(forkNote ? [forkNote] : [])].join('\n'), isError: false};
    } finally {
      this.starting.delete(key);
      if (!detached) this.dispatches.delete(dispatchKey);
    }
  }

  /** `Automa({"wait": [...]})`: returns when the named background jobs have ended, with their result blocks; with no model requests while it waits. */
  private async waitForBackground(ids: readonly string[], context: ActorContext): Promise<ToolResult> {
    const {found, unknown, known} = this.background.find({sessionId: context.sessionId, ownerId: context.ownerId, activityId: context.activityId}, ids);
    if (unknown.length) return {text: waitUnknown(unknown, known), isError: true, disposition: 'denied'};
    // Claimed first: their results come back here and are not sent as messages, even by the job that ends last.
    this.background.claim(found.map(item => item.job));
    try {await this.background.untilEnded(found.map(item => item.job), context.signal);}
    catch (error) {this.background.unclaim(found); throw error;}
    this.background.take(found);
    return {text: [`Automa wait · ${found.map(item => item.job.id).join(', ')} ended`, ...found.map(item => item.job.block ?? ''), TRUST_LINE].join('\n\n'), isError: false};
  }

  /**
   * The brief check before a larger `Actor` dispatch: one fresh read-only worker (Read, Glob, Grep; any other call is refused by the grant) on the code model
   * that reads the briefs and reports through `Finish`. Its usage is charged to the dispatcher as Automa work. It never throws for a failed run: the outcome says so.
   */
  async runBriefCheck(input: BriefCheckInput, context: ActorContext, timeoutMs = BRIEF_CHECK_TIMEOUT_MS): Promise<BriefCheckOutcome> {
    const environment = this.automaFor(context.sessionId);
    if (!environment) return {status: 'failed', reason: 'no model provider is configured'};
    const {sessionId, ownerId, activityId} = context;
    const {startTool: _step, reportSwarm: _swarm, reportBriefCheck, autoReviewed: _autoReviewed, ...principal} = context;
    const grant: JobGrant = {writes: [], exclusive: [], tools: BRIEF_CHECK_TOOLS, confineToRoot: true};
    const shelf = new WorkerShelf();
    const startedAt = Date.now();
    reportBriefCheck?.({startedAt, detail: 'thinking'});
    const checkController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => checkController.abort(context.signal.reason);
    if (context.signal.aborted) onParentAbort();
    else context.signal.addEventListener('abort', onParentAbort, {once: true});
    const timer = timeoutMs > 0 ? setTimeout(() => {timedOut = true; checkController.abort(new Error('timed out'));}, timeoutMs) : undefined;
    timer?.unref?.();
    let verdict: {status: string; summary: string; question?: string | undefined} | undefined;
    try {
      const workspace = input.workspace ?? await inspectBriefCheckWorkspace(this.cwd, input.tasks);
      context.signal.throwIfAborted();
      checkController.signal.throwIfAborted();
      await executeAutomaDispatch({
        jobs: [{id: 'B1', job: {title: 'Check dispatch briefs', brief: renderBriefCheckInput({...input, workspace}), scope: 'exact'}, grant, system: BRIEF_CHECK_SYSTEM_PROMPT}],
        parallel: 1, swarmName: 'Brief check', signal: checkController.signal, cwd: this.cwd, root: await realpath(this.cwd), sessionId, principal: ownerId, activityId,
        resolveModel: (preferred, vision) => environment.resolveModel(preferred, vision, true, 'low'),
        ...(environment.retries ? {retries: environment.retries()} : {}),
        ...(environment.reasoningSoftCap ? {reasoningSoftCap: environment.reasoningSoftCap} : {}),
        onReasoningRetry: notice => environment.onReasoningRetry?.(context, notice),
        maxTurns: BRIEF_CHECK_MAX_TURNS,
        finalTurnReminder: BRIEF_CHECK_TURN_CAP_REMINDER,
        maxTokens: BRIEF_CHECK_MAX_TOKENS,
        workers: shelf,
        ...(environment.readonlyConcurrency ? {readonlyConcurrency: environment.readonlyConcurrency()} : {}),
        readOnly: call => isReadOnlyTool(call.name),
        executeTool: ({workerId, grant: given}, call) => this.execute(call, {...principal, signal: checkController.signal, via: {label: 'the brief check', workerId, grant: given}}),
        trackWrites: (workerId, listener) => this.snapshots.trackWrites(workerId, listener, sessionId),
        journalPath: environment.journalPath?.(sessionId),
        onProgress: swarm => {
          const job = swarm.jobs[0];
          if (!job || (job.state !== 'running' && job.state !== 'queued')) return;
          const detail = job.tool ?? job.calls.at(-1)?.title ?? 'thinking';
          reportBriefCheck?.({startedAt, detail});
        },
        onEnd: end => {verdict = end;},
        ...(environment.priceUsage ? {priceUsage: environment.priceUsage} : {}),
        countRequest: category => environment.countRequest?.(context, category),
        ...(environment.charge ? {charge: (usage: ModelTurn['usage'], model: string) => environment.charge!(context, usage, model)} : {}),
      });
    } catch (error) {
      context.signal.throwIfAborted();
      if (timedOut) return {status: 'failed', reason: 'timed out'};
      return {status: 'failed', reason: oneLine(error instanceof Error ? error.message : String(error))};
    } finally {
      if (timer) clearTimeout(timer);
      context.signal.removeEventListener('abort', onParentAbort);
      reportBriefCheck?.(undefined);
      await shelf.closeActivity(sessionId, activityId).catch(() => {});
    }
    context.signal.throwIfAborted();
    if (timedOut) return {status: 'failed', reason: 'timed out'};
    if (verdict?.status === 'done') return {status: 'clear'};
    if (verdict?.status === 'blocked') return {status: 'blocked', gaps: (verdict.question?.trim() || verdict.summary).trim()};
    return {status: 'failed', reason: oneLine(verdict?.summary ?? 'the check ended without a verdict')};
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
    let normalizedInput: unknown;
    try {
      context.signal.throwIfAborted();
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

      if (name === 'AskUserQuestion') {
        const args = schemas.AskUserQuestion.parse(parsed);
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'ask_user', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (!access.allowed) {
          return {text: permissionDenied(access.note, access.reason, access.advice), isError: true, disposition: 'denied'};
        }
        return executeAskUserQuestion(args, context);
      }

      if (name === 'WebFetch') {
        const args = schemas.WebFetch.parse(parsed);
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'web_fetch', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (!access.allowed) {
          return {text: permissionDenied(access.note, access.reason, access.advice), isError: true, disposition: 'denied'};
        }
        context.startTool?.();
        const web = this.web.get(context.sessionId), url = webUrl(args.url);
        const humanInput = web?.humanInput(context) ?? context.humanInputs?.().join('\n');
        const privateOrigin = explicitlyRequestedOrigin(humanInput, url) ? url.origin : undefined;
        return await executeWebFetch(args, context.signal, {cwd: this.cwd, sessionId: context.sessionId, ownerId: context.via?.workerId ?? context.ownerId,
          client: this.webFetch, privateOrigin, ...(web ? {extract: input => web.extract(context, input)} : {})});
      }

      if (name === 'WebSearch') {
        const args = schemas.WebSearch.parse(parsed);
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'web_search', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (!access.allowed) {
          return {text: permissionDenied(access.note, access.reason, access.advice), isError: true, disposition: 'denied'};
        }
        const web = this.web.get(context.sessionId);
        context.startTool?.();
        return await executeWebSearch(args, await web?.search(context) ?? {config: DEFAULT_WEB_CONFIG, fetcher: fetch}, context.signal);
      }

      if (name === 'Automa') {
        const args = schemas.Automa.parse(normalizeAutomaInput(parsed));
        const access = await this.permissionGuard(context).authorizeDetailed({tool: 'automa', paths: [], risky: false, effect: 'read'}, JSON.parse(JSON.stringify(args)), context);
        if (!access.allowed) {
          return {text: permissionDenied(access.note, access.reason, access.advice), isError: true, disposition: 'denied'};
        }
        context.startTool?.();
        return await this.runAutoma(args, context, automaNotes, call);
      }

      if (name === 'Skill') {
        // Reads only skill files Logox already loaded for this actor, so there is nothing to approve.
        const args = schemas.Skill.parse(parsed);
        context.startTool?.();
        return await executeSkill(args, context.ownerId, this.skills, path => this.onSkillRead?.(path, context));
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
        if (!verdict.allowed) return {text: permissionDenied(verdict.note, verdict.reason, verdict.advice), isError: true, disposition: 'denied'};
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

      context.startTool?.();

      if (name === 'Read') {
        const read = await executeRead(schemas.Read.parse(parsed), path, this.snapshots, context.via?.workerId ?? context.ownerId, context.sessionId, context.activityId);
        if (!read.isError) try {this.onSkillRead?.(path, context);} catch {}
        return read;
      }
      if (name === 'Write' || name === 'Edit') {
        const owner = context.via?.workerId ?? context.ownerId;
        const write = await this.withOverreachNote(path, context, () => name === 'Write'
          ? executeWrite(schemas.Write.parse(parsed), path, this.snapshots, context.activityId, context.signal, owner, getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId), context.sessionId)
          : executeEdit(schemas.Edit.parse(parsed), path, this.snapshots, context.activityId, context.signal, owner, context.sessionId));
        if (write.isError) return write;
        const workspaceWrite = inside(root, path) && !isScratchpadPath(path, getScratchpadDir(this.cwd, context.sessionId)) ? {workspaceWrite: true as const} : {};
        const file = {...write, ...workspaceWrite};
        if (fileRun === undefined) return file;
        // Re-enter the normal Shell path after the edit lock is released. The step id still owns permission UI, process stop and the log.
        const shell = await this.execute({id: call.id, name: 'Shell', arguments: JSON.stringify({command: fileRun})}, context);
        return {...shell, ...workspaceWrite, text: file.text + WRITE_EDIT_RUN_RESULT + shell.text};
      }
      if (name === 'Glob') {
        return await executeGlob(schemas.Glob.parse(parsed), path, originalPath, context.signal);
      }
      if (name === 'Grep') {
        return await executeGrep(schemas.Grep.parse(parsed), path, originalPath, this.cwd, context.signal);
      }
      if (name === 'Shell') {
        const args = schemas.Shell.parse(parsed);
        const detachedOutput = !context.via && this.detachedShellOutput.has(context.sessionId);
        const logId = call.id.replace(/[^\w.-]/g, '_').slice(-48) + (detachedOutput ? '-' + randomUUID() : '');
        const run = () => executeShell(args, this.cwd, context.signal, {activityId: context.activityId, toolId: call.id, sessionId: context.sessionId, ownerId: context.ownerId,
          ...(detachedOutput ? {detachedOutput: true as const} : {}),
          logFile: join(getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId), 'shell-' + logId + '.log')},
          context.via ? 0 : this.shellAutoBackgroundMs?.() ?? 0);
        const exec = () => context.via && isExclusiveCommand(context.via.grant, args.command) ? this.snapshots.withLock('automa-exclusive-command', run) : run();
        if (!args.run_in_background) return await this.withShellAudit(context, call.id, exec);
        // Only attribute changes up through the startup receipt. Detached activity has no bounded audit window.
        const watched = await this.snapshots.views.watchShell(context.ownerId, context.sessionId, context.activityId);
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
