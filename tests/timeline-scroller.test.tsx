import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {
  SCROLLER_GAP, SCROLLER_NARROW_RESERVE, SCROLLER_NODE_GLYPH, SCROLLER_NODE_LEN, SCROLLER_RESERVE,
  SCROLLER_TRACK_GLYPH, buildPreviewCard, buildScrollerIndex, createPlaneScroller, currentRoundIndex,
  nodesByRow, paintScroller, roundMetaLine, rowToTrackY, scrollerHitAt, scrollerPreviewAt,
  scrollerReserveWidth, thumbRange, thumbYToStart, type ScrollerRound,
} from '../src/tui/timeline/scroller.js';
import {formatElapsed, formatFinishTime, roundFooterText} from '../src/tui/appearance/animation.js';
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

const segText = (segs: readonly {text: string}[]) => segs.map(s => s.text).join('');

function buildMultiRoundStore(sessionId = 'scroll-s') {
  const store = new RuntimeStore();
  // Anchor timestamps to today so same-day formatting (`HH:MM`) is exercised alongside cross-day formatting in unit tests.
  const todayBase = new Date();
  todayBase.setHours(10, 0, 0, 0);
  let t = todayBase.getTime();
  const specs = [
    {
      prompt: 'Audit the startup profiler and report the hot modules.',
      synopsis: 'Profiled cold startup and identified three eager imports in CLI bootstrap. Moved dynamic loads behind command dispatch and verified zero regressions on --help.',
      dur: 25_000, actors: ['techne'] as const, failed: false, lines: 8,
    },
    {
      prompt: 'Inspect timeline rendering and check selection boundaries across widths.',
      synopsis: 'Checked non-copyable gutter clamping across depths 1–3, CJK wrapping, and code blocks. Confirmed selection excludes rails and indents everywhere.',
      dur: 95_000, actors: ['techne', 'kalon'] as const, failed: false, lines: 10,
    },
    {
      prompt: 'Run the full integration build and fix any broken type imports in the workspace.',
      synopsis: 'Ran tsc and build across all packages, fixed a missing export in timeline stage indexing, and verified the suite passes cleanly.',
      dur: 192_000, actors: ['techne', 'kalon'] as const, failed: true, failReason: 'Build exited with status 1', lines: 9,
    },
    {
      prompt: 'Refactor the markdown table formatter for narrow viewports.',
      synopsis: undefined,
      dur: 40_000, actors: ['kalon'] as const, failed: false, lines: 8,
    },
    {
      prompt: 'Benchmark frame pacing during 5000-row streaming updates.',
      synopsis: 'Measured stream flush p50 at 0.7 ms with scroller visible and zero idle wakeups.',
      dur: 130_000, actors: ['techne'] as const, failed: false, lines: 9,
    },
    {
      prompt: 'Verify hover fade timing and palette legibility on light themes.',
      synopsis: undefined,
      dur: 18_000, actors: [] as const, failed: false, lines: 7,
    },
    {
      prompt: 'Add keyboard shortcut regression tests for the composer.',
      synopsis: 'Added coverage for Home/End, Ctrl+E, and Esc focus transitions.',
      dur: 65_000, actors: ['aletheia'] as const, failed: false, lines: 8,
    },
    {
      prompt: 'Summarize all remaining work and prepare the final release checklist.',
      synopsis: 'Compiled release checklist, verified documentation references, and confirmed all perf budgets pass.',
      dur: 110_000, actors: ['techne', 'kalon'] as const, failed: false, lines: 9,
    },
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
    const baseBody = Array.from({length: spec.lines}, (_, k) => `Round ${i + 1} response detail line ${k + 1}.`).join('\n\n');
    const body = spec.synopsis
      ? `${baseBody}\n\n<synopsis title="Round ${i + 1}">\n${spec.synopsis}\n</synopsis>`
      : baseBody;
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

test('resting state is one continuous grey │ line with grey • round dots (no ╷/╵/▕/┃/error marks) and keeps a 1-col gap', () => {
  const rounds: ScrollerRound[] = [
    {index: 0, startRow: 0, endRow: 24, headerMessageId: 'r0-who', prompt: 'First', durationMs: 10_000, finishedAt: 1_700_000_010_000},
    {index: 1, startRow: 25, endRow: 49, headerMessageId: 'r1-who', prompt: 'Second', durationMs: 20_000, finishedAt: 1_700_000_040_000},
    {index: 2, startRow: 50, endRow: 99, headerMessageId: 'r2-who', prompt: 'Third', durationMs: 30_000, finishedAt: 1_700_000_080_000},
  ];
  const index = buildScrollerIndex(rounds, 100);
  const nodes = nodesByRow(index, 21, 0);
  assert.equal(nodes.size, 3, 'one node per round');
  assert.equal(rowToTrackY(0, 100, 21), 0);
  assert.equal(rowToTrackY(25, 100, 21), 5);
  assert.equal(rowToTrackY(50, 100, 21), 10);

  // Resting paint: 4 cols reserved (1 blank gap + 3 scroller cols, continuous line at col 3).
  assert.equal(SCROLLER_GAP, 1);
  assert.equal(SCROLLER_RESERVE, 4);
  const painted = paintScroller({index, start: 0, height: 21, width: SCROLLER_RESERVE, scrollerX: 90, level: 0, hoverY: null});
  assert.equal(painted.lines.length, 21);
  for (let y = 0; y < painted.lines.length; y++) {
    const line = painted.lines[y]!;
    const txt = segText(line);
    assert.equal([...txt].length, 4, 'resting scroller fills exact 4-col reservation');
    assert.equal(txt.slice(0, 3), '   ', 'cols 0..2 stay blank at rest (including 1-col gap)');
    const glyph = txt[3]!;
    assert.ok(glyph === SCROLLER_TRACK_GLYPH || glyph === SCROLLER_NODE_GLYPH, `row ${y}: resting glyph must be │ or • (got ${JSON.stringify(glyph)})`);
    assert.doesNotMatch(txt, /[╷╵▕┃×✕●·]/, 'no broken caps, blocks, or error marks at rest');
    for (const seg of line) {
      assert.notEqual(seg.color, palette.accent, 'no accent colour at rest');
      assert.notEqual(seg.color, palette.error, 'no error colour at rest');
      assert.notEqual(seg.bold, true, 'no bold highlight at rest');
    }
  }
  // Viewport segment uses the SAME │ glyph in a slightly lighter grey than the track.
  const thumb = thumbRange(0, 100, 21);
  assert.equal(thumb.size, 4);
  assert.equal(segText(painted.lines[0]!), '   •', 'round 0 node dot on line');
  assert.equal(segText(painted.lines[1]!), '   │', 'viewport segment uses same │ glyph');
  assert.equal(segText(painted.lines[3]!), '   │', 'viewport segment continues uninterrupted');
  assert.notEqual(painted.lines[1]![1]?.color, palette.borderMuted, 'viewport segment is slightly lighter grey than track');
  assert.equal(painted.lines[4]![1]?.color, palette.borderMuted, 'non-viewport track uses borderMuted');
  assert.equal(segText(painted.lines[5]!), '   •', 'round 1 node dot');
  assert.equal(segText(painted.lines[10]!), '   •', 'round 2 node dot');
  assert.equal(segText(painted.lines[20]!), '   │', 'bottom row stays continuous │ (no ╵ cap)');
});

test('hover state: viewport segment becomes heavy accent ┃, every round node becomes a fixed 2-cell line (bright accent when hovered), zero error marks', () => {
  const store = buildMultiRoundStore();
  const rows = buildStageRows(store.getSnapshot(), 'scroll-s', 'logox', 90, {}, null);
  const index = stageScrollerIndex(rows)!;
  assert.ok(index, 'stageScrollerIndex built alongside buildStageRows');
  assert.equal(index.rounds.length, 8);
  assert.ok(index.rounds[0]!.synopsis?.includes('cold startup'), 'round 1 synopsis extracted from <synopsis> block');
  assert.equal(index.rounds[3]!.synopsis, undefined, 'round 4 without <synopsis> has undefined synopsis');
  assert.ok((index.rounds[2]!.finishedAt ?? 0) > 0, 'round 3 records exact finish timestamp');

  const cur = currentRoundIndex(index, index.rounds[1]!.startRow, 24);
  const nodes = nodesByRow(index, 24, cur);
  const yR1 = [...nodes.entries()].find(([, r]) => r.index === 0)![0];
  const yR2 = [...nodes.entries()].find(([, r]) => r.index === 1)![0];
  const yR3 = [...nodes.entries()].find(([, r]) => r.index === 2)![0]; // round 3 had a failed actor/activity
  const expanded = paintScroller({index, start: index.rounds[1]!.startRow, height: 24, width: SCROLLER_RESERVE, scrollerX: 90, level: 1, hoverY: yR1});
  assert.equal(expanded.lines.length, 24);
  for (const line of expanded.lines) {
    const txt = segText(line);
    assert.equal([...txt].length, SCROLLER_RESERVE, 'every scroller line stays exactly 4 cells wide');
    assert.equal(txt[0], ' ', 'col 0 stays blank gap when hovered');
    assert.doesNotMatch(txt, /[✕×]/, 'zero error glyphs on hover');
    for (const seg of line) {
      assert.notEqual(seg.color, palette.error, 'zero error red colour on hover even for a round with failed tools');
    }
  }
  // Every round node uses the SAME fixed 2-cell length (SCROLLER_NODE_LEN = 2), no work-time length encoding!
  assert.equal(SCROLLER_NODE_LEN, 2);
  assert.equal(segText(expanded.lines[yR1]!), '  ━━', 'hovered round node is bright bold 2-cell line');
  assert.equal(expanded.lines[yR1]!.at(-1)?.color, palette.accent, 'hovered round node uses accent colour');
  assert.equal(expanded.lines[yR1]!.at(-1)?.bold, true, 'hovered round node is bold');
  assert.equal(segText(expanded.lines[yR2]!), '  ──', 'non-hovered round 2 node is fixed 2-cell muted line');
  assert.equal(expanded.lines[yR2]!.at(-1)?.color, palette.muted, 'non-hovered round node uses muted grey');
  assert.equal(segText(expanded.lines[yR3]!), '  ──', 'round 3 (despite failure) has same fixed 2-cell muted line, no red/cross');
  assert.equal(expanded.lines[yR3]!.at(-1)?.color, palette.muted, 'failed round is not branded error red');

  // Viewport segment turns into heavy accent ┃ while hovered.
  const thumb = thumbRange(index.rounds[1]!.startRow, index.totalRows, 24);
  const thumbOnlyY = Array.from({length: 24}, (_, y) => y).find(y => y >= thumb.top && y <= thumb.bottom && !nodes.has(y));
  assert.ok(thumbOnlyY !== undefined, 'viewport segment includes a non-node row');
  assert.equal(segText(expanded.lines[thumbOnlyY!]!), '   ┃', 'viewport segment turns into heavy ┃ on hover');
  assert.equal(expanded.lines[thumbOnlyY!]![1]?.color, palette.accent, 'heavy viewport segment uses accent colour on hover');
});

test('preview card shows 1-line clipped prompt, up to 4-line clipped synopsis (omitted when absent), and round-footer duration + timestamp', () => {
  const sameDayRef = new Date(2026, 11, 8, 16, 0, 0).getTime();
  const sameDayFinish = new Date(2026, 11, 8, 14, 32, 0).getTime();
  const prevDayFinish = new Date(2026, 11, 7, 14, 32, 0).getTime();

  const longRound: ScrollerRound = {
    index: 2,
    startRow: 40,
    endRow: 80,
    headerMessageId: 'r3-who',
    prompt: 'Refactor the entire timeline rendering pipeline so that every nested actor card uses one shared non-copyable gutter and never leaks rail colour across boundaries.',
    synopsis: 'Unified the Timeline gutter across depths 1–3, removed insetRailFrame, fixed sender rail-colour bleed inside actor windows, eliminated Sixel vertical strip tearing next to the ensemble theater, and verified all 2700 unit and integration tests plus performance regression budgets across every theme.',
    durationMs: 192_000,
    finishedAt: sameDayFinish,
  };
  // Same-day meta matches roundFooterText format (`3m 12s · 14:32`, date omitted when today).
  assert.equal(roundMetaLine(longRound, sameDayRef), '3m 12s · 14:32');
  assert.ok(roundFooterText('completed', longRound.durationMs, sameDayFinish, sameDayRef).endsWith(roundMetaLine(longRound, sameDayRef)));
  // Different-day meta includes date (`YYYY-MM-DD HH:MM`), matching formatFinishTime / roundFooterText.
  assert.equal(roundMetaLine({...longRound, finishedAt: prevDayFinish}, sameDayRef), `3m 12s · ${formatFinishTime(prevDayFinish, sameDayRef)}`);
  assert.equal(roundMetaLine({...longRound, finishedAt: prevDayFinish}, sameDayRef), '3m 12s · 2026-12-07 14:32');

  const card = buildPreviewCard(longRound, {scrollerX: 93, hoverY: 10, height: 24, now: sameDayRef});
  assert.ok(card, 'preview card produced');
  const plain = card!.lines.map(segText);
  assert.match(plain[0]!, /^╭─ Round 3 ─+╮$/);
  // Structure: top border + 1 prompt line + 4 synopsis lines + 1 meta line + bottom border = 8 lines.
  assert.equal(plain.length, 8, 'border + 1 prompt line + 4 synopsis lines + meta + border');
  assert.match(plain[1]!, /Refactor the entire.*…\s*│$/, 'prompt is strictly 1 line clipped with ellipsis');
  assert.match(plain[2]!, /Unified the Timeline/, 'synopsis starts immediately below 1-line prompt');
  assert.match(plain[5]!, /…\s*│$/, '4th synopsis line clipped with ellipsis');
  assert.match(plain[6]!, /3m 12s · 14:32/, 'muted footer line shows work time and timestamp');
  assert.ok(!plain.join('\n').includes('$'), 'no cost shown on preview card');
  assert.ok(!plain.join('\n').includes('Techne'), 'no actor list shown on preview card');
  assert.ok(!plain.join('\n').includes('✕'), 'no failure line shown on preview card');
  assert.ok(card!.x + card!.width <= 93, 'card sits immediately to the left of the scroller');

  // Round without synopsis omits the synopsis block completely.
  const noSynRound: ScrollerRound = {
    index: 3,
    startRow: 81,
    endRow: 100,
    headerMessageId: 'r4-who',
    prompt: 'Short question with no synopsis.',
    durationMs: 40_000,
    finishedAt: sameDayFinish,
  };
  const compactCard = buildPreviewCard(noSynRound, {scrollerX: 93, hoverY: 10, height: 24, now: sameDayRef});
  assert.ok(compactCard, 'card without synopsis produced');
  const compactPlain = compactCard!.lines.map(segText);
  assert.equal(compactPlain.length, 4, 'border + 1 prompt line + 1 meta line + border (synopsis omitted)');
  assert.match(compactPlain[1]!, /Short question with no synopsis\./);
  assert.match(compactPlain[2]!, new RegExp(`${formatElapsed(40_000, 'spaced')} · 14:32`));
});

test('width reservation: hidden when content fits, narrow (< 60) reserves 2 (gap+track), normal reserves 4 (gap+scroller)', () => {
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
  const narrow = paintScroller({index, start: 0, height: 20, width: SCROLLER_NARROW_RESERVE, scrollerX: 50, level: 1, hoverY: 0});
  for (const line of narrow.lines) {
    const txt = segText(line);
    assert.equal([...txt].length, SCROLLER_NARROW_RESERVE);
    assert.equal(txt[0], ' ', 'narrow mode still keeps 1-col blank gap');
  }
  assert.ok(narrow.overlay, 'narrow mode still shows preview card on hovered node when room allows');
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

  // Hovering an empty scroller row (no preview card): must repaint ONLY scroller columns, zero col-1 history repaints!
  const emptyY = Array.from({length: height}, (_, y) => y).find(y => !scrollerHitAt(index, 0, height, y).round) ?? 1;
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

test('in the app: hidden when content fits; visible when overflowing; hovering node opens card, clicking card jumps to round, drag & wheel scroll', async () => {
  // 1. Short conversation that fits -> scroller hidden, full width given back.
  const shortStore = new RuntimeStore();
  shortStore.activities.create({sessionId: 'fit', activityId: 'a1', ownerId: 'logox', kind: 'director', title: 'Short', status: 'completed', stage: 'Completed', detail: ''});
  shortStore.message('fit', 'logox', 'user', 'Hi', {activityId: 'a1', inputKind: 'human', time: 1000});
  shortStore.message('fit', 'logox', 'assistant', 'Hello!', {activityId: 'a1', time: 2000});
  const shortUi = mountApp(shortStore, {columns: 100, rows: 24, sessionId: 'fit'});
  try {
    await shortUi.settle(180);
    const scrollerCol = shortUi.output.lines.slice(0, 16).map(line => line[96] ?? ' ').join('');
    assert.doesNotMatch(scrollerCol, /[│•┃]/, 'scroller hidden when content fits');
  } finally {
    await shortUi.close();
  }

  // 2. Long 8-round conversation -> scroller visible at right edge of timeline (cols 93..96 at width=99, toggle gutter=2 -> paneWidth=97, contentWidth=93).
  const store = buildMultiRoundStore('app-scroll');
  const ui = mountApp(store, {columns: 100, rows: 24, sessionId: 'app-scroll'});
  try {
    await ui.settle(200);
    const scrollerX = 93;
    const trackX = scrollerX + SCROLLER_RESERVE - 1; // col 96
    const timelineRowsCount = 18;
    const trackCol = () => ui.output.lines.slice(0, timelineRowsCount).map(line => line[trackX] ?? ' ').join('');
    assert.match(trackCol(), /^[│•]+$/, 'resting track is strictly continuous │ and • on every row');
    assert.ok(trackCol().includes('•'), 'resting track shows round dots');
    const gapCol = ui.output.lines.slice(0, timelineRowsCount).map(line => line[scrollerX] ?? ' ').join('');
    assert.equal(gapCol.trim(), '', '1-col blank gap at col 93 stays empty at rest');
    const beforeContent = ui.output.lines.slice(0, 16).map(line => line.slice(0, scrollerX));

    // Hover over scroller top row (round 1 node): expands horizontal lines AND shows preview card (prompt + synopsis + timing) without re-wrapping!
    await ui.mouse(35, trackX, 0);
    await ui.settle(250);
    const screenText = ui.output.lines.join('\n');
    assert.match(screenText, /Round 1/, 'preview card appears on hover over round 1 node');
    assert.match(screenText, /Audit the startup profiler/, 'preview card shows 1-line user prompt');
    assert.match(screenText, /Profiled cold startup/, 'preview card shows folded <synopsis> summary');
    const expandedGapCol = ui.output.lines.slice(0, timelineRowsCount).map(line => line[scrollerX] ?? ' ').join('');
    assert.equal(expandedGapCol.trim(), '', '1-col blank gap at col 93 stays empty when expanded');

    // Move across the 1-col gap onto the preview card: card stays open!
    const cardTopRow = ui.output.lines.findIndex(line => line.includes('╭─ Round 1'));
    assert.ok(cardTopRow >= 0, 'located preview card top border on screen');
    const cardLeftCol = ui.output.lines[cardTopRow]!.indexOf('╭─ Round 1');
    assert.ok(cardLeftCol >= 2, 'located preview card x coordinate');
    await ui.mouse(35, scrollerX, cardTopRow + 1); // cross the 1-col gap
    await ui.settle(120);
    assert.match(ui.output.lines.join('\n'), /Round 1/, 'crossing 1-col gap keeps preview card open');
    await ui.mouse(35, cardLeftCol + 4, cardTopRow + 1); // hover inside card
    await ui.settle(120);
    assert.match(ui.output.lines.join('\n'), /Round 1/, 'hovering preview card keeps it open');

    // Leave card completely -> preview card disappears and timeline text below is byte-identical.
    await ui.mouse(35, 10, 5);
    await ui.settle(250);
    const afterContent = ui.output.lines.slice(0, 16).map(line => line.slice(0, scrollerX));
    assert.deepEqual(afterContent, beforeContent, 'hover expand never changes wrap width or moves timeline text');

    // Re-hover round 1 node, move onto the preview card, and CLICK THE CARD -> jumps to Round 1!
    await ui.mouse(35, trackX, 0);
    await ui.settle(220);
    await ui.mouse(35, cardLeftCol + 5, cardTopRow + 2);
    await ui.mouse(0, cardLeftCol + 5, cardTopRow + 2);
    await ui.mouse(0, cardLeftCol + 5, cardTopRow + 2, true);
    await waitFor(async () => ui.output.lines.slice(0, 4).join('\n'), text => /Audit the startup profiler/.test(text), {timeoutMs: 4000, label: 'clicking preview card jumps to round 1'});

    // Wheel down over scroller -> scrolls timeline down.
    const topBeforeWheel = ui.output.lines.slice(0, 4).join('\n');
    await ui.mouse(65, trackX, 5);
    await ui.mouse(65, trackX, 5);
    await ui.settle(120);
    assert.notEqual(ui.output.lines.slice(0, 4).join('\n'), topBeforeWheel, 'wheel over scroller scrolls timeline');

    // Hover scroller to reveal heavy ┃ viewport segment, then drag thumb down to later rounds.
    await ui.mouse(35, trackX, 2);
    await ui.settle(160);
    const thumbRow = ui.output.lines.slice(0, timelineRowsCount).findIndex(line => line[trackX] === '┃');
    const dragStart = thumbRow >= 0 ? thumbRow : 0;
    await ui.mouse(0, trackX, dragStart);
    await ui.mouse(32, trackX, 16);
    await ui.mouse(0, trackX, 16, true);
    await waitFor(async () => ui.output.lines.slice(0, 16).join('\n'), text => /Round [678]/.test(text), {timeoutMs: 4000, label: 'dragging thumb scrolls to later rounds'});
  } finally {
    await ui.close();
  }
});

test('actor window scroller indexes Director assignments as rounds', () => {
  const store = buildMultiRoundStore('actor-scroll');
  const rows = buildStageRows(store.getSnapshot(), 'actor-scroll', 'techne', 94, {}, null);
  const index = stageScrollerIndex(rows)!;
  assert.ok(index, 'actor window builds scroller index');
  assert.ok(index.rounds.length >= 4, 'multiple assignments indexed for Techne');
  const thumb = thumbRange(0, Math.max(40, rows.length), 16);
  assert.equal(thumbYToStart(0, Math.max(40, rows.length), 16), 0);
  assert.ok(thumb.size >= 1);
  const preview = scrollerPreviewAt({index, start: 0, height: 16, scrollerX: 90, hoverY: 0});
  assert.ok(preview?.overlay, 'actor window node produces preview card');
});

test('resting scroller uses only continuous │ / • in muted greys (zero accent/error/bold) across all shipped themes, and preview tokens stay legible', () => {
  const original = {...palette};
  const store = buildMultiRoundStore('theme-quiet');
  const rows = buildStageRows(store.getSnapshot(), 'theme-quiet', 'logox', 90, {}, null);
  const index = stageScrollerIndex(rows)!;
  try {
    for (const theme of listThemes().filter(item => item.source === 'shipped')) {
      const tokens = applyThemePreset(theme.name);
      // Assert continuity (only │ or •) and zero accent / error / bold cells in resting scroller (normal 4-col and narrow 2-col).
      for (const width of [SCROLLER_RESERVE, SCROLLER_NARROW_RESERVE]) {
        const resting = paintScroller({index, start: index.rounds[2]!.startRow, height: 22, width, scrollerX: 90, level: 0, hoverY: null});
        for (const line of resting.lines) {
          const txt = segText(line);
          const rightGlyph = txt[txt.length - 1]!;
          assert.ok(rightGlyph === SCROLLER_TRACK_GLYPH || rightGlyph === SCROLLER_NODE_GLYPH, `${theme.name} (w=${width}): resting glyph must be │ or • (got ${JSON.stringify(rightGlyph)})`);
          assert.equal(txt.slice(0, -1).trim(), '', `${theme.name} (w=${width}): columns left of track stay blank at rest`);
          for (const seg of line) {
            if (!seg.text.trim()) continue;
            assert.notEqual(seg.color?.toLowerCase(), tokens.accent.toLowerCase(), `${theme.name} (w=${width}): resting cell must not use accent`);
            assert.notEqual(seg.color?.toLowerCase(), tokens.error.toLowerCase(), `${theme.name} (w=${width}): resting cell must not use error`);
            assert.notEqual(seg.bold, true, `${theme.name} (w=${width}): resting cell must not be bold`);
          }
        }
      }
      if (['logox-dark', 'abyss-lantern', 'antigravity', 'antigravity-light', 'catppuccin-mocha', 'celadon-pine', 'claude-warm', 'monokai-pro', 'nord-polar', 'tokyo-night', 'marginalia', 'copper-ink'].includes(theme.name)) {
        assert.ok(contrastRatio(tokens.fg, tokens.surface) >= TEXT_CONTRAST, `${theme.name}: preview prompt/synopsis text`);
        assert.ok(contrastRatio(tokens.muted, tokens.surface) >= TEXT_CONTRAST, `${theme.name}: preview meta text`);
        assert.ok(contrastRatio(tokens.borderMuted, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: resting track`);
        assert.ok(contrastRatio(tokens.accent, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: hover accent thumb/node`);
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
  let activeSprites: Placed[] = [makeSprite('critter:kalon', 85, 24, 10, 5, 200)];
  const perch = {
    frameMs: 100,
    rule: {y: timelineHeight, color: () => palette.borderMuted},
    animate: () => ({cells: [], sprites: activeSprites, busy: false}),
  };

  try {
    imageGraphics.clear();
    for (const s of activeSprites) imageGraphics.encoded(s.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(activeSprites[0]!.spec), Boolean, {timeoutMs: 15000, label: 'encode perch test sprite'});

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
    for (let y = scrollerHeight; y <= timelineHeight + 2; y++) {
      assert.ok(!initialOut.includes(`\x1b[${y + 1};${contentWidth + 1}H`), `scroller must not write into perch/composer row y=${y}`);
    }
    assert.ok(initialOut.includes(`\x1b[${scrollerHeight};${contentWidth + 1}H`), 'scroller draws up to scrollerHeight - 1');

    const moved = makeSprite('critter:kalon', 84, 24, 10, 5, 160);
    imageGraphics.encoded(moved.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(moved.spec), Boolean, {timeoutMs: 15000, label: 'encode moved perch test sprite'});
    activeSprites = [moved];
    writes.length = 0;
    presentFrame(false, null);
    const animOut = writes.join('');
    assert.ok(animOut.includes(`\x1b[${timelineHeight + 1};1H`) && animOut.includes('─'.repeat(paneSpan)), 'composer hairline restored across full paneSpan (including scroller cols)');
    assert.ok(!animOut.includes(`\x1b[25;${contentWidth + 1}H`), 'scroller did not paint over animated perch row');

    writes.length = 0;
    presentFrame(true, 0);
    const hoverOut = writes.join('');
    for (let y = scrollerHeight; y <= timelineHeight + 2; y++) {
      assert.ok(!hoverOut.includes(`\x1b[${y + 1};${contentWidth + 1}H`), `hover scroller must not write into perch/composer row y=${y}`);
    }

    const nodeRow = [...nodesByRow(index, scrollerHeight, 0).keys()].find(y => y >= 2 && y <= 12) ?? 3;
    const draggedTop = Math.max(0, nodeRow - 1);
    const dragged = makeSprite('critter:kalon', 86, draggedTop, 10, 5, 180);
    imageGraphics.encoded(dragged.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(dragged.spec), Boolean, {timeoutMs: 15000, label: 'encode dragged perch test sprite'});
    activeSprites = [dragged];
    presentFrame(false, null);
    writes.length = 0;
    presentFrame(true, nodeRow);
    const dragHoverOut = writes.join('');
    const scrollerWritePos = dragHoverOut.indexOf(`\x1b[${nodeRow + 1};${contentWidth + 1}H`);
    const sixelRedrawPos = dragHoverOut.lastIndexOf(`\x1b[${draggedTop + 1};87H`);
    assert.ok(scrollerWritePos >= 0, 'scroller painted node row intersecting dragged sprite');
    assert.ok(sixelRedrawPos > scrollerWritePos, 'overlapping Sixel sprite redrawn after scroller cell write (no tearing)');
  } finally {
    plane.dispose();
    imageGraphics.configure({protocol: prevProtocol, cell: prevCell});
    imageGraphics.dispose();
  }

  const prevUi = uiSettings();
  applyUiSettings({theater: 'always', theaterGraphics: 'halfblock', startPage: false});
  const ui = mountApp(store, {columns: 100, rows: 36, sessionId: 'perch-sixel'});
  try {
    await ui.settle(250);
    const trackX = 96;
    const composerHairlineY = ui.output.lines.findIndex(line => /^─+/.test(line));
    assert.ok(composerHairlineY >= 20, 'composer hairline present on 36-row screen');
    const spriteRows = ui.output.lines.flatMap((line, y) => /[▀▄]/.test(line) ? [y] : []);
    assert.ok(spriteRows.length > 0, 'theater perch sprites rendered on 36-row screen');
    const firstTheaterRow = spriteRows[0]!;
    const upperTrack = ui.output.lines.slice(0, firstTheaterRow - 1).map(line => line[trackX] ?? ' ').join('');
    assert.match(upperTrack.trimEnd(), /^[│•]+$/, 'scroller renders continuous │ and • in timeline rows above the theater');
    assert.ok(upperTrack.trimEnd().length >= 10, 'scroller spans timeline rows above the theater');
    for (let y = firstTheaterRow; y < ui.output.lines.length; y++) {
      const ch = ui.output.lines[y]?.[trackX] ?? ' ';
      assert.doesNotMatch(ch, /[╷│╵▕·•×┃●✕]/, `no scroller glyph at trackX on theater/composer row y=${y}`);
    }
  } finally {
    await ui.close();
    applyUiSettings(prevUi);
  }
});
