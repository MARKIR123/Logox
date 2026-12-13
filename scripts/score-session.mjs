#!/usr/bin/env node
// Scores real LOGOX session directories with workflow-quality metrics so live test runs can be compared without reading logs.
//
//   node scripts/score-session.mjs <path> [<path> ...] [--json]
//
// <path> is a session directory (state/sessions/<id>/), a project directory (its data folder
// ~/.logox/projects/<key>/ is found from the path; the newest session is scored, the others are listed), a project data folder, or a
// project `.logox` directory or sessions folder of the older in-project layout. Several paths print one comparison table, one column per session.
//
// Data read (all optional; a metric whose data is missing prints `n/a`):
//   tasks.json            activities: owner, status, error, parent/root ids, coordinationWake, stopReason, progress.stageHistory
//   events.json           system events (model_error, ...)
//   deliveries.json       actor-to-actor messages with receipts
//   director.jsonl        Director ledger; subagents/<actor>.jsonl actor ledgers (assistant / tool / user / context records)
//   subagents/automa.jsonl  Automa worker events (start / message / tool / end)
//
// Metric definitions (also repeated next to the code that computes each one):
//   Root task      A human request (activity whose rootActivityId is itself, inputKind `human`) and every activity that has it as root.
//   Report-like    A Director assistant message that carries no tool call (old sessions: none but `_FinishRound`) and whose trimmed text is at least
//                  60 characters with markdown structure (bold, link, list item, heading) or at least 400 characters. Plain status
//                  narration ("the team is still working") and messages that also dispatch or message teammates are not report-like.
//   Final reports  Report-like Director messages per root task (ideal 1).
//   Wake           A Director activity under a root other than the root itself, started by an actor report (inputKind `actor` or
//                  coordinationWake). Late wake: a wake whose first ledger record (task time when it has none)
//                  is after the first final report of that root.
//   Status line share    Assistant turns of an actor that began with a status line (since the per-reply contract this is a compliance rate; earlier builds asked for two to four per task): a stage (`message.stage` or a `⏵` line in the text) divided by all its assistant turns.
//   Tool calls     Per actor and in total, from assistant ledger records (`toolCalls.length`): total turns, turns with >=1 call (`toolTurns`),
//                  total calls, mean calls per assistant turn (`mean`), mean calls per tool-calling turn (`meanToolTurn`), single-call turns (`single`),
//                  multi-call turns (`multi`, >=2 calls), multi-call share of tool-calling turns (`multiShare`), `max`, and exact `histogram` by call count.
//   Round closing  Per actor activity (round) that has assistant turns: `inline` = a delivered reply ends with a `<synopsis>` block;
//                  `followUp` = only the closing follow-up (`memoryOnly`) brought one; `missing` = no synopsis at all (the runtime wrote the
//                  record); `legacy` = an old session that closed through the retired `_FinishRound` call.
//   Round summary  Per actor, from `director.rounds.json` and `subagents/<actor>.rounds.json`: how each closed round's summary was written.
//                  A report opening with `[runtime]`, `[failed]`, `[interrupted]` or `[reply]` was written by the runtime (counted by that
//                  marker); any other report was written by the model. Model share = model-written / all rounds, also in total.
//   Failure        An activity with status `failed` (reason = its error, whitespace-collapsed) plus events.json `model_error` events.
//   Write refusal  A Write tool result flagged as error that starts with the large-file notice ("Not written: ...").
//   Saved write    A refusal whose text names a `rejected-writes` path (recorded) and whether that file still exists on disk.
//   Preview server A Shell call whose command starts a static or dev server (http.server, serve, vite, live-server, ...).
//   Port conflict  A Shell result matching EADDRINUSE / address already in use / WinError 10048.
//   Navigation     A Playwright `browser_navigate` call, classified by URL scheme: file://, local http (localhost, 127.0.0.1, ::1), other.
//   Messaging      SendMessage calls per sender and `type` (reply / inform / ask / other); to-Logox counts `to` = logox.
//   Automa         Dispatches = Automa tool calls; jobs = `start` events in automa.jsonl; job failures = `end` events whose state is
//                  not `done`; keep / continue / release = jobs or calls that pass a real (non-placeholder) value for that argument.
//   Usage          Sum of the ledger `usage` field (input incl. cache, output, cacheRead, cacheWrite, cost, currency, provider, model) of assistant
//                  records, per actor, per root task (by the record's activity) and in total. Sessions without it print n/a.
//                  Also counted: Automa worker turns (`usage` on automa.jsonl `message` events, attributed to the dispatching actor and its
//                  activity) and summary/compaction/approval calls (session-level usage.jsonl, attributed to the owner's latest activity).
//                  Per actor they also get their own rows (automa, compaction, approval). A project total (a project directory, its data folder or an older `.logox` directory) sums every session in it and lists them.
//   Wall time      Root task: first ledger record under the root to the last record (any actor or Automa worker) under that root.
//   Cache          From `requests/<actor>.fingerprints.jsonl` (always-on request fingerprints; definitions in scripts/cache-analysis.mjs, full report
//                  from scripts/cache-report.mjs): per actor the pure-append share of consecutive task requests, cache-read share of input and
//                  miss classes (prefix changed / idle / fields changed / unexplained). Sessions without the files print n/a.
//   Efficiency     Per actor, from assistant and tool ledger records. Context: mean and max request input (usage.input, cache included).
//                  Reasoning: reasoning tokens produced (usage.reasoning) and the replayed-reasoning share of input, an upper-bound estimate:
//                  each turn carries the reasoning of the actor's earlier turns (a new task keeps them while the cache is warm), reset when input drops by a fifth or more (a fold,
//                  compaction or thinking cut). Model wait: time from the record before an assistant record to it (gaps over 10 minutes skipped);
//                  tool time: tool records' step.elapsedMs. Browser: Playwright calls (`mcp` with a `browser_*` tool) and BrowserCheck calls;
//                  a single-browser streak is 3 or more consecutive turns whose only call is one browser call (count and longest).
//                  Edit-to-check: an Edit/Write call to the first later screenshot or BrowserCheck call; turns per cycle (median).
//   Interruptions  User interrupts = activities with stopReason `user` or `interrupted`; Director stops = activities stopped with
//                  `director_cancel` plus CancelActor calls (reported side by side); interventions = inputs of kind `collaboration_interrupt`.
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {sessionsCandidates} from './project-data.mjs';
import {analyzeSession} from './cache-analysis.mjs';

const EMPTY_REPLY = 'Model returned only thinking or an empty reply';
const SERVER_COMMAND = /http\.server|SimpleHTTPServer|\bhttp-server\b|\blive-server\b|\bbrowser-sync\b|\bvite\b|\bwebpack(?:-dev-server| serve)\b|\bnext (?:dev|start)\b|\bnpx\s+(?:-y\s+)?serve\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:dev|serve|start)\b|(?:^|[\s;&|])serve\s+[\w./\\-]+|\bphp\s+-S\b|\bnode\s+\S*server\S*/i;
const PORT_CONFLICT = /EADDRINUSE|address already in use|port\s+\d+\s+is\s+(?:already\s+)?in use|Errno 10048|WinError 10048|Only one usage of each socket address/i;
const PLACEHOLDER = /^(?:|n\/?a|na|none|null|nil|undefined|no|false|new|fresh|omit(?:ted)?|unused|default|auto|-+|\/|\.|\.\w+|_+\w*_+|<.*>)$/i;
const LARGE_WRITE = /^Not written: this file already exists and is large/;

function readJson(file) {
  try {return JSON.parse(readFileSync(file, 'utf8'));} catch {return undefined;}
}
function readArray(file) {
  const value = readJson(file);
  return Array.isArray(value) ? value : [];
}
function readJsonl(file) {
  let text;
  try {text = readFileSync(file, 'utf8');} catch {return [];}
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {rows.push(JSON.parse(line));} catch {/* torn or foreign line */}
  }
  return rows;
}
const rate = (part, whole) => whole ? part / whole : null;
const bump = (map, key, by = 1) => {map[key] = (map[key] ?? 0) + by;};
const sum = values => values.reduce((total, value) => total + value, 0);
const parseArgs = text => {try {const value = JSON.parse(text); return value && typeof value === 'object' ? value : {};} catch {return {};}};
const realValue = value => typeof value === 'string' ? !PLACEHOLDER.test(value.trim()) : Array.isArray(value) ? value.some(realValue) : value === true;

/** Resolves a user path into the session directory to score plus the other sessions found next to it. */
export function resolveSession(path, home = homedir()) {
  const root = resolve(path);
  const isSession = dir => existsSync(join(dir, 'director.jsonl')) || existsSync(join(dir, 'tasks.json'));
  if (isSession(root)) return {dir: root, others: []};
  const base = sessionsCandidates(root, home).find(existsSync);
  if (!base) throw new Error('No LOGOX session found at ' + root);
  const stamp = dir => Math.max(0, ...['director.jsonl', 'tasks.json'].map(file => { try {return statSync(join(dir, file)).mtimeMs;} catch {return 0;} }));
  const sessions = readdirSync(base, {withFileTypes: true}).filter(entry => entry.isDirectory() && isSession(join(base, entry.name)))
    .map(entry => ({dir: join(base, entry.name), id: entry.name, stamp: stamp(join(base, entry.name))})).sort((a, b) => b.stamp - a.stamp);
  if (!sessions.length) throw new Error('No LOGOX session found in ' + base);
  return {dir: sessions[0].dir, others: sessions.slice(1).map(({id, stamp: modified}) => ({id, modified: new Date(modified).toISOString()}))};
}

/** Loads every ledger of a session into uniform records. Automa has its own event log and is read separately. */
function loadLedgers(dir) {
  const files = [['logox', join(dir, 'director.jsonl')]];
  const sub = join(dir, 'subagents');
  if (existsSync(sub)) for (const file of readdirSync(sub).sort()) if (file.endsWith('.jsonl') && file !== 'automa.jsonl') files.push([file.slice(0, -6), join(sub, file)]);
  const records = [];
  for (const [name, file] of files) {
    for (const raw of readJsonl(file)) {
      const message = raw.message ?? {};
      const text = message.text ?? raw.text;
      records.push({actor: raw.ownerId ?? name, role: raw.role ?? message.role, activityId: raw.activityId, time: raw.time,
        text: typeof text === 'string' ? text : '', toolCalls: Array.isArray(message.toolCalls) ? message.toolCalls : [], memoryOnly: message.memoryOnly === true,
        stage: typeof message.stage === 'string' ? message.stage : undefined, name: message.name, isError: message.isError === true,
        usage: raw.usage ?? message.usage, inputKind: raw.inputKind, elapsedMs: typeof raw.step?.elapsedMs === 'number' ? raw.step.elapsedMs : undefined});
    }
  }
  return records;
}

/** No business call: none at all, or (old sessions) only the retired `_FinishRound`. */
const onlyFinish = message => message.toolCalls.every(call => call.name === '_FinishRound');
/** A `<synopsis>` block opening a line and ending the text (the runtime's rule, `src/context/synopsis.ts`, without its fence handling). */
const endsWithSynopsis = text => /(?:^|\n)[ \t]*<synopsis\b[^>\n]*>(?:(?!<\/synopsis\s*>)[\s\S])*(?:<\/synopsis\s*>\s*)?$/i.test(text);
const reportLike = message => {
  if (!onlyFinish(message)) return false;
  const text = message.text.trim();
  return text.length >= 400 || (text.length >= 60 && /\*\*|\]\(|^\s*[-*] |^#{1,4} |\n\d+\. /m.test(text));
};

/** Computes every metric for one session directory. Missing data yields null values and an entry in `missing`. */
export function scoreSession(dir, {others = []} = {}) {
  const missing = [];
  const tasks = readArray(join(dir, 'tasks.json'));
  const events = readArray(join(dir, 'events.json'));
  const deliveries = readArray(join(dir, 'deliveries.json'));
  const records = loadLedgers(dir);
  const automa = readJsonl(join(dir, 'subagents', 'automa.jsonl'));
  const assistant = records.filter(record => record.role === 'assistant');
  const actors = [...new Set(records.map(record => record.actor))];

  // Root structure: each activity maps to its root; roots come from tasks.json, falling back to human inputs in the Director ledger.
  const taskById = new Map(tasks.map(task => [task.activityId, task]));
  const rootOf = id => taskById.get(id)?.rootActivityId ?? id;
  const rootIds = tasks.filter(task => task.inputKind === 'human' && rootOf(task.activityId) === task.activityId).map(task => task.activityId);
  if (!rootIds.length) for (const record of records) if (record.actor === 'logox' && record.role === 'user' && record.inputKind === 'human' && record.activityId && !rootIds.includes(record.activityId)) rootIds.push(record.activityId);
  const times = new Map();
  const touch = (root, time) => {if (typeof time !== 'number') return; const range = times.get(root) ?? [time, time]; times.set(root, [Math.min(range[0], time), Math.max(range[1], time)]);};
  for (const record of records) if (record.activityId) touch(rootOf(record.activityId), record.time);
  const starts = new Map();
  for (const record of records) if (record.activityId && typeof record.time === 'number') starts.set(record.activityId, Math.min(starts.get(record.activityId) ?? Infinity, record.time));
  for (const event of automa) if (event.parentActivityId) touch(rootOf(event.parentActivityId), event.time);

  // 1. Final reports and wakes per root task, plus wall time (first to last recorded activity under the root).
  const roots = rootIds.map((root, index) => {
    const task = taskById.get(root);
    const reports = assistant.filter(message => message.actor === 'logox' && message.activityId && rootOf(message.activityId) === root && reportLike(message));
    const firstFinal = reports.length ? Math.min(...reports.map(message => message.time ?? Infinity)) : undefined;
    const wakes = tasks.filter(item => item.ownerId === 'logox' && item.activityId !== root && rootOf(item.activityId) === root && (item.coordinationWake || item.inputKind === 'actor'));
    const late = firstFinal === undefined ? [] : wakes.filter(item => (starts.get(item.activityId) ?? item.time) > firstFinal);
    const lateIds = new Set(late.map(item => item.activityId));
    const range = times.get(root);
    return {index: index + 1, activityId: root, status: task?.status ?? null,
      prompt: String(task?.prompt ?? records.find(record => record.activityId === root && record.role === 'user')?.text ?? '').replace(/\s+/g, ' ').slice(0, 80),
      finalReports: reports.length, wakes: wakes.length, lateWakes: late.length,
      lateWakeReports: reports.filter(message => lateIds.has(message.activityId)).length, wallMs: range ? range[1] - range[0] : null};
  });

  // 2. Stage lines per actor.
  const stages = {};
  let stagesRecorded = false;
  for (const message of assistant) {
    const entry = stages[message.actor] ??= {turns: 0, withStage: 0, share: null, distinct: 0, names: new Set()};
    entry.turns++;
    const found = [message.stage, ...[...message.text.matchAll(/^\s*⏵\s*(.+)$/gm)].map(match => match[1])].filter(Boolean);
    if (found.length) {entry.withStage++; stagesRecorded = true; for (const name of found) entry.names.add(name.trim());}
  }
  for (const task of tasks) {
    const history = task.progress?.stageHistory;
    if (Array.isArray(history) && history.length && stages[task.ownerId]) {stagesRecorded = true; for (const name of history) stages[task.ownerId].names.add(String(name).trim());}
  }
  for (const entry of Object.values(stages)) {
    entry.share = stagesRecorded ? rate(entry.withStage, entry.turns) : null;
    entry.distinct = stagesRecorded ? entry.names.size : null;
    delete entry.names;
  }
  if (!stagesRecorded) missing.push('stage lines: no assistant record has a `stage` or a ⏵ line and tasks.json has no progress.stageHistory (older build)');

  // 2b. Tool calls per assistant turn per actor (and in total).
  const newToolCalls = () => ({turns: 0, toolTurns: 0, calls: 0, mean: null, meanToolTurn: null, single: 0, multi: 0, multiShare: null, max: 0, histogram: {}});
  const toolCalls = {};
  const toolCallsTotal = newToolCalls();
  for (const message of assistant) {
    const count = message.toolCalls.length;
    for (const entry of [toolCalls[message.actor] ??= newToolCalls(), toolCallsTotal]) {
      entry.turns++;
      entry.calls += count;
      if (count > 0) entry.toolTurns++;
      if (count === 1) entry.single++;
      else if (count >= 2) entry.multi++;
      if (count > entry.max) entry.max = count;
      bump(entry.histogram, String(count));
    }
  }
  for (const entry of [...Object.values(toolCalls), toolCallsTotal]) {
    entry.mean = rate(entry.calls, entry.turns);
    entry.meanToolTurn = rate(entry.calls, entry.toolTurns);
    entry.multiShare = rate(entry.multi, entry.toolTurns);
    entry.histogram = Object.fromEntries(Object.entries(entry.histogram).sort((a, b) => Number(a[0]) - Number(b[0])));
  }
  toolCalls.total = toolCallsTotal;

  // 2c. Efficiency per actor: context size, replayed reasoning, model wait vs tool time, browser streaks, edit-to-check cycles.
  const isBrowser = call => call.name === 'BrowserCheck' || call.name === 'mcp' && /^browser_/.test(String(parseArgs(call.arguments).tool ?? ''));
  const isCheck = call => call.name === 'BrowserCheck' || call.name === 'mcp' && parseArgs(call.arguments).tool === 'browser_take_screenshot';
  const efficiency = {};
  const byActorRecords = new Map();
  for (const record of records) {if (!byActorRecords.has(record.actor)) byActorRecords.set(record.actor, []); byActorRecords.get(record.actor).push(record);}
  for (const [actor, list] of byActorRecords) {
    const entry = {turns: 0, inputTurns: 0, contextMean: null, contextMax: 0, reasoning: 0, replayed: 0, input: 0, replayShare: null,
      modelWaitMs: 0, toolMs: 0, browserCalls: 0, streaks: 0, longestStreak: 0, cycles: 0, cycleTurnsMedian: null};
    const cycleTurns = [];
    let carried = 0, lastInput = null;
    let streak = 0, openCycle = null;
    const closeStreak = () => {if (streak >= 3) entry.streaks++; entry.longestStreak = Math.max(entry.longestStreak, streak); streak = 0;};
    list.forEach((record, index) => {
      if (record.role === 'tool' && typeof record.elapsedMs === 'number') entry.toolMs += record.elapsedMs;
      if (record.role !== 'assistant') return;
      entry.turns++;
      const previous = list[index - 1];
      if (previous && previous.role !== 'assistant' && typeof previous.time === 'number' && typeof record.time === 'number') {
        const gap = record.time - previous.time;
        if (gap >= 0 && gap <= 600000) entry.modelWaitMs += gap;
      }
      const usage = record.usage ?? {};
      if (typeof usage.input === 'number') {
        if (lastInput !== null && usage.input < lastInput * 0.8) carried = 0;
        lastInput = usage.input;
        entry.inputTurns++; entry.input += usage.input; entry.contextMax = Math.max(entry.contextMax, usage.input);
        entry.replayed += Math.min(carried, usage.input);
        if (typeof usage.reasoning === 'number') {entry.reasoning += usage.reasoning; carried += usage.reasoning;}
      }
      const calls = record.toolCalls;
      entry.browserCalls += calls.filter(isBrowser).length;
      if (calls.length === 1 && isBrowser(calls[0])) streak++; else closeStreak();
      if (openCycle !== null) openCycle++;
      if (openCycle !== null && calls.some(isCheck)) {cycleTurns.push(openCycle); openCycle = null;}
      if (openCycle === null && calls.some(call => call.name === 'Edit' || call.name === 'Write') && !calls.some(isCheck)) openCycle = 0;
    });
    closeStreak();
    entry.contextMean = entry.inputTurns ? Math.round(entry.input / entry.inputTurns) : null;
    entry.replayShare = entry.inputTurns ? rate(entry.replayed, entry.input) : null;
    entry.cycles = cycleTurns.length;
    if (cycleTurns.length) {const sorted = [...cycleTurns].sort((a, b) => a - b); entry.cycleTurnsMedian = sorted[sorted.length >> 1];}
    efficiency[actor] = entry;
  }

  // 3. Round closing per actor activity.
  const closing = {};
  const rounds = new Map();
  for (const message of assistant) if (message.activityId) {
    const key = message.actor + '\u0000' + message.activityId;
    if (!rounds.has(key)) rounds.set(key, {actor: message.actor, messages: []});
    rounds.get(key).messages.push(message);
  }
  for (const {actor, messages} of rounds.values()) {
    const entry = closing[actor] ??= {rounds: 0, inline: 0, followUp: 0, missing: 0, legacy: 0};
    entry.rounds++;
    if (messages.some(message => message.toolCalls.some(call => call.name === '_FinishRound'))) entry.legacy++;
    else if (messages.some(message => !message.memoryOnly && endsWithSynopsis(message.text))) entry.inline++;
    else if (messages.some(message => message.memoryOnly && endsWithSynopsis(message.text))) entry.followUp++;
    else entry.missing++;
  }

  // 3b. Who wrote each closed round's summary: the model, or the runtime (leading marker of the report).
  const roundSummaries = {};
  const summaryFiles = [['logox', join(dir, 'director.rounds.json')]];
  const subDir = join(dir, 'subagents');
  if (existsSync(subDir)) for (const file of readdirSync(subDir).sort()) if (file.endsWith('.rounds.json')) summaryFiles.push([file.slice(0, -'.rounds.json'.length), join(subDir, file)]);
  const newSummary = () => ({rounds: 0, model: 0, runtime: 0, failed: 0, interrupted: 0, reply: 0, modelShare: null});
  const summaryTotal = newSummary();
  for (const [actor, file] of summaryFiles) for (const round of readArray(file)) {
    const report = typeof round?.summary?.report === 'string' ? round.summary.report.trimStart() : '';
    const marker = /^\[(runtime|failed|interrupted|reply)\]/.exec(report)?.[1] ?? 'model';
    for (const entry of [roundSummaries[actor] ??= newSummary(), summaryTotal]) {entry.rounds++; entry[marker]++;}
  }
  for (const entry of [...Object.values(roundSummaries), summaryTotal]) entry.modelShare = rate(entry.model, entry.rounds);
  roundSummaries.total = summaryTotal;

  // 4. Failures: failed tasks by reason, model_error events, tool errors.
  const reasons = {};
  let emptyReply = 0;
  const failed = tasks.filter(task => task.status === 'failed');
  for (const task of failed) {
    const raw = typeof task.error === 'string' ? task.error : task.error?.message ?? (task.error ? JSON.stringify(task.error) : 'unknown');
    bump(reasons, raw.replace(/\s+/g, ' ').trim().slice(0, 120) || 'unknown');
    if (raw.includes(EMPTY_REPLY)) emptyReply++;
  }
  const modelErrors = events.filter(event => event.kind === 'model_error');
  const toolErrors = {};
  for (const record of records) if (record.role === 'tool' && record.isError) bump(toolErrors, record.name ?? 'unknown');
  const failures = {failedTasks: failed.length, cancelledTasks: tasks.filter(task => task.status === 'cancelled').length,
    byReason: reasons, emptyReplyFailures: emptyReply, modelErrorEvents: modelErrors.length,
    emptyReplyEvents: modelErrors.filter(event => String(event.text ?? '').includes(EMPTY_REPLY)).length,
    failureNotices: deliveries.filter(item => item.kind === 'failure').length, toolErrors: sum(Object.values(toolErrors)), toolErrorsByTool: toolErrors};

  // 5. Write refusals and saved attempts.
  const refusals = records.filter(record => record.role === 'tool' && record.name === 'Write' && record.isError && LARGE_WRITE.test(record.text));
  const savedPaths = refusals.map(record => record.text.match(/saved to:\s*(.+?)\s*$/)?.[1]).filter(path => path && /rejected-writes/.test(path));
  const writes = {refusals: refusals.length, byActor: {}, savedRecorded: savedPaths.length, savedOnDisk: savedPaths.filter(path => existsSync(path)).length};
  for (const record of refusals) bump(writes.byActor, record.actor);

  // 6. Preview servers, port conflicts, browser navigations.
  const preview = {serverStarts: 0, backgroundStarts: 0, byActor: {}, portConflicts: 0, navigations: {file: 0, localHttp: 0, otherHttp: 0, other: 0}};
  for (const message of assistant) for (const call of message.toolCalls) {
    const args = parseArgs(call.arguments);
    if (call.name === 'Shell' && typeof args.command === 'string' && SERVER_COMMAND.test(args.command)) {
      preview.serverStarts++; bump(preview.byActor, message.actor);
      if (args.run_in_background === true) preview.backgroundStarts++;
    }
    if (call.name === 'mcp' && args.tool === 'browser_navigate') {
      const url = String(args.arguments?.url ?? '');
      if (/^file:/i.test(url)) preview.navigations.file++;
      else if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i.test(url)) preview.navigations.localHttp++;
      else if (/^https?:/i.test(url)) preview.navigations.otherHttp++;
      else preview.navigations.other++;
    }
  }
  for (const record of records) if (record.role === 'tool' && ['Shell', 'ShellJob'].includes(record.name) && PORT_CONFLICT.test(record.text)) preview.portConflicts++;

  // 7. Messaging by sender and type.
  const messaging = {bySender: {}, toLogox: 0, broadcasts: 0, total: 0};
  for (const message of assistant) for (const call of message.toolCalls) if (call.name === 'SendMessage') {
    const args = parseArgs(call.arguments);
    const type = ['reply', 'inform', 'ask'].includes(args.type) ? args.type : 'other';
    (messaging.bySender[message.actor] ??= {reply: 0, inform: 0, ask: 0, other: 0})[type]++;
    messaging.total++;
    const to = String(args.to ?? '').toLowerCase();
    if (to === 'logox') messaging.toLogox++;
    if (to === 'all') messaging.broadcasts++;
  }

  // 8. Automa.
  const automaStats = {dispatches: 0, byActor: {}, jobs: automa.filter(event => event.event === 'start').length,
    jobFailures: automa.filter(event => event.event === 'end' && event.state !== 'done').length,
    dispatchErrors: records.filter(record => record.role === 'tool' && record.name === 'Automa' && record.isError).length, keep: 0, continue: 0, release: 0};
  for (const message of assistant) for (const call of message.toolCalls) if (call.name === 'Automa') {
    automaStats.dispatches++; bump(automaStats.byActor, message.actor);
    const args = parseArgs(call.arguments);
    for (const job of Array.isArray(args.jobs) ? args.jobs : []) {
      if (job?.keep === true) automaStats.keep++;
      if (realValue(job?.continue)) automaStats.continue++;
    }
    if (realValue(args.release)) automaStats.release++;
  }

  // 9. Usage and session wall time.
  const zero = () => ({turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costTurns: 0});
  const usage = {recorded: false, costRecorded: false, currencies: [], total: zero(), byActor: {}, byRoot: {}, byActorCategory: {}};
  // Billed turns: assistant ledger turns (category task), Automa worker `message` events, and summary/approval lines in usage.jsonl.
  // Summary and approval lines carry no activity, so they belong to the owner's latest activity started at or before them.
  const ownerActivities = tasks.map(task => ({id: task.activityId, owner: task.ownerId, start: starts.get(task.activityId) ?? task.time}));
  const latestActivity = (owner, time) => ownerActivities.filter(item => item.owner === owner && item.start <= time).sort((x, y) => y.start - x.start)[0]?.id;
  const billed = assistant.filter(message => message.usage && typeof message.usage === 'object')
    .map(message => ({actor: message.actor, category: 'task', activityId: message.activityId, usage: message.usage}));
  for (const event of automa) if (event.event === 'message' && event.usage && typeof event.usage === 'object') {
    billed.push({actor: event.principal ?? taskById.get(event.parentActivityId)?.ownerId ?? 'automa', category: 'automa', activityId: event.parentActivityId, usage: event.usage});
  }
  for (const line of readJsonl(join(dir, 'usage.jsonl'))) if (line.usage && typeof line.usage === 'object' && typeof line.ownerId === 'string') {
    billed.push({actor: line.ownerId, category: line.category === 'summary' ? 'compaction' : String(line.category), activityId: latestActivity(line.ownerId, line.time ?? Infinity), usage: line.usage});
  }
  const unpricedModels = new Map();
  for (const item of billed) {
    usage.recorded = true;
    if (typeof item.usage.cost !== 'number') {
      const model = [item.usage.provider, item.usage.model].filter(part => typeof part === 'string' && part).join('/') || 'unknown model';
      unpricedModels.set(model, (unpricedModels.get(model) ?? 0) + 1);
    }
    const root = item.activityId ? rootOf(item.activityId) : undefined;
    const categories = usage.byActorCategory[item.actor] ??= {};
    const targets = [usage.total, usage.byActor[item.actor] ??= zero(), ...(root ? [usage.byRoot[root] ??= zero()] : [])];
    if (item.category !== 'task') targets.push(categories[item.category] ??= zero());
    for (const entry of targets) {
      entry.turns++;
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) if (typeof item.usage[key] === 'number') entry[key] += item.usage[key];
      if (typeof item.usage.cost === 'number') {entry.cost += item.usage.cost; entry.costTurns++;}
    }
    if (typeof item.usage.cost === 'number') {
      usage.costRecorded = true;
      const currency = typeof item.usage.currency === 'string' ? item.usage.currency : '';
      if (!usage.currencies.includes(currency)) usage.currencies.push(currency);
    }
  }
  if (!usage.recorded) missing.push('tokens and cost: no ledger record carries `usage` (sessions recorded before turn usage was persisted)');
  else if (!usage.costRecorded) missing.push('cost: usage has tokens but no priced turn');
  else if (usage.total.costTurns < usage.total.turns) {
    const named = [...unpricedModels].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([model, turns]) => model + ' (' + turns + ')').join(', ');
    missing.push('cost: ' + (usage.total.turns - usage.total.costTurns) + ' of ' + usage.total.turns + ' turns had no price, so cost is partial; unpriced: ' + named);
  }
  for (const root of roots) root.usage = usage.byRoot[root.activityId] ?? null;
  const ranges = [...times.values()];
  const wallMs = ranges.length ? Math.max(...ranges.map(range => range[1])) - Math.min(...ranges.map(range => range[0])) : null;

  // 10. Interruptions.
  const stopped = (...reasons) => tasks.filter(task => reasons.includes(task.stopReason)).length;
  const interruptions = {userInterrupts: stopped('user', 'interrupted'), directorStops: stopped('director_cancel'),
    cancelActorCalls: sum(assistant.map(message => message.toolCalls.filter(call => call.name === 'CancelActor').length)),
    interventions: records.filter(record => record.role === 'user' && record.inputKind === 'collaboration_interrupt').length};

  // 11. Cache behavior from the request fingerprints (details: scripts/cache-report.mjs). Per actor: pure-append share, cache-read share, miss classes.
  const cacheAnalysis = analyzeSession(dir);
  const cache = cacheAnalysis ? {recorded: true, byActor: Object.fromEntries(Object.entries(cacheAnalysis).map(([actor, {summary}]) => [actor, summary]))} : {recorded: false, byActor: {}};
  if (!cache.recorded) missing.push('cache: no requests/<actor>.fingerprints.jsonl (sessions recorded before request fingerprints, or kernel.request_fingerprints = false)');

  // dir is ~/.logox/projects/<key>/state/sessions/<id> for real runs (older runs: <project>/.logox/state/sessions/<id>); a bare session directory falls back to its id.
  const id = basename(dir);
  const data = dirname(dirname(dirname(dir)));
  const project = basename(dirname(data)) === 'projects' ? basename(data)
    : basename(data) === '.logox' ? basename(dirname(data)) : id.slice(0, 8);
  return {session: {id, project, label: project, dir, wallMs, actors, others}, roots,
    finalReports: {total: sum(roots.map(root => root.finalReports))},
    stages, toolCalls, efficiency, roundClosing: closing, roundSummaries, failures, writes, preview, messaging, automa: automaStats, usage, cache, interruptions, missing};
}

const na = 'n/a';
const costText = (entry, usage) => !usage.costRecorded || !entry.costTurns ? na : entry.cost.toFixed(4) + (usage.currencies.length === 1 && usage.currencies[0] ? ' ' + usage.currencies[0] : usage.currencies.length > 1 ? ' (mixed currencies)' : '') + (entry.costTurns < entry.turns ? ' (partial)' : '');
const pct = value => value === null ? na : Math.round(value * 100) + '%';
const num = value => value === null || value === undefined ? na : String(value);
const duration = ms => {
  if (ms === null || ms === undefined) return na;
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's';
};

/** Flattens one score into ordered [section, label, text] rows; the table merges rows with equal labels across sessions. */
export function flatten(score) {
  const rows = [];
  const add = (section, label, text) => rows.push([section, label, String(text)]);
  add('Session', 'wall time', duration(score.session.wallMs));
  add('Session', 'root tasks', score.roots.length);
  add('Final reports', 'final reports (total)', score.finalReports.total);
  for (const root of score.roots) {
    const tag = 'root #' + root.index;
    add('Final reports', tag + ' final reports', root.finalReports);
    add('Final reports', tag + ' director wakes', root.wakes);
    add('Final reports', tag + ' late wakes', root.lateWakes);
    add('Final reports', tag + ' late-wake reports', root.lateWakeReports);
    add('Final reports', tag + ' wall time', duration(root.wallMs));
  }
  for (const [actor, entry] of Object.entries(score.stages)) {
    add('Status lines', actor + ' status line share', entry.share === null ? na : pct(entry.share) + ' (' + entry.withStage + '/' + entry.turns + ')');
    add('Status lines', actor + ' distinct lines', num(entry.distinct));
  }
  for (const [actor, entry] of Object.entries(score.toolCalls)) {
    add('Tool calls', actor + ' calls/turn (tool turns)', entry.mean === null ? na : entry.mean.toFixed(2) + ' (' + (entry.meanToolTurn === null ? na : entry.meanToolTurn.toFixed(2)) + ')');
    add('Tool calls', actor + ' turns 0/1/2+ (max)', [entry.histogram['0'] ?? 0, entry.single, entry.multi].join('/') + ' of ' + entry.turns + ' (max ' + entry.max + ')');
  }
  for (const [actor, entry] of Object.entries(score.efficiency ?? {})) {
    if (!entry.turns) continue;
    add('Efficiency', actor + ' context mean / max', entry.contextMean === null ? na : entry.contextMean + ' / ' + entry.contextMax);
    add('Efficiency', actor + ' reasoning out / replayed share of input', entry.inputTurns ? entry.reasoning + ' / ' + pct(entry.replayShare) : na);
    add('Efficiency', actor + ' model wait / tool time', duration(entry.modelWaitMs) + ' / ' + duration(entry.toolMs));
    add('Efficiency', actor + ' browser calls / single streaks (longest)', entry.browserCalls + ' / ' + entry.streaks + ' (' + entry.longestStreak + ')');
    add('Efficiency', actor + ' edit-to-check cycles (median turns)', entry.cycles + ' (' + num(entry.cycleTurnsMedian) + ')');
  }
  for (const [actor, entry] of Object.entries(score.roundClosing)) {
    add('Round closing', actor + ' inline/followUp/missing/legacy', [entry.inline, entry.followUp, entry.missing, entry.legacy].join('/') + ' of ' + entry.rounds);
  }
  for (const [actor, entry] of Object.entries(score.roundSummaries)) {
    add('Round summaries', actor + ' model/runtime/failed/interrupted/reply', [entry.model, entry.runtime, entry.failed, entry.interrupted, entry.reply].join('/') + ' of ' + entry.rounds);
    add('Round summaries', actor + ' model-written share', pct(entry.modelShare));
  }
  const failures = score.failures;
  add('Failures', 'failed tasks', failures.failedTasks);
  add('Failures', 'cancelled tasks', failures.cancelledTasks);
  add('Failures', 'empty/thinking-only reply (tasks)', failures.emptyReplyFailures);
  add('Failures', 'model_error events', failures.modelErrorEvents);
  for (const [reason, count] of Object.entries(failures.byReason)) add('Failures', 'reason: ' + reason.slice(0, 44), count);
  add('Failures', 'tool errors', failures.toolErrors);
  add('Write', 'large-overwrite refusals', score.writes.refusals);
  add('Write', 'rejected-writes recorded / on disk', score.writes.savedRecorded + ' / ' + score.writes.savedOnDisk);
  add('Preview', 'server starts (background)', score.preview.serverStarts + ' (' + score.preview.backgroundStarts + ')');
  add('Preview', 'port-in-use errors', score.preview.portConflicts);
  const nav = score.preview.navigations;
  add('Preview', 'navigations file / local http / other', [nav.file, nav.localHttp, nav.otherHttp + nav.other].join(' / '));
  add('Messaging', 'SendMessage total', score.messaging.total);
  for (const [sender, entry] of Object.entries(score.messaging.bySender)) add('Messaging', sender + ' reply/inform/ask/other', [entry.reply, entry.inform, entry.ask, entry.other].join('/'));
  add('Messaging', 'messages to Logox', score.messaging.toLogox);
  add('Automa', 'dispatches / jobs / job failures', [score.automa.dispatches, score.automa.jobs, score.automa.jobFailures].join(' / '));
  add('Automa', 'dispatch errors (rejected calls)', score.automa.dispatchErrors);
  add('Automa', 'keep / continue / release', [score.automa.keep, score.automa.continue, score.automa.release].join(' / '));
  const usage = score.usage;
  for (const [label, entry] of [['', usage.total], ...Object.entries(usage.byActor).map(([actor, value]) => [actor + ' ', value])]) {
    add('Cost', label + 'tokens in / out', usage.recorded ? entry.input + ' / ' + entry.output : na);
    add('Cost', label + 'cache read / write', usage.recorded ? entry.cacheRead + ' / ' + entry.cacheWrite : na);
    add('Cost', label + 'cost', costText(entry, usage));
  }
  for (const [actor, categories] of Object.entries(usage.byActorCategory)) for (const [category, entry] of Object.entries(categories)) {
    add('Cost', actor + ' ' + category + ' in / out / cache', entry.input + ' / ' + entry.output + ' / ' + entry.cacheRead + '+' + entry.cacheWrite);
    add('Cost', actor + ' ' + category + ' cost', costText(entry, usage));
  }
  for (const root of score.roots) {
    const tag = 'root #' + root.index;
    add('Cost', tag + ' tokens in / out / cache', root.usage ? [root.usage.input, root.usage.output, root.usage.cacheRead + '+' + root.usage.cacheWrite].join(' / ') : na);
    add('Cost', tag + ' cost', root.usage ? costText(root.usage, usage) : na);
  }
  if (!score.cache.recorded) add('Cache', 'request fingerprints', na);
  for (const [actor, entry] of Object.entries(score.cache.byActor)) {
    const m = entry.misses;
    add('Cache', actor + ' pure append', entry.pairs ? pct(entry.pureAppendShare) + ' (' + entry.pureAppend + '/' + entry.pairs + ')' : na);
    add('Cache', actor + ' cache read share', pct(entry.cacheReadShare));
    add('Cache', actor + ' misses prefix/idle/fields/unexplained', [m['prefix changed'], m.idle, m['fields changed'], m.unexplained].join('/') + ' of ' + entry.requests);
  }
  add('Interruptions', 'user interrupts', score.interruptions.userInterrupts);
  add('Interruptions', 'director stops (cancelled / CancelActor)', score.interruptions.directorStops + ' / ' + score.interruptions.cancelActorCalls);
  add('Interruptions', 'director interventions', score.interruptions.interventions);
  return rows;
}

/** Renders scores as one comparison table with a column per session. */
export function renderTable(scores) {
  const labels = scores.map(score => score.session.label);
  const cells = new Map();
  scores.forEach((score, column) => {
    for (const [section, label, text] of flatten(score)) {
      const key = section + '\u0000' + label;
      if (!cells.has(key)) cells.set(key, {section, label, values: []});
      cells.get(key).values[column] = text;
    }
  });
  const rows = [...cells.values()];
  const sections = [...new Set(rows.map(row => row.section))];
  const labelWidth = Math.max(...rows.map(row => row.label.length + 2), 6);
  const widths = labels.map((label, column) => Math.max(label.length, ...rows.map(row => (row.values[column] ?? '-').length)));
  const line = (first, values) => first.padEnd(labelWidth) + '  ' + values.map((value, column) => value.padEnd(widths[column])).join('  ').trimEnd();
  const out = [line('metric', labels), '-'.repeat(labelWidth + 2 + sum(widths) + 2 * (widths.length - 1))];
  for (const section of sections) {
    out.push('[' + section + ']');
    for (const row of rows.filter(item => item.section === section)) out.push(line('  ' + row.label, labels.map((_, column) => row.values[column] ?? '-')));
  }
  out.push('');
  for (const score of scores) {
    out.push(score.session.label + ': ' + score.session.dir);
    for (const root of score.roots) out.push('  root #' + root.index + ' [' + (root.status ?? '?') + '] ' + root.prompt);
    if (score.session.others.length) out.push('  other sessions: ' + score.session.others.map(item => item.id + ' (' + item.modified.slice(0, 16) + ')').join(', '));
    for (const note of score.missing) out.push('  n/a: ' + note);
  }
  return out.join('\n');
}

/** Lists the session directories of a project: `null` when the path is itself a session directory. */
function projectSessions(path, home = homedir()) {
  const root = resolve(path);
  if (existsSync(join(root, 'director.jsonl')) || existsSync(join(root, 'tasks.json'))) return null;
  const base = sessionsCandidates(root, home).find(existsSync);
  if (!base) return null;
  return readdirSync(base, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => join(base, entry.name))
    .filter(dir => existsSync(join(dir, 'director.jsonl')) || existsSync(join(dir, 'tasks.json'))).sort();
}

/** Sums the usage of every session of a project (given as the project directory, its data folder or an older `.logox` directory); null for a session directory. */
export function projectUsage(path, home = homedir()) {
  const dirs = projectSessions(path, home);
  if (!dirs) return null;
  const sessions = dirs.map(dir => ({id: basename(dir), usage: scoreSession(dir).usage}));
  const total = {turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costTurns: 0};
  const currencies = [];
  for (const {usage} of sessions) {
    for (const key of Object.keys(total)) total[key] += usage.total[key];
    for (const currency of usage.currencies) if (!currencies.includes(currency)) currencies.push(currency);
  }
  const recorded = sessions.filter(item => item.usage.recorded).length;
  return {sessions, recorded, total, currencies, costRecorded: sessions.some(item => item.usage.costRecorded)};
}

function renderProject(project) {
  const lines = ['', '[Project total] ' + project.sessions.length + ' sessions, ' + project.recorded + ' with usage data'];
  const shape = {costRecorded: project.costRecorded, currencies: project.currencies};
  const text = (entry, recorded) => recorded ? 'in ' + entry.input + ' / out ' + entry.output + ' / cache ' + entry.cacheRead + '+' + entry.cacheWrite + ' / cost ' + costText(entry, shape) : na;
  lines.push('  total  ' + text(project.total, project.recorded > 0));
  for (const item of project.sessions) lines.push('  ' + item.id + '  ' + text(item.usage.total, item.usage.recorded));
  if (project.recorded < project.sessions.length) lines.push('  n/a: ' + (project.sessions.length - project.recorded) + ' sessions predate turn usage persistence; totals cover the others only');
  return lines.join('\n');
}

export function main(argv) {
  const paths = argv.filter(arg => !arg.startsWith('--'));
  if (!paths.length || argv.includes('--help')) {
    console.error('Usage: node scripts/score-session.mjs <path> [<path> ...] [--json]\n  <path>: a session directory, a project directory or its data folder (~/.logox/projects/<key>), or an older project .logox directory (newest session).');
    return paths.length ? 0 : 2;
  }
  const scores = paths.map(path => {const {dir, others} = resolveSession(path); return scoreSession(dir, {others});});
  const projects = paths.map(path => projectUsage(path));
  if (argv.includes('--json')) {
    const out = scores.map((score, index) => projects[index] ? {...score, project: projects[index]} : score);
    console.log(JSON.stringify(out.length === 1 ? out[0] : out, null, 2));
  } else {
    console.log(renderTable(scores) + projects.map(project => project ? renderProject(project) : '').join(''));
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {process.exitCode = main(process.argv.slice(2));} catch (error) {console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;}
}
