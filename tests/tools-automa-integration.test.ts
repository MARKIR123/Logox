import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {markInterruptedJobs} from '../src/tools/orchestration/AutomaTool/AutomaTool.js';
import {createTestApplication, projectData, waitForSnapshot} from './runtime-fixture.js';
import type {Provider} from '../src/runtime/messages.js';

test('rebinding a route affects new workers, while a continued worker keeps its actual model until rerouted', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-worker-binding-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const models = ['director', 'daily', 'other', 'builder'];
  const config = await loadConfig(cwd, {provider: {name: 'alpha', model: 'director'},
    providers: {alpha: {base_url: 'http://127.0.0.1:7777/v1'}}, models: Object.fromEntries(models.map(name => ['alpha/' + name, {context_window: 131072}]))}, {}, cwd, cwd);
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/models')) return Response.json({data: models.map(id => ({id}))});
    calls.push(JSON.parse(String(init?.body)).model);
    const delta = {tool_calls: [{index: 0, id: 'w' + calls.length, type: 'function',
      function: {name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'checked'})}}]};
    return new Response('data: ' + JSON.stringify({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]}) + '\n\ndata: [DONE]\n\n',
      {headers: {'content-type': 'text/event-stream'}});
  };
  const jobs = [{}, {continue: 'L1'}, {continue: 'L1', route: 'code'}, {}];
  let turn = 0;
  const provider: Provider = {async respond() {
    if (turn === 1) await app.submit('/model automa read alpha/other');
    if (turn >= jobs.length) return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    const job = {...jobs[turn++], brief: 'Check a detail.', scope: 'exact'};
    return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{name: 'Automa', id: 'd' + turn, arguments: JSON.stringify({jobs: [job]})}]}};
  }};
  const app = await createTestApplication({cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), provider, fetcher, sessionId: 'binding'});
  try {
    await app.submit('/model automa read alpha/daily');
    await app.submit('/model automa code alpha/builder');
    await app.submit('Start');
    await waitForSnapshot(app.store, s => s.activities.length > 0 && s.activities.every(a => ['failed', 'completed'].includes(a.status)));
    assert.deepEqual(calls, ['daily', 'daily', 'builder', 'other']);
    const displayed = app.store.getSnapshot().messages.flatMap(m => m.step?.swarm?.jobs.map(j => j.model) ?? []);
    assert.deepEqual(displayed, calls.map(id => 'alpha/' + id));
  } finally {await app.close();}
});

/** A real application: the Director is scripted, and the worker goes through the production registry, gate and HTTP client against a fake endpoint. */
test('A real application runs a dispatch end to end: gate, permissions, live swarm, journal and usage', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-automa-app-'));
  try {
    await writeFile(join(cwd, 'notes.txt'), 'the answer is 42\n');
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'alpha', model: 'session-model'}, providers: {alpha: {base_url: 'http://127.0.0.1:7777/v1'}},
      models: {'alpha/session-model': {context_window: 64000}, 'alpha/my-worker': {context_window: 64000}}}, {}, cwd, cwd);
    let requests = 0;
    const sse = (chunk: unknown) => 'data: ' + JSON.stringify(chunk) + '\n\n';
    const models: string[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      models.push((JSON.parse(String(init?.body)) as {model: string}).model);
      const first = requests++ === 0;
      const delta = {tool_calls: [{index: 0, id: first ? 'worker-1' : 'worker-2', type: 'function', function: first ? {name: 'Read', arguments: JSON.stringify({file_path: 'notes.txt'})}
        : {name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'the answer is 42', evidence: ['notes.txt:1']})}}]};
      const body = sse({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]}) + sse({choices: [], usage: {prompt_tokens: 100, completion_tokens: 7}}) + 'data: [DONE]\n\n';
      return new Response(body, {status: 200, headers: {'content-type': 'text/event-stream'}});
    };
    let turn = 0;
    const director: Provider = {async respond() {
      turn++;
      return turn === 1
        ? {message: {role: 'assistant', text: '', toolCalls: [{id: 'd1', name: 'Automa', arguments: JSON.stringify({jobs: [{title: 'Find the answer', brief: 'Find the answer in notes.txt', scope: 'exact'}]})}]}, stop: 'tools'}
        : {message: {role: 'assistant', text: 'The answer is 42.'}, stop: 'complete'};
    }};
    const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, env: {}, authPath: join(cwd, 'auth.json'), provider: director, fetcher, sessionId: 'automa-session'});
    try {
      // The job has no `writes`, so it runs on the read model.
      await app.submit('/model automa read alpha/my-worker');
      await app.submit('go');
      await waitForSnapshot(app.store, snapshot => snapshot.activities.length > 0 && snapshot.activities.every(activity => ['completed', 'failed'].includes(activity.status)));
      const settled = app.store.getSnapshot();
      assert.equal(settled.activities[0]!.status, 'completed', JSON.stringify(settled.messages.map(message => [message.kind, message.text.slice(0, 300)])));
      assert.equal(requests, 2, 'the worker went through the production HTTP client');
      assert.deepEqual(models, ['my-worker', 'my-worker'], 'the choice of the user outranks the shipped preset');
      const tool = app.store.getSnapshot().messages.find(message => message.step?.call?.name === 'Automa');
      assert.equal(tool?.step?.state, 'completed');
      const swarm = tool!.step!.swarm!;
      assert.equal(swarm.name, 'runners');
      assert.equal(swarm.jobs[0]!.state, 'done');
      assert.equal(swarm.jobs[0]!.calls[0]!.state, 'completed');
      assert.match(swarm.jobs[0]!.receipt!, /^Evidence:\n- notes\.txt:1$/m);
      const journal = join(await projectData(cwd), 'state', 'sessions', 'automa-session', 'subagents', 'automa.jsonl');
      const events = (await readFile(journal, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {event: string; principal: string});
      assert.deepEqual(events.map(event => event.event), ['start', 'message', 'tool', 'message', 'end']);
      assert.ok(events.every(event => event.principal === 'logox'));
      assert.equal(await markInterruptedJobs(journal), 0);
      await app.submit('/usage');
      const page = app.surfaces.getSnapshot();
      assert.ok(page?.kind === 'page');
      const lines = page.tabs.find(item => item.id === 'session')!.lines.join('\n');
      assert.match(lines, /Dispatched by Logox: .*200 in \/ 14 out/);
      assert.match(lines, /alpha\/my-worker: .*200 in \/ 14 out/);
      app.surfaces.cancel();
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('A builder saves a project program and a daily worker reuses it in a fresh session without receiving its code', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-worker-program-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const path = '.logox/programs/techne/total.js';
  const source = 'const {data} = await tools.Read({file_path:input.path});\nreturn data.lines.reduce((n,line)=>n+Number(line),0);';
  await writeFile(join(cwd, 'numbers.txt'), '5\n'.repeat(1500));
  const models = ['director', 'builder', 'daily'];
  const calls: string[] = [], daily: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/models')) return Response.json({data: models.map(id => ({id}))});
    const body = String(init?.body);
    const req = JSON.parse(body) as {model: string; messages: {role: string}[]};
    calls.push(req.model);
    if (req.model === 'daily') daily.push(body);
    const fn = req.messages.some(m => m.role === 'tool')
      ? {name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'checked'})}
      : req.model === 'builder'
        ? {name: 'Write', arguments: JSON.stringify({file_path: path, content: source})}
        : {name: 'Script', arguments: JSON.stringify({description: 'Compute total', code: 'return use("techne/total", {path:"numbers.txt"})'})};
    const delta = {tool_calls: [{index: 0, id: 'w' + calls.length, type: 'function', function: fn}]};
    return new Response('data: ' + JSON.stringify({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]}) + '\n\ndata: [DONE]\n\n',
      {headers: {'content-type': 'text/event-stream'}});
  };
  for (const sessionId of ['build', 'reuse']) {
    const config = await loadConfig(cwd, {permissions: {mode: 'creative'}, tools: {script: true}, provider: {name: 'alpha', model: 'director'},
      providers: {alpha: {base_url: 'http://127.0.0.1:7777/v1'}}, models: Object.fromEntries(models.map(name => ['alpha/' + name, {context_window: 131072}]))}, {}, cwd, cwd);
    const job = sessionId === 'build' ? {brief: 'Write the total program.', writes: [path], route: 'code'} : {brief: 'Run techne/total on numbers.txt.', route: 'read'};
    const provider: Provider = {async respond(request) {
      return request.messages.some(m => m.role === 'tool') ? {stop: 'complete', message: {role: 'assistant', text: 'OK'}}
        : {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{name: 'Automa', id: 'main', arguments: JSON.stringify({jobs: [{...job, scope: 'exact'}]})}]}};
    }};
    const app = await createTestApplication({cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), provider, fetcher, sessionId});
    try {
      if (sessionId === 'build') {
        await app.submit('/model automa code alpha/builder');
        await app.submit('/model automa read alpha/daily');
      }
      await app.submit(sessionId);
      await waitForSnapshot(app.store, s => s.activities.length > 0 && s.activities.every(a => ['failed', 'completed'].includes(a.status)));
      const worker = app.store.getSnapshot().messages.find(m => m.step?.swarm)?.step?.swarm?.jobs[0];
      assert.equal(worker?.state, 'done', worker?.receipt);
      assert.equal(worker.route, job.route);
      assert.equal(await readFile(join(cwd, path), 'utf8'), source);
    } finally {await app.close();}
  }
  assert.deepEqual(calls, ['builder', 'builder', 'daily', 'daily']);
  assert.match(daily[1]!, /returned · 7500/);
  assert.doesNotMatch(daily.join(''), /lines\.reduce|(?:5\\n){10}/);
});
