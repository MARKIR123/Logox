// Session restore (--resume of ~10k records), memory (post-restore & post-10min simulated stream),
// and idle CPU / timer wakeup benchmarks.
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {createElement, Profiler} from 'react';
import {loadConfig} from '../../dist/src/config/config.js';
import {projectDataDir} from '../../dist/src/config/project-data.js';
import {createApplication} from '../../dist/src/application.js';
import {applyTheme} from '../../dist/src/tui/appearance/theme.js';
import {applyUiSettings, defaultUiSettings} from '../../dist/src/config/ui-settings.js';
import {renderTerminal} from '../../dist/src/tui/terminal/terminal.js';
import {ApplicationStage} from '../../dist/src/tui/application.js';
import {imageGraphics} from '../../dist/src/tui/terminal/image-graphics.js';
import {MockInput, MockOutput, createIsolatedEnv, summarize, writeSyntheticLedgerOnDisk} from './utils.mjs';

const COLS = 140;
const ROWS = 44;

function memMb() {
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const m = process.memoryUsage();
  return {
    rssMb: +(m.rss / (1024 * 1024)).toFixed(2),
    heapUsedMb: +(m.heapUsed / (1024 * 1024)).toFixed(2),
    heapTotalMb: +(m.heapTotal / (1024 * 1024)).toFixed(2),
    externalMb: +(m.external / (1024 * 1024)).toFixed(2),
  };
}

export async function runRestoreMemoryBench({quick = false} = {}) {
  const iso = await createIsolatedEnv('logox-perf-restore-');
  const sessionId = 'perf-resume-10k';
  const dataDir = projectDataDir(iso.project, iso.home);
  const recordCount = 10_000;

  try {
    const generated = await writeSyntheticLedgerOnDisk({dataDir, project: iso.project, sessionId, recordCount});
    process.stderr.write(`[restore] wrote ${generated.records} records (${generated.tasks} tasks)\n`);
    const config = await loadConfig(iso.project, {}, iso.env, iso.home, iso.home);
    applyTheme(config.theme);
    const mockProvider = {async respond() { return {stop: 'complete', message: {role: 'assistant', text: 'ok'}}; }};

    // 1. Measure --resume cold restore of 10k-record ledger (repeated runs)
    const restoreSamples = [];
    const restoreToFirstFrameSamples = [];
    const restoreRuns = quick ? 2 : 3;
    let lastApp = null;
    let lastRestoredMessages = 0;

    for (let i = 0; i < restoreRuns; i++) {
      const t0 = performance.now();
      const app = await createApplication({
        cwd: iso.project,
        config,
        resume: true,
        provider: mockProvider,
        env: iso.env,
        resourceOptions: {home: iso.home, boundary: iso.home},
        authPath: `${iso.home}/.logox/auth.json`,
      });
      const tRestored = performance.now();
      restoreSamples.push(tRestored - t0);
      lastRestoredMessages = app.store.getSnapshot().messages.length;
      process.stderr.write(`[restore] run ${i + 1}/${restoreRuns}: createApp=${(tRestored - t0).toFixed(0)}ms (${lastRestoredMessages} msgs)\n`);

      // Measure time from restore start to first painted TUI frame
      applyUiSettings({...defaultUiSettings, theater: 'off'});
      const input = new MockInput();
      const output = new MockOutput(COLS, ROWS);
      const instance = renderTerminal(createElement(ApplicationStage, {application: app}), {
        stdout: output, stdin: input, stderr: output,
        interactive: true, alternateScreen: true, incrementalRendering: true,
        maxFps: 60, patchConsole: false, exitOnCtrlC: false,
      });
      await instance.waitUntilRenderFlush();
      const tFirst = performance.now() - t0;
      restoreToFirstFrameSamples.push(tFirst);
      process.stderr.write(`[restore] run ${i + 1}/${restoreRuns}: toFirstFrame=${tFirst.toFixed(0)}ms\n`);

      if (i < restoreRuns - 1) {
        instance.unmount();
        await instance.waitUntilExit();
        await app.close();
        input.destroy();
        output.destroy();
      } else {
        // Keep the last restored app mounted for memory & streaming tests
        lastApp = {app, instance, input, output};
      }
    }

    const memAfterRestore = memMb();

    // Measure a single live stream flush on top of the 10k-record restored session
    const {app, instance, input, output} = lastApp;
    const probeAct = 'probe-stream-10k';
    app.store.activities.create({
      sessionId: app.sessionId, activityId: probeAct, ownerId: 'logox', kind: 'director',
      title: 'Stream probe', status: 'running', stage: 'Replying', detail: '', inputKind: 'human',
    });
    const probeMsg = app.store.message(app.sessionId, 'logox', 'assistant', 'Probe line:\n', {activityId: probeAct, time: Date.now()});
    await instance.waitUntilRenderFlush();
    const restoredFlushSamples = [];
    for (let i = 0; i < 10; i++) {
      app.store.appendMessage(probeMsg, `token-${i} 中文测试 `);
      const tf0 = performance.now();
      app.store.flush();
      restoredFlushSamples.push(performance.now() - tf0);
    }
    app.store.activities.update(app.sessionId, probeAct, {status: 'completed', stage: 'Completed', finishedAt: Date.now()});
    await instance.waitUntilRenderFlush();
    process.stderr.write(`[restore] 10k-session stream flush p50=${summarize(restoredFlushSamples).p50}ms\n`);

    instance.unmount();
    await instance.waitUntilExit();
    await app.close();
    input.destroy();
    output.destroy();

    // 2. Simulate 10 minutes of streaming on a live session (600s * 30 tok/s = 18,000 tokens across 60 turns,
    //    flushing every 15 tokens = 1,200 streaming frames to measure steady-state memory growth & leak behavior)
    const streamIso = await createIsolatedEnv('logox-perf-stream10m-');
    const streamCfg = await loadConfig(streamIso.project, {}, streamIso.env, streamIso.home, streamIso.home);
    const streamApp = await createApplication({
      cwd: streamIso.project, config: streamCfg, provider: mockProvider, env: streamIso.env,
      resourceOptions: {home: streamIso.home, boundary: streamIso.home},
      authPath: `${streamIso.home}/.logox/auth.json`,
    });
    const streamIn = new MockInput();
    const streamOut = new MockOutput(COLS, ROWS);
    const streamInstance = renderTerminal(createElement(ApplicationStage, {application: streamApp}), {
      stdout: streamOut, stdin: streamIn, stderr: streamOut,
      interactive: true, alternateScreen: true, incrementalRendering: true,
      maxFps: 60, patchConsole: false, exitOnCtrlC: false,
    });
    await streamInstance.waitUntilRenderFlush();
    const memBeforeStream = memMb();

    const streamTurns = quick ? 30 : 60;
    const tokensPerTurn = 300; // 60 * 300 = 18,000 tokens (~10 min at 30 tok/s)
    const tokenPieces = [
      'Streaming ', 'analysis ', 'output ', 'for ', 'long-horizon ', 'memory ', 'stability. ',
      '中文', '流式', '内存', '增长', '观测', '。',
      '\n- **Detail**: ', '`src/runtime/store.ts` ', 'retains ', 'messages.\n',
    ];
    const tStream0 = performance.now();
    for (let turn = 0; turn < streamTurns; turn++) {
      const actId = `sim-stream-${turn}`;
      streamApp.store.activities.create({
        sessionId: streamApp.sessionId, activityId: actId, ownerId: 'logox', kind: 'director',
        title: `Simulated stream turn ${turn}`, status: 'running', stage: 'Replying', detail: '', inputKind: 'human',
      });
      streamApp.store.message(streamApp.sessionId, 'logox', 'user', `Simulated prompt #${turn}`, {activityId: actId, inputKind: 'human', time: Date.now()});
      const msgId = streamApp.store.message(streamApp.sessionId, 'logox', 'assistant', '', {activityId: actId, time: Date.now()});
      for (let tok = 0; tok < tokensPerTurn; tok++) {
        streamApp.store.appendMessage(msgId, tokenPieces[(tok + turn) % tokenPieces.length]);
        if ((tok + 1) % 15 === 0) streamApp.store.flush();
      }
      streamApp.store.flush();
      streamApp.store.activities.update(streamApp.sessionId, actId, {status: 'completed', stage: 'Completed', finishedAt: Date.now()});
      if (turn % 10 === 9) await delay(0);
    }
    await delay(80);
    await streamInstance.waitUntilRenderFlush();
    const simStreamElapsedMs = +(performance.now() - tStream0).toFixed(2);
    const memAfterStream = memMb();
    process.stderr.write(`[restore] 10m simulated stream done in ${simStreamElapsedMs}ms (rss=${memAfterStream.rssMb}MB, heap=${memAfterStream.heapUsedMb}MB)\n`);

    streamInstance.unmount();
    await streamInstance.waitUntilExit();
    await streamApp.close();
    streamIn.destroy();
    streamOut.destroy();
    await streamIso.cleanup();

    // 3. Measure Idle CPU & wake-ups on a fresh idle session (both theater=default and theater=off)
    const measureIdle = async (theaterSetting) => {
      const idleIso = await createIsolatedEnv('logox-perf-idle-');
      const idleCfg = await loadConfig(idleIso.project, {}, idleIso.env, idleIso.home, idleIso.home);
      const idleApp = await createApplication({
        cwd: idleIso.project, config: idleCfg, provider: mockProvider, env: idleIso.env,
        resourceOptions: {home: idleIso.home, boundary: idleIso.home},
        authPath: `${idleIso.home}/.logox/auth.json`,
      });
      // Apply UI settings AFTER createApplication (which loads persisted UI preferences).
      applyUiSettings({...defaultUiSettings, theater: theaterSetting});
      imageGraphics.configure({protocol: 'halfblock', cell: {width: 8, height: 16}});
      const idleIn = new MockInput();
      const idleOut = new MockOutput(COLS, ROWS);
      let commits = 0;
      let historyFrames = 0;
      let inkFrames = 0;
      let collecting = false;
      const idleInstance = renderTerminal(
        createElement(Profiler, {id: `idle-${theaterSetting}`, onRender: () => { if (collecting) commits++; }},
          createElement(ApplicationStage, {application: idleApp})),
        {
          stdout: idleOut, stdin: idleIn, stderr: idleOut,
          interactive: true, alternateScreen: true, incrementalRendering: true,
          maxFps: 60, patchConsole: false, exitOnCtrlC: false,
          onHistoryFrame: () => { if (collecting) historyFrames++; },
          onRender: () => { if (collecting) inkFrames++; },
        },
      );
      try {
        await delay(500); // settle startup animations / initial effects
        await idleInstance.waitUntilRenderFlush();
        idleOut.resetStats();
        const idleWindowMs = quick ? 2500 : 4000;
        collecting = true;
        const cpu0 = process.cpuUsage();
        const t0 = performance.now();
        await delay(idleWindowMs);
        const elapsedMs = performance.now() - t0;
        const cpu = process.cpuUsage(cpu0);
        collecting = false;
        const cpuTotalMs = (cpu.user + cpu.system) / 1000;
        const cpuPct = +((cpuTotalMs / elapsedMs) * 100).toFixed(2);
        return {
          theater: theaterSetting,
          windowMs: +elapsedMs.toFixed(1),
          cpuMs: +cpuTotalMs.toFixed(2),
          cpuPct,
          stdoutWrites: idleOut.writes,
          stdoutBytes: idleOut.bytes,
          reactCommits: commits,
          inkFrames,
          historyFrames,
        };
      } finally {
        idleInstance.unmount();
        await idleInstance.waitUntilExit();
        await idleApp.close();
        idleIn.destroy();
        idleOut.destroy();
        await idleIso.cleanup();
      }
    };

    const idleDefaultTheater = await measureIdle(defaultUiSettings.theater);
    const idleTheaterOff = await measureIdle('off');

    return {
      metrics: {
        'restore:10k-createApp': summarize(restoreSamples),
        'restore:10k-to-first-frame': summarize(restoreToFirstFrameSamples),
        'restore:10k-stream-flush': summarize(restoredFlushSamples),
        'memory:post-restore-rss': {unit: 'MB', count: 1, min: memAfterRestore.rssMb, p50: memAfterRestore.rssMb, p95: memAfterRestore.rssMb, max: memAfterRestore.rssMb, mean: memAfterRestore.rssMb},
        'memory:post-restore-heap': {unit: 'MB', count: 1, min: memAfterRestore.heapUsedMb, p50: memAfterRestore.heapUsedMb, p95: memAfterRestore.heapUsedMb, max: memAfterRestore.heapUsedMb, mean: memAfterRestore.heapUsedMb},
        'memory:post-10m-stream-rss': {unit: 'MB', count: 1, min: memAfterStream.rssMb, p50: memAfterStream.rssMb, p95: memAfterStream.rssMb, max: memAfterStream.rssMb, mean: memAfterStream.rssMb},
        'memory:post-10m-stream-heap': {unit: 'MB', count: 1, min: memAfterStream.heapUsedMb, p50: memAfterStream.heapUsedMb, p95: memAfterStream.heapUsedMb, max: memAfterStream.heapUsedMb, mean: memAfterStream.heapUsedMb},
        'idle:cpu-default-theater': {unit: '%', count: 1, min: idleDefaultTheater.cpuPct, p50: idleDefaultTheater.cpuPct, p95: idleDefaultTheater.cpuPct, max: idleDefaultTheater.cpuPct, mean: idleDefaultTheater.cpuPct},
        'idle:cpu-theater-off': {unit: '%', count: 1, min: idleTheaterOff.cpuPct, p50: idleTheaterOff.cpuPct, p95: idleTheaterOff.cpuPct, max: idleTheaterOff.cpuPct, mean: idleTheaterOff.cpuPct},
      },
      details: {
        generated,
        restoredMessages: lastRestoredMessages,
        simStreamTokens: streamTurns * tokensPerTurn,
        simStreamElapsedMs,
        memAfterRestore,
        memBeforeStream,
        memAfterStream,
        idleDefaultTheater,
        idleTheaterOff,
      },
    };
  } finally {
    imageGraphics.dispose();
    applyUiSettings(defaultUiSettings);
    applyTheme({preset: 'logox-dark'});
    await iso.cleanup();
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll('\\', '/')}`) {
  const res = await runRestoreMemoryBench({quick: process.argv.includes('--quick')});
  console.log(JSON.stringify(res, null, 2));
}
