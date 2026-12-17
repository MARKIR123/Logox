// Offline, real terminal compositor. Build first, then run npm run perf:live [-- --stress --theater --quick --long --background --workers].
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {constants, monitorEventLoopDelay, performance, PerformanceObserver} from 'node:perf_hooks';
import {Writable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {createElement} from 'react';
import {createTerminalApplication} from '../../dist/src/application.js';
import {loadConfig} from '../../dist/src/config/config.js';
import {applyUiSettings, defaultUiSettings} from '../../dist/src/config/ui-settings.js';
import {perf} from '../../dist/src/runtime/perf.js';
import {ApplicationStage} from '../../dist/src/tui/application.js';
import {renderTerminal} from '../../dist/src/tui/terminal/terminal.js';
import {TerminalPlane} from '../../dist/src/tui/terminal/terminal-plane.js';
import {buildStageRows} from '../../dist/src/tui/timeline/stage.js';
import {TerminalScreen} from '../../dist/tests/terminal-screen.js';
import {createIsolatedEnv, MockInput, percentile, populateTimelineStore, summarize} from './utils.mjs';

// Compare thinking alone with two visible actor cards: one drafting arguments, one updating a Script.
const workers = process.argv.includes('--workers');
const theater = process.argv.includes('--theater');
const background = process.argv.includes('--background');
const quick = process.argv.includes('--quick');
const stress = process.argv.includes('--stress');
const long = process.argv.includes('--long');
const keyInterval = stress ? 110 : 55;
const keys = 'abcdefghijklmnopqrstuvwxyz0123456789abcd'.repeat(3).slice(0, quick ? 10 : stress ? 100 : 40);
const prefix = 'z7q-';
const columns = 140, rows = 44;
const pieces = stress
  ? ['流式输出期间', '长行自动换行', ' code ', 'abcdefghijklmno'.repeat(3), '中英混排', '👩‍💻', ' 连续追加']
  : ['stream ', '文字', ' output ', 'item ', 'delta ', 'line\n'];
const round = n => +n.toFixed(2);
const waitUntil = async due => {
  const ms = due - performance.now();
  if (ms > 0) await delay(ms);
};

function distribution(values, unit = 'ms') {
  return {...summarize(values, unit), p99: round(percentile([...values].sort((a, b) => a - b), 0.99))};
}

// Keep Writable's FIFO and drain semantics. Measure at the write callback,
// including time spent behind earlier writes. Empty flush markers are not frames.
class TimedOutput extends Writable {
  isTTY = true;
  columns = columns;
  rows = rows;
  frames = [];
  constructor(kibPerSec) {
    super({highWaterMark: 16 * 1024});
    this.kibPerSec = kibPerSec;
  }
  _write(chunk, _encoding, done) {
    if (!this.kibPerSec || !chunk.length) return done();
    setTimeout(done, Math.ceil(1000 * chunk.length / (this.kibPerSec * 1024)));
  }
  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') {callback = encoding; encoding = undefined;}
    if (!chunk.length) return super.write(chunk, encoding, callback);
    const frame = {sent: performance.now(), chunk: chunk.toString(), bytes: Buffer.byteLength(chunk), queued: this.writableLength};
    this.frames.push(frame);
    const accepted = super.write(chunk, encoding, error => {
      frame.at = performance.now();
      callback?.(error);
    });
    frame.blocked = !accepted;
    return accepted;
  }
}

function outputStats(frames, start, end) {
  const writes = frames.filter(f => f.sent >= start && f.sent <= end);
  const paints = writes.filter(f => f.chunk.includes('\x1b[?2026h'));
  assert.ok(paints.length > 1, 'No synchronized terminal frames');
  return {
    bytes: writes.reduce((sum, f) => sum + f.bytes, 0),
    backpressure: writes.filter(f => f.blocked).length,
    queuedBytes: distribution(writes.map(f => f.queued), 'bytes'),
    frameBytes: distribution(paints.map(f => f.bytes), 'bytes'),
    frameGap: distribution(paints.slice(1).map((f, i) => f.at - paints[i].at)),
    writeMs: distribution(paints.map(f => f.at - f.sent)),
  };
}

// Replay outside the measured interval. A letter in a streaming reply is not a key echo.
// Multiple keystrokes can be presented in one frame. Charge each to its first visible frame.
function echoes(frames, presses) {
  const screen = new TerminalScreen();
  screen.resize(columns, rows);
  const latency = [], total = [], generated = [];
  let draft = '';
  for (const {at, sent, chunk} of frames) {
    assert.ok(Number.isFinite(at), 'Output did not finish before replay');
    screen.write(chunk);
    screen.text = '';
    if (at < presses[0].at) continue;
    draft = screen.lines.slice(-8).find(line => line.includes(prefix)) ?? '';
    while (latency.length < presses.length && draft.includes(prefix + keys.slice(0, latency.length + 1))) {
      const press = presses[latency.length];
      assert.ok(sent >= press.at, 'Echo predates input');
      generated.push(sent - press.at);
      latency.push(at - press.at);
      total.push(at - press.due);
    }
  }
  screen.destroy();
  assert.ok(draft.includes(prefix + keys), 'Incomplete final composer draft: ' + draft);
  assert.equal(latency.length, presses.length);
  return {toWrite: distribution(generated), echo: distribution(latency), scheduledEcho: distribution(total)};
}

async function run(history, streams, kibPerSec) {
  const iso = await createIsolatedEnv('logox-live-input-');
  const input = new MockInput(), output = new TimedOutput(kibPerSec);
  const loop = monitorEventLoopDelay({resolution: 1});
  const presses = [], gc = [];
  // The runtime log aggregates bounded sample windows. Keep exact percentiles for
  // the entire input interval here, without mixing in the initial history build.
  const stageMs = [], record = perf.recordRender;
  let lastSnapshot, repeated = 0, reusedStream = 0;
  const present = TerminalPlane.prototype.present;
  let streamPresents = 0, otherPresents = 0, activeFrames = 0;
  const observe = entries => {for (const e of entries) gc.push({start: e.startTime, ms: e.duration, major: e.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR});};
  const observer = new PerformanceObserver(list => observe(list.getEntries()));
  const oldLog = process.env.LOGOX_PERF_FILE;
  const log = join(iso.root, 'perf.jsonl');
  process.env.LOGOX_PERF_FILE = log;
  perf.configure(false);
  let app, instance;
  try {
    const config = await loadConfig(iso.project, {}, iso.env, iso.home, iso.home);
    app = await createTerminalApplication({cwd: iso.project, config, resourceOptions: {home: iso.home, boundary: iso.home},
      env: iso.env, authPath: join(iso.home, '.logox', 'auth.json'), provider: {async respond() {throw new Error('Unexpected model request');}}});
    const hidden = background ? app.activeSession() : undefined;
    if (hidden) await app.submit('/new');
    const {sessionId, store} = app;
    const hiddenIds = [];
    let attentionUpdates = 0;
    const stopAttention = app.subscribeAttention(() => {attentionUpdates++;});
    applyUiSettings({...defaultUiSettings, theater: theater ? 'always' : 'off', theaterGraphics: 'halfblock'});
    const builds = [];
    const loaded = populateTimelineStore(store, sessionId, history, (...args) => {
      const start = performance.now();
      const rows = buildStageRows(...args);
      builds.push({rows: rows.length, ms: round(performance.now() - start)});
      return rows;
    }, columns - 3);
    assert.ok(loaded.rows >= history);
    const owners = workers ? ['logox', 'techne', 'aletheia'] : ['logox', 'techne', 'kalon', 'aletheia'];
    const live = owners.slice(0, streams).map((ownerId, i) => {
      if (hidden) hiddenIds.push(hidden.store.message(hidden.sessionId, ownerId, 'assistant', workers ? '' : 'Live: '));
      const activityId = 'live-' + ownerId;
      store.activities.create({sessionId, ownerId, activityId, kind: i ? 'actor' : 'director',
        status: 'running', title: 'Live ' + ownerId, stage: 'Replying', detail: '',
        ...(i ? {parentActivityId: 'live-logox', rootActivityId: 'live-logox', batchId: 'live-batch', inputKind: 'director'} : {inputKind: 'human'})});
      if (workers) {
        store.message(sessionId, ownerId, 'user', 'Inspect active worker ' + ownerId, {activityId, inputKind: i ? 'director' : 'human'});
        const tool = i === 2, call = {id: 'worker-call', name: 'Script', arguments: JSON.stringify({description: 'Inspect live changes', code: 'return 1'})};
        const step = {title: tool ? 'Script' : 'Thinking', state: 'running', elapsedMs: 0, runningSince: Date.now(),
          ...(tool ? {call, callId: call.id} : {groupId: activityId})};
        const text = tool ? 'Script\n' + call.arguments : 'Inspecting history. ';
        if (hidden) hidden.store.updateMessage(hiddenIds[i], {text});
        const id = store.message(sessionId, ownerId, tool ? 'notice' : 'assistant', text, {activityId, kind: tool ? 'tool' : 'thinking', step});
        return {id, text, step};
      }
      return {id: store.message(sessionId, ownerId, 'assistant', 'Live: ', {activityId}), text: 'Live: '};
    });
    instance = renderTerminal(createElement(ApplicationStage, {application: app}), {
      stdout: output, stderr: output, stdin: input, interactive: true, alternateScreen: true,
      incrementalRendering: true, maxFps: 60, patchConsole: false, exitOnCtrlC: false,
    });
    await delay(160);
    input.write(prefix);
    await delay(100);
    await instance.waitUntilRenderFlush();
    global.gc?.();
    const heap = process.memoryUsage().heapUsed;
    TerminalPlane.prototype.present = function (frame) {
      if (workers && streams === 3 && frame.rows.filter(row => row.animation?.active || row.animation?.step?.state === 'running').length >= 3) activeFrames++;
      if (frame.streaming) streamPresents++;
      else otherPresents++;
      return present.call(this, frame);
    };
    perf.recordRender = function (name, ms, detail) {
      if (name === 'stage_rows') {
        stageMs.push(ms);
        const snapshot = store.getSnapshot();
        if (snapshot === lastSnapshot) repeated++;
        if (detail?.reusedStream) reusedStream++;
        lastSnapshot = snapshot;
      }
      record.call(this, name, ms, detail);
    };
    perf.configure(true);
    loop.enable();
    observer.observe({entryTypes: ['gc']});
    const start = performance.now();
    const duration = keys.length * keyInterval + 250, chunks = Math.floor(duration * 0.15);
    await Promise.all([
      (async () => {
        for (let i = 0; i < keys.length; i++) {
          const due = start + 100 + i * keyInterval;
          await waitUntil(due);
          presses.push({due, at: performance.now()});
          input.write(keys[i]);
        }
      })(),
      ...live.map(async (stream, index) => {
        for (let n = 0; n < chunks; n++) {
          await waitUntil(start + n * 1000 / 150 + index);
          if (workers && index > 0) {
            if (index === 1 && n % 38 === 0) store.updateMessage(stream.id, {step: {...stream.step, drafting: {tool: 'Write', chars: n * 10}}});
            if (index === 2 && n % 15 === 0) store.updateMessage(stream.id, {step: {...stream.step, script: [{wave: 0, state: 'running', elapsedMs: n * 6,
              call: {name: 'Read', id: 'read', arguments: '{"file_path":"file.ts"}'}, text: ''}]}});
            continue;
          }
          const piece = stress && n % 20 === 19 ? '\n' : pieces[(n + index) % pieces.length];
          stream.text += piece;
          store.appendMessage(stream.id, piece);
          hidden?.store.appendMessage(hiddenIds[index], piece);
        }
      }),
    ]);
    store.flush();
    hidden?.store.flush();
    await instance.waitUntilRenderFlush();
    const end = performance.now();
    perf.recordRender = record;
    TerminalPlane.prototype.present = present;
    loop.disable();
    observe(observer.takeRecords());
    observer.disconnect();
    perf.configure(false);
    await delay(100);
    await instance.waitUntilRenderFlush();
    const frames = output.frames;
    output.frames = [];
    const writes = outputStats(frames, start, end);
    const pauses = gc.filter(e => e.start >= start && e.start < end);
    for (const stream of live) assert.equal(store.getSnapshot().messages.find(m => m.id === stream.id)?.text, stream.text);
    stopAttention();
    if (hidden) {
      assert.equal(attentionUpdates, 0, 'Plain deltas published a background interaction');
      for (const [index, id] of hiddenIds.entries()) assert.equal(hidden.store.getSnapshot().messages.find(m => m.id === id)?.text, live[index].text);
    }
    const samples = echoes(frames, presses);
    frames.length = 0;
    global.gc?.();
    const heapDeltaMiB = global.gc ? round((process.memoryUsage().heapUsed - heap) / 1048576) : null;
    const summaries = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).renders).filter(Boolean);
    const metric = name => {
      const buckets = summaries.map(summary => summary[name]).filter(Boolean);
      const count = buckets.reduce((n, s) => n + s.count, 0);
      const sumMs = round(buckets.reduce((n, s) => n + s.sumMs, 0));
      return {count, sumMs, meanMs: count ? round(sumMs / count) : 0, maxMs: Math.max(0, ...buckets.map(s => s.maxMs))};
    };
    const stage = metric('stage_rows'), plane = metric('plane_flush'), perch = metric('theater_perch');
    assert.ok(stage.count && plane.count, 'Missing timeline or compositor measurements');
    assert.equal(stage.count, stageMs.length);
    assert.equal(perch.count > 0, theater, 'Theater visibility did not match the requested scenario');
    if (workers && streams === 3) assert.ok(activeFrames > 1, 'Both workers and thinking must animate together');
    return {history, streams, ...(workers && {activeFrames}), backgroundStreams: hiddenIds.length, attentionUpdates, loaded, builds, chunks, theater, kibPerSec, elapsedMs: round(end - start), ...samples, writes,
      gc: {...distribution(pauses.map(e => e.ms)), major: pauses.filter(e => e.major).length},
      loopP99: round(loop.percentile(99) / 1e6), loopMax: round(loop.max / 1e6),
      stage: {...stage, repeated, reusedStream}, stageLatency: distribution(stageMs), plane: {...plane, streamPresents, otherPresents}, perch, heapDeltaMiB};
  } finally {
    TerminalPlane.prototype.present = present;
    perf.recordRender = record;
    observer.disconnect();
    loop.disable();
    perf.configure(false);
    if (oldLog === undefined) delete process.env.LOGOX_PERF_FILE;
    else process.env.LOGOX_PERF_FILE = oldLog;
    instance?.unmount();
    await instance?.waitUntilExit();
    await app?.close();
    input.destroy();
    output.destroy();
    applyUiSettings(defaultUiSettings);
    await iso.cleanup();
  }
}

const scenarios = workers ? [[15000, 1, 0], [15000, 3, 0]] : long ? [[100000, 4, 0], [100000, 4, 256]]
  : stress ? [[5000, 4, 0], [5000, 4, 256]] : [[80, 1, 0], [80, 4, 0], [5000, 1, 0], [5000, 4, 0]];
for (const [history, streams, kibPerSec] of scenarios) {
  console.error('Live input' + (theater ? ' (half-block theater)' : '') + ': ' + history + ' rows, ' + streams + ' streams, ' + (kibPerSec ? kibPerSec + ' KiB/s' : 'immediate writes'));
  console.log(JSON.stringify(await run(history, streams, kibPerSec)));
}
