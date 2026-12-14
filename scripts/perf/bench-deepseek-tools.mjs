// Build first. Default: offline assertions. --live spends DeepSeek API credits.
// --read-only hides Script (12 cases). Otherwise all 24 cases see the same two tools.
// Reuse --session ID to resume. --report --session ID reads live results without credentials.
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {Agent, fetch} from 'undici';
import {getActorScratchpadDir} from '../../dist/src/kernel/scratchpad.js';
import {runWorker} from '../../dist/src/kernel/worker-run.js';
import {PermissionEngine} from '../../dist/src/permissions/engine.js';
import {AuthStorage} from '../../dist/src/providers/auth.js';
import {createProvider} from '../../dist/src/providers/http.js';
import {Tools, executeScript, schemas} from '../../dist/src/tools/index.js';
import {ToolRegistry} from '../../dist/src/tools/registry.js';

const model = 'deepseek-flash', baseUrl = 'https://api.deepseek.com';
const {values: {live, session = randomUUID(), smoke, report, 'read-only': readOnly}} = parseArgs({options: {
  live: {type: 'boolean'}, session: {type: 'string'}, smoke: {type: 'boolean'}, 'read-only': {type: 'boolean'}, report: {type: 'boolean'},
}});
assert.match(session, /^[a-zA-Z0-9_-]{1,80}$/);
const root = getActorScratchpadDir(process.cwd(), session, 'logox');
const log = join(root, (live || report ? 'deepseek' : 'offline') + (readOnly ? '-read' : '') + '.jsonl');
const policy = {
  free: 'Choose whichever available tool best fits the task.',
  native: 'Use only direct Read calls.',
  script: 'Use Script with tools.Read for all file access. Return only the extracted codes from Script.',
};
const instructions = 'Only the supplied files are accessible. Use the exact relative filenames. ' +
  (readOnly ? '' : 'Inside Script only tools.Read is available. ') +
  'Return the release codes in file order as a comma-separated list, with no other text.';
const modes = Object.keys(policy);
const plan = [];
for (let round = 0; round < 3; round++) {
  for (const task of ['small', 'large']) {
    if (readOnly) plan.push({round, task, mode: 'native'});
    else for (let i = 0; i < 3; i++) plan.push({round, task, mode: modes[(round + i) % 3]});
  }
  for (const task of ['manifest', 'retry']) plan.push({round, task, mode: 'native'});
}

function officialProvider(key, dispatcher) {
  return createProvider({kind: 'openai_compat', baseUrl, model, key, temperature: 0, timeoutMs: 45000,
    maxTokens: 1536, thinkingProtocol: 'deepseek', thinkingControl: true}, async (url, init) => {
    const body = JSON.parse(init.body);
    if (url !== baseUrl + '/chat/completions' || init.method !== 'POST' || body.model !== model ||
        body.parallel_tool_calls === false || body.thinking?.type !== 'enabled') throw Error('Unexpected provider request');
    const response = await fetch(url, {...init, dispatcher, redirect: 'error'}).catch(error => {
      console.error('Direct connection failed', error.cause?.code);
      throw error;
    });
    if (!response.ok) console.error('DeepSeek HTTP', response.status);
    return response;
  });
}

async function fixture(round, task) {
  const dir = join(root, (live ? 'live-' : 'offline-') + round + '-' + task);
  await mkdir(dir, {recursive: true});
  const names = [], codes = [];
  for (let i = 0; i < 4; i++) {
    const hash = createHash('sha256').update([session, round, task, i].join('/')).digest('hex');
    const name = (task === 'manifest' ? hash.slice(0, 10) : 'part-' + i) + '.txt';
    const code = hash.slice(-8);
    const lines = Array.from({length: task === 'large' ? 90 : 2}, (_, j) => 'component ' + j + ' passed all standard quality checks');
    lines.splice(1 + (i + 1) * Math.floor(lines.length / 5), 0, 'release_code=' + code);
    await writeFile(join(dir, name), lines.join('\n'));
    names.push(name);
    codes.push(code);
  }
  if (task === 'manifest') await writeFile(join(dir, 'manifest.txt'), names.join('\n'));
  return {dir, names, codes};
}

function offlineProvider({names, codes}, task, mode) {
  let turn = 0;
  return {async respond({messages}) {
    const first = turn++ === 0;
    const paths = first ? task === 'manifest' ? ['manifest.txt'] : names :
      turn === 2 && task === 'manifest' ? names : turn === 2 && task === 'retry' ? [names[1]] : [];
    const toolCalls = mode === 'script' && first ? [{id: 'script', name: 'Script', arguments: JSON.stringify({
      description: 'Collect release codes',
      code: 'return Promise.all(' + JSON.stringify(names) + '.map(async file_path => (await tools.Read({file_path})).text.match(/release_code=(\\w+)/)[1]))',
    })}] : paths.map(file_path => ({id: randomUUID(), name: 'Read', arguments: JSON.stringify({file_path})}));
    if (!toolCalls.length) {
      const evidence = messages.filter(m => m.role === 'tool' && !m.isError);
      assert.ok(codes.every(code => evidence.some(m => m.text.includes(code))));
    }
    return {message: {role: 'assistant', text: toolCalls.length ? '' : codes.join(','), toolCalls},
      stop: toolCalls.length ? 'tools' : 'complete'};
  }};
}

function parseInput(schema, call) {
  try {return schema.parse(JSON.parse(call.arguments));} catch {return undefined;}
}

async function probe(spec, data, provider) {
  const {task, mode} = spec, {dir, names, codes} = data;
  const id = randomUUID(), signal = AbortSignal.timeout(120000);
  const registry = new ToolRegistry(dir, dir, undefined, true);
  const tools = new Tools(dir, undefined, new PermissionEngine(dir, 'default'), {home: dir});
  tools.setRegistry(registry);
  const actor = {sessionId: id, ownerId: 'logox', activityId: id, history: [], signal, report() {}, say() {},
    async record() {}, async ask() {throw Error('Unexpected question');}, async permission() {return false;}};
  const dependent = task === 'manifest';
  const target = dependent ? 'the files listed in manifest.txt' : names.join(', ');
  const turns = [], reads = [], results = [];
  let active = 0, peak = 0, injected = false, manifestTurn = 0, premature = false;
  const denied = {text: 'Only Read of supplied files is allowed.', isError: true, disposition: 'denied'};
  async function read(call, context) {
    if (call.name !== 'Read') return denied;
    const name = parseInput(schemas.Read, call)?.file_path;
    const index = names.indexOf(name);
    const manifest = dependent && name === 'manifest.txt';
    if (dependent && !manifest && !manifestTurn) premature = true;
    if (!manifest && index < 0) return denied;
    const event = {turn: turns.length, file: manifest ? 'manifest' : index, ok: false};
    reads.push(event);
    if (task === 'retry' && index === 1 && !injected) {
      injected = true;
      return {text: 'Transient read failure. Retry this file.', isError: true};
    }
    peak = Math.max(peak, ++active);
    try {
      const result = await tools.execute(call, context);
      event.ok = !result.isError;
      if (manifest && event.ok) manifestTurn = turns.length;
      return result;
    } finally {active--;}
  }
  const start = performance.now();
  const end = await runWorker({
    provider: provider ?? offlineProvider(data, task, mode), model, signal, sessionId: id, workerId: 'logox', cwd: dir,
    system: 'Run ' + id + '. ' + instructions + ' ' + policy[mode],
    messages: [{role: 'user', text: 'Find the release_code in each of ' + target + '.'}],
    tools: registry.getToolsForActor('logox').filter(t => t.name === 'Read' || !readOnly && t.name === 'Script'),
    cacheKey: id, retries: 0, maxTurns: 6, maxTokens: 1536, concurrency: 4, readOnly: c => c.name === 'Read',
    terminal: {name: 'Finish', reminder: 'Provide the codes.', plain: text => text,
      settle: () => ({ok: false, text: 'Reply with plain text.'})},
    onUsage(turn) {
      const usage = turn.usage;
      if (live && (!usage?.input || usage.estimated || usage.cacheRead === undefined)) throw Error('Missing API usage');
      turns.push({calls: (turn.message.toolCalls ?? []).map(c => ['Read', 'Script'].includes(c.name) ? c.name : 'other'),
        input: usage?.input, cached: usage?.cacheRead, output: usage?.output, reasoning: usage?.reasoning});
    },
    async executeCall(call) {
      if (call.name === 'Read' && mode !== 'script') return read(call, actor);
      if (call.name !== 'Script' || mode === 'native') return denied;
      const args = parseInput(schemas.Script, call);
      return args ? executeScript({...args, timeout: 6}, dir, actor, read) : {text: 'Invalid Script input.', isError: true};
    },
    onResult(call, result, text) {results.push({error: !!result.isError, chars: text.length});},
  });
  const correct = end.kind === 'finished' && end.value.replace(/\s/g, '') === codes.join(',') &&
    names.every((_, i) => reads.some(r => r.file === i && r.ok));
  const ordered = !dependent || correct && !!manifestTurn && !premature && reads.every(r => r.file === 'manifest' || r.turn > manifestTurn);
  const selective = task !== 'retry' || injected && reads.length === 5 && reads.some(r => r.file === 1 && r.ok && r.turn > reads.find(x => x.file === 1).turn);
  return {...spec, ms: Math.round(performance.now() - start), correct, ordered, selective, peak, turns, reads, results};
}

function summarize(rows) {
  const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
  const groups = Object.groupBy(rows, row => row.task + '/' + row.mode);
  console.table(Object.entries(groups).map(([group, cases]) => {
    const turns = cases.flatMap(r => r.turns);
    const first = cases.map(r => r.turns[0]);
    const times = cases.map(r => r.ms).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    return {group, total: cases.length, correct: cases.filter(r => r.correct).length,
      firstMultiRead: first.filter(t => t.calls.filter(name => name === 'Read').length > 1).length,
      firstScript: first.filter(t => t.calls[0] === 'Script').length,
      peak: Math.max(...cases.map(r => r.peak)), reads: cases.flatMap(r => r.reads).length,
      medianMs: (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2, requests: turns.length,
      firstInput: sum(first, 'input'), firstCached: sum(first, 'cached'),
      input: sum(turns, 'input'), cached: sum(turns, 'cached'), output: sum(turns, 'output')};
  }));
}

if (!report) await mkdir(root, {recursive: true});
console.log('Results', log);
const rows = (await readFile(log, 'utf8').catch(e => {if (!report && e.code === 'ENOENT') return ''; throw e;}))
  .split('\n').filter(Boolean).map(row => JSON.parse(row));
if (report) {
  summarize(rows);
  process.exitCode = rows.length === plan.length ? 0 : 1;
} else await run();

async function run() {
  const done = new Set(rows.map(row => row.index));
  const dispatcher = new Agent();
  try {
    const key = live && (process.env.DEEPSEEK_API_KEY || await new AuthStorage().key('deepseek'));
    if (live && !key) throw Error('Official DeepSeek key unavailable');
    const provider = live ? officialProvider(key, dispatcher) : undefined;
    const fixtures = new Map();
    for (const [index, spec] of plan.entries()) {
      if (done.has(index) || smoke && index > 0) continue;
      const group = spec.round + spec.task;
      if (!fixtures.has(group)) fixtures.set(group, await fixture(spec.round, spec.task));
      console.log(index + 1 + '/' + plan.length, spec.task, spec.mode);
      const result = await probe(spec, fixtures.get(group), provider);
      if (!live) {
        assert.ok(result.correct && result.ordered && result.selective && result.peak > 1);
        assert.ok(result.results.filter(r => r.error).length === Number(spec.task === 'retry'));
      }
      rows.push({index, ...result});
      await appendFile(log, JSON.stringify(rows.at(-1)) + '\n');
      console.log('correct', result.correct, 'width', result.peak, 'turns', result.turns.length, 'ms', result.ms);
    }
    if (live) summarize(rows);
    console.log('Probe complete');
  } catch (error) {
    if (!live) throw error;
    console.error('Probe stopped', error.name, error.category ?? '', error.cause?.code ?? '',
      /^(Official DeepSeek key unavailable|Missing API usage|Unexpected provider request)$/.test(error.message) ? error.message : '');
    process.exitCode = 1;
  } finally {await dispatcher.close();}
}
