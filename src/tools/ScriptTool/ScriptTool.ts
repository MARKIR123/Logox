import {randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {z} from 'zod';
import type {ActorContext} from '../../actors/ensemble.js';
import {maxProgramPins, programDigest, programName, programRunSchema, type SettledProgramRun, type ProgramHistory, type ProgramRun} from '../../store/program-usage.js';
import {Semaphore} from '../../kernel/semaphore.js';
import {skippedForSteer} from '../../runtime/steer.js';
import {outputForCall, persistedIndex, persistToolOutput, settleToolResults} from '../../kernel/scratchpad.js';
import type {ScriptCall} from '../../runtime/contracts.js';
import type {ImageBlock, ToolCall} from '../../runtime/messages.js';
import {diagnoseToolError, failureDisposition} from '../diagnostics.js';
import {indexedFacts} from '../facts.js';
import type {scriptSchema} from './contracts.js';
import {canonicalToolName, type ToolResult} from '../types.js';
import {scriptKind, SCRIPT_TOOLS} from './contracts.js';
import {ScriptSources} from './sources.js';

export {scriptSchema} from './contracts.js';

const CHILD_PREVIEW_BYTES = 8 * 1024;

/** Also bound the card when persistence fails or an index carries many image paths. */
function childPreview(text: string, file?: string): string {
  if (Buffer.byteLength(text) <= CHILD_PREVIEW_BYTES) return text;
  if (file) return '<persisted-output>\nFull output: ' + file + '\n</persisted-output>';
  const prefix = Buffer.from(text.slice(0, CHILD_PREVIEW_BYTES)).subarray(0, CHILD_PREVIEW_BYTES - 80);
  return prefix.toString('utf8').replace(/\uFFFD$/, '') + '\nOutput truncated: could not save the full result.';
}

interface Request {id: number; wave: number; received: number; name: string; args: string; program: boolean}
const outputSchema = z.object({durations: z.record(z.string(), z.number().nonnegative()), outcomes: z.record(z.string(), z.enum(['returned', 'blocked', 'threw'])), error: z.string().optional(), returned: z.unknown().optional(), logs: z.array(z.string()),
  images: z.array(z.tuple([z.number().int(), z.number().int()]))});
type Output = z.infer<typeof outputSchema>;

/** Only the main thread decides what can execute. MCP aliases enter the same mcp contract as direct calls. */
function resolveCall({name, args}: Request): ToolCall {
  const remote = /^mcp__(.+?)__(.+)$/.exec(name);
  if (remote || name.startsWith('browser_')) {
    return {id: randomUUID(), name: 'mcp', arguments: JSON.stringify({server: remote?.[1] ?? 'playwright',
      action: 'call', tool: remote?.[2] ?? name, arguments: JSON.parse(args)})};
  }
  const canonical = canonicalToolName(name);
  return {id: randomUUID(), name: canonical && scriptKind(canonical) ? canonical : name, arguments: args};
}

export async function executeScript(input: z.infer<typeof scriptSchema>, cwd: string, context: ActorContext,
  execute: NonNullable<ActorContext['scriptTool']>, mcpReadOnly?: (server: string, name: string, scope: Pick<ActorContext, 'sessionId' | 'ownerId'>) => boolean,
  history?: ProgramHistory): Promise<ToolResult> {
  context.signal.throwIfAborted();
  const stop = new Int32Array(new SharedArrayBuffer(4));
  context.reportScript?.([]);
  const worker = new Worker(new URL('./script-worker.js', import.meta.url), {
    workerData: {code: input.code, names: SCRIPT_TOOLS, stop, programName, maxProgramPins}, execArgv: [],
  });
  const controller = new AbortController(), {signal} = controller;
  const loaded = new Map<number, Pick<ProgramRun, 'name' | 'revision'>>();
  const sources = new ScriptSources(cwd);
  const rows: ScriptCall[] = [], pictures = new Map<number, ImageBlock[]>(), tasks: Promise<void>[] = [];
  const mutations = new Semaphore(() => 1), observations = new Semaphore(() => 8);
  const applied: string[] = [], changed = new Set<string>();
  let calls = 0, writes = 0, shells = 0, workspaceWrite = false, failure: string | undefined, timedOut = false;
  let remaining = (input.timeout ?? 120) * 1000, started = performance.now(), waits = 0;
  let timer: NodeJS.Timeout, resumeParent: (() => void) | undefined;
  let done!: (value: Output | undefined) => void;
  const finished = new Promise<Output | undefined>(resolve => {done = resolve;});
  function fail(reason: string) {
    if (signal.aborted) return;
    failure = reason;
    Atomics.store(stop, 0, 1);
    controller.abort();
    done(undefined);
  }
  const cancel = () => fail('Script cancelled.');
  function arm() {
    started = performance.now();
    timer = setTimeout(() => {timedOut = true; fail('Script timed out.');}, Math.max(0, remaining));
  }
  // Count the union of simultaneous permission waits once, including automatic review.
  function pause(reason: string) {
    if (++waits === 1) {
      clearTimeout(timer);
      remaining -= performance.now() - started;
      resumeParent = context.wait?.(reason);
    }
    return () => {
      if (--waits === 0) {resumeParent?.(); if (!signal.aborted) arm();}
    };
  }

  async function submit(request: Request) {
    const {id} = request, call = resolveCall(request), {name} = call;
    const args = JSON.parse(call.arguments);
    const kind = scriptKind(name);
    const key = request.program && name === 'Read' ? /^\.logox\/programs\/(.+)\.js$/.exec(args?.file_path)?.[1] : undefined;
    const pins = context.via?.grant.pins;
    const pin = key && pins?.find(item => item.name === key);
    const allowed = !!kind || (name === 'mcp' && !context.via);
    const remoteRead = name === 'mcp' && (args?.action === 'servers' || args?.action === 'list' || args?.action === 'call' && mcpReadOnly?.(args.server, args.tool, context));
    const mutating = allowed && kind !== 'read' && !remoteRead;
    const run = kind === 'file' && typeof args?.run === 'string';
    calls += 1 + Number(run);
    writes += Number(mutating) + Number(run);
    shells += Number(kind === 'shell' || run);
    if (calls > 100) return fail('Script exceeded 100 calls.');
    if (shells > 25) return fail('Script exceeded 25 Shell commands.');
    if (writes > 50) return fail('Script exceeded 50 mutations.');
    const index = rows.length;
    const path = args?.file_path ?? args?.path;
    if (kind === 'file') sources.writing(path);
    const source = name === 'Read' ? sources.reading(path, request.wave, request.received) : undefined;
    function update(patch: Partial<ScriptCall>) {
      rows[index] = {...rows[index]!, ...patch};
      context.reportScript?.([...rows]);
    }
    update({call, wave: request.wave, state: 'queued', text: '', elapsedMs: 0});
    const elapsed = () => {
      const row = rows[index]!;
      return row.elapsedMs + (row.runningSince === undefined ? 0 : Math.max(0, Date.now() - row.runningSince));
    };
    const start = () => update({state: 'running', runningSince: Date.now(), waiting: undefined});
    const wait = (reason: string) => {
      const resume = pause(reason);
      update({state: 'waiting', elapsedMs: elapsed(), runningSince: undefined, waiting: reason});
      return () => {resume(); start();};
    };
    async function approval<T>(op: () => Promise<T>) {
      const resume = wait('Awaiting permission');
      try {return await op();} finally {resume();}
    }
    const nested: ActorContext = {...context, callId: call.id, signal, inScript: true, scriptProgram: request.program, wait,
      startTool() {if (rows[index]!.state !== 'running') start();},
      autoReviewed: auto => update({auto}),
      permission: (input, operation = signal) => approval(() => context.permission({...input, scriptCallId: call.id}, operation)),
      ...(context.askPermission ? {askPermission: (input, operation = signal) => approval(() => context.askPermission!({...input, scriptCallId: call.id}, operation))} : {}),
    };
    let result: ToolResult, release: (() => void) | undefined;
    try {
      release = await (mutating ? mutations : observations).acquire(signal);
      signal.throwIfAborted();
      start();
      if (context.steerPending?.()) result = skippedForSteer();
      else if (request.program && (!key || key.length > 160 || !programName.test(key))) {
        result = {text: 'Invalid project program name.', isError: true, disposition: 'denied'};
      } else if (request.program && pins && !pin) {
        result = {text: 'Program not pinned for this job. Allowed: ' + pins.map(item => item.name).join(', '), isError: true, disposition: 'denied'};
      } else if (!allowed) result = {text: 'Tool is not callable from Script: ' + name, isError: true, disposition: 'denied'};
      else if (kind === 'shell' && (args?.run_in_background || args?.wake !== undefined)) {
        result = {text: 'Background commands are not available in Script.', isError: true, disposition: 'denied'};
      } else {
        result = diagnoseToolError(call, await execute(call, nested));
      }
    } catch (error) {
      result = {text: signal.aborted ? 'Tool cancelled.' : String(error), isError: true, disposition: 'error'};
    } finally {release?.();}
    // Check the exact authorized page before sending any source to the VM.
    // A Script caches that page for its lifetime. Every nested load crosses here too.
    const data = result.scriptData;
    if (key && !failureDisposition(result) && data && 'lines' in data && Array.isArray(data.lines) && !('nextOffset' in data && data.nextOffset)) {
      const source = data.lines.join('\n');
      const revision = programDigest(source);
      await history?.versions?.program(key, source, 'Read by Script');
      if (pin && pin.revision !== revision) {
        result = {text: 'Program changed since dispatch: ' + key + '. Ask the dispatcher to review the new revision.', isError: true, disposition: 'denied'};
      } else loaded.set(id, {name: key, revision});
    }
    workspaceWrite ||= !!result.workspaceWrite;
    for (const file of result.changedFiles ?? []) changed.add(file);
    const fileWritten = result.fileWritten || result.workspaceWrite;
    if (mutating && (fileWritten || result.changedFiles?.length || !result.isError && !result.observedOnly)) {
      applied.push('#' + id + ' ' + name + ' ' + String(args?.file_path ?? args?.path ?? args?.command ?? args?.tool ?? '').slice(0, 160));
    }
    const [saved] = await settleToolResults([{...outputForCall(call, result), inlineBytes: CHILD_PREVIEW_BYTES}], cwd, context.sessionId, context.ownerId);
    if (saved!.file) context.onOffload?.();
    const images = saved!.images;
    if (images) pictures.set(id, images);
    const disposition = failureDisposition(result);
    const dependsOn = !disposition && source?.();
    sources.settled(call.id, request.wave, name, args, result, saved!);
    const text = childPreview(saved!.file ? saved!.text : result.text, saved!.file);
    const facts = saved!.file || text !== result.text ? indexedFacts(result.facts) : result.facts;
    update({state: result.isError ? signal.aborted ? 'cancelled' : 'failed' : 'completed',
      elapsedMs: elapsed(), runningSince: undefined, waiting: undefined, text, disposition,
      ...(result.toolRevision ? {toolRevision: result.toolRevision} : {}),
      ...(facts ? {facts} : {}), ...(result.denial ? {denial: result.denial} : {}),
      ...(dependsOn ? {dependsOn} : {}),
      ...(images ? {images: images.flatMap(image => image.path ?? [])} : {})});
    if (!ended && !signal.aborted) {
      const payload = {text: saved!.file ? result.text : saved!.text, file: saved!.file, data: result.scriptData, fileWritten, changedFiles: result.changedFiles,
        images: images?.map(({mimeType, path}) => ({mimeType, path}))};
      worker.postMessage({id, reply: JSON.stringify({id, result: payload, preview: saved!.file ? text : undefined, disposition, revision: loaded.get(id)?.revision})});
    }
  }

  let output: Output | undefined, ended = false;
  context.signal.addEventListener('abort', cancel, {once: true});
  if (context.signal.aborted) cancel();
  else arm();
  worker.on('error', error => fail(error instanceof Error ? error.message : String(error)));
  worker.on('exit', code => {if (!ended) fail('Script worker exited (' + code + ').');});
  worker.on('message', (message: Request | {output: string} | {error: string}) => {
    if (ended || signal.aborted) return;
    if ('error' in message) return fail(message.error);
    if ('output' in message) {
      try {
        const value = outputSchema.parse(JSON.parse(message.output));
        ended = true;
        done(value);
        if (value.error !== undefined) fail(value.error);
      } catch (error) {fail(String(error));}
    } else tasks.push(submit(message).catch(error => fail(String(error))));
  });
  try {
    output = await finished;
    ended = true;
    Atomics.store(stop, 0, 1);
    await Promise.all([worker.terminate(), ...tasks]);
  } finally {
    clearTimeout(timer!);
    context.signal.removeEventListener('abort', cancel);
  }
  const programRuns: SettledProgramRun[] = [];
  if (output && loaded.size && !context.signal.aborted) {
    // One outcome per loaded revision, including repeated use() calls.
    for (const [id, program] of loaded) {
      const outcome = output.outcomes[id];
      if (!outcome) continue;
      const fact = programRunSchema.safeParse({...program, outcome, actorId: context.ownerId, worker: !!context.via, durationMs: output.durations[id]});
      if (fact.success) programRuns.push(fact.data);
    }
    // Measurements cannot turn an applied operation into a retry.
    await history?.record(context.ownerId, context.sessionId, !!context.via, programRuns).catch(() => {});
  }
  const images: ImageBlock[] = [], selected = new Set<ImageBlock>();
  for (const [id, index] of output?.images ?? []) {
    const image = pictures.get(id)?.[index];
    if (image && !selected.has(image)) {images.push(image); selected.add(image);}
  }
  const lines = output?.logs ?? [];
  if (output?.returned !== undefined) lines.push('returned · ' + JSON.stringify(output.returned));
  if (failure !== undefined) lines.unshift(failure, 'Applied effects: ' + (applied.join(', ') || 'none'));
  // Even a void function has a result row: empty ledger texts are omitted during replay.
  let text = lines.join('\n') || 'returned · undefined';
  if (text.length > 16_384) {
    try {text = persistedIndex(text, await persistToolOutput(text, cwd, context.sessionId, context.ownerId), {tool: 'Script'}); context.onOffload?.();}
    catch {text = text.slice(0, 16_000) + '\nOutput truncated: could not save the full result.';}
  }
  return {text, isError: failure !== undefined, ...(programRuns.length ? {programRuns} : {}), ...(timedOut ? {disposition: 'timeout'} : {}),
    ...(workspaceWrite ? {workspaceWrite: true} : {}), ...(changed.size ? {changedFiles: [...changed]} : {}), ...(images.length ? {images} : {})};
}
