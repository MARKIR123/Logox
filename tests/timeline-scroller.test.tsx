import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {
  SCROLLER_GAP, SCROLLER_LENS_ROWS, SCROLLER_MIN_THUMB_ROWS, SCROLLER_NARROW_RESERVE, SCROLLER_NODE_LEN, SCROLLER_RESERVE,
  buildScrollerIndex, currentRoundIndex, rowToTrackY, scrollerReserveWidth, thumbRange, thumbYToStart,
  type ScrollerRound,
} from '../src/tui/timeline/scroller-geometry.js';
import {
  lensLayout, lensThumbRange, maxRestingDots, nodesByRow, openScrollerLens, restingLayout, scrollerHitAt, scrollerNeedsLens,
  stepScrollerLens, wheelScrollerLens,
} from '../src/tui/timeline/scroller-lens.js';
import {buildPreviewCard, roundMetaLine, scrollerPreviewAt} from '../src/tui/timeline/scroller-preview.js';
import {reflowSynopsis} from '../src/tui/timeline/scroller-text.js';
import {
  SCROLLER_HOVER_NODE_GLYPH, SCROLLER_NODE_GLYPH, SCROLLER_THUMB_GLYPH, SCROLLER_TRACK_GLYPH, createPlaneScroller, paintScroller, restingThumbColor, restingTrackColor,
} from '../src/tui/timeline/scroller.js';
import {formatElapsed, formatFinishTime, roundFooterText} from '../src/tui/appearance/animation.js';
import {TerminalPlane, type Placed} from '../src/tui/terminal/terminal-plane.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {applyThemePreset, listThemes, loadThemePresets} from '../src/config/theme-presets.js';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';
import {contrastRatio, GRAPHIC_CONTRAST, TEXT_CONTRAST} from '../src/config/theme-legibility.js';
import {canvasBg} from '../src/tui/appearance/colors.js';
import {palette} from '../src/tui/appearance/theme.js';
import {displayWidth as stringWidth} from '../src/tui/terminal/text.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

loadThemePresets();

const segText = (segs: readonly {text: string}[]) => segs.map(s => s.text).join('');

function buildMultiRoundStore(sessionId = 'scroll-s') {
  const store = new RuntimeStore();
  const todayBase = new Date();
  todayBase.setHours(10, 0, 0, 0);
  let t = todayBase.getTime();
  const specs = [
    {
      prompt: 'Audit the startup profiler and report the hot modules.',
      synopsis: 'Profiled cold startup\nand identified three eager imports\nin CLI bootstrap. Moved dynamic loads\nbehind command dispatch and verified zero regressions on --help.',
      dur: 25_000, actors: ['techne'] as const, failed: false, lines: 8,
    },
    {
      prompt: 'Inspect timeline rendering and check selection boundaries across widths.',
      synopsis: 'Checked non-copyable gutter clamping across depths 1–3, CJK wrapping, and code blocks. Confirmed selection excludes rails and indents everywhere.',
      dur: 95_000, actors: ['techne', 'kalon'] as const, failed: false, lines: 10,
    },
    {
      prompt: 'Run the full integration build and fix any broken type imports in the workspace.',
      synopsis: 'Ran tsc and build across all packages,\nfixed a missing export in timeline/stage.ts,\nand verified the suite passes cleanly.',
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
    <App projectRoot={process.cwd()} stage sessionId={sessionId} store={store} onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false},
  );
  const settle = async (ms = 80) => {await delay(ms); await instance.waitUntilRenderFlush();};
  const key = async (text: string) => {input.write(text); await settle();};
  const mouse = async (kind: number, x: number, y: number, release = false) => key(`\x1b[<${kind};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  return {output, settle, key, mouse, async close() {instance.unmount(); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}

test('resting state uses │ track, ┃ tinted viewport thumb, and • round dots: faint grey track, darker accent-tinted grey-blue viewport segment, zero ticks/error/full-accent', () => {
  const rounds: ScrollerRound[] = [
    {index: 0, startRow: 0, endRow: 24, headerMessageId: 'r0-who', prompt: 'First', durationMs: 10_000, finishedAt: 1_700_000_010_000},
    {index: 1, startRow: 25, endRow: 49, headerMessageId: 'r1-who', prompt: 'Second', durationMs: 20_000, finishedAt: 1_700_000_040_000},
    {index: 2, startRow: 50, endRow: 99, headerMessageId: 'r2-who', prompt: 'Third', durationMs: 30_000, finishedAt: 1_700_000_080_000},
  ];
  const index = buildScrollerIndex(rounds, 100);
  const nodes = nodesByRow(index, 21, 0);
  assert.equal(nodes.size, 3, 'one node per round');
  assert.equal(SCROLLER_TRACK_GLYPH, '│');
  assert.equal(SCROLLER_THUMB_GLYPH, '┃');
  assert.equal(SCROLLER_NODE_GLYPH, '•');
  assert.equal(stringWidth(SCROLLER_NODE_GLYPH), 1, 'dot node glyph is 1 cell wide in displayWidth');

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
    assert.ok(
      glyph === SCROLLER_TRACK_GLYPH || glyph === SCROLLER_THUMB_GLYPH || glyph === SCROLLER_NODE_GLYPH,
      `row ${y}: resting glyph must be │, ┃, or • (got ${JSON.stringify(glyph)})`,
    );
    assert.doesNotMatch(txt, /[╷╵▕×✕●·┤]/, 'no ruler ticks, broken caps, blocks, or error marks at rest');
    for (const seg of line) {
      assert.notEqual(seg.color, palette.accent, 'no full accent colour at rest');
      assert.notEqual(seg.color, palette.error, 'no error colour at rest');
      assert.notEqual(seg.bold, true, 'no bold highlight at rest');
    }
  }
  const thumb = thumbRange(0, 100, 21);
  assert.equal(thumb.size, 4);
  assert.equal(segText(painted.lines[0]!), '   •', 'round 0 dot node on line');
  assert.equal(painted.lines[0]![1]?.color, restingThumbColor(), 'dot node inside viewport segment uses grey-blue thumb tint');
  assert.equal(segText(painted.lines[1]!), '   ┃', 'resting viewport segment uses ┃ glyph');
  assert.equal(painted.lines[1]![1]?.color, restingThumbColor(), 'viewport segment uses named accent-tinted grey-blue token');
  assert.equal(painted.lines[4]![1]?.color, restingTrackColor(), 'track uses faint grey token');
  assert.ok(
    contrastRatio(restingThumbColor(), palette.bg) > contrastRatio(restingTrackColor(), palette.bg),
    'viewport segment is more prominent than the faint track',
  );
  assert.equal(segText(painted.lines[5]!), '   •', 'round 1 dot node');
  assert.equal(painted.lines[5]![1]?.color, palette.muted, 'dot node outside viewport segment uses muted grey');
  assert.equal(segText(painted.lines[10]!), '   •', 'round 2 dot node');
  assert.equal(segText(painted.lines[20]!), '   │', 'bottom row stays continuous │');
});

test('hover state: hovered node becomes bold accent ◆ with connected ─▸ pointer; all other nodes stay • in place; viewport segment becomes heavy accent ┃', () => {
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
  for (let y = 0; y < expanded.lines.length; y++) {
    const line = expanded.lines[y]!;
    const txt = segText(line);
    assert.equal([...txt].length, SCROLLER_RESERVE, 'every scroller line stays exactly 4 cells wide');
    if (y !== yR1) assert.equal(txt[0], ' ', `row ${y}: col 0 stays blank gap when not anchoring preview card`);
    assert.doesNotMatch(txt, /[✕×━]/, 'zero error glyphs and zero detached ━━ bar on hover');
    for (const seg of line) {
      assert.notEqual(seg.color, palette.error, 'zero error red colour on hover even for a round with failed tools');
    }
  }
  // Hovered node highlights in place as bold accent `◆` with connected `─▸ ◆` pointer; all other nodes stay `•` and do not move!
  assert.equal(SCROLLER_HOVER_NODE_GLYPH, '◆');
  assert.equal(segText(expanded.lines[yR1]!), '─▸ ◆', 'hovered round node connects card pointer ─▸ to bold accent ◆ on the rail');
  assert.equal(expanded.lines[yR1]!.at(-1)?.color, palette.accent, 'hovered round node uses accent colour');
  assert.equal(expanded.lines[yR1]!.at(-1)?.bold, true, 'hovered round node is bold');
  assert.equal(segText(expanded.lines[yR2]!), '   •', 'non-hovered round 2 node stays • and does not move');
  assert.equal(segText(expanded.lines[yR3]!), '   •', 'non-hovered round 3 node (despite failure) stays • and does not move');
  assert.notEqual(expanded.lines[yR3]!.at(-1)?.color, palette.error, 'failed round is not branded error red');

  // Viewport segment turns into heavy accent ┃ while hovered.
  const thumb = thumbRange(index.rounds[1]!.startRow, index.totalRows, 24);
  const thumbOnlyY = Array.from({length: 24}, (_, y) => y).find(y => y >= thumb.top && y <= thumb.bottom && !nodes.has(y));
  assert.ok(thumbOnlyY !== undefined, 'viewport segment includes a non-node row');
  assert.equal(segText(expanded.lines[thumbOnlyY!]!), '   ┃', 'viewport segment turns into heavy ┃ on hover');
  assert.equal(expanded.lines[thumbOnlyY!]![1]?.color, palette.accent, 'heavy viewport segment uses accent colour on hover');
});

test('preview card: slim airy card with Round X / N · Current, max 2 synopsis lines, no inner rule, Click to jump, and hoverY pointer junction', () => {
  const sameDayRef = new Date(2026, 11, 8, 16, 0, 0).getTime();
  const sameDayFinish = new Date(2026, 11, 8, 14, 32, 0).getTime();
  const prevDayFinish = new Date(2026, 11, 7, 14, 32, 0).getTime();

  // CJK + English reflow joins hard line breaks without stray spaces between Han chars and wraps cleanly by display width (no ragged short lines).
  const hardBrokenCjk = '修复了侧边滚动尺与小剧场\n的 Sixel 图像重叠问题，\n并统一了 timeline/stage.ts 的\n摘要提取逻辑与测试验证，确保暗色与亮色主题下全部通过并满足回归性能预算要求。';
  const reflowedCjk = reflowSynopsis(hardBrokenCjk, 36, 2);
  assert.equal(reflowedCjk.length, 2, 'CJK synopsis wraps cleanly into max 2 lines');
  assert.ok(!reflowedCjk.join('').includes('场 的'), 'joining CJK hard line breaks inserts no stray space between Han chars');
  for (let i = 0; i < reflowedCjk.length; i++) {
    assert.ok(stringWidth(reflowedCjk[i]!) <= 36, `line ${i} fits within display width 36`);
  }
  assert.ok(stringWidth(reflowedCjk[0]!) >= 30, 'first reflowed CJK line fills card width instead of leaving a ragged short break');

  const longRound: ScrollerRound = {
    index: 2,
    startRow: 40,
    endRow: 80,
    headerMessageId: 'r3-who',
    prompt: 'Refactor the entire timeline rendering pipeline so that every nested actor card uses one shared non-copyable gutter and never leaks rail colour across boundaries.',
    synopsis: 'Unified the Timeline gutter\nacross depths 1–3, removed insetRailFrame,\nfixed sender rail-colour bleed inside actor windows,\neliminated Sixel vertical strip tearing next to the ensemble theater, and verified all 2700 unit and integration tests plus performance regression budgets across every theme.',
    durationMs: 192_000,
    finishedAt: sameDayFinish,
  };
  assert.equal(roundMetaLine(longRound, sameDayRef), '3m 12s · 14:32');
  assert.ok(roundFooterText('completed', longRound.durationMs, sameDayFinish, sameDayRef).endsWith(roundMetaLine(longRound, sameDayRef)));
  assert.equal(roundMetaLine({...longRound, finishedAt: prevDayFinish}, sameDayRef), `3m 12s · ${formatFinishTime(prevDayFinish, sameDayRef)}`);
  assert.equal(roundMetaLine({...longRound, finishedAt: prevDayFinish}, sameDayRef), '3m 12s · 2026-12-07 14:32');

  const card = buildPreviewCard(longRound, {scrollerX: 93, hoverY: 10, height: 24, totalRounds: 42, isCurrent: true, now: sameDayRef});
  assert.ok(card, 'preview card produced');
  const expectedBg = canvasBg();
  assert.equal(card!.lines[0]![0]?.color, palette.borderMuted, 'preview card uses muted rounded border');
  assert.equal(card!.lines.at(-1)![0]?.color, palette.borderMuted, 'bottom border uses muted rounded border');
  for (const row of card!.lines) {
    assert.equal(stringWidth(segText(row)), card!.width, 'every preview card row clears full card width with spaces so timeline text never shows through');
    for (const seg of row) {
      assert.equal(seg.bg, expectedBg, 'preview card cell carries page background (canvasBg), not palette.surface');
      assert.notEqual(seg.bg, palette.surface, 'preview card never uses palette.surface fill');
    }
  }
  const plain = card!.lines.map(segText);
  assert.match(plain[0]!, /^╭─ Round 3 \/ 42 · Current ─+╮$/);
  // Structure: top border + 1 prompt line + 1 blank breathing row + max 2 synopsis lines + 1 footer line + bottom border = 7 lines (no inner horizontal rule!).
  assert.equal(plain.length, 7, 'border + 1 prompt line + blank breathing gap + 2 synopsis lines + footer + border (no inner divider)');
  assert.ok(!plain.slice(1, -1).some(line => /^│ ─+ [│├]$/.test(line)), 'no heavy inner horizontal divider');
  assert.match(plain[1]!, /Refactor the entire.*…\s*[│├]$/, 'prompt is strictly 1 line clipped with ellipsis');
  assert.match(plain[2]!, /^│ +[│├]$/, '1-line blank breathing gap separates prompt from synopsis');
  assert.match(plain[3]!, /Unified the Timeline gutter across depths/, 'hard line breaks inside synopsis are joined and reflowed cleanly');
  assert.match(plain[4]!, /…\s*[│├]$/, '2nd synopsis line clipped with ellipsis');
  assert.match(plain[5]!, /3m 12s · 14:32\s+Click to jump [│├]$/, 'footer shows timing left-aligned and Click to jump right-aligned');
  // Pointer junction aligns exactly on hoverY!
  const anchorIdx = 10 - card!.y;
  assert.ok(anchorIdx > 0 && anchorIdx < plain.length - 1);
  assert.ok(plain[anchorIdx]!.endsWith(' ├'), `interior anchor row ${anchorIdx} emits ├ junction at hoverY`);
  assert.ok(!plain.join('\n').includes('$'), 'no cost shown on preview card');
  assert.ok(!plain.join('\n').includes('Techne'), 'no actor list shown on preview card');
  assert.ok(!plain.join('\n').includes('✕'), 'no failure line shown on preview card');
  assert.equal(card!.x + card!.width, 93, 'card sits flush against scrollerX so border meets ─▸ ◆ seamlessly');

  // Top-anchored (hoverY = 0) emits `┬` on top border; bottom-anchored (hoverY = height - 1) emits `┴` on bottom border.
  const topCard = buildPreviewCard(longRound, {scrollerX: 93, hoverY: 0, height: 24, totalRounds: 42, now: sameDayRef})!;
  assert.equal(topCard.y, 0);
  assert.match(segText(topCard.lines[0]!), /^╭─ Round 3 \/ 42 ─+┬$/, 'top-anchored card connects via ┬ on row 0');
  const bottomCard = buildPreviewCard(longRound, {scrollerX: 93, hoverY: 23, height: 24, totalRounds: 42, now: sameDayRef})!;
  assert.equal(bottomCard.y + bottomCard.lines.length - 1, 23);
  assert.match(segText(bottomCard.lines.at(-1)!), /^╰─+┴$/, 'bottom-anchored card connects via ┴ on bottom row');

  // Round without synopsis omits synopsis block; narrow width drops Click to jump cleanly while keeping timing.
  const noSynRound: ScrollerRound = {
    index: 3,
    startRow: 81,
    endRow: 100,
    headerMessageId: 'r4-who',
    prompt: 'Short question with no synopsis.',
    durationMs: 40_000,
    finishedAt: sameDayFinish,
  };
  const compactCard = buildPreviewCard(noSynRound, {scrollerX: 93, hoverY: 10, height: 24, totalRounds: 8, now: sameDayRef});
  assert.ok(compactCard, 'card without synopsis produced');
  const compactPlain = compactCard!.lines.map(segText);
  assert.equal(compactPlain.length, 4, 'border + 1 prompt line + 1 footer line + border (no synopsis)');
  assert.match(compactPlain[0]!, /^╭─ Round 4 \/ 8 ─+╮$/);
  assert.match(compactPlain[1]!, /Short question with no synopsis\./);
  assert.match(compactPlain[2]!, new RegExp(`${formatElapsed(40_000, 'spaced')} · 14:32.*Click to jump`));

  const narrowCard = buildPreviewCard(noSynRound, {scrollerX: 24, hoverY: 10, height: 24, totalRounds: 8, now: sameDayRef})!;
  const narrowPlain = narrowCard.lines.map(segText);
  assert.ok(!narrowPlain.join('\n').includes('Click to jump'), 'narrow card drops Click to jump whole when room is tight');
  assert.match(narrowPlain[2]!, /40s · 14:32/, 'narrow card preserves timing');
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
  for (let y = 0; y < narrow.lines.length; y++) {
    const txt = segText(narrow.lines[y]!);
    assert.equal([...txt].length, SCROLLER_NARROW_RESERVE);
    if (y === 0) assert.equal(txt, '▸◆', 'narrow hovered node connects card via ▸◆');
    else assert.equal(txt[0], ' ', 'narrow mode keeps 1-col blank gap on non-anchored rows');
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

  // Hovering a round node opens the preview card on TerminalPlane with page background (never palette.surface) and clears its full rectangle.
  const nodeRowY = Array.from({length: height}, (_, y) => y).find(y => scrollerHitAt(index, 0, height, y).round !== undefined) ?? 0;
  writes.length = 0;
  plane.present(frameAt(0, true, nodeRowY));
  plane.flush();
  const cardOut = writes.join('');
  const hexToAnsiBg = (hex: string) => {
    const v = Number.parseInt(hex.slice(1), 16);
    return `\x1b[48;2;${v >> 16};${(v >> 8) & 255};${v & 255}m`;
  };
  assert.ok(cardOut.includes('Round 1'), 'preview card painted on TerminalPlane when hovering round node');
  assert.ok(!cardOut.includes(hexToAnsiBg(palette.surface)), 'preview card never emits palette.surface background escape');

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

  const store = buildMultiRoundStore('app-scroll');
  const ui = mountApp(store, {columns: 100, rows: 24, sessionId: 'app-scroll'});
  try {
    await ui.settle(200);
    const scrollerX = 93;
    const trackX = scrollerX + SCROLLER_RESERVE - 1; // col 96
    const timelineRowsCount = 18;
    const trackCol = () => ui.output.lines.slice(0, timelineRowsCount).map(line => line[trackX] ?? ' ').join('');
    assert.match(trackCol(), /^[│┃•]+$/, 'resting track is strictly │, ┃, and • on every row');
    assert.ok(trackCol().includes('•'), 'resting track shows round dot nodes');
    const gapCol = ui.output.lines.slice(0, timelineRowsCount).map(line => line[scrollerX] ?? ' ').join('');
    assert.equal(gapCol.trim(), '', '1-col blank gap at col 93 stays empty at rest');
    const beforeContent = ui.output.lines.slice(0, 16).map(line => line.slice(0, scrollerX));

    // Hover over scroller top row (round 1 node): round 1 anchors with ┬─▸ ◆ and opens slim preview card.
    await ui.mouse(35, trackX, 0);
    await ui.settle(250);
    const screenText = ui.output.lines.join('\n');
    assert.match(screenText, /Round 1 \/ 8/, 'preview card shows Round 1 / 8 on hover over round 1 node');
    assert.match(screenText, /Audit the startup profiler/, 'preview card shows 1-line user prompt');
    assert.match(screenText, /Profiled cold startup and identified/, 'preview card reflows hard line breaks in <synopsis>');
    assert.equal(ui.output.lines[0]!.slice(scrollerX, scrollerX + SCROLLER_RESERVE), '─▸ ◆', 'row 0 bridges card border to bold ◆ on the rail');
    const nonAnchorGapCol = ui.output.lines.slice(1, timelineRowsCount).map(line => line[scrollerX] ?? ' ').join('');
    assert.equal(nonAnchorGapCol.trim(), '', '1-col blank gap at col 93 stays empty on all non-anchored rows');

    // Move across the bridge onto the preview card: card stays open, and card interior clears underlying timeline text!
    const cardTopRow = ui.output.lines.findIndex(line => line.includes('╭─ Round 1'));
    assert.ok(cardTopRow >= 0, 'located preview card top border on screen');
    const cardLeftCol = ui.output.lines[cardTopRow]!.indexOf('╭─ Round 1');
    assert.ok(cardLeftCol >= 2, 'located preview card x coordinate');
    const cardBottomRow = ui.output.lines.findIndex((line, rowIdx) => rowIdx > cardTopRow && line.slice(cardLeftCol).startsWith('╰─'));
    assert.ok(cardBottomRow > cardTopRow, 'located preview card bottom border on screen');
    const topRightIdx = Math.max(
      ui.output.lines[cardTopRow]!.indexOf('╮', cardLeftCol),
      ui.output.lines[cardTopRow]!.indexOf('┬', cardLeftCol),
    );
    const cardWidth = topRightIdx - cardLeftCol + 1;
    for (let y = cardTopRow + 1; y < cardBottomRow; y++) {
      const slice = ui.output.lines[y]!.slice(cardLeftCol, cardLeftCol + cardWidth);
      assert.ok(slice.startsWith('│ ') && (slice.endsWith(' │') || slice.endsWith(' ├')), `card row y=${y} owns its full rectangle cleanly (${JSON.stringify(slice)})`);
    }
    await ui.mouse(35, scrollerX, cardTopRow + 1);
    await ui.settle(120);
    assert.match(ui.output.lines.join('\n'), /Round 1/, 'crossing 1-col gap keeps preview card open');
    await ui.mouse(35, cardLeftCol + 4, cardTopRow + 1);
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

test('resting scroller uses only │/• with legible tinted grey-blue viewport segment (zero full-accent/error/bold) and background-less card across all shipped themes', () => {
  const original = {...palette};
  const store = buildMultiRoundStore('theme-quiet');
  const rows = buildStageRows(store.getSnapshot(), 'theme-quiet', 'logox', 90, {}, null);
  const index = stageScrollerIndex(rows)!;
  const validated = ['logox-dark', 'abyss-lantern', 'antigravity', 'antigravity-light', 'catppuccin-mocha', 'celadon-pine', 'claude-warm', 'monokai-pro', 'nord-polar', 'tokyo-night', 'marginalia', 'copper-ink'];
  try {
    for (const theme of listThemes().filter(item => item.source === 'shipped')) {
      const tokens = applyThemePreset(theme.name);
      const track = restingTrackColor();
      const thumb = restingThumbColor();
      const allowedResting = new Set([track.toLowerCase(), thumb.toLowerCase(), tokens.muted.toLowerCase()]);
      for (const width of [SCROLLER_RESERVE, SCROLLER_NARROW_RESERVE]) {
        const resting = paintScroller({index, start: index.rounds[2]!.startRow, height: 22, width, scrollerX: 90, level: 0, hoverY: null});
        for (const line of resting.lines) {
          const txt = segText(line);
          const rightGlyph = txt[txt.length - 1]!;
          assert.ok(
            rightGlyph === SCROLLER_TRACK_GLYPH || rightGlyph === SCROLLER_THUMB_GLYPH || rightGlyph === SCROLLER_NODE_GLYPH,
            `${theme.name} (w=${width}): resting glyph must be │, ┃, or • (got ${JSON.stringify(rightGlyph)})`,
          );
          assert.equal(txt.slice(0, -1).trim(), '', `${theme.name} (w=${width}): columns left of track stay blank at rest`);
          for (const seg of line) {
            if (!seg.text.trim()) continue;
            assert.ok(allowedResting.has((seg.color ?? '').toLowerCase()), `${theme.name} (w=${width}): resting cell uses only named quiet tokens (${seg.color})`);
            assert.notEqual(seg.color?.toLowerCase(), tokens.accent.toLowerCase(), `${theme.name} (w=${width}): resting cell must not use full accent`);
            assert.notEqual(seg.color?.toLowerCase(), tokens.error.toLowerCase(), `${theme.name} (w=${width}): resting cell must not use error`);
            assert.notEqual(seg.bold, true, `${theme.name} (w=${width}): resting cell must not be bold`);
          }
        }
      }
      const card = buildPreviewCard(index.rounds[0]!, {scrollerX: 90, hoverY: 0, height: 22});
      assert.ok(card, `${theme.name}: preview card renders`);
      const pageBg = canvasBg();
      assert.equal(card!.lines[0]![0]?.color, tokens.borderMuted, `${theme.name}: preview card border is muted`);
      for (const row of card!.lines) {
        for (const seg of row) {
          assert.equal(seg.bg, pageBg, `${theme.name}: preview card cell uses page background, not surface`);
          assert.notEqual(seg.bg, tokens.surface, `${theme.name}: preview card never fills with surface`);
        }
      }
      if (validated.includes(theme.name)) {
        assert.ok(contrastRatio(tokens.fg, tokens.bg) >= TEXT_CONTRAST, `${theme.name}: preview prompt/synopsis text on page bg`);
        assert.ok(contrastRatio(tokens.muted, tokens.bg) >= TEXT_CONTRAST, `${theme.name}: preview meta/rule text on page bg`);
        assert.ok(contrastRatio(tokens.borderMuted, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: muted card border on page bg`);
        assert.ok(contrastRatio(track, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: resting track vs bg`);
        assert.ok(contrastRatio(thumb, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: resting tinted thumb vs bg`);
        assert.ok(contrastRatio(thumb, tokens.bg) > contrastRatio(track, tokens.bg), `${theme.name}: resting thumb more prominent than faint track`);
        assert.ok(contrastRatio(thumb, track) >= 1.6, `${theme.name}: resting thumb clearly visible against track`);
        assert.ok(contrastRatio(tokens.accent, tokens.bg) >= GRAPHIC_CONTRAST, `${theme.name}: hover accent thumb/node`);
      }
    }
  } finally {
    Object.assign(palette, original);
  }
});

test('scroller runs to the bottom of the timeline with theater on, never paints composer rows, clears full paneSpan, and never tears overlapping Sixel', async () => {
  const store = buildMultiRoundStore('perch-sixel');
  const contentWidth = 93, timelineHeight = 28;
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
  // Perch sprite occupies rows 24..28 (touching scroller columns 93..94) with composer hairline at y = 28.
  const perchSpriteTop = 24;
  let activeSprites: Placed[] = [makeSprite('critter:kalon', 85, perchSpriteTop, 10, 5, 200)];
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
          height: timelineHeight,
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
    assert.equal(plane.scrollerHeight, timelineHeight, 'scroller runs full timelineHeight even when theater perch is active');
    const initialOut = writes.join('');
    // Row 27 (1-based 28, bottom of timeline) IS painted by scroller; composer rows 28+ (1-based 29+) are NOT!
    assert.ok(initialOut.includes(`\x1b[${timelineHeight};${contentWidth + 1}H`), 'scroller draws all the way to the bottom timeline row');
    for (let y = timelineHeight; y <= timelineHeight + 2; y++) {
      assert.ok(!initialOut.includes(`\x1b[${y + 1};${contentWidth + 1}H`), `scroller must not write into composer row y=${y}`);
    }

    // Animating/moving the overlapping perch sprite clears BOTH history AND scroller cols on damaged rows, restores full paneSpan on composer hairline, and redraws Sixel AFTER the cell writes.
    const moved = makeSprite('critter:kalon', 84, perchSpriteTop, 10, 5, 160);
    imageGraphics.encoded(moved.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(moved.spec), Boolean, {timeoutMs: 15000, label: 'encode moved perch test sprite'});
    activeSprites = [moved];
    writes.length = 0;
    presentFrame(false, null);
    const animOut = writes.join('');
    assert.ok(animOut.includes(`\x1b[${timelineHeight + 1};1H`) && animOut.includes('─'.repeat(paneSpan)), 'composer hairline restored across full paneSpan (including scroller cols)');
    const scrollerClearPos = animOut.indexOf(`\x1b[${perchSpriteTop + 1};${contentWidth + 1}H`);
    const movedSixelPos = animOut.lastIndexOf(`\x1b[${perchSpriteTop + 1};85H`);
    assert.ok(scrollerClearPos >= 0, 'damaged scroller cells on perch row are cleared/repainted when perch sprite moves');
    assert.ok(movedSixelPos > scrollerClearPos, 'moved perch Sixel sprite is redrawn after scroller cells clear (zero smear)');

    // Hovering a node row overlapping a Sixel sprite redraws the overlapping Sixel sprite AFTER the scroller cell write (no tearing).
    const nodeRow = [...nodesByRow(index, timelineHeight, 0).keys()].find(y => y >= 2 && y <= 12) ?? 3;
    const draggedTop = Math.max(0, nodeRow - 1);
    const dragged = makeSprite('critter:kalon', 86, draggedTop, 10, 5, 180);
    imageGraphics.encoded(dragged.spec, 'theater-perch:critter:kalon');
    await waitFor(() => imageGraphics.cached(dragged.spec), Boolean, {timeoutMs: 15000, label: 'encode dragged perch test sprite'});
    activeSprites = [moved, dragged];
    presentFrame(false, null);
    writes.length = 0;
    presentFrame(true, nodeRow);
    const dragHoverOut = writes.join('');
    const scrollerWritePos = dragHoverOut.indexOf(`\x1b[${nodeRow + 1};${contentWidth + 1}H`);
    const sixelRedrawPos = dragHoverOut.lastIndexOf(`\x1b[${draggedTop + 1};87H`);
    assert.ok(scrollerWritePos >= 0, 'scroller painted hovered node row intersecting Sixel sprite');
    assert.ok(sixelRedrawPos > scrollerWritePos, 'overlapping Sixel sprite redrawn after scroller cell write (no tearing)');
  } finally {
    plane.dispose();
    imageGraphics.configure({protocol: prevProtocol, cell: prevCell});
    imageGraphics.dispose();
  }

  // Live App with theater: 'always' at 36 rows: scroller runs all the way to the bottom of the timeline (composerHairlineY - 1), and never paints composer rows.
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
    // Every single timeline row from 0 through composerHairlineY - 1 has │, ┃, or • at trackX (runs to bottom of timeline even with theater on!).
    const fullTrack = ui.output.lines.slice(0, composerHairlineY).map(line => line[trackX] ?? ' ').join('');
    assert.match(fullTrack, /^[│┃•]+$/, 'scroller runs continuously to the bottom of the timeline even when theater perch is on');
    // Composer hairline and composer/footer rows never contain scroller glyphs.
    for (let y = composerHairlineY; y < ui.output.lines.length; y++) {
      const ch = ui.output.lines[y]?.[trackX] ?? ' ';
      assert.doesNotMatch(ch, /[╷│╵▕·•┤×┃●✕]/, `no scroller glyph at trackX on composer/footer row y=${y}`);
    }
  } finally {
    await ui.close();
    applyUiSettings(prevUi);
  }
});

function buildDenseRounds(count: number, rowsPerRound = 10): ReturnType<typeof buildScrollerIndex> {
  const base = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const rounds: ScrollerRound[] = [];
  for (let i = 0; i < count; i++) {
    rounds.push({
      index: i,
      startRow: i * rowsPerRound,
      endRow: (i + 1) * rowsPerRound - 1,
      headerMessageId: `dense-r${i + 1}-who`,
      prompt: `Dense round ${i + 1} prompt checking magnifier scrub accuracy.`,
      synopsis: `Summary for dense round ${i + 1}.`,
      durationMs: 15_000 + (i % 7) * 5_000,
      finishedAt: base + i * 30_000,
    });
  }
  return buildScrollerIndex(rounds, count * rowsPerRound);
}

function buildDenseStore(count: number, sessionId = 'dense-60') {
  const store = new RuntimeStore();
  const todayBase = new Date();
  todayBase.setHours(9, 0, 0, 0);
  let t = todayBase.getTime();
  store.batch(() => {
    for (let i = 0; i < count; i++) {
      const start = t;
      const end = start + 20_000;
      const dirId = `d-${i + 1}`;
      store.activities.create({
        sessionId, activityId: dirId, ownerId: 'logox', kind: 'director',
        title: `Dense Round ${i + 1}`, status: 'completed', stage: 'Completed', detail: 'Done',
        inputKind: 'human', startedAt: start, finishedAt: end,
      });
      store.message(sessionId, 'logox', 'user', `UniqueDensePrompt#${i + 1}: inspect dense timeline round ${i + 1}.`, {activityId: dirId, inputKind: 'human', time: start});
      store.message(sessionId, 'logox', 'assistant', `Answer for round ${i + 1}.\n\n<synopsis title="Round ${i + 1}">\nWrapped summary for round ${i + 1}.\n</synopsis>`, {activityId: dirId, time: end - 100});
      t = end + 5_000;
    }
  });
  return store;
}

test('dense resting density rule: no premature fisheye when rounds fit capacity (25 in 50 with adjacent rawYs), exact merge & lens only when exceeding capacity (80 in 30)', () => {
  assert.equal(maxRestingDots(50), 25);
  assert.equal(maxRestingDots(51), 26);
  assert.equal(maxRestingDots(30), 15);

  // Few rounds fit with gaps -> zero merging, no lens.
  const sparse = buildDenseRounds(8, 12);
  const sparseRest = restingLayout(sparse, 24, 0);
  assert.equal(sparseRest.merged, false, '8 rounds on 24 rows need no merging');
  assert.equal(scrollerNeedsLens(sparse, 24), false);
  assert.equal(openScrollerLens(sparse, 24, 10), undefined, 'no lens opens when rounds fit with gaps');

  // Critical regression: 25 rounds in 50 rows with colliding/adjacent rawYs MUST NOT merge or open Fisheye Lens!
  const base = new Date(2026, 11, 8, 9, 0, 0).getTime();
  const uneven25Rounds: ScrollerRound[] = [];
  let rowCursor = 0;
  for (let i = 0; i < 25; i++) {
    // Mix very short rounds (2 rows — causing adjacent/colliding rawYs) with long rounds (30 rows).
    const span = i >= 5 && i <= 10 ? 2 : 24;
    uneven25Rounds.push({
      index: i,
      startRow: rowCursor,
      endRow: rowCursor + span - 1,
      headerMessageId: `u25-r${i + 1}`,
      prompt: `Normal session round ${i + 1}`,
      synopsis: `Summary for normal round ${i + 1}.`,
      durationMs: 20_000,
      finishedAt: base + i * 30_000,
    });
    rowCursor += span;
  }
  const normal25 = buildScrollerIndex(uneven25Rounds, rowCursor);
  // Confirm rawYs actually collided/touched before layout:
  assert.ok(
    rowToTrackY(uneven25Rounds[6]!.startRow, rowCursor, 50) - rowToTrackY(uneven25Rounds[5]!.startRow, rowCursor, 50) < 2,
    'fixture genuinely has colliding/adjacent rawYs',
  );
  const rest25 = restingLayout(normal25, 50, 0);
  assert.equal(rest25.merged, false, '25 rounds in 50 rows fit capacity and MUST NOT merge');
  assert.equal(scrollerNeedsLens(normal25, 50), false, '25 rounds in 50 rows MUST NOT trigger Fisheye Lens');
  assert.equal(openScrollerLens(normal25, 50, 10), undefined, 'openScrollerLens returns undefined for 25 rounds in 50 rows');
  assert.equal(rest25.nodes.size, 25, 'every one of the 25 rounds gets its own distinct resting dot');
  const ys25 = [...rest25.nodes.keys()].sort((a, b) => a - b);
  for (let i = 0; i < 25; i++) {
    const node = rest25.nodes.get(ys25[i]!)!;
    assert.equal(node.round.index, i, 'rounds remain strictly monotonic');
    assert.equal(node.mergedCount, 1, 'no rounds merged');
    if (i > 0) assert.ok(ys25[i]! - ys25[i - 1]! >= 2, `at least one │ gap between dot ${i - 1} and ${i}`);
  }

  // Dense sessions exceeding capacity: 26 on 50 rows, 80 on 30 rows, 60 on 20 rows, 200 on 30 rows, 500 on 28 rows.
  for (const [count, height] of [[26, 50], [80, 30], [60, 20], [200, 30], [500, 28]] as const) {
    const index = buildDenseRounds(count);
    const rest = restingLayout(index, height, 0);
    assert.equal(rest.merged, true, `${count} rounds on ${height} rows trigger density merging`);
    assert.equal(scrollerNeedsLens(index, height), true);

    const ys = [...rest.nodes.keys()].sort((a, b) => a - b);
    assert.ok(ys.length >= 2 && ys.length <= Math.ceil(height / 2), `${count}/${height}: at most ceil(height/2) dots`);
    for (let i = 1; i < ys.length; i++) {
      assert.ok(ys[i]! - ys[i - 1]! >= 2, `${count}/${height}: at least one │ between dots (${ys[i - 1]} vs ${ys[i]})`);
    }

    // Every round accounted for in contiguous stretches.
    let covered = 0;
    let expectedStart = 0;
    for (const y of ys) {
      const node = rest.nodes.get(y)!;
      assert.equal(node.startIndex, expectedStart, `${count}/${height}: contiguous merge start`);
      assert.equal(node.mergedCount, node.endIndex - node.startIndex + 1);
      covered += node.mergedCount;
      expectedStart = node.endIndex + 1;
    }
    assert.equal(covered, count, `${count}/${height}: merge counts sum to total rounds`);

    const painted = paintScroller({index, start: 0, height, width: SCROLLER_RESERVE, scrollerX: 90, level: 0, hoverY: null});
    const trackChars = painted.lines.map(line => segText(line).at(-1)!).join('');
    assert.equal(trackChars.length, height);
    assert.match(trackChars, /^[│┃•]+$/, 'resting dense track uses strictly │, ┃, and •');
    assert.ok(!trackChars.includes('••'), `${count}/${height}: resting track never has two adjacent • rows (${trackChars})`);
  }
});

test('dense hover magnifier lens: 7 one-round rows, constant height, connected ─▸ ◆ anchor, clear in-lens vs out-of-lens brightness contrast, full scrub & viewport segment in lens coords', () => {
  const height = 20;
  const count = 60;
  const index = buildDenseRounds(count);

  // Open lens at middle (y = 10).
  const midLens = openScrollerLens(index, height, 10)!;
  assert.ok(midLens, 'lens opens for dense session');
  assert.equal(midLens.lensSize, SCROLLER_LENS_ROWS);
  assert.equal(SCROLLER_LENS_ROWS, 7);
  assert.equal(midLens.lensTop, 7, '7-row lens centered around y=10 spans rows 7..13');
  assert.equal(midLens.focusY, 10);

  const midNodes = lensLayout(index, midLens, 0);
  for (let k = 0; k < 7; k++) {
    const lensY: number = midLens.lensTop + k;
    const node = midNodes.get(lensY);
    assert.ok(node, `lens row ${lensY} has a round node`);
    assert.equal(node!.mergedCount, 1, `lens row ${lensY} holds strictly 1 round`);
    assert.equal(node!.round.index, midLens.lensFirstRound + k, `lens row ${lensY} holds consecutive round`);
  }
  // Outside the lens: compressed dots keep >= 1 `│` between them.
  const aboveYs = [...midNodes.keys()].filter(y => y < midLens.lensTop).sort((a, b) => a - b);
  const belowYs = [...midNodes.keys()].filter(y => y >= midLens.lensTop + 7).sort((a, b) => a - b);
  for (let i = 1; i < aboveYs.length; i++) assert.ok(aboveYs[i]! - aboveYs[i - 1]! >= 2, 'above-lens compressed dots keep >= 1 │ gap');
  for (let i = 1; i < belowYs.length; i++) assert.ok(belowYs[i]! - belowYs[i - 1]! >= 2, 'below-lens compressed dots keep >= 1 │ gap');

  // Painted frame: constant height 20, ONLY row 10 is `─▸ ◆` (accent, bold); in-lens dots brighten while out-of-lens dots dim.
  const paintedMid = paintScroller({index, start: index.rounds[midLens.focusRound]!.startRow, height, width: SCROLLER_RESERVE, scrollerX: 90, level: 1, hoverY: 10, lens: midLens});
  assert.equal(paintedMid.lines.length, height, 'total scroller height stays constant');
  let anchorRows = 0;
  for (let y = 0; y < height; y++) {
    const txt = segText(paintedMid.lines[y]!);
    assert.equal([...txt].length, SCROLLER_RESERVE);
    if (y === 10) {
      assert.equal(txt, '─▸ ◆', 'ONLY hovered row connects card pointer to ◆');
      assert.equal(paintedMid.lines[y]!.at(-1)?.color, palette.accent);
      assert.equal(paintedMid.lines[y]!.at(-1)?.bold, true);
      anchorRows++;
    } else if (midNodes.has(y)) {
      assert.equal(txt, '   •', `non-hovered node at y=${y} stays plain •`);
      assert.notEqual(paintedMid.lines[y]!.at(-1)?.bold, true);
    } else {
      assert.match(txt, /^   [│┃]$/, `non-node row y=${y} is │ or ┃`);
    }
  }
  assert.equal(anchorRows, 1, 'strictly one focused node becomes ─▸ ◆');
  // Clear visual zone cue: in-lens non-hovered dot has strictly higher contrast vs bg than out-of-lens compressed dot!
  const inLensNodeY = midLens.lensTop; // y = 7 (inside lens, outside thumb)
  const outLensNodeY = aboveYs[0]!; // compressed dot above lens
  const inLensColor = paintedMid.lines[inLensNodeY]!.at(-1)!.color!;
  const outLensColor = paintedMid.lines[outLensNodeY]!.at(-1)!.color!;
  assert.ok(
    contrastRatio(inLensColor, palette.bg) > contrastRatio(outLensColor, palette.bg),
    `in-lens dot (${inLensColor}) is brighter than out-of-lens compressed dot (${outLensColor})`,
  );
  assert.ok(paintedMid.overlay, 'preview card opens for focused round');
  assert.match(segText(paintedMid.overlay!.lines[0]!), new RegExp(`Round ${midLens.focusRound + 1} / ${count}`), 'preview card shows Round X / N for focused round');

  // Stepping one row at a time from y=10 to y=19:
  // - Inside the lens (y=11, 12, 13 — including its bottom row 13): lens stays put and focus steps strictly +1 round per row (33, 34, 35).
  // - Past the bottom edge (y=14..19): lens slides 1 row per step and distributes remaining rounds proportionally so motion is monotonic and y=19 reaches Round 60 (index 59)!
  let cur = midLens;
  const downRounds: number[] = [cur.focusRound];
  for (let y = 11; y <= 19; y++) {
    const next = stepScrollerLens(cur, index, height, y)!;
    assert.equal(next.focusY, y);
    if (y <= 13) {
      assert.equal(next.lensTop, midLens.lensTop, `y=${y} is still inside lens 7..13 so lensTop stays put`);
      assert.equal(next.lensFirstRound, midLens.lensFirstRound, `y=${y} is still inside lens so lensFirstRound stays put`);
      assert.equal(next.focusRound, cur.focusRound + 1, `inside lens y=${y - 1}->${y} steps strictly +1 round`);
    } else {
      assert.equal(next.lensTop, midLens.lensTop + (y - 13), `y=${y} past bottom edge slides lensTop by +1`);
      assert.ok(next.focusRound > cur.focusRound, `past bottom edge y=${y - 1}->${y} advances monotonically (${cur.focusRound} -> ${next.focusRound})`);
    }
    cur = next;
    downRounds.push(cur.focusRound);
  }
  assert.equal(cur.focusRound, count - 1, 'stepping y=10..19 reaches the last round (Round 60) at y=19');
  const step3 = stepScrollerLens(stepScrollerLens(stepScrollerLens(midLens, index, height, 11), index, height, 12), index, height, 13)!;
  const step4 = stepScrollerLens(step3, index, height, 14)!;
  assert.equal(step3.focusRound, midLens.focusRound + 3, 'moving 3 rows down to y=13 focuses exactly +3 rounds (Round 35)');
  assert.ok(step4.lensTop === midLens.lensTop + 1 && step4.focusRound > step3.focusRound, 'moving past bottom edge to y=14 slides lens down and advances focus');

  // Stepping upward one row at a time from y=10 to y=0:
  // - Inside the lens (y=9, 8, 7 — including its top row 7): lens stays put and focus steps strictly -1 round per row.
  // - Past the top edge (y=6..0): lens slides proportionally so motion is monotonic and y=0 reaches Round 1 (index 0)!
  let curUp = midLens;
  for (let y = 9; y >= 0; y--) {
    const next = stepScrollerLens(curUp, index, height, y)!;
    assert.equal(next.focusY, y);
    if (y >= 7) {
      assert.equal(next.lensTop, midLens.lensTop, `y=${y} still inside lens so lens stays put`);
      assert.equal(next.focusRound, curUp.focusRound - 1, `inside lens y=${y + 1}->${y} steps strictly -1 round`);
    } else {
      assert.equal(next.lensTop, y, `y=${y} past top edge slides lensTop to ${y}`);
      assert.ok(next.focusRound < curUp.focusRound, `past top edge y=${y + 1}->${y} moves monotonically toward Round 1`);
    }
    curUp = next;
  }
  assert.equal(curUp.focusRound, 0, 'stepping y=10..0 reaches the first round (Round 1) at y=0');

  // Mouse wheel stepping reaches EVERY single round 1..60 strictly one by one (both directions).
  let wheelCur = openScrollerLens(index, height, 0)!;
  assert.equal(wheelCur.focusRound, 0);
  const wheelForward: number[] = [wheelCur.focusRound];
  for (let i = 1; i < count; i++) {
    wheelCur = wheelScrollerLens(wheelCur, index, height, wheelCur.focusY, 1)!;
    assert.equal(wheelCur.focusRound, i, `wheel down notch ${i} lands strictly on round ${i + 1}`);
    assert.equal(wheelCur.lensFirstRound + (wheelCur.focusY - wheelCur.lensTop), i, 'wheel lens coordinates stay consistent');
    wheelForward.push(wheelCur.focusRound);
  }
  assert.equal(wheelForward.length, count);
  assert.equal(wheelCur.focusRound, count - 1);
  // Wheel back up from Round 60 to Round 1 one by one.
  for (let i = count - 2; i >= 0; i--) {
    wheelCur = wheelScrollerLens(wheelCur, index, height, wheelCur.focusY, -1)!;
    assert.equal(wheelCur.focusRound, i, `wheel up notch lands strictly on round ${i + 1}`);
  }
  assert.equal(wheelCur.focusRound, 0);
  // Wheel on sparse sessions (no lens) returns undefined so normal timeline scroll applies.
  assert.equal(wheelScrollerLens(undefined, buildDenseRounds(8, 12), 24, 5, 1), undefined);

  // Viewport segment recomputed in lens coordinates (always preserves minimum thumb height >= SCROLLER_MIN_THUMB_ROWS):
  const onFocusThumb = lensThumbRange(index, index.rounds[midLens.focusRound]!.startRow, height, 10, midLens);
  assert.ok(onFocusThumb.size >= SCROLLER_MIN_THUMB_ROWS, 'lens thumb keeps minimum visible height');
  assert.ok(onFocusThumb.top <= 10 && onFocusThumb.bottom >= 10, 'viewport on focused round straddles focused lens row');
  const onTopThumb = lensThumbRange(index, 0, height, 10, midLens);
  assert.ok(onTopThumb.top < midLens.lensTop, 'viewport at top of session maps above the mid-screen lens');

  // Open/close and slide morph frames keep exact height and width.
  const opening = paintScroller({index, start: 0, height, width: SCROLLER_RESERVE, scrollerX: 90, level: 0.5, hoverY: 10, lens: midLens});
  const sliding = paintScroller({index, start: 0, height, width: SCROLLER_RESERVE, scrollerX: 90, level: 1, hoverY: 14, lens: step4, prevLens: step3, slideLevel: 0.5});
  const closing = paintScroller({index, start: 0, height, width: SCROLLER_RESERVE, scrollerX: 90, level: 0.5, hoverY: null, lastLens: midLens});
  for (const frame of [opening, sliding, closing]) {
    assert.equal(frame.lines.length, height);
    for (const line of frame.lines) assert.equal([...segText(line)].length, SCROLLER_RESERVE);
  }
});

test('dense 60-round session in the app: resting density rule, hover lens, card follows focus, click jumps to focused round', async () => {
  const store = buildDenseStore(60, 'app-dense-60');
  const ui = mountApp(store, {columns: 100, rows: 26, sessionId: 'app-dense-60'});
  try {
    await ui.settle(250);
    const scrollerX = 93;
    const trackX = scrollerX + SCROLLER_RESERVE - 1; // col 96
    const composerHairlineY = ui.output.lines.findIndex(line => /^─+/.test(line));
    const timelineRowsCount = composerHairlineY > 0 ? composerHairlineY : 20;
    const trackCol = () => ui.output.lines.slice(0, timelineRowsCount).map(line => line[trackX] ?? ' ').join('');

    // At rest: no two adjacent dots, strictly │, ┃, and •.
    const restingTrack = trackCol();
    assert.match(restingTrack, /^[│┃•]+$/, 'dense resting track is strictly │, ┃, and •');
    assert.ok(!restingTrack.includes('••'), `dense resting track never has adjacent dots (${restingTrack})`);

    // Hover middle row -> 7-row lens opens with strictly one ─▸ ◆ and preview card for focused round.
    const midY = Math.floor(timelineRowsCount / 2);
    await ui.mouse(35, trackX, midY);
    await ui.settle(220);
    const screenMid = ui.output.lines.join('\n');
    const midMatch = screenMid.match(/╭─ Round (\d+) \/ 60/);
    assert.ok(midMatch, 'preview card opens with Round X / 60 when hovering dense scroller');
    const midRoundNum = Number(midMatch![1]);
    assert.ok(midRoundNum > 10 && midRoundNum < 50, `mid-row hover focuses a middle round (got Round ${midRoundNum})`);
    const anchorRows = ui.output.lines.slice(0, timelineRowsCount).filter(line => line.slice(scrollerX, scrollerX + SCROLLER_RESERVE) === '─▸ ◆');
    assert.equal(anchorRows.length, 1, 'only the hovered round becomes ─▸ ◆ inside the lens');

    // Move 1 row down inside the lens -> card advances strictly +1 round!
    await ui.mouse(35, trackX, midY + 1);
    await ui.settle(160);
    const nextMatch = ui.output.lines.join('\n').match(/╭─ Round (\d+) \/ 60/);
    assert.ok(nextMatch, 'preview card stays open moving inside lens');
    assert.equal(Number(nextMatch![1]), midRoundNum + 1, 'moving 1 row inside lens moves focus strictly +1 round');

    // Mouse wheel down while hovering dense scroller steps focus strictly +1 round per notch!
    await ui.mouse(65, trackX, midY + 1);
    await ui.settle(120);
    const wheelMatch = ui.output.lines.join('\n').match(/╭─ Round (\d+) \/ 60/);
    assert.ok(wheelMatch, 'preview card updates on wheel notch');
    assert.equal(Number(wheelMatch![1]), midRoundNum + 2, 'wheel down notch steps dense focus strictly +1 round');

    // Click anywhere on the preview card -> jumps timeline directly to that focused round!
    const targetRoundNum = Number(wheelMatch![1]);
    const cardTopRow = ui.output.lines.findIndex(line => line.includes(`╭─ Round ${targetRoundNum} / 60`));
    const cardLeftCol = ui.output.lines[cardTopRow]!.indexOf(`╭─ Round ${targetRoundNum} / 60`);
    await ui.mouse(35, cardLeftCol + 4, cardTopRow + 1);
    await ui.mouse(0, cardLeftCol + 4, cardTopRow + 1);
    await ui.mouse(0, cardLeftCol + 4, cardTopRow + 1, true);
    await waitFor(
      async () => ui.output.lines.slice(0, 6).join('\n'),
      text => text.includes(`UniqueDensePrompt#${targetRoundNum}:`),
      {timeoutMs: 4000, label: `clicking dense preview card jumps to Round ${targetRoundNum}`},
    );
  } finally {
    await ui.close();
  }
});

test('huge session (5000 rows, 40-row viewport): minimum 3-row thumb never vanishes under a • dot and maps drag extremes cleanly', () => {
  assert.equal(SCROLLER_MIN_THUMB_ROWS, 3);
  const totalRows = 5000;
  const height = 40;
  const viewportHeight = 40;
  // 20 rounds of 250 rows each = 5000 rows (fits 40-row resting capacity with dots on alternating rows).
  const index = buildDenseRounds(20, 250);
  assert.equal(index.totalRows, totalRows);

  for (const start of [0, 1250, 2500, 3750, totalRows - viewportHeight]) {
    const thumb = thumbRange(start, totalRows, height, viewportHeight);
    assert.ok(thumb.size >= SCROLLER_MIN_THUMB_ROWS, `start=${start}: thumb size ${thumb.size} >= ${SCROLLER_MIN_THUMB_ROWS}`);
    assert.ok(thumb.top >= 0 && thumb.bottom < height, `start=${start}: thumb stays within track bounds`);
    const painted = paintScroller({index, start, height, viewportHeight, width: SCROLLER_RESERVE, scrollerX: 90, level: 0, hoverY: null});
    const thumbChars = painted.lines.slice(thumb.top, thumb.bottom + 1).map(line => segText(line).at(-1)!);
    assert.ok(thumbChars.includes(SCROLLER_THUMB_GLYPH), `start=${start}: thumb span always shows at least one visible ┃ even when overlapping • (${thumbChars.join('')})`);
  }

  // Even when scrolling directly to EVERY single round's startRow (maximizing overlap with • dots), ┃ stays visible!
  for (const round of index.rounds) {
    const start = Math.min(totalRows - viewportHeight, round.startRow);
    const painted = paintScroller({index, start, height, viewportHeight, width: SCROLLER_RESERVE, scrollerX: 90, level: 0, hoverY: null});
    const allTrack = painted.lines.map(line => segText(line).at(-1)!).join('');
    assert.ok(allTrack.includes(SCROLLER_THUMB_GLYPH), `round ${round.index + 1}: resting track retains visible ┃ thumb`);
  }

  // Dragging thumb extremes maps cleanly across [0, totalRows - viewportHeight].
  const topThumb = thumbRange(0, totalRows, height, viewportHeight);
  assert.equal(thumbYToStart(0, totalRows, height, viewportHeight), 0, 'drag to top maps to row 0');
  assert.equal(
    thumbYToStart(height - topThumb.size, totalRows, height, viewportHeight),
    totalRows - viewportHeight,
    'drag to bottom maps to maxStart',
  );

  // Dense 5000-row session inside Fisheye Lens also keeps minimum 3-row thumb height.
  const denseHuge = buildDenseRounds(100, 50);
  const lens = openScrollerLens(denseHuge, height, 20)!;
  const lensThumb = lensThumbRange(denseHuge, 2500, height, viewportHeight, lens);
  assert.ok(lensThumb.size >= SCROLLER_MIN_THUMB_ROWS, `dense 5000-row lens thumb keeps size >= ${SCROLLER_MIN_THUMB_ROWS}`);
});
