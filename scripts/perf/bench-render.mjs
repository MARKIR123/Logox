// Rendering benchmarks:
// - One frame cost for timeline of 50 / 500 / 5000 rows (cold stage document + viewport and plane paint, and warm frame)
// - Cost per streamed token delta (on 500-row and 5000-row timelines)
// - Scroll by wheel / page (on 5000-row timeline)
// - Resize (on 5000-row timeline)
// - Sidebar open (Ctrl+B / Team sidebar)
// - Theme switch (on 5000-row timeline)
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {createElement, Profiler} from 'react';
import {RuntimeStore} from '../../dist/src/runtime/store.js';
import {viewport} from '../../dist/src/tui/timeline/viewport.js';
import {buildStageDocument, buildStageRows} from '../../dist/src/tui/timeline/stage.js';
import {TerminalPlane} from '../../dist/src/tui/terminal/terminal-plane.js';
import {renderTerminal} from '../../dist/src/tui/terminal/terminal.js';
import {App} from '../../dist/src/tui/app.js';
import {applyTheme} from '../../dist/src/tui/appearance/theme.js';
import {applyUiSettings, defaultUiSettings} from '../../dist/src/config/ui-settings.js';
import {imageGraphics} from '../../dist/src/tui/terminal/image-graphics.js';
import {MockInput, MockOutput, populateTimelineStore, summarize} from './utils.mjs';

const COLS = 140;
const ROWS = 44;

function mockStatus(sessionId) {
  return (ownerId) => ({
    ownerId,
    name: ownerId === 'logox' ? 'Logox' : ownerId,
    model: {provider: 'mock', model: 'mock-fast'},
    effort: 'medium',
    permission: 'default',
    state: 'Idle',
    context: {tokens: 24_000, window: 131_072, high: false, estimated: false, over: false},
    tokens: 60_000,
    usage: {window: {input: 24_000, output: 6_000, cached: 18_000}, session: {input: 45_000, output: 15_000, cached: 35_000}},
    session: sessionId,
    project: process.cwd(),
  });
}

function measureStageFrame(targetRows, iterations = 7) {
  const coldSamples = [];
  const warmSamples = [];
  const paintSamples = [];
  let actualRows = 0;

  for (let i = 0; i < iterations; i++) {
    const store = new RuntimeStore();
    const sessionId = `stage-${targetRows}-${i}`;
    // Populate without pre-warming buildStageRows for the final target width
    const info = populateTimelineStore(store, sessionId, targetRows, i === 0 ? buildStageRows : null, COLS - 3);
    const snap = store.getSnapshot();
    const width = COLS - 3;

    // Cold production stage, including visible layout and overscan (fresh store messages, never cached at `width`)
    // For i === 0, populateTimelineStore called buildStageRows at width, so test at width - 1 for cold
    const coldWidth = i === 0 ? width - 1 : width;
    const t0 = performance.now();
    const document = buildStageDocument(snap, sessionId, 'logox', coldWidth, {}, null);
    const {rows, start} = viewport(document, ROWS - 6, null);
    const t1 = performance.now();
    coldSamples.push(t1 - t0);
    actualRows = document.length;

    // Paint one viewport frame through TerminalPlane
    const plane = new TerminalPlane(() => {});
    plane.afterInkWrite('\x1b[?1049h');
    const tp0 = performance.now();
    plane.present({
      rows,
      start,
      width: coldWidth,
      height: ROWS - 6,
      selection: null,
      motion: true,
    });
    plane.flush();
    paintSamples.push(performance.now() - tp0);
    plane.dispose();

    // Warm stage and viewport (same snapshot, same width, hover toggle)
    const tw0 = performance.now();
    const warm = buildStageDocument(snap, sessionId, 'logox', coldWidth, {}, i % 2 === 0 ? 'nonexistent' : null,
      undefined, undefined, undefined, document);
    viewport(warm, ROWS - 6, null);
    warmSamples.push(performance.now() - tw0);
    void info;
  }

  return {
    actualRows,
    coldBuild: summarize(coldSamples),
    warmBuild: summarize(warmSamples),
    planePaint: summarize(paintSamples),
  };
}

export async function runRenderBench({quick = false} = {}) {
  applyUiSettings({...defaultUiSettings, theater: 'off'});
  imageGraphics.configure({protocol: 'halfblock', cell: {width: 8, height: 16}});

  const stage50 = measureStageFrame(50, quick ? 5 : 9);
  const stage500 = measureStageFrame(500, quick ? 5 : 9);
  const stage5000 = measureStageFrame(5000, quick ? 3 : 5);

  // Build one rich ~5000-row store for full App interactive rendering benchmarks
  const sessionId = 'bench-render-5k';
  const store = new RuntimeStore();
  const info5k = populateTimelineStore(store, sessionId, 5000, buildStageRows, COLS - 3);

  const input = new MockInput();
  const output = new MockOutput(COLS, ROWS);
  const commits = [];
  const inkDraws = [];
  const historyDraws = [];
  let collecting = false;

  const instance = renderTerminal(
    createElement(Profiler, {id: 'render-bench', onRender: (_id, _phase, ms) => { if (collecting) commits.push(ms); }},
      createElement(App, {
        projectRoot: process.cwd(), stage: true, sessionId, store, getStatus: mockStatus(sessionId),
        onCancel() {}, async onClose() {}, async onSubmit() {},
      })),
    {
      stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, incrementalRendering: true,
      maxFps: 60, patchConsole: false, exitOnCtrlC: false,
      onHistoryFrame: ({renderTime}) => { if (collecting) historyDraws.push(renderTime); },
      onRender: ({renderTime}) => { if (collecting) inkDraws.push(renderTime); },
    },
  );

  try {
    await delay(120);
    await instance.waitUntilRenderFlush();

    // 1. Streamed token delta cost (direct plane stream on 5k timeline)
    const streamAct = 'live-stream-act';
    store.activities.create({
      sessionId, activityId: streamAct, ownerId: 'logox', kind: 'director',
      title: 'Live stream bench', status: 'running', stage: 'Replying', detail: '', inputKind: 'human',
    });
    const streamMsgId = store.message(sessionId, 'logox', 'assistant', 'Streaming reply start:\n', {activityId: streamAct, time: Date.now()});
    await delay(80);
    await instance.waitUntilRenderFlush();

    const pieces = [
      'Analyzing ', 'rendering ', 'pipeline ', 'cost ', 'per ', 'token ', 'delta. ',
      '中文', '流式', '增量', '排版', '测试', '。',
      '\n- **Point**: ', '`buildStageRows` ', 'updates ', 'incrementally.\n',
    ];
    const deltaAppendSamples = [];
    const deltaFlushSamples = [];
    const tokenCount = quick ? 80 : 160;
    collecting = true;
    for (let i = 0; i < tokenCount; i++) {
      const piece = pieces[i % pieces.length];
      const ta0 = performance.now();
      store.appendMessage(streamMsgId, piece);
      deltaAppendSamples.push(performance.now() - ta0);
      // Flush every 4 tokens (~4 tokens per 50ms coalesced frame at 80 tok/s) to measure per-frame stream cost
      if ((i + 1) % 4 === 0) {
        const tf0 = performance.now();
        store.flush();
        deltaFlushSamples.push(performance.now() - tf0);
      }
    }
    store.flush();
    await delay(50);
    await instance.waitUntilRenderFlush();
    collecting = false;
    store.activities.update(sessionId, streamAct, {status: 'completed', stage: 'Completed'});
    await delay(50);
    await instance.waitUntilRenderFlush();

    // 2. Scroll by wheel (50 wheel-up ticks) with scroller visible
    const wheelSamples = [];
    const wheelCount = quick ? 20 : 40;
    for (let i = 0; i < wheelCount; i++) {
      let painted = false;
      const done = new Promise(r => {
        output.onWrite = () => { if (!painted) { painted = true; r(performance.now()); } };
      });
      const t0 = performance.now();
      input.write('\x1b[<64;10;10M');
      const tPainted = await Promise.race([done, delay(250).then(() => performance.now())]);
      output.onWrite = null;
      wheelSamples.push(tPainted - t0);
      await delay(20);
    }

    // 2b. Scroll over the side scroller (scroller visible at COLS - 3 = 137, 1-based)
    const scrollerCol = COLS - 3;
    const scrollerScrollSamples = [];
    const scrollerScrollCount = quick ? 16 : 30;
    for (let i = 0; i < scrollerScrollCount; i++) {
      let painted = false;
      const done = new Promise(r => {
        output.onWrite = () => { if (!painted) { painted = true; r(performance.now()); } };
      });
      const t0 = performance.now();
      input.write(`\x1b[<${i % 2 === 0 ? 64 : 65};${scrollerCol};10M`);
      const tPainted = await Promise.race([done, delay(250).then(() => performance.now())]);
      output.onWrite = null;
      scrollerScrollSamples.push(tPainted - t0);
      await delay(20);
    }

    // 2c. Scroller hover expand + preview card toggle on 5k timeline
    const scrollerHoverSamples = [];
    const scrollerHoverCount = quick ? 12 : 24;
    for (let i = 0; i < scrollerHoverCount; i++) {
      let painted = false;
      const done = new Promise(r => {
        output.onWrite = () => { if (!painted) { painted = true; r(performance.now()); } };
      });
      const entering = i % 2 === 0;
      const targetX = entering ? scrollerCol : 10;
      const targetY = entering ? 1 + ((i * 3) % 24) : 10;
      const t0 = performance.now();
      input.write(`\x1b[<35;${targetX};${targetY}M`);
      const tPainted = await Promise.race([done, delay(250).then(() => performance.now())]);
      output.onWrite = null;
      scrollerHoverSamples.push(tPainted - t0);
      await delay(20);
    }
    // Leave scroller cleanly before subsequent benchmarks
    input.write('\x1b[<35;10;10M');
    await delay(40);

    // 3. Scroll by page (PgUp / PgDn)
    // Blur composer by clicking timeline first so PageUp/PageDown scrolls cleanly
    input.write('\x1b[<0;10;10M\x1b[<0;10;10m');
    await delay(40);
    await instance.waitUntilRenderFlush();
    const pageSamples = [];
    const pageCount = quick ? 10 : 20;
    for (let i = 0; i < pageCount; i++) {
      let painted = false;
      const done = new Promise(r => {
        output.onWrite = () => { if (!painted) { painted = true; r(performance.now()); } };
      });
      const t0 = performance.now();
      input.write(i % 2 === 0 ? '\x1b[5~' : '\x1b[6~');
      const tPainted = await Promise.race([done, delay(250).then(() => performance.now())]);
      output.onWrite = null;
      pageSamples.push(tPainted - t0);
      await delay(20);
    }
    // Jump back to bottom and focus composer
    input.write('\x1b');
    await delay(40);

    // 4. Resize (alternate 140x44 and 92x30)
    const resizeSamples = [];
    const resizeCount = quick ? 6 : 10;
    for (let i = 0; i < resizeCount; i++) {
      const nextCols = i % 2 === 0 ? 92 : COLS;
      const nextRows = i % 2 === 0 ? 30 : ROWS;
      const t0 = performance.now();
      output.resize(nextCols, nextRows);
      await instance.waitUntilRenderFlush();
      resizeSamples.push(performance.now() - t0);
      await delay(20);
    }
    if (output.columns !== COLS) {
      output.resize(COLS, ROWS);
      await instance.waitUntilRenderFlush();
    }

    // 5. Sidebar open/close (Ctrl+B)
    const sidebarSamples = [];
    const sidebarCount = quick ? 6 : 10;
    for (let i = 0; i < sidebarCount; i++) {
      const t0 = performance.now();
      input.write('\x02'); // Ctrl+B opens, then next Ctrl+B hides
      await instance.waitUntilRenderFlush();
      const dt = performance.now() - t0;
      if (i % 2 === 0) sidebarSamples.push(dt); // measure open latency
      await delay(25);
    }

    // 6. Theme switch
    const themes = ['tokyo-night', 'catppuccin-mocha', 'nord-polar', 'logox-dark'];
    const themeSamples = [];
    const themeCount = quick ? 6 : 10;
    for (let i = 0; i < themeCount; i++) {
      const name = themes[i % themes.length];
      const t0 = performance.now();
      applyTheme({preset: name});
      await instance.waitUntilRenderFlush();
      themeSamples.push(performance.now() - t0);
      await delay(20);
    }
    applyTheme({preset: 'logox-dark'});

    // 7. Dense 500-round scroller hover + scrub across track (fisheye magnifier)
    const denseScrubSamples = await measureDenseScrollerScrub(quick);

    return {
      metrics: {
        'render:frame-50-cold': stage50.coldBuild,
        'render:frame-50-warm': stage50.warmBuild,
        'render:frame-50-paint': stage50.planePaint,
        'render:frame-500-cold': stage500.coldBuild,
        'render:frame-500-warm': stage500.warmBuild,
        'render:frame-500-paint': stage500.planePaint,
        'render:frame-5000-cold': stage5000.coldBuild,
        'render:frame-5000-warm': stage5000.warmBuild,
        'render:frame-5000-paint': stage5000.planePaint,
        'render:stream-append-call': summarize(deltaAppendSamples),
        'render:stream-flush-frame': summarize(deltaFlushSamples),
        'render:scroll-wheel-5k': summarize(wheelSamples),
        'render:scroll-scroller-5k': summarize(scrollerScrollSamples),
        'render:scroller-hover-expand-5k': summarize(scrollerHoverSamples),
        'render:scroller-dense-500-scrub': summarize(denseScrubSamples),
        'render:scroll-page-5k': summarize(pageSamples),
        'render:resize-5k': summarize(resizeSamples),
        'render:sidebar-open-5k': summarize(sidebarSamples),
        'render:theme-switch-5k': summarize(themeSamples),
      },
      details: {
        rows50: stage50.actualRows,
        rows500: stage500.actualRows,
        rows5000: info5k.rows,
        messages5000: info5k.messages,
        streamCommits: summarize(commits),
        streamInkDraws: summarize(inkDraws),
        streamHistoryDraws: summarize(historyDraws),
      },
    };
  } finally {
    instance.unmount();
    await instance.waitUntilExit();
    input.destroy();
    output.destroy();
    imageGraphics.dispose();
    applyUiSettings(defaultUiSettings);
    applyTheme({preset: 'logox-dark'});
  }
}

async function measureDenseScrollerScrub(quick) {
  const store = new RuntimeStore();
  const sessionId = 'bench-dense-500';
  let t = Date.now() - 500 * 30_000;
  store.batch(() => {
    for (let i = 0; i < 500; i++) {
      const start = t;
      const end = start + 18_000;
      const dirId = `d500-${i + 1}`;
      store.activities.create({
        sessionId, activityId: dirId, ownerId: 'logox', kind: 'director',
        title: `Round ${i + 1}`, status: 'completed', stage: 'Completed', detail: 'Done',
        inputKind: 'human', startedAt: start, finishedAt: end,
      });
      store.message(sessionId, 'logox', 'user', `Dense bench prompt #${i + 1}: check fisheye magnifier scrub latency.`, {activityId: dirId, inputKind: 'human', time: start});
      store.message(sessionId, 'logox', 'assistant', `Completed step ${i + 1}.\n\n<synopsis title="Round ${i + 1}">\nSummary for dense bench round ${i + 1}.\n</synopsis>`, {activityId: dirId, time: end - 100});
      t = end + 12_000;
    }
  });

  const input = new MockInput();
  const output = new MockOutput(COLS, ROWS);
  const instance = renderTerminal(
    createElement(App, {
      projectRoot: process.cwd(), stage: true,
      sessionId,
      store,
      getStatus: mockStatus(sessionId),
      onCancel() {},
      async onClose() {},
      async onSubmit() {},
    }),
    {
      stdout: output,
      stdin: input,
      stderr: output,
      interactive: true,
      alternateScreen: true,
      incrementalRendering: true,
      maxFps: 60,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );

  try {
    await delay(120);
    await instance.waitUntilRenderFlush();
    const scrollerCol = COLS - 3;
    const maxY = 28;
    const steps = quick ? 16 : 36;
    const samples = [];
    for (let i = 0; i < steps; i++) {
      const targetY = i < maxY ? 1 + i : Math.max(1, maxY - (i - maxY));
      let painted = false;
      const done = new Promise(r => {
        output.onWrite = () => { if (!painted) { painted = true; r(performance.now()); } };
      });
      const t0 = performance.now();
      input.write(`\x1b[<35;${scrollerCol};${targetY}M`);
      const tPainted = await Promise.race([done, delay(250).then(() => performance.now())]);
      output.onWrite = null;
      samples.push(tPainted - t0);
      await delay(15);
    }
    input.write('\x1b[<35;10;10M');
    await delay(30);
    return samples;
  } finally {
    instance.unmount();
    await instance.waitUntilExit();
    input.destroy();
    output.destroy();
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll('\\', '/')}`) {
  const res = await runRenderBench({quick: process.argv.includes('--quick')});
  console.log(JSON.stringify(res, null, 2));
}
