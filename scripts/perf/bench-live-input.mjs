// Offline, real terminal compositor. Build first, then run npm run perf:live [-- --quick].
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {monitorEventLoopDelay, performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {createElement} from 'react';
import {createApplication} from '../../dist/src/application.js';
import {loadConfig} from '../../dist/src/config/config.js';
import {applyUiSettings, defaultUiSettings} from '../../dist/src/config/ui-settings.js';
import {perf} from '../../dist/src/runtime/perf.js';
import {ApplicationStage} from '../../dist/src/tui/application.js';
import {renderTerminal} from '../../dist/src/tui/terminal/terminal.js';
import {buildStageRows} from '../../dist/src/tui/timeline/stage.js';
import {TerminalScreen} from '../../dist/tests/terminal-screen.js';
import {createIsolatedEnv, MockInput, MockOutput, populateTimelineStore, summarize} from './utils.mjs';

const quick = process.argv.includes('--quick');
const keys = 'abcdefghijklmnopqrstuvwxyz0123456789abcd'.slice(0, quick ? 10 : 40);
const prefix = 'z7q-';
const columns = 140, rows = 44;
const pieces = ['stream ', '文字', ' output ', 'item ', 'delta ', 'line\n'];
const round = n => +n.toFixed(2);
const waitUntil = async due => {
  const ms = due - performance.now();
  if (ms > 0) await delay(ms);
};

// Replay outside the measured interval. A letter in a streaming reply is not a key echo.
// Multiple keystrokes can be presented in one frame. Charge each to its first visible frame.
function echoes(frames, presses) {
  const screen = new TerminalScreen();
  screen.resize(columns, rows);
  const latency = [], total = [];
  let draft = '';
  for (const [at, chunk] of frames) {
    screen.write(chunk);
    screen.text = '';
    if (at < presses[0].at) continue;
    draft = screen.lines.slice(-8).find(line => line.includes(prefix)) ?? '';
    while (latency.length < presses.length && draft.includes(prefix + keys.slice(0, latency.length + 1))) {
      const press = presses[latency.length];
      assert.ok(at >= press.at);
      latency.push(at - press.at);
      total.push(at - press.due);
    }
  }
  screen.destroy();
  assert.ok(draft.includes(prefix + keys), 'Incomplete final composer draft: ' + draft);
  assert.equal(latency.length, presses.length);
  return {echo: summarize(latency), scheduledEcho: summarize(total)};
}

async function run(history, streams) {
  const iso = await createIsolatedEnv('logox-live-input-');
  const input = new MockInput(), output = new MockOutput(columns, rows);
  const loop = monitorEventLoopDelay({resolution: 1});
  const frames = [], presses = [];
  const oldLog = process.env.LOGOX_PERF_FILE;
  const log = join(iso.root, 'perf.jsonl');
  process.env.LOGOX_PERF_FILE = log;
  perf.configure(false);
  let app, instance;
  try {
    const config = await loadConfig(iso.project, {}, iso.env, iso.home, iso.home);
    app = await createApplication({cwd: iso.project, config, resourceOptions: {home: iso.home, boundary: iso.home},
      env: iso.env, authPath: join(iso.home, '.logox', 'auth.json'), provider: {async respond() {throw new Error('Unexpected model request');}}});
    const {sessionId, store} = app;
    applyUiSettings({...defaultUiSettings, theater: 'off'});
    const loaded = populateTimelineStore(store, sessionId, history, buildStageRows, columns - 3);
    const live = ['logox', 'techne', 'kalon', 'aletheia'].slice(0, streams).map((ownerId, i) => {
      const activityId = 'live-' + ownerId;
      store.activities.create({sessionId, ownerId, activityId, kind: i ? 'actor' : 'director',
        status: 'running', title: 'Live ' + ownerId, stage: 'Replying', detail: '',
        ...(i ? {parentActivityId: 'live-logox', rootActivityId: 'live-logox', batchId: 'live-batch', inputKind: 'director'} : {inputKind: 'human'})});
      return {id: store.message(sessionId, ownerId, 'assistant', 'Live: ', {activityId}), text: 'Live: '};
    });
    output.onWrite = chunk => frames.push([performance.now(), chunk]);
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
    perf.configure(true);
    loop.enable();
    const start = performance.now();
    const duration = keys.length * 55 + 250, chunks = Math.floor(duration * 0.15);
    await Promise.all([
      (async () => {
        for (let i = 0; i < keys.length; i++) {
          const due = start + 100 + i * 55;
          await waitUntil(due);
          presses.push({due, at: performance.now()});
          input.write(keys[i]);
        }
      })(),
      ...live.map(async (stream, index) => {
        for (let n = 0; n < chunks; n++) {
          await waitUntil(start + n * 1000 / 150 + index);
          const piece = pieces[(n + index) % pieces.length];
          stream.text += piece;
          store.appendMessage(stream.id, piece);
        }
      }),
    ]);
    store.flush();
    await instance.waitUntilRenderFlush();
    loop.disable();
    perf.configure(false);
    await delay(100);
    await instance.waitUntilRenderFlush();
    output.onWrite = null;
    for (const stream of live) assert.equal(store.getSnapshot().messages.find(m => m.id === stream.id)?.text, stream.text);
    const samples = echoes(frames, presses);
    frames.length = 0;
    global.gc?.();
    const heapDeltaMiB = global.gc ? round((process.memoryUsage().heapUsed - heap) / 1048576) : null;
    const summaries = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).renders?.stage_rows).filter(Boolean);
    assert.ok(summaries.length, 'No timeline measurements recorded');
    const count = summaries.reduce((n, s) => n + s.count, 0);
    const sumMs = round(summaries.reduce((n, s) => n + s.sumMs, 0));
    return {history, streams, loaded, chunks, ...samples, loopP99: round(loop.percentile(99) / 1e6),
      stage: {count, sumMs, meanMs: round(sumMs / count)}, heapDeltaMiB};
  } finally {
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

for (const history of [80, 5000]) {
  for (const streams of [1, 4]) {
    console.error('Live input: ' + history + ' rows, ' + streams + ' streams');
    console.log(JSON.stringify(await run(history, streams)));
  }
}
