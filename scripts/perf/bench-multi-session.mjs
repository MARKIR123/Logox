#!/usr/bin/env node
// Offline, real Ink stage and workspace hosts. --duration-ms 5000, or --full for 60 s.
import assert from 'node:assert/strict';
import {mkdir, rmdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {createElement, Profiler} from 'react';
import {createTerminalApplication} from '../../dist/src/application.js';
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
  return {provider, register, finish: () => {finished = true;}};
}

async function timed(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout waiting for ' + label)), 10000);
    })]);
  } finally {clearTimeout(timer);}
}

async function painted(output, marker, action) {
  const frame = Promise.withResolvers();
  let buffer = '';
  output.onWrite = text => {
    buffer += text;
    if (buffer.includes(marker)) frame.resolve(performance.now());
  };
  const start = performance.now();
  try {
    const [end] = await timed(Promise.all([frame.promise, action()]), marker);
    return end - start;
  } finally {output.onWrite = null;}
}

async function browse(app, input, output, keys, metrics) {
  const hub = app.workspaceHub;
  const rows = hub.getSnapshot().workspaces;
  assert.equal(rows.length, 20);
  assert.equal(rows.filter(w => w.state === 'history-only').length, 2);
  assert.equal(rows.filter(w => w.state === 'missing').length, 3);
  let openings = 0;
  const original = ProjectHost.open;
  ProjectHost.open = function (...args) {openings++; return original.apply(this, args);};
  try {
    const left = await painted(output, 'WORKSPACES', () => input.write('\x12'));
    metrics['multi:S4-left-frame'] = summarize([left]);
    const id = app.surfaces.getSnapshot().id;
    // Time the read itself separately from the intentional 80 ms navigation debounce.
    for (const name of ['cold', 'warm']) {
      const start = performance.now();
      await app.surfaces.previewWorkspace(id, keys[1], true);
      const duration = performance.now() - start;
      assert.equal(app.surfaces.getSnapshot().items.filter(i => i.session.state !== 'new').length, 100);
      metrics['multi:S4-right-' + name] = summarize([duration]);
    }
    assert.equal(openings, 0);
    metrics['multi:S4-hosts'] = summarize([openings], 'hosts');
  } finally {
    ProjectHost.open = original;
    app.surfaces.cancel();
  }
}

async function exercise(input, durationMs, metrics, frames) {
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
      if (nextKey <= nextWheel) send('abcdef'[keys++ % 6]);
      if (nextWheel <= nextKey) send('\x1b[<' + (wheels++ % 2 ? 65 : 64) + ';8;8M');
    }
  } finally {
    frames.capture = undefined;
    delayMonitor.disable();
  }
  assert.ok(samples.length && keys && wheels);
  const distribution = times => ({...summarize(times), p99: round(percentile(times.sort((a, b) => a - b), .99))});
  metrics['multi:S1-input-frame'] = distribution(samples);
  metrics['multi:S1-ink-render'] = distribution(renderTimes);
  metrics['multi:S1-event-loop-p99'] = summarize([delayMonitor.percentile(99) / 1e6]);
  return {keys, wheels};
}

export async function runMultiSessionBench({durationMs = 5000, progress = () => {}} = {}) {
  const iso = await createIsolatedEnv('logox-perf-multi-');
  const input = new MockInput(), output = new MockOutput(120, 32);
  const mock = streamingProvider(), metrics = {}, frames = {};
  let app, ui, commits = 0;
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
    const config = await loadConfig(iso.project, {}, iso.env, iso.home, iso.home);
    app = await createTerminalApplication({cwd: iso.project, sessionId: 'foreground', config, env: iso.env,
      resourceOptions: {home: iso.home, boundary: iso.home}, authPath: join(iso.home, '.logox', 'auth.json'), provider: mock.provider});
    const hub = app.workspaceHub;
    ui = renderTerminal(createElement(Profiler, {id: 'foreground', onRender: () => commits++},
      createElement(ApplicationStage, {application: app})), {stdout: output, stdin: input, stderr: output, interactive: true,
      alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false, patchConsole: false,
      onRender: ({renderTime}) => frames.capture?.(renderTime)});
    await ui.waitUntilRenderFlush();
    assert.ok(commits > 0, 'React Profiler unavailable');
    progress('S4: cold /resume and previews');
    await browse(app, input, output, keys, metrics);
    for (let i = 0; i < 120; i++) app.store.message(app.sessionId, 'logox', 'user', 'Foreground timeline row ' + i);
    app.store.flush();
    await ui.waitUntilRenderFlush();
    const backgrounds = [];
    for (const key of [a, b]) for (let i = 0; i < 2; i++) {
      const {id} = await hub.createSession(key);
      backgrounds.push({key, session: hub.application(key, id)});
    }
    await delay(250);
    const before = commits;
    await delay(250);
    const baseline = commits - before;
    progress('S3: measuring extra foreground commits under background streaming');
    const streams = await Promise.all(backgrounds.map(({key, session}, i) => stream('stream-' + i, key, session)));
    await delay(100);
    const start = commits;
    const {session} = backgrounds[0];
    const message = session.store.message(session.sessionId, 'logox', 'assistant', 'Burst');
    for (let i = 0; i < 1000; i++) {
      session.store.appendMessage(message, '.');
      session.store.flush();
    }
    await delay(250);
    const loaded = commits - start;
    metrics['multi:S3-extra-commits'] = summarize([loaded - baseline], 'commits');
    assert.equal(loaded - baseline, 0, 'Background work rendered the foreground');
    progress('S1: typing and scrolling over four streams for ' + durationMs + ' ms');
    const initialTokens = streams.map(s => s.tokens);
    const events = await exercise(input, durationMs, metrics, frames);
    const backgroundTokens = streams.map((s, i) => s.tokens - initialTokens[i]);
    assert.ok(backgroundTokens.every(n => n > 0));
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
    return {metrics, details: {durationMs, ...events, backgroundTokens, mockTools: streams.map(s => s.tools),
      baseline, loaded, switchTokens: [prior, atFrame, live.tokens], cancelled: live.cancelled}};
  } finally {
    mock.finish();
    try {
      await Promise.allSettled(tasks);
      ui?.unmount();
      await ui?.waitUntilExit();
    } finally {
      input.destroy(); output.destroy();
      try {await app?.close();} finally {await iso.cleanup();}
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const durationMs = multiSessionDuration(process.argv.slice(2));
  const report = await runMultiSessionBench({durationMs, progress: message => console.error('[multi] ' + message)});
  console.log(JSON.stringify(report, null, 2));
}
