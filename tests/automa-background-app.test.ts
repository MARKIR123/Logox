import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {builtinSkillsRoot} from '../src/resources/manager.js';
import {runHeadless, type HeadlessIo} from '../src/headless.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {statusText} from '../src/commands/tasks-page.js';
import {useClassicStyle, createTestApplication, finalizingProvider, waitForSnapshot} from './runtime-fixture.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const reply = (text: string): ModelTurn => ({stop: 'complete', message: {role: 'assistant', text}});
const calls = (name: string, args: unknown): ModelTurn => ({stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: name.toLowerCase() + '-1', name, arguments: JSON.stringify(args)}]}});
const sse = (chunk: unknown) => 'data: ' + JSON.stringify(chunk) + '\n\n';
const text = (request: ModelRequest) => request.messages.map(message => message.text).join('\n');

/** The worker endpoint: a Read, then (after `gate`, or once the request is aborted) the Finish. Counts requests and notes aborts. */
function endpoint(gate: Promise<void>, state = {requests: 0, aborted: 0, hang: false}) {
  const fetcher: typeof fetch = async (_url, init) => {
    const first = state.requests++ % 2 === 0;
    if (!first) {
      await new Promise<void>((resolve, reject) => {
        if (state.hang) {
          const abort = () => {state.aborted++; reject(Object.assign(new Error('aborted'), {name: 'AbortError'}));};
          if (init?.signal?.aborted) abort(); else init?.signal?.addEventListener('abort', abort, {once: true});
        } else void gate.then(() => resolve());
      });
    }
    const delta = {tool_calls: [{index: 0, id: 'w' + state.requests, type: 'function', function: first ? {name: 'Read', arguments: JSON.stringify({file_path: 'notes.txt'})}
      : {name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'the answer is 42', evidence: ['notes.txt:1']})}}]};
    return new Response(sse({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]}) + sse({choices: [], usage: {prompt_tokens: 100, completion_tokens: 7}}) + 'data: [DONE]\n\n',
      {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
  return {fetcher, state};
}

const CONFIG = {permissions: {mode: 'default' as const}, provider: {name: 'alpha', model: 'session-model'}, providers: {alpha: {base_url: 'http://127.0.0.1:7777/v1'}},
  models: {'alpha/session-model': {context_window: 64000}, 'alpha/my-worker': {context_window: 64000}}, kernel: {max_retries: 0}};

/** The Director: dispatches one background job, says it is working, and when the result arrives as a message, answers with it. */
function director(counter: {calls: number}, hold = false): Provider {
  return {async respond(request) {
    counter.calls++;
    if (text(request).includes('<automa-result')) return reply('The answer is 42.');
    if (request.messages.some(message => message.role === 'tool')) return reply(hold ? 'Waiting for the worker.' : 'The worker is running; I will use its result when it arrives.');
    return calls('Automa', {mode: 'background', jobs: [{title: 'Find the answer', brief: 'Find the answer in notes.txt', scope: 'exact'}]});
  }};
}

test('A dispatcher with background jobs outstanding parks with no model requests, its round stays open, and the result arrives as one message', {timeout: 60000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-automa-bg-'));
  try {
    await writeFile(join(cwd, 'notes.txt'), 'the answer is 42\n');
    const config = await loadConfig(cwd, CONFIG, {}, cwd, cwd);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const {fetcher} = endpoint(gate);
    const counter = {calls: 0};
    await useClassicStyle(cwd); // The rail assertion below counts Classic speaker headers.
    const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, env: {}, authPath: join(cwd, 'auth.json'), provider: director(counter), fetcher, sessionId: 'bg-session'});
    try {
      await app.submit('/model automa read alpha/my-worker');
      await app.submit('go');
      await waitForSnapshot(app.store, snapshot => snapshot.messages.some(message => message.step?.call?.name === 'Automa' && message.step.state === 'completed'));
      // The tool call returned its receipt while the worker was still waiting for its answer.
      const tool = app.store.getSnapshot().messages.find(message => message.step?.call?.name === 'Automa')!;
      assert.match(tool.text, /^Automa\nL1 Find the answer · running\nResults arrive as messages while you keep working; you do not need to wait for them\./);
      await waitForSnapshot(app.store, () => counter.calls >= 2);
      const director = app.store.getSnapshot().activities.find(activity => activity.ownerId === 'logox')!;
      // Parked: no model request for as long as the job is open, and the round is not closed.
      await sleep(1400);
      assert.equal(counter.calls, 2, 'the Director sent no request while it waited');
      assert.equal(app.store.getSnapshot().activities.find(activity => activity.activityId === director.activityId)!.status, 'running', 'the round stays open');
      assert.equal(app.tools.background.outstanding(director.activityId).length, 1);
      assert.equal(app.tools.background.open('bg-session'), true);
      const waiting = projectDelegations({snapshot: app.store.getSnapshot(), sessionId: 'bg-session'}).find(node => node.kind === 'automa')!;
      assert.equal(waiting.background, true);
      assert.equal(waiting.delivered, false);
      assert.match(statusText(waiting, undefined), /background/);
      release();
      await waitForSnapshot(app.store, snapshot => snapshot.messages.some(message => message.notice?.kind === 'automa'));
      const running = app.store.getSnapshot();
      assert.equal(running.activities.find(activity => activity.activityId === director.activityId)!.status, 'running');
      await waitForSnapshot(app.store, snapshot => snapshot.activities.every(activity => ['completed', 'failed'].includes(activity.status)));
      assert.equal(counter.calls, 3, 'one request for the delivery');
      const settled = app.store.getSnapshot();
      assert.equal(settled.activities.find(activity => activity.ownerId === 'logox')!.status, 'completed');
      const delivered = settled.messages.filter(message => message.role === 'user' && message.text.includes('<automa-result'));
      assert.equal(delivered.length, 1, 'delivered once');
      assert.match(delivered[0]!.text, /^\[Message from automa · Automa results L1\]\n<automa-result id="L1" title="Find the answer" status="done"/);
      assert.deepEqual(delivered[0]!.notice, {kind: 'automa', label: 'Automa · results L1'});
      for (const snapshot of [running, settled]) {
        const rows = buildStageRows(snapshot, 'bg-session', 'logox', 100, {}, null);
        const notices = rows.filter(row => row.text.includes('◌ Automa'));
        assert.deepEqual(notices.map(row => row.text.trim()), ['◌ Automa · results L1']);
        const headers = rows.filter(row => row.railGlyph === '◈');
        assert.equal(headers.length, 1);
        assert.equal(notices[0]!.railColor, headers[0]!.railColor);
        assert.ok(!rows.some(row => /automa →|<automa-result/i.test(row.text)));
      }
      const node = projectDelegations({snapshot: settled, sessionId: 'bg-session'}).find(item => item.kind === 'automa')!;
      assert.deepEqual([node.status, node.background, node.delivered, node.result?.summary], ['done', true, true, 'the answer is 42']);
      assert.match(statusText(node, undefined), /done · .*delivered/);
      assert.equal(app.tools.background.open('bg-session'), false);
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('waiting after automatic delivery adds only a receipt to the next model request', {timeout: 30000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-automa-late-'));
  try {
    await writeFile(join(cwd, 'notes.txt'), 'the answer is 42\n');
    const config = await loadConfig(cwd, CONFIG, {}, cwd, cwd);
    const first = director({calls: 0});
    let after: ModelRequest | undefined;
    const provider: Provider = {async respond(request, delta, signal) {
      if (!text(request).includes('<automa-result')) return first.respond(request, delta, signal);
      if (request.messages.some(m => m.role === 'tool' && m.callId === 'wait-1')) {
        after = request;
        return reply('Finished.');
      }
      return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'wait-1', name: 'Automa', arguments: '{"wait":["L1"]}'}]}};
    }};
    const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, env: {}, authPath: join(cwd, 'auth.json'), provider, fetcher: endpoint(Promise.resolve()).fetcher});
    try {
      await app.submit('/model automa read alpha/my-worker');
      await app.submit('go');
      await waitForSnapshot(app.store, () => !!after);
      assert.equal(text(after!).match(/<automa-result id="L1"/g)?.length, 1);
      assert.equal(after!.messages.find(m => m.role === 'tool' && m.callId === 'wait-1')?.text, 'Automa wait · already delivered: L1 (done)');
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('the guide handoff blocks changed code, then the read model reuses the retested program alongside independent work', {timeout: 30000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-parallel-handoff-'));
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  try {
    await mkdir(join(cwd, '.logox', 'programs'), {recursive: true});
    const guide = await readFile(join(builtinSkillsRoot(), 'public', 'extend-logox.reference.md'), 'utf8');
    const [program, direct, trial] = [...guide.matchAll(/^```js\r?\n([\s\S]*?)^```/gm)].map(m => m[1]!);
    assert.ok(program && direct && trial);
    const path = join(cwd, '.logox', 'programs', 'count-source-files.js');
    await writeFile(path, program);
    await writeFile(join(cwd, 'independent.txt'), 'new direction');
    const config = await loadConfig(cwd, {...CONFIG, tools: {script: true}}, {}, cwd, cwd);
    const workerRequests: string[] = [];
    const revisions: string[] = [];
    let finished = false, investigating = false;
    const fetcher: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      workerRequests.push(JSON.stringify(body.messages));
      if (workerRequests.length === 4) await gate;
      const first = workerRequests.length % 2 === 1;
      const result = workerRequests.at(-1)!.includes('Program changed since dispatch')
        ? {status: 'blocked', summary: 'Program changed', question: 'Can you verify the new version?'}
        : {status: 'done', summary: 'No source files', evidence: ['src/**/*.ts matched 0']};
      const delta = {tool_calls: [{index: 0, id: first ? 'count' : 'finish', type: 'function', function: first
        ? {name: 'Script', arguments: JSON.stringify({description: 'Count source files', code: direct})}
        : {name: 'Finish', arguments: JSON.stringify(result)}}]};
      return new Response(sse({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]}) + 'data: [DONE]\n\n',
        {headers: {'content-type': 'text/event-stream'}});
    };
    const provider: Provider = {async respond(request) {
      const transcript = text(request);
      const trials = [...transcript.matchAll(/returned · (\{"mode":"background".*\})/g)];
      const deliveries = transcript.match(/<automa-result /g)?.length ?? 0;
      if (deliveries === 2) {finished = true; return reply('New direction and verified count.');}
      if (trials.length === deliveries) return calls('Script', {description: 'Verify before handoff', code: trial});
      if (trials.length > revisions.length) {
        const args = JSON.parse(trials.at(-1)![1]!);
        const [job] = args.jobs;
        assert.equal(job.writes, undefined);
        assert.ok(job.brief.includes(direct.trim()));
        revisions.push(job.pins[0].revision);
        // Simulate an edit between the first trial and dispatch.
        if (revisions.length === 1) await writeFile(path, program + '\n// Reviewed edit');
        return calls('Automa', args);
      }
      if (deliveries === 0) return reply('Waiting for the first count.');
      if (!investigating) {investigating = true; return calls('Read', {file_path: 'independent.txt'});}
      assert.match(transcript, /new direction/);
      return reply('Investigated the independent question.');
    }};
    const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, env: {},
      authPath: join(cwd, 'auth.json'), provider, fetcher, sessionId: 'handoff'});
    try {
      await app.submit('/model automa read alpha/my-worker');
      await app.submit('Verify a method, delegate the next sample and investigate the other question.');
      const independent = () => app.store.getSnapshot().messages.some(m => m.step?.call?.name === 'Read' && m.text.includes('new direction'));
      await waitForSnapshot(app.store, state => independent() || state.activities.some(a => a.status === 'completed' || a.status === 'failed') || state.interactions.some(i => i.status === 'pending'));
      assert.ok(independent(), app.store.getSnapshot().messages.map(m => m.text.slice(0, 280)).join('\n'));
      assert.equal(finished, false);
      assert.ok(app.tools.background.open('handoff'));
      release();
      await waitForSnapshot(app.store, state => state.activities.some(a => a.ownerId === 'logox' && a.status === 'completed'));
      assert.equal(finished, true);
      assert.equal(workerRequests.length, 4);
      assert.match(workerRequests[1]!, /Program changed since dispatch/);
      assert.match(workerRequests[2]!, /pinned files: count-source-files/);
      assert.match(workerRequests[3]!, /returned · \{\\"count\\":0,\\"limited\\":false\}/);
      assert.equal(existsSync(join(cwd, 'src')), false);
      assert.notEqual(revisions[0], revisions[1]);
      const history = await app.tools.programs.list();
      assert.deepEqual(revisions.map(rev => {
        const run = history.find(item => item.revision === rev);
        return [run?.name, run?.returned, run?.workers];
      }), [['count-source-files', 1, 0], ['count-source-files', 2, 1]]);
      for (const rev of revisions) assert.ok(!workerRequests.join('').includes(rev));
      assert.doesNotMatch(workerRequests.join(''), /new direction|data.paths.length|Reviewed edit/);
      const jobs = projectDelegations({snapshot: app.store.getSnapshot(), sessionId: 'handoff'}).filter(node => node.kind === 'automa');
      assert.deepEqual(jobs.map(job => [job.model, job.route, job.background, job.delivered, job.status, job.result?.summary]), [
        ['alpha/my-worker', 'read', true, true, 'blocked', 'Program changed'],
        ['alpha/my-worker', 'read', true, true, 'done', 'No source files'],
      ]);
    } finally {release(); await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('Cancelling the dispatcher\'s task cancels its background jobs', {timeout: 60000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-automa-bg-'));
  try {
    await writeFile(join(cwd, 'notes.txt'), 'the answer is 42\n');
    const config = await loadConfig(cwd, CONFIG, {}, cwd, cwd);
    const {fetcher, state} = endpoint(Promise.resolve(), {requests: 0, aborted: 0, hang: true});
    const counter = {calls: 0};
    const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, env: {}, authPath: join(cwd, 'auth.json'), provider: director(counter, true), fetcher, sessionId: 'bg-cancel'});
    try {
      await app.submit('/model automa read alpha/my-worker');
      await app.submit('go');
      await waitForSnapshot(app.store, () => counter.calls >= 2 && state.requests >= 2);
      const activity = app.store.getSnapshot().activities.find(item => item.ownerId === 'logox')!;
      assert.equal(app.tools.background.outstanding(activity.activityId).length, 1);
      app.cancel(activity.activityId);
      await waitForSnapshot(app.store, snapshot => snapshot.activities.every(item => ['completed', 'failed', 'cancelled'].includes(item.status)));
      const limit = Date.now() + 5000;
      while (state.aborted === 0 && Date.now() < limit) await sleep(20);
      assert.equal(state.aborted, 1, 'the worker\'s request was aborted with the task');
      assert.equal(app.tools.background.outstanding(activity.activityId).length, 0);
      const node = projectDelegations({snapshot: app.store.getSnapshot(), sessionId: 'bg-cancel'}).find(item => item.kind === 'automa')!;
      assert.equal(node.status, 'cancelled');
      assert.equal(node.stopReason === 'interrupted' || node.stopReason === 'cancelled_by_user', true, String(node.stopReason));
      assert.equal(counter.calls, 2, 'nothing was delivered to a task that ended');
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('A headless run waits for background jobs and reports them as delivered', {timeout: 90000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-test-headless-'));
  try {
    await mkdir(join(dir, '.logox'), {recursive: true});
    await writeFile(join(dir, '.logox', 'config.toml'), '[provider]\nname = "alpha"\nmodel = "session-model"\n\n[providers.alpha]\nbase_url = "http://127.0.0.1:7777/v1"\n\n' +
      '[models."alpha/session-model"]\ncontext_window = 64000\n\n[models."alpha/my-worker"]\ncontext_window = 64000\n\n[kernel]\nmax_retries = 0\n');
    await writeFile(join(dir, 'notes.txt'), 'the answer is 42\n');
    const {fetcher} = endpoint(sleep(1200));
    const counter = {calls: 0};
    const out: string[] = [], err: string[] = [];
    const io = {cwd: dir, env: {}, stdout: (value: string) => out.push(value), stderr: (value: string) => err.push(value), signals: new EventEmitter() as unknown as HeadlessIo['signals'],
      provider: finalizingProvider(director(counter)), fetcher, resourceOptions: {home: dir, boundary: dir}, authPath: join(dir, 'auth.json')} as HeadlessIo;
    assert.equal(await runHeadless(['-p', 'go', '--output', 'json', '--model', 'session-model', '--provider', 'alpha', '--permission-mode', 'creative'], io), 0, err.join(''));
    const report = JSON.parse(out.join(''));
    assert.equal(report.status, 'completed', out.join(''));
    assert.equal(report.final, 'The answer is 42.', 'the run did not end before the background job did');
    assert.equal(counter.calls, 3);
    const worker = report.delegations.find((item: {kind: string}) => item.kind === 'automa');
    assert.deepEqual([worker.status, worker.background, worker.delivered, worker.result.summary], ['done', true, true, 'the answer is 42']);
    assert.deepEqual(report.automa, {jobs: 1, done: 1, blocked: 0, failed: 0});
  } finally {await rm(dir, {recursive: true, force: true});}
});
