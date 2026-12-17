#!/usr/bin/env node
// Offline Ink + hosts. --duration-ms controls each input run, --s8-duration-ms the RSS soak.
// --full uses 60 s per input run and a ten-minute S8 soak.
import assert from 'node:assert/strict';
import {mkdir, rmdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createElement, Profiler} from 'react';
import {createTerminalApplication} from '../../dist/src/application.js';
import {createWorkspaceHub} from '../../dist/src/host/workspace-hub.js';
import {listBackgroundJobs, startBackgroundProcess} from '../../dist/src/tools/process.js';
import {ProjectHost} from '../../dist/src/project-host.js';
import {loadConfig} from '../../dist/src/config/config.js';
import {workspaceDataDir} from '../../dist/src/config/project-data.js';
import {applyUiSettings, defaultUiSettings} from '../../dist/src/config/ui-settings.js';
import {WorkspaceRegistry} from '../../dist/src/host/workspace-registry.js';
import {Journal} from '../../dist/src/store/journal.js';
import {ApplicationStage} from '../../dist/src/tui/application.js';
import {renderTerminal} from '../../dist/src/tui/terminal/terminal.js';
import {createIsolatedEnv, MockInput, MockOutput, summarize, percentile} from './utils.mjs';

const round = n => +n.toFixed(2);
export function multiSessionDuration(args) {
  const i = args.indexOf('--duration-ms');
  const ms = i >= 0 ? Number(args[i + 1]) : args.includes('--full') ? 60000 : args.includes('--quick') ? 1000 : 5000;
  if (!Number.isSafeInteger(ms) || ms < 250) throw new Error('--duration-ms must be an integer of at least 250');
  return ms;
}

export function s8Duration(args) {
  const i = args.indexOf('--s8-duration-ms');
  const ms = i >= 0 ? Number(args[i + 1]) : args.includes('--full') ? 600000 : args.includes('--quick') ? 1500 : 10000;
  if (!Number.isSafeInteger(ms) || ms < 250) throw new Error('--s8-duration-ms must be an integer of at least 250');
  return ms;
}

// Shared by the standalone command and the suite runner. Missing measurements fail closed.
export function multiSessionFailures(metrics) {
  const failures = [];
  const check = (name, limit, field = 'max') => {
    const value = metrics['multi:' + name]?.[field];
    if (!Number.isFinite(value) || (limit === 0 ? value !== 0 : value >= limit))
      failures.push(name + ' ' + field + '=' + value + ', expected ' + (limit === 0 ? '0' : '< ' + limit));
  };
  check('S1-input-frame', 16, 'p95');
  check('S1-input-frame', 33, 'p99');
  check('S1-event-loop-p99', 30);
  check('S2-input-frame', 16, 'p95');
  check('S2-input-frame', 50, 'p99');
  check('S3-extra-commits', 0);
  check('S4-left-frame', 15);
  check('S4-left-commit', 50);
  check('S4-right-cold', 120);
  check('S4-right-warm (cache hit)', 30);
  check('S4-hosts', 0);
  check('S5-switch-frame', 100);
  check('S5-cancels', 0);
  check('S6-opening-frame', 16);
  check('S6-interactive', 500);
  check('S7-eviction-errors', 0);
  check('S8-rss-growth', 15);
  check('S8-rss-after-close', 10);
  for (const name of ['jobs', 'playwright', 'mcp']) check('S9-' + name, 0);
  return failures;
}

async function activateCold(app, ui, input, output, key, metrics) {
  const surfaces = app.surfaces, state = surfaces.getSnapshot();
  assert.equal(app.workspaceHub.project(key), undefined);
  assert.ok(state.items.some(item => item.detail && !item.disabled));
  await ui.waitUntilRenderFlush();
  input.write('\x1b[C');
  await ui.waitUntilRenderFlush();
  const switched = Promise.withResolvers();
  const unsubscribe = app.subscribeSession(() => {
    if (app.activeSession() === app.workspaceHub.application(key, app.sessionId)) switched.resolve();
  });
  const start = performance.now();
  let opening;
  try {
    opening = await painted(output, 'Opening…', () => input.write('\r'));
    await timed(switched.promise, 'cold switch');
    await ui.waitUntilRenderFlush();
    assert.equal(app.surfaces.getSnapshot(), null);
    assert.ok(state.items.some(item => item.detail === app.sessionId));
  } finally {unsubscribe();}
  metrics['multi:S6-opening-frame'] = summarize([opening]);
  metrics['multi:S6-interactive'] = summarize([performance.now() - start]);
}

async function eviction(iso, keys, config, metrics) {
  let draft;
  const mock = streamingProvider();
  const hub = await createWorkspaceHub({config, provider: mock.provider, env: iso.env, interactive: false,
    resourceOptions: {home: iso.home, boundary: iso.home}, hasDraft: key => key === draft});
  const evicted = [];
  hub.subscribeEvents(e => {if (e.type === 'host.evicted') evicted.push(e.workspaceKey);});
  try {
    const open = async key => {
      const {id} = await hub.createSession(key);
      return hub.application(key, id);
    };
    const [a, b, c, d, e, f] = keys;
    await open(a);
    const working = await open(b), waiting = await open(c);
    await open(d);
    assert.equal(hub.getSnapshot().workspaces.filter(w => w.host === 'active').length, 4);
    const job = await open(e);
    assert.deepEqual(evicted, [a]);
    assert.equal(hub.project(a), undefined);
    draft = d;
    waiting.store.interactions.open({kind: 'question', sessionId: waiting.sessionId, ownerId: 'logox',
      activityId: 'waiting', title: 'Question', questions: [{id: 'q', header: 'Pick', question: 'Ready?'}]});
    await startBackgroundProcess(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], job.projectRoot,
      {sessionId: job.sessionId, ownerId: 'logox'}, 25);
    const state = mock.register('active', working);
    await hub.submit(b, working.sessionId, 'active');
    await timed(state.ready.promise, 'busy session');
    await open(f);
    assert.ok(hub.getSnapshot().issues.some(issue => issue.includes('limit of 4')));
    assert.deepEqual(evicted, [a]);
    for (const key of [b, c, d, e, f]) assert.ok(hub.project(key));
    metrics['multi:S7-eviction-errors'] = summarize([evicted.filter(key => key !== a).length], 'errors');
  } finally {mock.finish(); await hub.shutdown();}
}

async function loadChildren(hub, backgrounds) {
  const {session} = backgrounds[0];
  const context = {sessionId: session.sessionId, activityId: 'load', ownerId: 'logox', signal: new AbortController().signal};
  const result = await session.extensions.mcp.execute({name: 'mcp', id: 'list',
    arguments: JSON.stringify({server: 'playwright', action: 'list'})}, context);
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(hub.shared.childBudget.active, {mcp: 1, playwright: 1});
}

// Use actual per-session ledgers so the catalog has to verify identities and submission markers.
async function histories(iso) {
  const registry = new WorkspaceRegistry(iso.home);
  const keys = [];
  for (let i = 0; i < 20; i++) {
    const path = i === 0 ? iso.project : join(iso.root, 'workspace-' + i);
    if (i && i < 18) await mkdir(path);
    const key = i < 18 ? (await registry.register(path)).key : 'orphan-' + i;
    if (i >= 15 && i < 18) await rmdir(path);
    keys.push(key);
    const dir = join(workspaceDataDir(key, iso.home), 'state', 'sessions');
    await mkdir(dir, {recursive: true});
    const journal = new Journal(dir);
    await Promise.all(Array.from({length: 100}, (_, j) => {
      const sessionId = 'saved-' + j;
      return writeFile(journal.path(sessionId, 'logox'), JSON.stringify({version: 1, sessionId, ownerId: 'logox',
        role: 'user', text: 'Workspace ' + i + ' session ' + j, time: Date.now() - j}) + '\n');
    }));
  }
  return keys;
}

function streamingProvider() {
  const streams = new Map();
  let finished = false;
  function register(name, app) {
    const state = {app, tokens: 0, tools: 0, cancelled: 0, ready: Promise.withResolvers()};
    streams.set(name, state);
    return state;
  }
  const provider = {async respond(request, delta, signal) {
    const name = request.messages.findLast(m => m.role === 'user')?.text;
    const stream = [...streams].find(([key]) => name?.includes(key))?.[1];
    if (!stream) throw new Error('Unexpected offline stream: ' + name);
    const {app} = stream;
    const cancel = () => stream.cancelled++;
    signal.addEventListener('abort', cancel, {once: true});
    const started = performance.now();
    try {
      while (!finished && !signal.aborted) {
        delta({kind: 'text', text: ' token'});
        stream.tokens++;
        stream.ready.resolve();
        if (stream.tokens % 80 === 1) {
          // Model a completed Shell step without spawning processes or depending on a shell.
          const call = {id: name + '-' + stream.tools++, name: 'Shell', arguments: '{"command":"echo offline"}'};
          app.store.message(app.sessionId, 'logox', 'notice', 'offline', {kind: 'tool',
            activityId: app.ensemble.getActiveTask('logox')?.activityId,
            step: {title: 'Shell', state: 'completed', elapsedMs: 20, callId: call.id, call}});
        }
        await delay(Math.max(1, started + stream.tokens * 25 - performance.now()));
      }
    } finally {signal.removeEventListener('abort', cancel);}
    return {stop: 'complete', message: {role: 'assistant', text: ' token'.repeat(stream.tokens) +
      '\n\n<synopsis>\ntitle: Stream\nsummary: Offline benchmark completed.\n</synopsis>'}};
  }};
  return {provider, register, finish: () => {finished = true; streams.clear();}};
}

async function timed(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout waiting for ' + label)), 10000);
    })]);
  } finally {clearTimeout(timer);}
}

async function paintedAll(output, markers, action) {
  const times = new Array(markers.length);
  let remaining = markers.length;
  const done = Promise.withResolvers();
  let buffer = '';
  output.onWrite = text => {
    buffer += text;
    const now = performance.now();
    for (let i = 0; i < markers.length; i++) {
      if (times[i] === undefined && buffer.includes(markers[i])) {
        times[i] = now;
        if (--remaining === 0) done.resolve();
      }
    }
  };
  const start = performance.now();
  try {
    await timed(Promise.all([done.promise, action()]), markers.join(' + '));
    return times.map(end => end - start);
  } finally {output.onWrite = null;}
}

async function painted(output, marker, action) {
  return (await paintedAll(output, [marker], action))[0];
}

async function browse(app, input, output, keys, metrics, ui) {
  const hub = app.workspaceHub;
  const rows = hub.getSnapshot().workspaces;
  assert.equal(rows.length, 20);
  assert.equal(rows.filter(w => w.state === 'history-only').length, 2);
  assert.equal(rows.filter(w => w.state === 'missing').length, 3);
  let openings = 0;
  const original = ProjectHost.open;
  ProjectHost.open = function (...args) {openings++; return original.apply(this, args);};
  try {
    const [left, commit] = await paintedAll(output, ['WORKSPACES', 'Esc Close'], () => input.write('\x12'));
    metrics['multi:S4-left-frame'] = summarize([left]);
    metrics['multi:S4-left-commit'] = summarize([commit]);
    const id = app.surfaces.getSnapshot().id;
    // Time the read itself separately from the intentional 80 ms navigation debounce.
    for (const metric of ['S4-right-cold', 'S4-right-warm (cache hit)']) {
      const start = performance.now();
      await app.surfaces.previewWorkspace(id, keys[1], true);
      const duration = performance.now() - start;
      assert.equal(app.surfaces.getSnapshot().items.filter(i => i.session.state !== 'new').length, 100);
      metrics['multi:' + metric] = summarize([duration]);
    }
    assert.equal(openings, 0);
    metrics['multi:S4-hosts'] = summarize([openings], 'hosts');
  } finally {
    ProjectHost.open = original;
  }
  await activateCold(app, ui, input, output, keys[1], metrics);
  await app.switchWorkspace(keys[0], 'foreground');
  await ui.waitUntilRenderFlush();
}

async function exercise(input, ui, durationMs, metrics, frames, scenario, onInput) {
  const samples = [], renderTimes = [], delayMonitor = monitorEventLoopDelay({resolution: 5});
  let keys = 0, wheels = 0;
  delayMonitor.enable();
  frames.capture = renderTime => {
    if (frames.start === undefined) return;
    samples.push(performance.now() - frames.start);
    renderTimes.push(renderTime);
    frames.start = undefined;
  };
  const send = text => {
    frames.start ??= performance.now();
    input.write(text);
  };
  // Schedule against a fixed clock, so Windows timer rounding does not accumulate.
  const started = performance.now();
  try {
    while (performance.now() - started < durationMs) {
      const nextKey = (keys + 1) * 1000 / 30, nextWheel = (wheels + 1) * 100;
      const next = Math.min(nextKey, nextWheel);
      if (next > durationMs) break;
      const remaining = started + next - performance.now();
      if (remaining > 0) await delay(remaining);
      if (nextKey <= nextWheel) {
        onInput?.(performance.now() - started);
        // Keep typing throughout a long soak without turning it into one enormous paste.
        if (keys && keys % 150 === 0) send('\x15');
        send('abcdef'[keys++ % 6]);
      }
      if (nextWheel <= nextKey) send('\x1b[<' + (wheels++ % 2 ? 65 : 64) + ';8;8M');
    }
    await ui.waitUntilRenderFlush();
  } finally {
    frames.start = undefined;
    frames.capture = undefined;
    delayMonitor.disable();
  }
  assert.ok(samples.length && keys && wheels);
  const distribution = times => ({...summarize(times), p99: round(percentile(times.sort((a, b) => a - b), .99))});
  metrics['multi:' + scenario + '-input-frame'] = distribution(samples);
  metrics['multi:' + scenario + '-ink-render'] = distribution(renderTimes);
  metrics['multi:' + scenario + '-event-loop-p99'] = summarize([delayMonitor.percentile(99) / 1e6]);
  return {keys, wheels};
}

export async function runMultiSessionBench({durationMs = 5000, s8DurationMs = 10000, progress = () => {}} = {}) {
  const iso = await createIsolatedEnv('logox-perf-multi-');
  const input = new MockInput(), output = new MockOutput(120, 32);
  const mock = streamingProvider(), metrics = {}, frames = {};
  let app, ui, commits = 0, rss, budget;
  const details = {durationMs, s8DurationMs};
  const tasks = [];
  async function stream(name, key, session) {
    const state = mock.register(name, session);
    await app.workspaceHub.submit(key, session.sessionId, name);
    await timed(state.ready.promise, 'first delta for ' + name);
    const task = session.ensemble.getActiveTask('logox');
    assert.ok(task, 'Mock stream did not start: ' + name);
    tasks.push(task.done);
    return state;
  }
  try {
    progress('Preparing 20 workspaces with 100 saved sessions each');
    const keys = await histories(iso), [a, b] = keys;
    applyUiSettings({...defaultUiSettings, theater: 'off', motion: false});
    // Exercise a real stdio process in the browser slot without a network or desktop dependency.
    const server = fileURLToPath(new URL('../../tests/fixtures/mcp-server.mjs', import.meta.url));
    const config = await loadConfig(iso.project, {mcp: {servers: {playwright: {command: process.execPath,
      args: [server, join(iso.root, 'mcp.jsonl')], startup_timeout_s: 5}}}}, iso.env, iso.home, iso.home);
    progress('S7: idle LRU, active work, draft, question and child process protection');
    await eviction(iso, keys.slice(5, 11), config, metrics);
    app = await createTerminalApplication({cwd: iso.project, sessionId: 'foreground', config, env: iso.env,
      resourceOptions: {home: iso.home, boundary: iso.home}, approveExtension: async () => true, authPath: join(iso.home, '.logox', 'auth.json'), provider: mock.provider});
    const hub = app.workspaceHub;
    budget = hub.shared.childBudget;
    ui = renderTerminal(createElement(Profiler, {id: 'foreground', onRender: () => commits++},
      createElement(ApplicationStage, {application: app})), {stdout: output, stdin: input, stderr: output, interactive: true,
      alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false, patchConsole: false,
      onRender: ({renderTime}) => frames.capture?.(renderTime)});
    await ui.waitUntilRenderFlush();
    assert.ok(commits > 0, 'React Profiler unavailable');
    progress('S4 and S6: cold /resume, previews and cold activation');
    await browse(app, input, output, keys, metrics, ui);
    for (let i = 0; i < 120; i++) app.store.message(app.sessionId, 'logox', 'user', 'Foreground timeline row ' + i);
    app.store.flush();
    await ui.waitUntilRenderFlush();
    const backgrounds = [], streams = [];
    const addStreams = async workspaceKeys => {
      for (const key of workspaceKeys) for (let i = 0; i < 2; i++) {
        const {id} = await hub.createSession(key);
        backgrounds.push({key, session: hub.application(key, id)});
      }
      const offset = streams.length;
      const added = backgrounds.slice(offset);
      await Promise.all(added.map(({session}) => startBackgroundProcess(process.execPath,
        ['-e', 'setInterval(()=>console.log("offline output"),100)'], session.projectRoot,
        {sessionId: session.sessionId, ownerId: 'logox', logFile: join(iso.root, session.sessionId + '.log')}, 25)));
      streams.push(...await Promise.all(added.map(({key, session}, i) => stream('stream-' + (offset + i), key, session))));
      await delay(250);
    };
    const measure = async scenario => {
      progress(scenario + ': typing and scrolling over ' + streams.length + ' streams for ' + durationMs + ' ms');
      const initial = streams.map(s => s.tokens);
      const events = await exercise(input, ui, durationMs, metrics, frames, scenario);
      const tokens = streams.map((s, i) => s.tokens - initial[i]);
      assert.ok(tokens.every(n => n > 0));
      details[scenario] = {...events, tokens, mockTools: streams.map(s => s.tools)};
      input.write('\x15');
      await ui.waitUntilRenderFlush();
    };
    await delay(250);
    const before = commits;
    await delay(250);
    details.baseline = commits - before;
    await addStreams([a, b]);
    await measure('S1');
    await addStreams(keys.slice(2, 4));
    await loadChildren(hub, backgrounds);
    assert.equal(listBackgroundJobs().filter(job => job.exitCode === undefined).length, 8);
    progress('S3: counting extra foreground commits over eight streams');
    const start = commits;
    const {session} = backgrounds[0];
    const message = session.store.message(session.sessionId, 'logox', 'assistant', 'Burst');
    for (let i = 0; i < 1000; i++) {
      session.store.appendMessage(message, '.');
      session.store.flush();
    }
    await delay(250);
    details.loaded = commits - start;
    metrics['multi:S3-extra-commits'] = summarize([details.loaded - details.baseline], 'commits');
    await measure('S2');
    progress('S8: maintaining eight streams for ' + s8DurationMs + ' ms');
    const initial = streams.map(s => s.tokens);
    // Compare the same fraction of the run as minute two to minute ten in the full soak.
    details.S8 = await exercise(input, ui, s8DurationMs, metrics, frames, 'S8', elapsed => {
      if (!rss && elapsed >= s8DurationMs / 5) rss = details.rss = {baseline: process.memoryUsage.rss()};
    });
    assert.ok(rss, 'Missing RSS checkpoint');
    rss.end = process.memoryUsage.rss();
    assert.ok(streams.every((s, i) => s.tokens > initial[i] && !s.cancelled));
    metrics['multi:S8-rss-growth'] = summarize([100 * (rss.end / rss.baseline - 1)], '%');
    input.write('\x15');
    await ui.waitUntilRenderFlush();
    progress('S5: switching to an open session with 2,000 messages');
    const destination = await hub.createSession(b);
    const target = hub.application(b, destination.id);
    for (let i = target.store.getSnapshot().messages.length; i < 2000; i++) {
      target.store.message(destination.id, 'logox', i % 2 ? 'assistant' : 'user',
        i === 1999 ? 'SwitchDestination' : 'Message number ' + i);
    }
    target.store.flush();
    assert.equal(target.store.getSnapshot().messages.length, 2000);
    const source = app.activeSession();
    const live = await stream('switch-source', a, source);
    await delay(100);
    const prior = live.tokens;
    const elapsed = await painted(output, 'SwitchDestination', () => app.switchWorkspace(b, destination.id));
    metrics['multi:S5-switch-frame'] = summarize([elapsed]);
    const atFrame = live.tokens;
    await delay(100);
    assert.equal(live.cancelled, 0);
    assert.ok(live.tokens > atFrame && live.tokens > prior);
    assert.equal(hub.application(a, source.sessionId), source);
    details.switchTokens = [prior, atFrame, live.tokens];
    metrics['multi:S5-cancels'] = summarize([live.cancelled], 'cancels');
  } finally {
    mock.finish();
    try {
      await Promise.allSettled(tasks);
      ui?.unmount();
      await ui?.waitUntilExit();
    } finally {
      input.destroy(); output.destroy();
      try {
        await app?.close();
        app = ui = undefined;
        tasks.length = 0;
        if (rss) {
          await new Promise(resolve => setImmediate(resolve));
          rss.closed = process.memoryUsage.rss();
          metrics['multi:S8-rss-after-close'] = summarize([100 * (rss.closed / rss.baseline - 1)], '%');
        }
      } finally {await iso.cleanup();}
    }
  }
  progress('S9: checking stopped jobs and released MCP and browser slots');
  for (const [name, value] of Object.entries({jobs: listBackgroundJobs().length, ...budget.active})) {
    metrics['multi:S9-' + name] = summarize([value], 'children');
  }
  return {metrics, details};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const durationMs = multiSessionDuration(process.argv.slice(2));
  const report = await runMultiSessionBench({durationMs, s8DurationMs: s8Duration(process.argv.slice(2)), progress: message => console.error('[multi] ' + message)});
  console.log(JSON.stringify(report, null, 2));
  if (process.argv.includes('--check')) {
    const failures = multiSessionFailures(report.metrics);
    if (failures.length) {
      console.error(failures.join('\n'));
      process.exitCode = 1;
    }
  }
}
