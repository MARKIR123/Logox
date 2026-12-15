import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {basename, join} from 'node:path';
import {seedActorProfiles} from '../src/actors/profiles.js';
import {HEADLESS_ANSWER, HEADLESS_DENIAL, HEADLESS_HELP, HEADLESS_NO_MODEL, isHeadlessArgv, runHeadless, type HeadlessIo} from '../src/headless.js';
import {REASONING_CUTOFF_ERROR, REASONING_CUTOFF_REMINDER} from '../src/prompts/runtime/recovery.js';
import {finalizingProvider} from './runtime-fixture.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {waitFor} from './wait-for.js';

const CONFIG = '[provider]\nmodel = "fixture"\ncontext_window = 131072\n\n[kernel]\nmax_retries = 0\n';
const reply = (text: string, usage?: ModelTurn['usage']): ModelTurn => ({stop: 'complete', message: {role: 'assistant', text}, ...(usage ? {usage} : {})});
const calls = (...items: {name: string; arguments: unknown}[]): ModelTurn => ({stop: 'tools',
  message: {role: 'assistant', text: '', toolCalls: items.map((item, index) => ({id: item.name.toLowerCase() + '-' + index, name: item.name, arguments: JSON.stringify(item.arguments)}))}});
const firstUser = (request: ModelRequest) => request.messages.find(message => message.role === 'user')?.text ?? '';
const answered = (request: ModelRequest) => request.messages.some(message => message.role === 'tool');

async function root(config = CONFIG) {
  const dir = await mkdtemp(join(tmpdir(), 'logox-test-headless-'));
  await mkdir(join(dir, '.logox'), {recursive: true});
  await writeFile(join(dir, '.logox', 'config.toml'), config);
  return dir;
}
function harness(dir: string, provider: Provider | undefined, extra: Partial<HeadlessIo> = {}) {
  const out: string[] = [], err: string[] = [], signals = new EventEmitter();
  const io = {cwd: dir, env: {}, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), signals: signals as unknown as HeadlessIo['signals'],
    ...(provider ? {provider: finalizingProvider(provider)} : {}), resourceOptions: {home: dir, boundary: dir}, authPath: join(dir, 'auth.json'), ...extra} as HeadlessIo;
  return {io, out, err, signals, stdout: () => out.join(''), stderr: () => err.join('')};
}
const exists = (path: string) => access(path).then(() => true, () => false);

test('text output is only the final reply of the Director; the session id goes to stderr', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    const h = harness(dir, {respond: async () => reply('All done.')});
    assert.equal(await runHeadless(['-p', 'say hello'], h.io), 0);
    assert.equal(h.stdout(), 'All done.\n');
    assert.match(h.stderr(), /^Session [0-9a-f-]{36}\n/);
    assert.doesNotMatch(h.stdout(), /\x1b\[/, 'no terminal control sequences on stdout');
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('json output carries status, final text, actor counts and usage, and the session id still goes to stderr', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    const h = harness(dir, {respond: async () => reply('Hello there.', {input: 10, output: 5})});
    assert.equal(await runHeadless(['--print', 'greet', '--output', 'json'], h.io), 0);
    const report = JSON.parse(h.stdout());
    assert.equal(report.version, 1); assert.equal(report.status, 'completed'); assert.equal(report.final, 'Hello there.');
    assert.equal(report.reasoningCutoffs, 0);
    assert.equal(h.stderr().trim().replace(/^Session /, ''), report.sessionId);
    assert.deepEqual(report.actors.logox.tasks, 1); assert.equal(report.actors.logox.toolCalls, 0);
    assert.deepEqual(report.automa, {jobs: 0, done: 0, blocked: 0, failed: 0});
    assert.deepEqual(report.delegations, [], 'nothing was delegated');
    assert.ok(report.durationMs >= 0); assert.deepEqual(report.errors, []); assert.deepEqual(report.changedFiles, []);
    assert.ok(report.usage.inputTokens >= 10 && report.usage.outputTokens >= 5, JSON.stringify(report.usage));
    assert.ok(report.usage.byActor.logox.inputTokens >= 10); assert.ok(report.usage.byCategory.task.outputTokens >= 5);
    for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'costUsd']) assert.ok(key in report.usage, key);
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('the Director retains all reasoning cuts and headless fails after the third', {timeout: 30_000}, async () => {
  const dir = await root(CONFIG.replace('[provider]', '[provider]\nreasoning_soft_cap = 6'));
  try {
    const seen: ModelRequest[] = [];
    const h = harness(dir, {async respond(request, emit, signal) {
      seen.push(structuredClone(request));
      emit({kind: 'reasoning', text: String(seen.length).repeat(24)});
      assert.equal(signal.aborted, true);
      signal.throwIfAborted();
      return reply('Unexpected completion.');
    }});
    assert.equal(await runHeadless(['-p', 'Inspect the project', '--output', 'json'], h.io), 1, h.stdout());
    const report = JSON.parse(h.stdout());
    assert.equal(report.status, 'failed');
    assert.equal(report.final, '');
    assert.equal(report.reasoningCutoffs, 3);
    assert.ok(report.errors.some((error: string) => error.includes(REASONING_CUTOFF_ERROR)));
    assert.equal(seen.length, 3);
    assert.equal(seen[1]!.messages.at(-1)?.role, 'assistant');
    assert.equal(seen[2]!.messages.at(-1)?.text, REASONING_CUTOFF_REMINDER);
    assert.deepEqual(seen[2]!.messages.flatMap(message =>
      message.role === 'assistant' && message.reasoningCutoff ? [message.reasoning] : []), ['1'.repeat(24), '2'.repeat(24)]);
  } finally {await rm(dir, {recursive: true, force: true});}
});

for (const cutCount of [2, 3] as const) test(`Automa replays reasoning and records ${cutCount} cuts in headless mode`, {timeout: 30_000}, async () => {
  const dir = await root('[provider]\nname = "alpha"\nmodel = "worker-model"\nreasoning_soft_cap = 0\n\n' +
    '[providers.alpha]\nbase_url = "http://127.0.0.1:7777/v1"\n\n' +
    '[models."alpha/worker-model"]\ncontext_window = 64000\nreasoning_soft_cap = 6\n\n[kernel]\nmax_retries = 0\n');
  try {
    const seen: Array<{messages: Array<{role: string; content: string}>; reasoning_effort?: string}> = [];
    const fetcher: typeof fetch = async (_url, init) => {
      seen.push(JSON.parse(String(init?.body)));
      const cut = seen.length <= cutCount;
      const delta = cut ? {reasoning_content: String(seen.length).repeat(24)}
        : {tool_calls: [{index: 0, id: 'finished', type: 'function', function: {name: 'Finish', arguments: '{"status":"done","summary":"Checked."}'}}]};
      return new Response('data: ' + JSON.stringify({choices: [{index: 0, delta, finish_reason: cut ? null : 'tool_calls'}]}) +
        '\n\ndata: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
    };
    const h = harness(dir, {async respond(request) {
      return answered(request) ? reply('Checked.') : calls({name: 'Automa', arguments: {jobs: [{brief: 'Check the workspace'}]}});
    }}, {fetcher});
    assert.equal(await runHeadless(['-p', 'Check the workspace', '--output', 'json', '--permission-mode', 'creative'], h.io), 0, h.stderr());
    const report = JSON.parse(h.stdout());
    assert.equal(report.reasoningCutoffs, cutCount);
    assert.equal(report.automa.done, Number(cutCount === 2));
    assert.equal(report.automa.failed, Number(cutCount === 3));
    if (cutCount === 3) assert.ok(JSON.stringify(report.delegations).includes(REASONING_CUTOFF_ERROR));
    assert.equal(seen.length, 3);
    assert.deepEqual(seen[1]!.messages.slice(0, -1), seen[0]!.messages);
    assert.deepEqual(seen[2]!.messages.slice(0, -2), seen[1]!.messages);
    assert.deepEqual(seen[1]!.messages.at(-1), {role: 'assistant', content: '', reasoning_content: '1'.repeat(24)});
    assert.deepEqual(seen[2]!.messages.at(-2), {role: 'assistant', content: '', reasoning_content: '2'.repeat(24)});
    assert.ok(seen[2]!.messages.at(-1)?.content.includes(REASONING_CUTOFF_REMINDER));
    assert.ok(seen.every(request => request.reasoning_effort === seen[0]!.reasoning_effort));
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('the CLI waits for a dispatched companion and an Automa job and reports both in json', {timeout: 90000}, async () => {
  const dir = await root('[provider]\nname = "alpha"\nmodel = "session-model"\n\n[providers.alpha]\nbase_url = "http://127.0.0.1:7777/v1"\n\n' +
    '[models."alpha/session-model"]\ncontext_window = 64000\n\n[models."alpha/session-model".prices]\ninput = 2\noutput = 4\ncache_read = 0.2\n\n[kernel]\nmax_retries = 0\n');
  try {
    await writeFile(join(dir, 'notes.txt'), 'the answer is 42\n');
    let workerRequests = 0, actorRequests = 0;
    const sse = (chunk: unknown) => 'data: ' + JSON.stringify(chunk) + '\n\n';
    const fetcher: typeof fetch = async () => {
      const first = workerRequests++ === 0;
      const delta = {tool_calls: [{index: 0, id: 'w' + workerRequests, type: 'function', function: first ? {name: 'Read', arguments: JSON.stringify({file_path: 'notes.txt'})}
        : {name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'the answer is 42', evidence: ['notes.txt:1']})}}]};
      return new Response(sse({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]}) + sse({choices: [], usage: {prompt_tokens: 100, completion_tokens: 7,
        prompt_tokens_details: {cached_tokens: 10}, completion_tokens_details: {reasoning_tokens: 2}}}) + 'data: [DONE]\n\n',
        {status: 200, headers: {'content-type': 'text/event-stream'}});
    };
    const provider: Provider = {async respond(request) {
      actorRequests++;
      if (firstUser(request).includes('child work')) {await new Promise(resolve => setTimeout(resolve, 300)); return reply('child done', {input: 50, output: 4});}
      const text = request.messages.map(message => message.text).join('\n');
      if (text.includes('child done')) return reply('Everything is finished.', {input: 300, output: 10});
      if (answered(request)) return reply('Dispatched; waiting for the reports.', {input: 200, output: 8});
      return calls({name: 'Actor', arguments: {tasks: [{ownerId: 'kalon', prompt: 'child work', title: 'Child'}]}},
        {name: 'Automa', arguments: {jobs: [{title: 'Find the answer', name: 'answer-scout', brief: 'Find the answer in notes.txt', scope: 'exact'}]}});
    }};
    const h = harness(dir, provider, {fetcher, env: {}});
    assert.equal(await runHeadless(['-p', 'go', '--output', 'json', '--model', 'session-model', '--provider', 'alpha', '--permission-mode', 'creative'], h.io), 0, h.stderr());
    const report = JSON.parse(h.stdout());
    assert.equal(report.status, 'completed', h.stdout());
    assert.equal(report.final, 'Everything is finished.');
    assert.equal(report.actors.kalon.tasks, 1);
    assert.ok(report.actors.logox.tasks >= 2, 'the Director ran again when the report arrived');
    assert.equal(report.automa.jobs, 1, JSON.stringify(report.automa));
    assert.equal(report.automa.done + report.automa.blocked + report.automa.failed, 1, 'the job had ended before the run did');
    assert.equal(report.usage.automa.dispatches, 1);
    assert.equal(report.usage.automa.jobs, 1);
    assert.deepEqual(report.usage.automa.jobsByRoute, {read: 1, code: 0, vision: 0});
    assert.deepEqual(report.usage.automa.worker, {requests: 2, inputTokens: 200, outputTokens: 14, reasoningTokens: 4, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: 0.00042});
    assert.deepEqual(report.usage.automa.worker, report.usage.byCategory.automa);
    assert.equal(report.usage.requests, actorRequests + workerRequests, 'includes assistant tool calls without usage');
    assert.equal(report.usage.byCategory.task.requests, actorRequests);
    assert.equal(report.usage.byActor.logox.requests + report.usage.byActor.kalon.requests, report.usage.requests);
    assert.equal(report.usage.byActor.logox.reasoningTokens, report.usage.reasoningTokens);
    assert.equal(report.usage.byActor.kalon.reasoningTokens, undefined);
    assert.equal(report.usage.automa.dispatcherInputTokensByActor.kalon, 50);
    assert.ok(report.usage.automa.dispatcherInputTokensByActor.logox >= 300);
    assert.equal(report.usage.byActor.logox.inputTokens - report.usage.automa.worker.inputTokens, report.usage.automa.dispatcherInputTokensByActor.logox);
    // The delegation record of the run: the companion and the worker, each with how it ended.
    const child = report.delegations.find((item: {owner: string}) => item.owner === 'kalon');
    assert.deepEqual({kind: child.kind, title: child.title, status: child.status, stopReason: child.stopReason, blockedBy: child.blockedBy}, {kind: 'actor', title: 'Child', status: 'completed', stopReason: 'completed', blockedBy: []});
    assert.equal(typeof child.parentId, 'string'); assert.ok(child.durationMs >= 0); assert.ok(child.costUsd === null || typeof child.costUsd === 'number');
    assert.equal(child.result.summary.length > 0, true); assert.deepEqual(child.result.notVerified, []);
    const worker = report.delegations.find((item: {kind: string}) => item.kind === 'automa');
    assert.match(worker.id, /^[A-Z]\d+$/); assert.equal(worker.title, 'Find the answer'); assert.equal(worker.name, 'answer-scout', 'the worker name reaches the delegations JSON'); assert.equal(child.name, undefined); assert.equal(worker.status, 'done'); assert.equal(worker.stopReason, 'completed');
    assert.equal(worker.route, 'read'); assert.equal(worker.parentId !== null, true); assert.equal(worker.result.summary, 'the answer is 42');
    assert.equal(report.delegations.length, 2);
  } finally {await rm(dir, {recursive: true, force: true});}
});

/** The model names the file relative to the project, as it normally does; the test dir has an 8.3 short name on Windows. */
const writer = (file: string) => {
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    requests.push(structuredClone(request));
    return answered(request) ? reply('Finished.') : calls({name: 'Write', arguments: {file_path: basename(file), content: 'hello\n'}});
  }};
  return {provider, requests};
};

test('a permission request that would ask is denied with the headless reason; --permission-mode auto lets it proceed and is not saved', {timeout: 90000}, async () => {
  const dir = await root();
  try {
    const file = join(dir, 'out.txt');
    const denied = writer(file), h = harness(dir, denied.provider);
    assert.equal(await runHeadless(['-p', 'write the file', '--permission-mode', 'default'], h.io), 0);
    assert.equal(await exists(file), false, 'a denied write did not happen');
    assert.ok(denied.requests.some(request => JSON.stringify(request.messages).includes(HEADLESS_DENIAL)), 'the model was told why');
    const allowed = writer(file), second = harness(dir, allowed.provider);
    assert.equal(await runHeadless(['-p', 'write the file', '--permission-mode', 'auto', '--output', 'json'], second.io), 0);
    assert.equal(await readFile(file, 'utf8'), 'hello\n');
    assert.deepEqual(JSON.parse(second.stdout()).changedFiles, ['out.txt']);
    assert.equal(await exists(join(dir, '.logox', 'permission-mode.json')), false, 'the mode of one run is never saved');
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('--dangerously-skip-permissions lets a default-mode write proceed unasked, tells the model, and seeds no bulletin', {timeout: 90000}, async () => {
  const dir = await root();
  try {
    const file = join(dir, 'out.txt');
    const allowed = writer(file), h = harness(dir, allowed.provider);
    assert.equal(await runHeadless(['-p', 'write the file', '--permission-mode', 'default', '--dangerously-skip-permissions'], h.io), 0, h.stderr());
    assert.equal(await readFile(file, 'utf8'), 'hello\n');
    assert.ok(!allowed.requests.some(request => JSON.stringify(request.messages).includes(HEADLESS_DENIAL)), 'nothing was denied');
    assert.ok(allowed.requests.some(request => JSON.stringify(request).includes('disposable sandbox')), 'the environment names the unrestricted run');
    assert.equal(await exists(join(dir, '.logox', 'bulletin.md')), false, 'a headless run seeds no bulletin');
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('AskUserQuestion is answered with the headless text and the run goes on', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    const requests: ModelRequest[] = [];
    const question = {header: 'Choice', question: 'Which option?', options: [{label: 'A', description: 'first'}, {label: 'B', description: 'second'}]};
    const h = harness(dir, {async respond(request) {
      requests.push(structuredClone(request));
      return answered(request) ? reply('I assumed A.') : calls({name: 'AskUserQuestion', arguments: {questions: [question]}});
    }});
    assert.equal(await runHeadless(['-p', 'decide'], h.io), 0);
    assert.equal(h.stdout(), 'I assumed A.\n');
    assert.ok(requests.some(request => JSON.stringify(request.messages).includes(HEADLESS_ANSWER)));
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('--timeout cancels the work, settles, reports status timeout and exits 2', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    const h = harness(dir, {async respond(_request, _delta, signal) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      signal.throwIfAborted();
      return reply('never');
    }});
    assert.equal(await runHeadless(['-p', 'take forever', '--timeout', '0.02', '--output', 'json'], h.io), 2);
    const report = JSON.parse(h.stdout());
    assert.equal(report.status, 'timeout');
    assert.ok(report.durationMs < 30000);
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('SIGINT cancels, settles and exits 2 with status cancelled', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    let started!: () => void; const running = new Promise<void>(resolve => {started = resolve;});
    const h = harness(dir, {async respond(_request, _delta, signal) {
      started();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      signal.throwIfAborted();
      return reply('never');
    }});
    const done = runHeadless(['-p', 'take forever', '--output', 'json'], h.io);
    await running; h.signals.emit('SIGINT');
    assert.equal(await done, 2);
    assert.equal(JSON.parse(h.stdout()).status, 'cancelled');
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('the task can come from stdin or from a file; --verbose writes progress to stderr only', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    const seen: string[] = [];
    const provider: Provider = {async respond(request) {seen.push(firstUser(request)); return reply('Got it.');}};
    const piped = harness(dir, provider, {stdin: async () => 'task from stdin\n'});
    assert.equal(await runHeadless(['-p', '-', '--verbose'], piped.io), 0);
    assert.equal(piped.stdout(), 'Got it.\n');
    assert.match(piped.stderr(), /\[00:0\d\] Logox · .* · (queued|running|completed)/, piped.stderr());
    await writeFile(join(dir, 'task.md'), 'task from a file');
    const filed = harness(dir, provider);
    assert.equal(await runHeadless(['--task-file', join(dir, 'task.md')], filed.io), 0);
    assert.ok(seen.some(text => text.includes('task from stdin')) && seen.some(text => text.includes('task from a file')), JSON.stringify(seen));
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('setup errors exit 3: no model, bad flags, unreadable task file, empty task', {timeout: 60000}, async () => {
  const dir = await root('');
  try {
    const noModel = harness(dir, undefined);
    assert.equal(await runHeadless(['-p', 'anything'], noModel.io), 3);
    assert.equal(noModel.stderr().trim(), HEADLESS_NO_MODEL); assert.equal(noModel.stdout(), '');
    const provider: Provider = {respond: async () => reply('x')};
    for (const argv of [['-p', 'x', '--output', 'xml'], ['-p', 'x', '--timeout', 'soon'], ['-p', 'x', '--permission-mode', 'wild'], ['-p', 'x', '--task-file', 'y'], ['-p', 'x', '--nope'],
      ['--task-file', join(dir, 'missing.md')], ['-p', '  ']]) {
      const h = harness(dir, provider);
      assert.equal(await runHeadless(argv, h.io), 3, argv.join(' '));
      assert.equal(h.stdout(), '');
    }
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('argument detection and help text', () => {
  assert.equal(isHeadlessArgv(['-p', 'x']), true); assert.equal(isHeadlessArgv(['--print=x']), true); assert.equal(isHeadlessArgv(['--task-file', 'a']), true);
  assert.equal(isHeadlessArgv(['--resume']), false); assert.equal(isHeadlessArgv(['-p', 'x', '--help']), false);
  assert.match(HEADLESS_HELP, /--timeout <minutes>/);
});

for (const mode of ['explicit', 'promoted'] as const) test(`the CLI exits and an ${mode === 'explicit' ? 'explicitly started' : 'automatically promoted'} background service still responds`, {timeout: 90000}, async () => {
  const dir = await root();
  const shellArgs = JSON.stringify({command: 'node service.cjs', ...(mode === 'explicit' ? {run_in_background: true} : {})});
  let requests = 0;
  let shellReceipt = '';
  const server = createServer((request, response) => {
    request.setEncoding('utf8');
    let input = '';
    request.on('data', chunk => {input += chunk;});
    request.on('end', () => {
      const first = requests++ === 0;
      if (!first) shellReceipt = (JSON.parse(input).messages as {role: string; content?: string}[])
        .find(message => message.role === 'tool')?.content ?? '';
      const delta = first ? {tool_calls: [{index: 0, id: 'service', type: 'function', function: {name: 'Shell', arguments: shellArgs}}]}
        : {content: 'Service started.'};
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.end('data: ' + JSON.stringify({choices: [{index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop'}]}) + '\n\n' +
        'data: ' + JSON.stringify({choices: [], usage: {prompt_tokens: 12, completion_tokens: 3}}) + '\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await seedActorProfiles(dir);
    // Saved cursor preferences must never prefix the JSON stream with terminal escapes.
    await writeFile(join(dir, '.logox', 'ui-preferences.json'), JSON.stringify({cursor: 'Bar |'}));
    await writeFile(join(dir, 'service.cjs'), `
      const {writeFileSync} = require('node:fs');
      const {createServer} = require('node:http');
      const server = createServer((_request, response) => {
        console.log('service still running');
        response.setHeader('Connection', 'close');
        response.end('service still running');
        server.close();
      });
      server.listen(0, '127.0.0.1', () => writeFileSync('service-port', String(server.address().port)));
      setTimeout(() => server.close(), 15000).unref();
    `);
    const port = (server.address() as {port: number}).port;
    await writeFile(join(dir, '.logox', 'config.toml'), `[provider]\nname = "local"\nmodel = "fixture"\ncontext_window = 131072\n\n[providers.local]\nbase_url = "http://127.0.0.1:${port}/v1"\n\n[kernel]\nmax_retries = 0\nshell_auto_background_seconds = 0.25\n`);
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const result = await new Promise<{code: number | null; out: string; err: string}>(resolve => {
      const child = spawn(process.execPath, [cli, '-p', 'start a service', '--output', 'json', '--dangerously-skip-permissions', '--timeout', '0.15'],
        {cwd: dir, env: {...process.env, HOME: dir, USERPROFILE: dir}});
      let out = '', err = '';
      child.stdout.on('data', chunk => {out += chunk;}); child.stderr.on('data', chunk => {err += chunk;});
      child.on('close', code => resolve({code, out, err}));
    });
    assert.equal(result.code, 0, result.err + result.out);
    assert.doesNotMatch(result.out, /\x1b/);
    const report = JSON.parse(result.out);
    assert.equal(report.status, 'completed'); assert.equal(report.final, 'Service started.');
    assert.equal(report.actors.logox.toolCalls, 1);
    assert.equal(report.usage.requests, requests);
    assert.match(shellReceipt, mode === 'explicit' ? /Background job job-\d+/ : /moved to background job job-\d+/);
    assert.match(shellReceipt, /Read once with ShellJob and omit wait to confirm startup/);
    const log = /Full output is written to (.+)\./.exec(shellReceipt)?.[1];
    assert.ok(log, shellReceipt);
    const servicePort = await waitFor(() => readFile(join(dir, 'service-port'), 'utf8').catch(() => ''), value => /^\d+$/.test(value), {label: 'service port'});
    const probe = await fetch(`http://127.0.0.1:${servicePort}`, {signal: AbortSignal.timeout(3000)});
    assert.equal(probe.status, 200);
    assert.equal(await probe.text(), 'service still running');
    await waitFor(() => readFile(log + '.stdout', 'utf8'), text => text.includes('service still running'), {label: 'output after CLI exit'});
  } finally {server.closeAllConnections(); server.close(); await rm(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});}
});

const jobCommand = (script: string) => `node -e "${script}"`;

test('the Director can explicitly wait for the result of a Shell background job', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    const h = harness(dir, {respond: async request => {
      const completion = request.messages.find(message => message.role === 'tool' && message.name === 'ShellJob');
      if (completion) {
        assert.match(completion.text, /JOBDONE/);
        return reply('Job finished, everything is verified.');
      }
      const receipt = request.messages.find(message => message.role === 'tool' && message.name === 'Shell');
      if (!receipt) return calls({name: 'Shell', arguments: {command: jobCommand("setTimeout(()=>console.log('JOBDONE'),1500)"), run_in_background: true}});
      const id = /Background job (job-\d+)/.exec(receipt.text)?.[1];
      assert.ok(id, receipt.text);
      return calls({name: 'ShellJob', arguments: {id, wait: 'unlimited'}});
    }});
    assert.equal(await runHeadless(['-p', 'run the job', '--output', 'json', '--dangerously-skip-permissions'], h.io), 0, h.stderr() + h.stdout());
    const report = JSON.parse(h.stdout());
    assert.equal(report.status, 'completed');
    assert.equal(report.final, 'Job finished, everything is verified.');
    assert.equal(report.actors.logox.toolCalls, 2);
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('--timeout interrupts an active unlimited ShellJob wait', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    let requestedWait = false;
    const h = harness(dir, {respond: async request => {
      const receipt = request.messages.find(message => message.role === 'tool' && message.name === 'Shell');
      if (!receipt) return calls({name: 'Shell', arguments: {command: jobCommand('setInterval(()=>{},1000)'), run_in_background: true}});
      assert.equal(requestedWait, false, 'the provider does not run again while the tool is waiting');
      const id = /Background job (job-\d+)/.exec(receipt.text)?.[1];
      assert.ok(id, receipt.text);
      requestedWait = true;
      return calls({name: 'ShellJob', arguments: {id, wait: 'unlimited'}});
    }});
    assert.equal(await runHeadless(['-p', 'wait for the job', '--output', 'json', '--dangerously-skip-permissions', '--timeout', '0.1'], h.io), 2);
    assert.equal(requestedWait, true);
    const report = JSON.parse(h.stdout());
    assert.equal(report.status, 'timeout');
    assert.equal(report.actors.logox.toolCalls, 2);
    assert.ok(report.durationMs < 30000);
  } finally {await rm(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 250});}
});

test('headless stops on the twelfth identical tool result with a failed report', {timeout: 60000}, async () => {
  const dir = await root();
  try {
    let requests = 0;
    const h = harness(dir, {respond: async () => {
      requests++;
      return requests < 13 ? {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [
        {id: `glob-${requests}`, name: 'Glob', arguments: JSON.stringify({pattern: '*.unmatched'})},
      ]}} : reply('Escaped the limit.');
    }});
    assert.equal(await runHeadless(['-p', 'check the directory', '--output', 'json', '--dangerously-skip-permissions'], h.io), 1);
    const report = JSON.parse(h.stdout());
    assert.equal(report.status, 'failed');
    assert.equal(requests, 12);
    assert.equal(report.actors.logox.toolCalls, 12);
    assert.match(report.errors.join('\n'), /Stopped after 12 identical tool calls/);
  } finally {await rm(dir, {recursive: true, force: true});}
});
