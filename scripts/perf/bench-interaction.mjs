// Interaction benchmarks with a long (~5000-row) session loaded in a real ApplicationStage:
// - Keystroke-to-frame latency in composer
// - Slash menu open ('/')
// - Opening /settings, /anamnesis, /model pages
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {createElement, Profiler} from 'react';
import {loadConfig} from '../../dist/src/config/config.js';
import {createApplication} from '../../dist/src/application.js';
import {applyTheme} from '../../dist/src/tui/appearance/theme.js';
import {applyUiSettings, defaultUiSettings} from '../../dist/src/config/ui-settings.js';
import {renderTerminal} from '../../dist/src/tui/terminal/terminal.js';
import {ApplicationStage} from '../../dist/src/tui/application.js';
import {buildStageRows} from '../../dist/src/tui/timeline/stage.js';
import {imageGraphics} from '../../dist/src/tui/terminal/image-graphics.js';
import {MockInput, MockOutput, createIsolatedEnv, populateTimelineStore, summarize} from './utils.mjs';

const COLS = 140;
const ROWS = 44;

export async function runInteractionBench({quick = false} = {}) {
  const iso = await createIsolatedEnv('logox-perf-interact-');
  applyUiSettings({...defaultUiSettings, theater: 'off'});
  imageGraphics.configure({protocol: 'halfblock', cell: {width: 8, height: 16}});

  const config = await loadConfig(iso.project, {}, iso.env, iso.home, iso.home);
  applyTheme(config.theme);

  const mockProvider = {
    async respond() {
      return {stop: 'complete', message: {role: 'assistant', text: 'ok'}};
    },
  };

  const application = await createApplication({
    cwd: iso.project,
    config,
    provider: mockProvider,
    env: iso.env,
    resourceOptions: {home: iso.home, boundary: iso.home},
    authPath: `${iso.home}/.logox/auth.json`,
  });

  // Populate ~5000 timeline rows into the live application store
  const populated = populateTimelineStore(application.store, application.sessionId, 5000, buildStageRows, COLS - 3);

  const input = new MockInput();
  const output = new MockOutput(COLS, ROWS);
  const keystrokeCommits = [];
  let recordCommits = false;

  const instance = renderTerminal(
    createElement(Profiler, {id: 'interact', onRender: (_id, _phase, ms) => { if (recordCommits) keystrokeCommits.push(ms); }},
      createElement(ApplicationStage, {application})),
    {
      stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, incrementalRendering: true,
      maxFps: 60, patchConsole: false, exitOnCtrlC: false,
    },
  );

  const waitForOutput = (predicate, timeoutMs = 5000) => new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      output.onWrite = null;
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for expected frame`));
    }, timeoutMs);
    output.onWrite = (chunk) => {
      buffer += chunk;
      if (predicate(buffer)) {
        clearTimeout(timer);
        output.onWrite = null;
        resolve(performance.now());
      }
    };
  });

  const openAndClosePage = async (command, expectedMarker, iterations) => {
    const samples = [];
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      const painted = waitForOutput(buf => buf.includes(expectedMarker), 8000);
      await application.submit(command);
      const tPaint = await painted;
      await instance.waitUntilRenderFlush();
      samples.push(tPaint - t0);
      // Close surface cleanly
      application.surfaces.cancel();
      await instance.waitUntilRenderFlush();
      await delay(30);
    }
    return samples;
  };

  try {
    await delay(150);
    await instance.waitUntilRenderFlush();

    // 1. Keystroke-to-frame latency with 5k-row session loaded
    const keystrokeSamples = [];
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const keyCount = quick ? 20 : 40;
    recordCommits = true;
    for (let i = 0; i < keyCount; i++) {
      const ch = chars[i % chars.length];
      const painted = waitForOutput(buf => buf.includes(ch), 3000);
      const t0 = performance.now();
      input.write(ch);
      const tPaint = await painted;
      await instance.waitUntilRenderFlush();
      keystrokeSamples.push(tPaint - t0);
      await delay(18);
    }
    recordCommits = false;
    // Clear composer draft with Ctrl+U
    input.write('\x15');
    await instance.waitUntilRenderFlush();
    await delay(40);

    // 2. Slash menu open ('/')
    const slashSamples = [];
    const slashCount = quick ? 6 : 12;
    for (let i = 0; i < slashCount; i++) {
      const painted = waitForOutput(buf => buf.includes('/settings') || buf.includes('/help') || buf.includes('/model'), 3000);
      const t0 = performance.now();
      input.write('/');
      const tPaint = await painted;
      await instance.waitUntilRenderFlush();
      slashSamples.push(tPaint - t0);
      // Clear '/' with Backspace
      input.write('\x7f');
      await instance.waitUntilRenderFlush();
      await delay(30);
    }

    // 3. Open /settings, /anamnesis, /model pages
    const pageRuns = quick ? 4 : 7;
    const settingsSamples = await openAndClosePage('/settings', 'Settings', pageRuns);
    const anamnesisSamples = await openAndClosePage('/anamnesis', 'Anamnesis', pageRuns);
    const modelSamples = await openAndClosePage('/model', 'Model', pageRuns);

    return {
      metrics: {
        'interact:keystroke-to-frame-5k': summarize(keystrokeSamples),
        'interact:keystroke-react-commit-5k': summarize(keystrokeCommits),
        'interact:slash-menu-open-5k': summarize(slashSamples),
        'interact:open-settings': summarize(settingsSamples),
        'interact:open-anamnesis': summarize(anamnesisSamples),
        'interact:open-model': summarize(modelSamples),
      },
      details: {
        loadedRows: populated.rows,
        loadedMessages: populated.messages,
      },
    };
  } finally {
    instance.unmount();
    await instance.waitUntilExit();
    await application.close();
    input.destroy();
    output.destroy();
    imageGraphics.dispose();
    applyUiSettings(defaultUiSettings);
    applyTheme({preset: 'logox-dark'});
    await iso.cleanup();
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll('\\', '/')}`) {
  const res = await runInteractionBench({quick: process.argv.includes('--quick')});
  console.log(JSON.stringify(res, null, 2));
}
