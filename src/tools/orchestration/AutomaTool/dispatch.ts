import {realpath} from 'node:fs/promises';
import type {ActorContext} from '../../../actors/ensemble.js';
import {getActorScratchpadDir} from '../../../kernel/scratchpad.js';
import {Semaphore} from '../../../kernel/semaphore.js';
import {projectRulesSection} from '../../../prompts/boundary.js';
import {planUnknownLinkNode} from '../../../prompts/runtime/plan.js';
import {FALLBACK_CAPABILITIES} from '../../../providers/capabilities.js';
import type {BackgroundBoard, BackgroundDispatch} from '../../../runtime/background-jobs.js';
import {isDirector} from '../../../runtime/director-id.js';
import {skippedForSteer} from '../../../runtime/steer.js';
import type {ModelTurn, ToolCall} from '../../../runtime/messages.js';
import {isReadOnlyTool} from '../../catalog.js';
import type {ToolRegistry} from '../../registry.js';
import type {ToolResult} from '../../types.js';
import {workerPromptHash, workerSystem, executeAutomaDispatch, startAutomaDispatch, TRUST_LINE, type AutomaArgs, type DispatchOptions, type DispatchRun} from './AutomaTool.js';
import {forkBase} from './fork.js';
import {planDispatch} from './grant.js';
import {looksLikeId, refKey} from './names.js';
import {DEFAULT_AUTOMA_PROFILE} from './preset.js';
import {BACKGROUND_RECEIPT_SENTENCE, BACKGROUND_UNAVAILABLE, FORK_NOT_HERE, FORK_NO_CONTEXT, WAIT_ALONE, backgroundDeliverySummary, backgroundReceiptLine, forksUncachedLine, waitUnknown} from './prompt.js';
import type {WorkerHost} from './worker-host.js';

const AUTOMA_DEFAULT_PARALLEL = 4;
const AUTOMA_DEFAULT_PER_DISPATCH = 16;
const AUTOMA_DEFAULT_RUNNING = 24;
const AUTOMA_DEFAULT_FORKS = 3;

interface DispatchServices {
  cwd: string;
  host: WorkerHost;
  registry(): Pick<ToolRegistry, 'getToolsForActor' | 'scriptEnabled'> | undefined;
  holder(pattern: string): string | undefined;
  executeWorker(call: ToolCall, context: ActorContext, observe: Parameters<DispatchOptions['executeTool']>[2]): Promise<ToolResult>;
  trackWrites: DispatchOptions['trackWrites'];
}

/** The single Automa entry: every worker tool call re-enters `execute()` under the principal's identity. */
export async function runAutoma(services: DispatchServices, args: AutomaArgs, context: ActorContext, inputNotes: readonly string[] = [], call?: ToolCall): Promise<ToolResult> {
  const {host, cwd} = services;
  const environment = host.automaFor(context.sessionId);
  if (!environment) return {text: 'Automa requires a model provider, and none is configured. Continue with the available tools or ask the user to configure a model.', isError: true};
  const refuse = (text: string): ToolResult => ({text, isError: true, disposition: 'denied'});
  if (args.results) {
    if (Object.keys(args).length !== 1) return refuse('Send results alone, e.g. {"results":["T3"]}.');
    const {sessionId, ownerId, activityId} = context;
    const names = args.results.some(ref => !looksLikeId(ref)) ? await host.shelf.names(sessionId, ownerId, activityId) : undefined;
    const ids = new Set(args.results.map(ref => looksLikeId(ref) ? ref.toUpperCase() : names?.get(refKey(ref))));
    const reports: string[] = [];
    for (const id of ids) {
      const worker = id && looksLikeId(id) ? await host.shelf.find(sessionId, ownerId, activityId, id) : undefined;
      if (!worker?.last || worker.busy) return refuse('Report unavailable. Use finished workers from this task before continuing or releasing them.');
      reports.push(worker.last.block);
    }
    return {text: ['Automa · last retained reports', ...reports, TRUST_LINE].join('\n\n'), isError: false};
  }
  if (args.wait) return args.jobs?.length || args.release?.length ? refuse(WAIT_ALONE) : waitForBackground(host.background, args.wait, context);
  // Awaited before the one-dispatch check: from that check to `starting.add()` nothing may yield, or two calls of one actor would both pass.
  const rules = projectRulesSection(await environment.guidelines?.(context) ?? []);
  const {sessionId, ownerId, activityId} = context;
  const key = JSON.stringify([sessionId, ownerId]);
  // An identical call that was already refused gets the same answer at once: nothing changed, so nothing can run differently.
  const fingerprint = JSON.stringify(args);
  const refusals = host.refusals.get(key) ?? host.refusals.set(key, new Map()).get(key)!;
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
  const shelfNames = (args.jobs ?? []).some(job => job.name !== undefined) || refs.some(ref => !looksLikeId(ref)) ? await host.shelf.names(sessionId, ownerId, activityId) : new Map<string, string>();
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
  const retained = (await Promise.all([...named].map(id => host.shelf.find(sessionId, ownerId, activityId, id))))
    .flatMap(worker => worker ? [{id: worker.id, ...(worker.name ? {name: worker.name} : {}), grant: worker.grant, system: worker.system, route: worker.route, ...(worker.kind === 'fork' ? {fork: true} : {})}] : []);
  await host.shelf.prepare(sessionId, ownerId);
  if (host.starting.has(key)) return refuse('You already have an Automa dispatch in progress; wait for it to return.');
  const background = args.mode === 'background';
  if (background && !environment.deliver) return refuse(BACKGROUND_UNAVAILABLE);
  const profile = environment.profile?.(ownerId) ?? DEFAULT_AUTOMA_PROFILE;
  // The ids the new jobs will get, previewed without taking them: a call refused for its `after` burns none, so the ids the model wrote still hold when it sends the call again.
  const preview = host.shelf.reserve(sessionId, ownerId, (args.jobs ?? []).filter(job => !job.continue).length, false);
  const ids = (args.jobs ?? []).map(job => job.continue ?? preview.shift()!);
  const foreign = new Map<string, string>();
  for (const name of followed) {
    const owner = retained.some(item => item.id === name) ? undefined : host.shelf.ownerOf(sessionId, name);
    if (owner && owner !== ownerId) foreign.set(name, owner);
  }
  // Names a new job may not take: every live or parked worker of this dispatcher, and its background jobs still running.
  const taken = new Map([...shelfNames, ...host.background.names({sessionId, ownerId, activityId})]);
  const plan = planDispatch({jobs: args.jobs ?? [], style: args.style, release: args.release ?? [], profile, cwd, retained, ids, foreign, taken, aliases,
    maxJobs: environment.maxPerDispatch?.() ?? AUTOMA_DEFAULT_PER_DISPATCH,
    scratch: getActorScratchpadDir(cwd, sessionId, ownerId), system: workerSystem(rules, args.context),
    holder: services.holder});
  if (!plan.ok) return refuseAndRemember(plan.error);
  if (plan.jobs.some(job => job.grant.pins)) {
    const tools = services.registry()?.getToolsForActor(ownerId);
    if (!tools?.some(item => item.name === 'Script') || !tools.some(item => item.name === 'Read')) {
      return refuse('Program pins require Script and Read for the dispatcher.');
    }
  }
  if (context.steerPending?.()) return skippedForSteer();
  host.starting.add(key);
  const dispatchKey = host.nextDispatchKey(sessionId, ownerId);
  host.dispatches.set(dispatchKey, {sessionId, ownerId, files: plan.jobs.flatMap(job => job.denial ? [] : job.grant.writes)});
  let detached = false;
  try {
    await host.shelf.closeStale(sessionId, ownerId, activityId);
    const note = [...inputNotes, plan.note].filter(Boolean).join('\n');
    const released = plan.release;
    for (const id of released) await host.shelf.close(sessionId, id);
    if (!plan.jobs.length) return {text: [`Released ${released.join(', ') || 'nothing'}.`, note].filter(Boolean).join('\n'), isError: false};
    const name = (environment.actorName?.(ownerId) ?? ownerId.charAt(0).toUpperCase() + ownerId.slice(1));
    // Once dispatched, workers finish independently of a later Steer to their parent.
    const {startTool: _principalStep, reportSwarm, parentTurn: _parentTurn, autoReviewed: _autoReviewed,
      steerPending: _parentSteer, subscribeInbox: _parentInbox, ...principal} = context;
    const parallel = args.parallel ?? plan.parallel ?? environment.maxParallel?.() ?? AUTOMA_DEFAULT_PARALLEL;
    // The ids were previewed above; taking them is synchronous, so they are the ones the model was told.
    const fresh = host.shelf.reserve(sessionId, ownerId, plan.jobs.filter(job => !job.job.continue).length, true);
    const jobs = plan.jobs.map(job => ({...job, id: job.job.continue ?? fresh.shift()!}));
    for (const job of jobs) if (job.job.node) environment.plans?.link(job.job.node, {automaJob: activityId + '/' + job.id});
    const slots = host.slots.get(sessionId) ?? host.slots.set(sessionId, new Semaphore(() => environment.maxRunning?.() ?? AUTOMA_DEFAULT_RUNNING)).get(sessionId)!;
    // A background dispatch has its own signal: it follows the dispatcher's task and is cancelled with it (`BackgroundBoard.cancelActivity()`), whichever way the task ends.
    const controller = new AbortController();
    // The dispatcher's task was cancelled: its background jobs are cancelled with it and nothing they return is delivered.
    const link = () => {controller.abort(context.signal.reason); host.background.cancelActivity(activityId);};
    if (background) {if (context.signal.aborted) link(); else context.signal.addEventListener('abort', link, {once: true});}
    const signal = background ? controller.signal : context.signal;
    // Forks: this dispatcher's own request, captured by the kernel for this very call; its limit of forks at once; and whether its provider caches prefixes.
    const forkJobs = jobs.filter(job => job.fork);
    let fork: DispatchOptions['fork'], forkNote: string | undefined;
    if (forkJobs.length) {
      const parent = context.parentTurn;
      const forkKey = JSON.stringify([sessionId, ownerId]);
      const forkSlots = host.forkSlots.get(forkKey) ?? host.forkSlots.set(forkKey, new Semaphore(() => environment.maxForks?.() ?? AUTOMA_DEFAULT_FORKS)).get(forkKey)!;
      const capabilities = parent ? await parent.provider.resolveCapabilities?.(signal).catch(() => undefined) ?? parent.provider.capabilities ?? FALLBACK_CAPABILITIES : FALLBACK_CAPABILITIES;
      const caching = capabilities.caching !== 'none';
      fork = {base: parent && call ? forkBase(parent, call.id) : undefined, caching, slots: forkSlots};
      if (parent && !caching) forkNote = forksUncachedLine(parent.model.split('/')[0] || 'this provider');
    }
    const common: DispatchOptions = {
      ...(fork ? {fork} : {}),
      jobs, parallel, compact: args.compact, swarmName: profile.name, signal, ...(args.continueAct && isDirector(ownerId) ? {continueAct: true} : {}),
      cwd, root: await realpath(cwd), sessionId, principal: ownerId, activityId, released,
      resolveModel: environment.resolveModel,
      script: !!services.registry()?.scriptEnabled,
      webSearch: await host.webFor(sessionId)?.available(context) ?? true,
      ...(environment.retries ? {retries: environment.retries()} : {}),
      ...(environment.reasoningSoftCap ? {reasoningSoftCap: environment.reasoningSoftCap} : {}),
      onReasoningRetry: notice => environment.onReasoningRetry?.(context, notice),
      ...(context.onRepeatLimit ? {onRepeatLimit: context.onRepeatLimit} : {}),
      workers: host.shelf, slots, promptHash: workerPromptHash(rules),
      ...(context.stopReason ? {stopCause: context.stopReason} : {}),
      ...(environment.readonlyConcurrency ? {readonlyConcurrency: environment.readonlyConcurrency()} : {}),
      readOnly: call => isReadOnlyTool(call.name),
      onOffload: () => context.onOffload?.(),
      executeTool: ({workerId, grant, fork: forked}, call, observe) => services.executeWorker(call, {...principal, signal, callId: call.id,
        via: {label: forked ? `${name}'s fork` : `${name}'s ${profile.name}`, workerId, grant, ...(forked ? {fork: true} : {})}}, observe),
      trackWrites: services.trackWrites,
      journalPath: environment.journalPath?.(sessionId),
      ...(reportSwarm ? {onProgress: reportSwarm} : {}),
      ...(environment.priceUsage ? {priceUsage: environment.priceUsage} : {}),
      countRequest: category => environment.countRequest?.(context, category),
      ...(environment.charge ? {charge: (usage: ModelTurn['usage'], model: string, category?: 'fork') => environment.charge!(context, usage, model, category)} : {}),
    };
    if (context.steerPending?.()) {
      const skipped = skippedForSteer();
      if (!released.length) return skipped;
      return {text: 'Released ' + released.join(', ') + '. Jobs: ' + skipped.text, isError: true, disposition: 'skipped'};
    }
    if (!background) {
      const result = await executeAutomaDispatch(common);
      const notes = [note, forkNote].filter(Boolean).join('\n');
      return notes ? {...result, text: result.text + '\n\n' + notes} : result;
    }
    const scope = {sessionId, ownerId, activityId};
    let run!: DispatchRun, board!: BackgroundDispatch;
    run = startAutomaDispatch({...common, background: true,
      onResults: results => host.background.ended(board, results.map(result => ({id: result.id, status: result.status, block: result.block})))});
    board = host.background.start(scope, controller, run.initial.map(item => ({id: item.id, ...(item.name ? {name: item.name} : {}), title: item.title, state: item.state})), {
      deliver: (text, delivered) => environment.deliver!(scope, text + '\n\n' + TRUST_LINE, backgroundDeliverySummary(delivered)),
      delivered: delivered => run.markDelivered(delivered),
      ...(environment.coalesceMs ? {coalesceMs: environment.coalesceMs()} : {}),
    });
    // The call is over; the dispatch carries on until its jobs have ended, holding its write patterns until then.
    detached = true;
    void run.done.catch(() => {}).finally(() => {
      context.signal.removeEventListener('abort', link);
      host.dispatches.delete(dispatchKey);
    });
    return {text: [...run.initial.map(item => backgroundReceiptLine(item.id, item.title, item.state, item.after, item.name)), BACKGROUND_RECEIPT_SENTENCE, ...(released.length ? [`Released ${released.join(', ')}.`] : []), ...(note ? [note] : []), ...(forkNote ? [forkNote] : [])].join('\n'), isError: false};
  } finally {
    host.starting.delete(key);
    if (!detached) host.dispatches.delete(dispatchKey);
  }
}

/** `Automa({"wait": [...]})`: returns when the named background jobs have ended, with their result blocks; with no model requests while it waits. */
async function waitForBackground(board: BackgroundBoard, ids: readonly string[], context: ActorContext): Promise<ToolResult> {
  const {found, unknown, known} = board.find({sessionId: context.sessionId, ownerId: context.ownerId, activityId: context.activityId}, ids);
  if (unknown.length) return {text: waitUnknown(unknown, known), isError: true, disposition: 'denied'};
  const taken = await board.wait(found, context.signal);
  const prior = found.filter(({job}) => !taken.has(job)).map(({job}) => `${job.id} (${job.status})`);
  const header = prior.length ? `already delivered: ${prior.join(', ')}` : `${found.map(item => item.job.id).join(', ')} ended`;
  const parts = [`Automa wait · ${header}`];
  if (taken.size) parts.push(...[...taken].map(job => job.block ?? ''), TRUST_LINE);
  return {text: parts.join('\n\n'), isError: false};
}
