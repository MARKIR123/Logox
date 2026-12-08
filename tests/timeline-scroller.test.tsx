import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {
  SCROLLER_GAP, SCROLLER_NARROW_RESERVE, SCROLLER_RESERVE, bucketRungLength, buildPreviewCard, buildScrollerIndex,
  createPlaneScroller, currentRoundIndex, mergedMarksByRow, paintScroller, restingMarksByRow, roundMetaLine,
  rowToTrackY, rungsByRow, scrollerHitAt, scrollerReserveWidth, thumbRange, thumbYToStart,
  type ScrollerEvent, type ScrollerRound,
} from '../src/tui/timeline/scroller.js';
import {TerminalPlane, type Placed} from '../src/tui/terminal/terminal-plane.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {applyThemePreset, listThemes, loadThemePresets} from '../src/config/theme-presets.js';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';
import {contrastRatio, GRAPHIC_CONTRAST, TEXT_CONTRAST} from '../src/config/theme-legibility.js';
import {palette} from '../src/tui/appearance/theme.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

loadThemePresets();

const strip = (text: string) => text.replace(/\x1b\[[\d;]*m/g, '');
const segText = (segs: readonly {text: string}[]) => segs.map(s => s.text).join('');

function buildMultiRoundStore(sessionId = 'scroll-s') {
  const store = new RuntimeStore();
  let t = 1_700_000_000_000;
  const specs = [
    {prompt: 'Audit the startup profiler and report the hot modules.', dur: 25_000, actors: ['techne'] as const, failed: false, lines: 8},
    {prompt: 'Inspect timeline rendering and check selection boundaries across widths.', dur: 95_000, actors: ['techne', 'kalon'] as const, failed: false, lines: 10},
    {prompt: 'Run the full integration build and fix any broken type imports in the workspace.', dur: 192_000, actors: ['techne', 'kalon'] as const, failed: true, failReason: 'Build exited with status 1', lines: 9},
    {prompt: 'Refactor the markdown table formatter for narrow viewports.', dur: 40_000, actors: ['kalon'] as const, failed: false, lines: 8},
    {prompt: 'Benchmark frame pacing during 5000-row streaming updates.', dur: 130_000, actors: ['techne'] as const, failed: false, lines: 9},
    {prompt: 'Verify hover fade timing and palette legibility on light themes.', dur: 18_000, actors: [] as const, failed: false, lines: 7},
    {prompt: 'Add keyboard shortcut regression tests for the composer.', dur: 65_000, actors: ['aletheia'] as const, failed: false, lines: 8},
    {prompt: 'Summarize all remaining work and prepare the final release checklist.', dur: 110_000, actors: ['techne', 'kalon'] as const, failed: false, lines: 9},
  ];

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    const start = t;
    const end = start + spec.dur;
    const dirId = `dir-${i + 1}`;
    store.activities.create({
      sessionId, activityId: dirId, ownerId: 'logox', kind: 'director',
      title: `Round ${i + 1}`, status: spec.failed ? 'failed' : 'completed',
      stage: spec.failed ? 'Failed' : 'Completed',
      detail: spec.failed ? spec.failReason! : 'Done',
      inputKind: 'human', startedAt: start, finishedAt: end,
    });
    store.message(sessionId, 'logox', 'user', spec.prompt, {activityId: dirId, inputKind: 'human', time: start});
    for (let a = 0; a < spec.actors.length; a++) {
      const actorId = spec.actors[a]!;
      const actId = `${actorId}-${i + 1}`;
      const actorFailed = spec.failed && a === 0;
      store.activities.create({
        sessionId, activityId: actId, ownerId: actorId, kind: 'actor',
        title: `Task ${i + 1} (${actorId})`, taskTitle: `Task ${i + 1} (${actorId})`,
        status: actorFailed ? 'failed' : 'completed',
        stage: actorFailed ? 'Failed' : 'Completed',
        detail: actorFailed ? spec.failReason! : 'Delivered cleanly.',
        parentActivityId: dirId, rootActivityId: dirId, batchId: `b-${i + 1}`,
        inputKind: 'director', startedAt: start + 1000, finishedAt: end - 500,
        summary: {title: `Delivered ${i + 1}`, report: 'Completed.', source: 'model'},
      });
      store.message(sessionId, actorId, 'user', `Work on round ${i + 1}`, {activityId: actId, inputKind: 'director', source: 'logox', time: start + 1000});
      store.message(sessionId, actorId, 'assistant', `Report from ${actorId} for round ${i + 1}.`, {activityId: actId, time: end - 500});
    }
    const body = Array.from({length: spec.lines}, (_, k) => `Round ${i + 1} response detail line ${k + 1}.`).join('\n\n');
    store.message(sessionId, 'logox', 'assistant', body, {activityId: dirId, time: end - 100});
    t = end + 10_000;
  }
  return store;
}

class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

function mountApp(store: RuntimeStore, {columns = 100, rows = 24, sessionId = 'scroll-s'} = {}) {
  const input = new Input(), output = new TerminalScreen();
  output.columns = columns; output.rows = rows;
  const instance = renderTerminal(
    <App stage sessionId={sessionId} store={store} onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false},
  );
  const settle = async (ms = 80) => {await delay(ms); await instance.waitUntilRenderFlush();};
  const key = async (text: string) => {input.write(text); await settle();};
  const mouse = async (kind: number, x: number, y: number, release = false) => key(`\x1b[<${kind};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  return {output, settle, key, mouse, async close() {instance.unmount(); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}

test('resting state is quiet (small glyphs, muted greys, thin ▕ thumb, dimmed ×, zero accent/error-bright) and keeps a 1-col gap', () => {
  const rounds: Omit<ScrollerRound, 'rungLength'>[] = [
    {index: 0, startRow: 0, endRow: 24, headerMessageId: 'r0-who', prompt: 'First', durationMs: 10_000, actors: [], failures: [], failed: false},
    {index: 1, startRow: 25, endRow: 49, headerMessageId: 'r1-who', prompt: 'Second', durationMs: 20_000, actors: [], failures: [], failed: false},
    {index: 2, startRow: 50, endRow: 99, headerMessageId: 'r2-who', prompt: 'Third', durationMs: 30_000, actors: [], failures: ['Techne: boom', 'Kalon: fail'], failed: true},
  ];
  const events: ScrollerEvent[] = [
    {kind: 'prompt', row: 0, roundIndex: 0, color: palette.accent},
    {kind: 'prompt', row: 25, roundIndex: 1, color: palette.accent},
    {kind: 'delivery', row: 35, roundIndex: 1, color: palette.warning, label: 'Kalon'},
    {kind: 'prompt', row: 50, roundIndex: 2, color: palette.accent},
    {kind: 'failure', row: 50, roundIndex: 2, color: palette.error, label: 'Techne: boom'},
    {kind: 'failure', row: 70, roundIndex: 2, color: palette.error, label: 'Kalon: fail'},
    {kind: 'delivery', row: 99, roundIndex: 2, color: palette.success, label: 'Techne'},
  ];
  const index = buildScrollerIndex(rounds, events, 100);
  const marks = mergedMarksByRow(index, 21, 2);
  assert.equal(rowToTrackY(0, 100, 21), 0);
  assert.equal(rowToTrackY(50, 100, 21), 10);
  assert.equal(rowToTrackY(99, 100, 21), 20);
  assert.equal(marks.get(10)?.kind, 'failure', 'merged priority: failure beats prompt');
  assert.equal(marks.get(20)?.kind, 'delivery', 'merged priority: uncontested delivery stays delivery');

  // Resting marks: strictly ONE mark per round (· for prompt, one × for failed round), zero deliveries.
  const resting = restingMarksByRow(index, 21, 0);
  assert.equal(resting.size, 3, 'one resting mark per round');
  assert.equal(resting.get(0)?.kind, 'prompt');
  assert.equal(resting.get(rowToTrackY(25, 100, 21))?.kind, 'prompt');
  assert.equal(resting.get(10)?.kind, 'failure', 'failed round produces one × at its start row');
  assert.equal(resting.get(rowToTrackY(70, 100, 21)), undefined, 'second failure in same round does NOT add a second resting ×');
  assert.equal(resting.get(rowToTrackY(35, 100, 21)), undefined, 'actor delivery does NOT show at rest');
  assert.equal(resting.get(20), undefined, 'actor delivery at bottom does NOT show at rest');

  // Resting paint: 4 cols reserved (1 blank gap + 3 scroller cols, track at col 3), quiet glyphs only.
  assert.equal(SCROLLER_GAP, 1);
  assert.equal(SCROLLER_RESERVE, 4);
  const painted = paintScroller({index, start: 0, height: 21, width: SCROLLER_RESERVE, scrollerX: 90, level: 0, hoverY: null});
  assert.equal(painted.lines.length, 21);
  for (const line of painted.lines) {
    const txt = segText(line);
    assert.equal([...txt].length, 4, 'resting scroller fills exact 4-col reservation');
    assert.equal(txt[0], ' ', 'col 0 is always the blank separation gap');
    assert.doesNotMatch(txt, /[┃●✕•]/, 'loud glyphs never appear at rest');
    for (const seg of line) {
      assert.notEqual(seg.color, palette.accent, 'no accent colour at rest');
      assert.notEqual(seg.color, palette.error, 'no bright error colour at rest');
      assert.notEqual(seg.bold, true, 'no bold highlight at rest');
    }
  }
  // Viewport thumb at start=0, totalRows=100, height=21 -> size = round(21/100 * 21) = 4 rows (0..3).
  const thumb = thumbRange(0, 100, 21);
  assert.equal(thumb.size, 4);
  assert.equal(segText(painted.lines[0]!), '   ·', 'round 0 mark under thumb stays visible as small ·');
  assert.equal(segText(painted.lines[1]!), '   ▕', 'thin ▕ thumb on covered rows without a mark');
  assert.equal(segText(painted.lines[3]!), '   ▕', 'thumb spans full proportional height');
  assert.notEqual(painted.lines[1]![1]?.color, palette.borderMuted, 'thumb is one step brighter than track');
  const yR1 = rowToTrackY(25, 100, 21);
  assert.equal(segText(painted.lines[yR1]!), '   ·', 'round 1 prompt dot outside thumb');
  assert.equal(painted.lines[yR1]![1]?.color, palette.muted, 'prompt dot uses muted grey');
  assert.equal(segText(painted.lines[10]!), '   ×', 'failed round shows small dimmed × at rest');
  assert.notEqual(painted.lines[10]![1]?.color, palette.error, 'failed mark is dimmed, not bright error red');
  assert.equal(segText(painted.lines[rowToTrackY(70, 100, 21)]!), '   │', 'extra failure in same round stays plain track');
  assert.equal(segText(painted.lines[20]!), '   ╵', 'delivery row stays plain track at rest (no •)');
});

test('rung lengths bucket proportionally into 1–3 cells; accent and red highlights appear on hover without extra cross glyph', () => {
  assert.equal(bucketRungLength(0, 180_000), 1);
  assert.equal(bucketRungLength(30_000, 180_000), 1);
  assert.equal(bucketRungLength(90_000, 180_000), 2);
  assert.equal(bucketRungLength(180_000, 180_000), 3);

  const store = buildMultiRoundStore();
  const rows = buildStageRows(store.getSnapshot(), 'scroll-s', 'logox', 90, {}, null);
  const index = stageScrollerIndex(rows)!;
  assert.ok(index, 'stageScrollerIndex built alongside buildStageRows');
  assert.equal(index.rounds.length, 8);
  assert.equal(index.rounds[0]!.rungLength, 1, '25s / 192s -> 1 cell');
  assert.equal(index.rounds[1]!.rungLength, 2, '95s / 192s -> 2 cells');
  assert.equal(index.rounds[2]!.rungLength, 3, '192s / 192s -> 3 cells');
  assert.equal(index.rounds[2]!.failed, true, 'round 3 records failure');
  assert.ok(index.rounds[2]!.failures.length > 0);
  assert.deepEqual(index.rounds[1]!.actors.map(a => a.name), ['Techne', 'Kalon']);

  // Expanded ladder renders 1..3 cell right-aligned bars inside cols 1..3, always keeping col 0 blank.
  const rungs = rungsByRow(index, 24, currentRoundIndex(index, index.rounds[1]!.startRow, 24));
  const yR1 = [...rungs.entries()].find(([, r]) => r.index === 0)![0];
  const yR2 = [...rungs.entries()].find(([, r]) => r.index === 1)![0];
  const yR3 = [...rungs.entries()].find(([, r]) => r.index === 2)![0];
  const expanded = paintScroller({index, start: index.rounds[1]!.startRow, height: 24, width: SCROLLER_RESERVE, scrollerX: 90, level: 1, hoverY: yR1});
  assert.equal(expanded.lines.length, 24);
  for (const line of expanded.lines) {
    const txt = segText(line);
    assert.equal([...txt].length, SCROLLER_RESERVE, 'every scroller line stays exactly 4 cells wide');
    assert.equal(txt[0], ' ', 'col 0 stays blank gap even on 3-cell rungs');
  }
  assert.equal(segText(expanded.lines[yR2]!), '  ━━', 'current round rung is bold 2-cell right-aligned bar');
  assert.equal(expanded.lines[yR2]!.at(-1)?.color, palette.accent, 'current round uses accent colour while hovered');
  assert.equal(segText(expanded.lines[yR1]!), '   ━', 'hovered rung uses bold bar');
  assert.equal(expanded.lines[yR1]!.at(-1)?.bold, true, 'hovered rung is bold bright');
  assert.notEqual(expanded.lines[yR1]!.at(-1)?.color, palette.muted, 'hovered rung highlights brighter than muted');
  assert.equal(segText(expanded.lines[yR3]!), ' ───', 'failed 3-cell rung is a plain 3-cell bar with no appended cross');
  assert.equal(expanded.lines[yR3]!.at(-1)?.color, palette.error, 'failed rung uses normal error red while hovered');
  assert.doesNotMatch(segText(expanded.lines[yR3]!), /[✕×]/, 'no cross glyph appended to failed rung');
});

test('preview card clips prompt to 2 lines, formats work time, cost, actors, and names failures', () => {
  const round: ScrollerRound = {
    index: 2,
    startRow: 40,
    endRow: 80,
    headerMessageId: 'r3-who',
    prompt: 'Refactor the entire timeline rendering pipeline so that every nested actor card uses one shared non-copyable gutter and never leaks rail colour across boundaries.',
    durationMs: 192_000,
    cost: '$0.42',
    actors: [
      {id: 'techne', name: 'Techne', color: palette.accent},
      {id: 'kalon', name: 'Kalon', color: palette.success},
    ],
    failures: ['Techne: Build exited with status 1'],
    failed: true,
    rungLength: 3,
  };
  assert.equal(roundMetaLine(round), '3m 12s · $0.42 · Techne, Kalon');
  const card = buildPreviewCard(round, {scrollerX: 94, hoverY: 10, height: 24, current: true});
  assert.ok(card, 'preview card produced');
  const plain = card!.lines.map(segText);
  assert.match(plain[0]!, /^╭─ Round 3 ─+╮$/);
  assert.equal(plain.length, 6, 'border + 2 prompt lines + meta + failure + border');
  assert.match(plain[2]!, /…\s*│$/, '2nd prompt line clipped with ellipsis');
  assert.match(plain[3]!, /3m 12s · \$0\.42 · Techne, Kalon/);
  assert.match(plain[4]!, /✕ Techne: Build exited with status 1/);
  assert.ok(card!.x + card!.width <= 94, 'card sits immediately to the left of the scroller');
});

test('width reservation: hidden when content fits, narrow (< 60) reserves 2 (gap+track) and stays resting-only, normal reserves 4 (gap+ladder)', () => {
  assert.equal(scrollerReserveWidth(100, false), 0);
  assert.equal(scrollerReserveWidth(50, false), 0);
  assert.equal(scrollerReserveWidth(59, true), SCROLLER_NARROW_RESERVE);
  assert.equal(SCROLLER_NARROW_RESERVE, 2);
  assert.equal(scrollerReserveWidth(60, true), SCROLLER_RESERVE);
  assert.equal(SCROLLER_RESERVE, 4);
  assert.equal(scrollerReserveWidth(100, true), SCROLLER_RESERVE);

  const store = buildMultiRoundStore();
  const rows = buildStageRows(store.getSnapshot(), 'scroll-s', 'logox', 50, {}, null);
  const index = stageScrollerIndex(rows)!;
  // Even if level=1 is passed in narrow mode (width=2: 1 gap + 1 track), it never expands into a ladder.
  const narrow = paintScroller({index, start: 0, height: 20, width: SCROLLER_NARROW_RESERVE, scrollerX: 50, level: 1, hoverY: 0});
  for (const line of narrow.lines) {
    const txt = segText(line);
    assert.equal([...txt].length, SCROLLER_NARROW_RESERVE);
    assert.equal(txt[0], ' ', 'narrow mode still keeps 1-col blank gap');
  }
  assert.ok(narrow.overlay, 'narrow mode still shows preview card on hovered mark when room allows');
});

test('hover expand repaints only scroller columns on TerminalPlane, and scrolling preserves hardware scroll', () => {
  const store = buildMultiRoundStore();
  const rows = buildStageRows(store.getSnapshot(), 'scroll-s', 'logox', 93, {}, null);
  const index = stageScrollerIndex(rows)!;
  const height = 20, contentWidth = 93;
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  plane.afterInkWrite('\x1b[?1049h');
  const frameAt = (start: number, hovered: boolean, hoverY: number | null) => ({
    rows: rows.slice(start, start + height),
    start,
    width: contentWidth,
    height,
    selection: null,
    motion: false,
    scroller: createPlaneScroller({index, start, height, scrollerX: contentWidth, width: SCROLLER_RESERVE, hovered, hoverY}),
  });

  plane.present(frameAt(0, false, null));
  plane.flush();
  writes.length = 0;

  // Hovering an empty scroller row (no preview card): must repaint ONLY scroller columns (x = 95, 1-based), zero col-1 history repaints!
  const emptyY = Array.from({length: height}, (_, y) => y).find(y => !scrollerHitAt(index, 0, height, y, true).round) ?? 1;
  plane.present(frameAt(0, true, emptyY));
  plane.flush();
  const hoverOut = writes.join('');
  assert.ok(hoverOut.includes(`;${contentWidth + 1}H`), 'scroller columns painted');
  assert.ok(!hoverOut.includes(';1H'), 'history rows at column 1 were NOT repainted on hover expand');

  // Scrolling down by 2 rows uses hardware region scroll and updates scroller columns.
  writes.length = 0;
  plane.present(frameAt(2, false, null));
  plane.flush();
  const scrollOut = writes.join('');
  assert.ok(scrollOut.includes(`\x1b[1;${height}r\x1b[2S\x1b[r`), 'hardware scroll preserved with scroller visible');
  assert.ok(scrollOut.includes(`;${contentWidth + 1}H`), 'scroller updated after scroll');
  plane.dispose();
});

test('in the app: hidden when content fits; visible when overflowing; click jumps to round, drag & wheel scroll, hover keeps wrap width', async () => {
  // 1. Short conversation that fits -> scroller hidden, full width given back.
  const shortStore = new RuntimeStore();
  shortStore.activities.create({sessionId: 'fit', activityId: 'a1', ownerId: 'logox', kind: 'director', title: 'Short', status: 'completed', stage: 'Completed', detail: ''});
  shortStore.message('fit', 'logox', 'user', 'Hi', {activityId: 'a1', inputKind: 'human', time: 1000});
  shortStore.message('fit', 'logox', 'assistant', 'Hello!', {activityId: 'a1', time: 2000});
  const shortUi = mountApp(shortStore, {columns: 100, rows: 24, sessionId: 'fit'});
  try {
    await shortUi.settle(180);
    const scrollerCol = shortUi.output.lines.slice(0, 16).map(line => line[96] ?? ' ').join('');
    assert.doesNotMatch(scrollerCol, /[▕┃╷╵·●×✕]/, 'scroller hidden when content fits');
  } finally {
    await shortUi.close();
  }

  // 2. Long 8-round conversation -> scroller visible at right edge of timeline (cols 93..96 at width=99, toggle gutter=2 -> paneWidth=97, contentWidth=93, col 93 blank gap, cols 94..96 scroller).
  const store = buildMultiRoundStore('app-scroll');
  const ui = mountApp(store, {columns: 100, rows: 24, sessionId: 'app-scroll'});
  try {
    await ui.settle(200);
    const scrollerX = 93; // columns=100 -> width=99 -> paneWidth=97 -> contentWidth=93 -> gap at 93, scroller at 94..96
    const trackX = scrollerX + SCROLLER_RESERVE - 1; // col 96
    const trackCol = () => ui.output.lines.slice(0, 18).map(line => line[trackX] ?? ' ').join('');
    assert.match(trackCol(), /[▕·×│]/, 'quiet resting 1-col scroller drawn at col 96');
    assert.doesNotMatch(trackCol(), /[┃●✕•]/, 'resting track never draws loud glyphs or actor delivery dots');
    const gapCol = ui.output.lines.slice(0, 18).map(line => line[scrollerX] ?? ' ').join('');
    assert.equal(gapCol.trim(), '', '1-col blank gap at col 93 stays empty at rest');
    const beforeContent = ui.output.lines.slice(0, 16).map(line => line.slice(0, scrollerX));

    // Hover over scroller top row (round 1 prompt): expands ladder AND shows preview card without re-wrapping timeline text!
    await ui.mouse(35, trackX, 0);
    await ui.settle(250);
    const screenText = ui.output.lines.join('\n');
    assert.match(screenText, /Round 1/, 'preview card appears on hover over round 1 mark');
    assert.match(screenText, /Audit the startup profiler/, 'preview card shows user prompt');
    const expandedGapCol = ui.output.lines.slice(0, 18).map(line => line[scrollerX] ?? ' ').join('');
    assert.equal(expandedGapCol.trim(), '', '1-col blank gap at col 93 stays empty when expanded');

    // Leave scroller -> preview card disappears and timeline text below is byte-identical (wrap width never changed).
    await ui.mouse(35, 10, 5);
    await ui.settle(250);
    const afterContent = ui.output.lines.slice(0, 16).map(line => line.slice(0, scrollerX));
    assert.deepEqual(afterContent, beforeContent, 'hover expand never changes wrap width or moves timeline text');

    // Click row 0 on scroller -> jumps so Round 1's first row is at top of viewport!
    await ui.mouse(35, trackX, 0);
    await ui.mouse(0, trackX, 0);
    await ui.mouse(0, trackX, 0, true);
    await waitFor(async () => ui.output.lines.slice(0, 4).join('\n'), text => /Audit the startup profiler/.test(text), {timeoutMs: 4000, label: 'click on round 1 mark jumps to round 1'});

    // Wheel down over scroller -> scrolls timeline down.
    const topBeforeWheel = ui.output.lines.slice(0, 4).join('\n');
    await ui.mouse(65, trackX, 5);
    await ui.mouse(65, trackX, 5);
    await ui.settle(120);
    assert.notEqual(ui.output.lines.slice(0, 4).join('\n'), topBeforeWheel, 'wheel over scroller scrolls timeline');

    // Drag thumb down to bottom of track -> scrolls down toward later rounds.
    const thumbRow = ui.output.lines.slice(0, 18).findIndex(line => line[trackX] === '▕');
    const dragStart = thumbRow >= 0 ? thumbRow : 0;
    await ui.mouse(0, trackX, dragStart);
    await ui.mouse(32, trackX, 16);
    await ui.mouse(0, trackX, 16, true);
    await waitFor(async () => ui.output.lines.slice(0, 16).join('\n'), text => /Round [678]/.test(text), {timeoutMs: 4000, label: 'dragging thumb scrolls to later rounds'});
  } finally {
    await ui.close();
  }
});

test('actor window scroller indexes Director assignments and actor deliveries', () => {
  const store = buildMultiRoundStore('actor-scroll');
  const rows = buildStageRows(store.getSnapshot(), 'actor-scroll', 'techne', 94, {}, null);
  const index = stageScrollerIndex(rows)!;
  assert.ok(index, 'actor window builds scroller index');
  assert.ok(index.rounds.length >= 4, 'multiple assignments indexed for Techne');
  assert.ok(index.events.some(e => e.kind === 'prompt'), 'assignment prompt marks present');
  assert.ok(index.events.some(e => e.kind === 'delivery'), 'actor delivery marks present');
  assert.ok(index.events.some(e => e.kind === 'failure'), 'actor failure mark present');
  const thumb = thumbRange(0, Math.max(40, rows.length), 16);
  assert.equal(thumbYToStart(0, Math.max(40, rows.length), 16), 0);
  assert.ok(thumb.size >= 1);
});

test('resting scroller uses no accent or bright-error colours across all shipped themes, and preview tokens stay legible', () => {
  const original = {...palette};
  const store = buildMultiRoundStore('theme-quiet');
  const rows = buildStageRows(store.getSnapshot(), 'theme-quiet', 'logox', 90, {}, null);
  const index = stageScrollerIndex(rows)!;
  try {
    for (const theme of listThemes().filter(item => item.source === 'shipped')) {
      const tokens = applyThemePreset(theme.name);
      // Assert zero accent / bright-error / bold cells in resting scroller (normal 4-col and narrow 2-col).
      for (const width of [SCROLLER_RESERVE, SCROLLER_NARROW_RESERVE]) {
        const resting = paintScroller({index, start: index.rounds[2]!.startRow, height: 22, width, scrollerX: 90, level: 0, hoverY: null});
        for (const line of resting.lines) {
          assert.doesNotMatch(segText(line), /[┃●✕•]/, `${theme.name} (w=${width}): no loud glyphs at rest`);
          for (const seg of line) {
            if (!seg.text.trim()) continue;
            assert.notEqual(seg.color?.toLowerCase(), tokens.accent.toLowerCase(), `${theme.name} (w=${width}): resting cell must not use accent`);
            assert.notEqual(seg.color?.toLowerCase(), tokens.error.toLowerCase(), `${theme.name} (w=${width}): resting cell must not use bright error`);
            assert.notEqual(seg.bold, true, `${theme.name} (w=${width}): resting cell must not be bold`);
          }
        }
      }
      // Preview card uses palette.fg, palette.muted and palette.error on palette.surface, and borderMuted/accent on palette.bg.
      if (['logox-dark', 'abyss-lantern', 'antigravity', 'antigravity-light', 'catppuccin-mocha', 'celadon-pine', 'claude-warm', 'monokai-pro', 'nord-polar', 'tokyo-night', 'marginalia', 'copper-ink'].includes(theme.name)) {
        assert.ok(contrastRatio(tokens.fg, tokens.surface) >= TEXT_CONTRAST, `${theme.name}: preview prompt text`);
        assert.ok(contrastRatio(tokens.muted, tokens.surface) >= TEXT_CONTRAST, `${theme.name}: preview meta text`);
        assert.ok(contrastRatio(tokens.borderMuted, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: resting track`);
        assert.ok(contrastRatio(tokens.accent, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: hover accent rung`);
        assert.ok(contrastRatio(tokens.error, tokens.surface) >= GRAPHIC_CONTRAST, `${theme.name}: failure text on card`);
      }
    }
  } finally {
    Object.assign(palette, original);
  }
});

test('scroller never paints in theater perch or composer rows, clears full paneSpan behind perch Sixel sprites, and does not tear overlapping Sixel', async () => {
  const store = buildMultiRoundStore('perch-sixel');
  const contentWidth = 93, timelineHeight = 28, scrollerHeight = 22;
  const paneSpan = contentWidth + SCROLLER_RESERVE; // 97
  const rows = buildStageRows(store.getSnapshot(), 'perch-sixel', 'logox', contentWidth, {}, null);
  const index = stageScrollerIndex(rows)!;
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  plane.afterInkWrite('\x1b[?1049h');

  // Fake a cached Sixel sprite positioned in the perch rows (24..28) whose right edge extends into cols 93..94 (matching real perch at paneWidth=97, PERCH_MARGIN=2), plus a composer hairline at y = timelineHeight (28).
  const prevProtocol = imageGraphics.protocol;
  const prevCell = imageGraphics.cell;
  imageGraphics.configure({protocol: 'sixel', cell: {width: 8, height: 16}});
  const makeSprite = (id: string, x: number, y: number, cols: number, spriteRows: number, shade: number): Placed => {
    const data = new Uint8Array(cols * 8 * spriteRows * 16 * 4);
    data.fill(shade);
    const raster = {width: cols * 8, height: spriteRows * 16, data};
    const image = {width: raster.width, height: raster.height, format: 'png' as const, raster, mip: raster};
    const spec = {image, crop: {x: 0, y: 0, width: raster.width, height: raster.height}, outWidth: raster.width, outHeight: raster.height, bg: palette.bg, transparent: true};
    return {id, x, y, cols, rows: spriteRows, spec};
  };
  let activeSprites: Placed[] = [makeSprite('critter:kalon', 85, 24, 10, 5, 200)]; // cols 85..94, rows 24..28 (composer hairline = 28)
  const perch = {
    frameMs: 100,
    rule: {y: timelineHeight, color: () => palette.borderMuted},
    animate: () => ({cells: [], sprites: activeSprites, busy: false}),
  };

  try {
    // Wait until the worker encodes our test sprite (so perchReady emits Sixel bytes).
    for (const s of activeSprites) imageGraphics.encoded(s.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(activeSprites[0]!.spec), Boolean, {timeoutMs: 4000, label: 'encode perch test sprite'});

    const presentFrame = (hovered: boolean, hoverY: number | null) => {
      plane.present({
        rows: rows.slice(0, timelineHeight),
        start: 0,
        width: contentWidth,
        height: timelineHeight,
        selection: null,
        motion: false,
        perch,
        scroller: createPlaneScroller({
          index,
          start: 0,
          height: scrollerHeight,
          viewportHeight: timelineHeight,
          scrollerX: contentWidth,
          width: SCROLLER_RESERVE,
          hovered,
          hoverY,
        }),
      });
      plane.flush();
    };

    presentFrame(false, null);
    const initialOut = writes.join('');
    // 1. Scroller writes ONLY in rows 1..scrollerHeight (1-based), NEVER in perch rows (23..28) or composer row (29+).
    for (let y = scrollerHeight; y <= timelineHeight + 2; y++) {
      assert.ok(!initialOut.includes(`\x1b[${y + 1};${contentWidth + 1}H`), `scroller must not write into perch/composer row y=${y}`);
    }
    assert.ok(initialOut.includes(`\x1b[${scrollerHeight};${contentWidth + 1}H`), 'scroller draws up to scrollerHeight - 1');

    // 2. When the perch Sixel sprite moves/changes pose, plane clears full paneSpan (97 cols) on perch rows AND restores full paneSpan (97 cols) on composer hairline rule.y!
    const moved = makeSprite('critter:kalon', 84, 24, 10, 5, 160);
    imageGraphics.encoded(moved.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(moved.spec), Boolean, {timeoutMs: 4000, label: 'encode moved perch test sprite'});
    activeSprites = [moved];
    writes.length = 0;
    presentFrame(false, null);
    const animOut = writes.join('');
    assert.ok(animOut.includes(`\x1b[${timelineHeight + 1};1H`) && animOut.includes('─'.repeat(paneSpan)), 'composer hairline restored across full paneSpan (including scroller cols)');
    // Verify perch row 25 (1-based 26) cleared full paneSpan (97 cells) instead of stopping at contentWidth (93).
    const screen = new TerminalScreen();
    screen.columns = 100;
    screen.rows = 32;
    screen.write(animOut);
    assert.ok(!animOut.includes(`\x1b[25;${contentWidth + 1}H`), 'scroller did not paint over animated perch row');

    // 3. Hovering the scroller above the perch repaints ONLY scroller rows 0..scrollerHeight-1 and never touches perch or composer rows.
    writes.length = 0;
    presentFrame(true, 0);
    const hoverOut = writes.join('');
    for (let y = scrollerHeight; y <= timelineHeight + 2; y++) {
      assert.ok(!hoverOut.includes(`\x1b[${y + 1};${contentWidth + 1}H`), `hover scroller must not write into perch/composer row y=${y}`);
    }

    // 4. If a critter is dragged up into scroller rows overlapping a rung row (overlapping scroller cols 93..94), repainting scroller cells redraws that Sixel sprite after the cell write so it is never torn.
    const rungRow = [...rungsByRow(index, scrollerHeight, 0).keys()].find(y => y >= 2 && y <= 12) ?? 3;
    const draggedTop = Math.max(0, rungRow - 1);
    const dragged = makeSprite('critter:kalon', 86, draggedTop, 10, 5, 180);
    imageGraphics.encoded(dragged.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(dragged.spec), Boolean, {timeoutMs: 4000, label: 'encode dragged perch test sprite'});
    activeSprites = [dragged];
    presentFrame(false, null);
    writes.length = 0;
    presentFrame(true, rungRow); // hover scroller over rungRow intersecting dragged sprite
    const dragHoverOut = writes.join('');
    const scrollerWritePos = dragHoverOut.indexOf(`\x1b[${rungRow + 1};${contentWidth + 1}H`);
    const sixelRedrawPos = dragHoverOut.lastIndexOf(`\x1b[${draggedTop + 1};87H`);
    assert.ok(scrollerWritePos >= 0, 'scroller painted rung row intersecting dragged sprite');
    assert.ok(sixelRedrawPos > scrollerWritePos, 'overlapping Sixel sprite redrawn after scroller cell write (no tearing)');
  } finally {
    plane.dispose();
    imageGraphics.configure({protocol: prevProtocol, cell: prevCell});
    imageGraphics.dispose();
  }

  // 5. In the live App with theater: 'always' on a 36-row screen, scroller stops above theater perch and never paints composer/theater rows.
  const prevUi = uiSettings();
  applyUiSettings({theater: 'always', theaterGraphics: 'halfblock', startPage: false});
  const ui = mountApp(store, {columns: 100, rows: 36, sessionId: 'perch-sixel'});
  try {
    await ui.settle(250);
    const trackX = 96; // columns=100 -> width=99 -> paneWidth=97 -> scroller col 96
    const composerHairlineY = ui.output.lines.findIndex(line => /^─+/.test(line));
    assert.ok(composerHairlineY >= 20, 'composer hairline present on 36-row screen');
    const spriteRows = ui.output.lines.flatMap((line, y) => /[▀▄]/.test(line) ? [y] : []);
    assert.ok(spriteRows.length > 0, 'theater perch sprites rendered on 36-row screen');
    const firstTheaterRow = spriteRows[0]!;
    // Above the theater: scroller track is drawn cleanly.
    const upperTrack = ui.output.lines.slice(0, firstTheaterRow - 1).map(line => line[trackX] ?? ' ').join('');
    assert.match(upperTrack, /[▕·×│╷╵]/, 'scroller renders in timeline rows above the theater');
    // Inside theater perch rows and composer hairline / composer rows: ZERO scroller track glyphs!
    for (let y = firstTheaterRow; y < ui.output.lines.length; y++) {
      const ch = ui.output.lines[y]?.[trackX] ?? ' ';
      assert.doesNotMatch(ch, /[╷│╵▕·×┃●✕]/, `no scroller glyph at trackX on theater/composer row y=${y}`);
    }
  } finally {
    await ui.close();
    applyUiSettings(prevUi);
  }
});
