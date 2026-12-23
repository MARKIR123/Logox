import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import chalk from 'chalk';
import {useContext, useEffect, useState} from 'react';
import {Box, Text, useInput} from 'ink';
import {RuntimeStore} from '../src/runtime/store.js';
import {App} from '../src/tui/app.js';
import {renderTerminal, TerminalPlaneContext} from '../src/tui/terminal/terminal.js';
import {setTerminalFocus, terminalFocus} from '../src/tui/terminal/focus.js';
import type {PlaneMetrics} from '../src/tui/terminal/terminal-plane.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {activeTheme, applyTheme, palette} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';
import {canvasBg} from '../src/tui/appearance/colors.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref(): this {return this;}
  unref(): this {return this;}
}

class TrueColorScreen extends TerminalScreen {
  writes: string[] = [];
  backpressure = false;
  private pendingDones: Array<() => void> = [];
  getColorDepth(): number {return 24;}
  hasColors(): boolean {return true;}
  override write(chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), cb?: (error?: Error | null) => void): boolean {
    const accepted = super.write(chunk, encoding as BufferEncoding, cb);
    return this.backpressure ? false : accepted;
  }
  override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
    this.writes.push(chunk.toString('utf8'));
    if (this.backpressure) {
      super._write(chunk, encoding, () => {});
      this.pendingDones.push(done);
      return;
    }
    super._write(chunk, encoding, done);
  }
  releaseDrain(): void {
    this.backpressure = false;
    const callbacks = this.pendingDones.splice(0);
    for (const done of callbacks) done();
    this.emit('drain');
  }
}

function withThemeRestore(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const savedPalette = {...palette};
    const savedTheme = activeTheme();
    const savedSettings = uiSettings();
    const savedChalkLevel = chalk.level;
    const savedFocus = terminalFocus();
    try {
      await fn();
    } finally {
      if (savedTheme) applyThemePreset(savedTheme);
      applyTheme(savedPalette);
      applyUiSettings(savedSettings);
      chalk.level = savedChalkLevel;
      setTerminalFocus(savedFocus);
    }
  };
}

function makeHistoryRows(count: number, prefix = 'History line '): SceneRow[] {
  return Array.from({length: count}, (_, i) => ({
    messageId: 'm' + i,
    line: 0,
    text: `${prefix}${i} with some content`,
    segments: [{text: `${prefix}${i} with some content`, color: '#d0d0d0'}],
    railColor: '#888888',
    gutterCols: 0,
    noSelect: false,
    softWrap: false,
    tone: 'body' as const,
  }));
}

function countFullClears(writes: readonly string[]): number {
  return writes.filter(chunk => chunk.includes('\x1b[1;1H\x1b[J')).length;
}

test('Probe 2: solid truecolor/256/16 backgrounds match transparent typing with zero full clears and identical screen attributes', withThemeRestore(async () => {
  const H = 20;
  const rows = makeHistoryRows(H);
  const runHarness = async (bg: string | undefined, level: 0 | 1 | 2 | 3, keys: string, initialText = '') => {
    chalk.level = level;
    applyThemePreset('logox-dark');
    if (bg) {
      applyTheme({...palette, bg});
      applyUiSettings({themeBackgrounds: {'logox-dark': true}});
    } else {
      applyUiSettings({themeBackgrounds: {'logox-dark': false}});
    }
    const stdin = new Input();
    const stdout = new TrueColorScreen();
    stdout.columns = 80;
    stdout.rows = 24;
    const metrics: PlaneMetrics[] = [];
    function Harness() {
      const plane = useContext(TerminalPlaneContext);
      const [text, setText] = useState(initialText);
      useEffect(() => {
        plane?.present({rows, start: 0, width: 79, height: H, selection: null, motion: false});
      }, [plane]);
      useInput(ch => {plane?.noteInput(); setText(t => t + ch);});
      return <Box flexDirection="column" width={79} height={24} overflow="hidden" backgroundColor={bg}>
        <Box height={H} flexShrink={0}/>
        <Box height={1} flexShrink={0}><Text>{'─'.repeat(79)}</Text></Box>
        <Box height={1} flexShrink={0}><Text>{'❯ ' + text}</Text></Box>
        <Box height={1} flexShrink={0}><Text>{'─'.repeat(79)}</Text></Box>
        <Box height={1} flexShrink={0}><Text>status</Text></Box>
      </Box>;
    }
    const inst = renderTerminal(<Harness/>, {
      stdin, stdout, stderr: stdout, alternateScreen: true, incrementalRendering: true,
      interactive: true, maxFps: 60, patchConsole: false, exitOnCtrlC: false,
      onHistoryFrame: m => metrics.push(m),
    });
    try {
      await inst.waitUntilRenderFlush();
      const opening = stdout.writes.join('');
      stdout.writes.length = 0;
      metrics.length = 0;
      for (const ch of keys) {
        stdin.write(ch);
        await inst.waitUntilRenderFlush();
      }
      return {
        opening,
        fullClears: countFullClears(stdout.writes),
        historyFrames: metrics.length,
        paintedRows: metrics.reduce((sum, m) => sum + m.paintedRows, 0),
        bytes: stdout.writes.reduce((sum, w) => sum + Buffer.byteLength(w), 0),
        grid: {
          lines: stdout.lines,
          fg: stdout.foregroundColors,
          bg: stdout.backgroundColors,
        },
      };
    } finally {
      inst.unmount();
      await inst.waitUntilExit();
      stdin.destroy();
      stdout.destroy();
    }
  };

  for (const bg of [undefined, '#171615'] as const) {
    const typed = await runHarness(bg, 3, 'abcde');
    const reference = await runHarness(bg, 3, '', 'abcde');
    assert.equal(typed.fullClears, 0, `bg=${bg ?? 'transparent'} must not full-clear while typing`);
    assert.equal(typed.historyFrames, 0, `bg=${bg ?? 'transparent'} must not trigger history repaints`);
    assert.equal(typed.paintedRows, 0, `bg=${bg ?? 'transparent'} must repaint 0 history rows`);
    assert.ok(typed.bytes < 6000, `bg=${bg ?? 'transparent'} bytes (${typed.bytes}) should stay composer-sized`);
    assert.deepEqual(typed.grid, reference.grid, `bg=${bg ?? 'transparent'} screen pixels and attributes must match fresh render`);
    if (bg) {
      assert.equal(typed.grid.bg[0]?.[0], '#171615');
      assert.equal(typed.grid.bg[21]?.[0], '#171615');
      assert.equal(typed.grid.bg[21]?.[78], '#171615');
      assert.ok(typed.opening.includes('\x1b[48;2;23;22;21m\x1b[1;1H\x1b[J'), 'cells nobody draws take the page colour, not the terminal ground');
    } else {
      assert.equal(typed.grid.bg[0]?.[0], undefined);
      assert.equal(typed.grid.bg[21]?.[0], undefined);
    }
  }

  for (const level of [1, 2] as const) {
    const indexed = await runHarness('#171615', level, 'abcde');
    assert.equal(indexed.fullClears, 0, `chalk level ${level} must also skip solid blank header`);
    assert.equal(indexed.paintedRows, 0, `chalk level ${level} must repaint 0 history rows`);
  }
}));

test('real clears, background/width changes, and visible rows inside the reserved region are never swallowed', withThemeRestore(async () => {
  chalk.level = 3;
  applyThemePreset('logox-dark');
  applyUiSettings({themeBackgrounds: {'logox-dark': false}});
  const H = 16;
  const rows = makeHistoryRows(H, 'Row ');
  const stdin = new Input();
  const stdout = new TrueColorScreen();
  stdout.columns = 80;
  stdout.rows = 24;
  const metrics: PlaneMetrics[] = [];

  type HarnessProps = {bg: string | undefined; width: number; overlayText?: string; bannerBg?: string; draft: string; rev?: number};
  function Harness({bg, width, overlayText, bannerBg, draft, rev = 0}: HarnessProps) {
    const plane = useContext(TerminalPlaneContext);
    useEffect(() => {
      plane?.present({rows, start: 0, width, height: H, selection: null, motion: false});
    }, [plane, width, rev]);
    return <Box flexDirection="column" width={width} height={24} overflow="hidden" backgroundColor={bg}>
      <Box height={H} flexShrink={0} flexDirection="column">
        {overlayText ? <Text>{overlayText}</Text> : null}
        {bannerBg ? <>
          <Box height={5} flexShrink={0}/>
          <Box height={1} width={width} backgroundColor={bannerBg} flexShrink={0}/>
        </> : null}
      </Box>
      <Box height={1} flexShrink={0}><Text>{'─'.repeat(width)}</Text></Box>
      <Box height={1} flexShrink={0}><Text>{'❯ ' + draft}</Text></Box>
      <Box height={6} flexShrink={0}><Text>footer</Text></Box>
    </Box>;
  }

  const inst = renderTerminal(<Harness bg={undefined} width={79} draft=""/>, {
    stdin, stdout, stderr: stdout, alternateScreen: true, incrementalRendering: true,
    interactive: true, maxFps: 60, patchConsole: false, exitOnCtrlC: false,
    onHistoryFrame: m => metrics.push(m),
  });
  const step = async (props: HarnessProps) => {
    stdout.writes.length = 0;
    metrics.length = 0;
    inst.rerender(<Harness {...props}/>);
    await inst.waitUntilRenderFlush();
    return {
      fullClears: countFullClears(stdout.writes),
      paintedRows: metrics.reduce((sum, m) => sum + m.paintedRows, 0),
    };
  };

  try {
    await inst.waitUntilRenderFlush();

    // 1. Transparent -> solid #171615 must not be swallowed.
    applyTheme({...palette, bg: '#171615'});
    applyUiSettings({themeBackgrounds: {'logox-dark': true}});
    const toSolid = await step({bg: '#171615', width: 79, draft: 'a'});
    assert.ok(toSolid.fullClears >= 1, 'transparent -> solid color change must trigger a real clear');
    assert.equal(stdout.backgroundColors[0]?.[0], '#171615');
    assert.equal(stdout.backgroundColors[17]?.[0], '#171615');
    // Subsequent typing with same solid bg skips again.
    const sameSolid = await step({bg: '#171615', width: 79, draft: 'ab'});
    assert.equal(sameSolid.fullClears, 0);
    assert.equal(sameSolid.paintedRows, 0);

    // 2. Solid A -> Solid B (#f5f2eb) must not be swallowed.
    applyTheme({...palette, bg: '#f5f2eb'});
    const toLight = await step({bg: '#f5f2eb', width: 79, draft: 'abc'});
    assert.ok(toLight.fullClears >= 1, 'solid A -> solid B change must trigger a real clear');
    assert.equal(stdout.backgroundColors[0]?.[0], '#f5f2eb');
    assert.equal(stdout.backgroundColors[17]?.[0], '#f5f2eb');

    // 3. Width change without terminal resize event must not be swallowed.
    const narrower = await step({bg: '#f5f2eb', width: 60, draft: 'abcd'});
    assert.ok(narrower.fullClears >= 1, 'width change on solid canvas must trigger a real clear');
    assert.equal(stdout.backgroundColors[17]?.[59], '#f5f2eb');
    assert.equal(stdout.backgroundColors[17]?.[70], undefined, 'columns past new width must be cleared');

    // 4. Visible text inside reserved region must not be swallowed.
    const withText = await step({bg: '#f5f2eb', width: 60, overlayText: 'VISIBLE_OVERLAY', draft: 'abcd'});
    assert.ok(withText.fullClears >= 1, 'text in reserved region must not be swallowed');
    assert.ok(stdout.writes.join('').includes('VISIBLE_OVERLAY'));
    // Removing overlay must clear it cleanly once, then resume skipping.
    const afterText = await step({bg: '#f5f2eb', width: 60, draft: 'abcde'});
    assert.ok(afterText.fullClears >= 1, 'clearing overlay back to blank header must not be swallowed');
    assert.ok(!stdout.lines[0]?.includes('VISIBLE_OVERLAY'));
    const steadyAfterText = await step({bg: '#f5f2eb', width: 60, draft: 'abcdef'});
    assert.equal(steadyAfterText.fullClears, 0);
    assert.equal(steadyAfterText.paintedRows, 0);

    // 5. Space-only banner with a different background color inside reserved rows must not be swallowed.
    const withBanner = await step({bg: '#f5f2eb', width: 60, bannerBg: '#cc2222', draft: 'abcdef'});
    assert.ok(withBanner.fullClears >= 1, 'differently colored space bar inside reserved region must not be swallowed');
    assert.ok(stdout.writes.join('').includes('\x1b[48;2;204;34;34m'));
    const afterBanner = await step({bg: '#f5f2eb', width: 60, draft: 'abcdefg'});
    assert.ok(afterBanner.fullClears >= 1);

    // 6. Explicit instance.clear() must reset baseline and trigger a real clear on next render.
    stdout.writes.length = 0;
    metrics.length = 0;
    inst.clear();
    const afterClear = await step({bg: '#f5f2eb', width: 60, draft: 'abcdefgh', rev: 1});
    assert.ok(afterClear.fullClears >= 1, 'explicit clear() must never be swallowed');
    const steadyAfterClear = await step({bg: '#f5f2eb', width: 60, draft: 'abcdefgh!', rev: 1});
    assert.equal(steadyAfterClear.fullClears, 0, 'typing after clear() resumes skipping');
    assert.equal(steadyAfterClear.paintedRows, 0);

    // 7. Solid -> transparent must clear all solid background cells.
    applyUiSettings({themeBackgrounds: {'logox-dark': false}});
    const toTransparent = await step({bg: undefined, width: 60, draft: 'abcdefghi', rev: 1});
    assert.ok(toTransparent.fullClears >= 1, 'solid -> transparent must trigger a real clear');
    assert.equal(stdout.backgroundColors[0]?.[0], undefined);
    assert.equal(stdout.backgroundColors[17]?.[0], undefined);
    const steadyTransparent = await step({bg: undefined, width: 60, draft: 'abcdefghij', rev: 1});
    assert.equal(steadyTransparent.fullClears, 0);
    assert.equal(steadyTransparent.paintedRows, 0);
  } finally {
    inst.unmount();
    await inst.waitUntilExit();
    stdin.destroy();
    stdout.destroy();
  }
}));

test('solid and transparent App sessions preserve pixels, focus, resize, scroll, backpressure, and cancel without regressing', {timeout: 15000}, withThemeRestore(async () => {
  chalk.level = 3;
  const root = await mkdtemp(join(tmpdir(), 'logox-bg-clear-'));
  try {
    for (const solid of [false, true]) {
      applyThemePreset('logox-dark');
      const bgHex = '#171615';
      applyTheme({...palette, bg: bgHex});
      applyUiSettings({themeBackgrounds: {'logox-dark': solid}});
      assert.equal(canvasBg(), solid ? bgHex : undefined);
      setTerminalFocus(true);

      const store = new RuntimeStore();
      store.activities.create({
        sessionId: 's', activityId: 'act-1', ownerId: 'logox', kind: 'director',
        title: 'Working', status: 'running', stage: 'Replying', detail: '',
      });
      store.message('s', 'logox', 'assistant', Array.from({length: 50}, (_, i) => `LINE-${String(i).padStart(2, '0')} content`).join('\n'), {activityId: 'act-1'});

      const stdin = new Input();
      const stdout = new TrueColorScreen();
      stdout.columns = 80;
      stdout.rows = 24;
      const metrics: PlaneMetrics[] = [];
      let cancelCount = 0;

      const inst = renderTerminal(
        <App projectRoot={root} stage store={store} sessionId="s"
          onSubmit={async () => {}}
          onCancel={() => {cancelCount++;}}
          onClose={async () => {}}/>,
        {
          stdin, stdout, stderr: stdout, alternateScreen: true, incrementalRendering: true,
          interactive: true, maxFps: 60, patchConsole: false, exitOnCtrlC: false,
          onHistoryFrame: m => metrics.push(m),
        },
      );
      const settle = async () => {await delay(40); await inst.waitUntilRenderFlush();};

      try {
        await settle();
        assert.ok(stdout.lines.some(line => line.includes('LINE-49')), 'initial timeline rendered');
        const expectedBg = solid ? bgHex : undefined;
        assert.equal(stdout.backgroundColors[0]?.[0], expectedBg, 'initial timeline row background');
        const composerY = stdout.lines.findIndex(line => line.includes('❯'));
        assert.ok(composerY > 0, 'composer row visible');
        assert.equal(stdout.backgroundColors[composerY]?.[0], expectedBg, 'initial composer row background');

        // 1. Typing 5 keys: 0 full clears, 0 history repaints, attributes preserved.
        stdout.writes.length = 0;
        metrics.length = 0;
        for (const ch of 'abcde') {
          stdin.write(ch);
          await inst.waitUntilRenderFlush();
        }
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: typing must not full-clear`);
        assert.equal(metrics.reduce((s, m) => s + m.paintedRows, 0), 0, `solid=${solid}: typing must not repaint history`);
        assert.ok(stdout.lines[composerY]?.includes('abcde'), 'all five keys echoed');
        assert.equal(stdout.backgroundColors[0]?.[0], expectedBg);
        assert.equal(stdout.backgroundColors[composerY]?.[0], expectedBg);

        // 2. Focus blur and regain: no full clear, composer & history keep canvas background.
        stdout.writes.length = 0;
        stdin.write('\x1b[O');
        await waitFor(() => terminalFocus(), value => value === false, {label: 'focus blur'});
        await settle();
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: blur must not full-clear`);
        assert.equal(stdout.backgroundColors[0]?.[0], expectedBg);
        assert.equal(stdout.backgroundColors[composerY]?.[0], expectedBg);
        stdout.writes.length = 0;
        stdin.write('\x1b[I');
        await waitFor(() => terminalFocus(), value => value === true, {label: 'focus regain'});
        await settle();
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: focus regain must not full-clear`);

        // 3. Scroll up + typing while scrolled + End back to bottom.
        stdout.writes.length = 0;
        stdin.write('\x1b[<64;5;5M');
        await settle();
        assert.ok(stdout.lines.some(line => line.includes('↓ Latest · End')), 'scrolled up shows jump hint');
        const scrolledTop = stdout.lines[0];
        stdout.writes.length = 0;
        metrics.length = 0;
        stdin.write('f');
        await inst.waitUntilRenderFlush();
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: typing while scrolled must not full-clear`);
        assert.equal(metrics.reduce((s, m) => s + m.paintedRows, 0), 0, `solid=${solid}: typing while scrolled must not repaint history`);
        assert.equal(stdout.lines[0], scrolledTop, 'scrolled history row stays pinned');
        assert.ok(stdout.lines.some(line => line.includes('abcdef')));
        stdin.write('\x05'); // Ctrl+E -> jump back to latest
        await settle();
        assert.ok(stdout.lines.some(line => line.includes('LINE-49')), 'returned to latest row');

        // 4. Resize (smaller, same-dimension, back to 80x24): must real-clear, then skip on typing again.
        for (const [cols, rows] of [[60, 18], [60, 18], [80, 24]] as const) {
          stdout.writes.length = 0;
          stdout.resize(cols, rows);
          await settle();
          assert.ok(countFullClears(stdout.writes) >= 1, `solid=${solid}: resize ${cols}x${rows} must real-clear`);
          assert.ok(stdout.lines.some(line => line.includes('LINE-49')), `history restored after ${cols}x${rows} resize`);
          assert.equal(stdout.backgroundColors[0]?.[0], expectedBg, `background preserved after ${cols}x${rows} resize`);
        }
        stdout.writes.length = 0;
        metrics.length = 0;
        stdin.write('g');
        await inst.waitUntilRenderFlush();
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: typing after resize resumes skipping`);
        assert.equal(metrics.reduce((s, m) => s + m.paintedRows, 0), 0);

        // 5. Backpressure: pause drain, send streaming updates + keystroke, verify drain recovers cleanly.
        stdout.writes.length = 0;
        stdout.backpressure = true;
        store.message('s', 'logox', 'assistant', 'BACKPRESSURE-TAIL', {activityId: 'act-1'});
        stdin.write('h');
        await delay(40);
        stdout.releaseDrain();
        await settle();
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: backpressure recovery must not full-clear`);
        assert.ok(stdout.lines.some(line => line.includes('BACKPRESSURE-TAIL')), 'coalesced stream flushed after drain');
        assert.ok(stdout.lines.some(line => line.includes('abcdefgh')), 'keystroke preserved across backpressure');
        assert.equal(stdout.backgroundColors[0]?.[0], expectedBg);

        // 6. Cancel (Esc) while running: triggers onCancel immediately without full-clearing history.
        stdout.writes.length = 0;
        stdin.write('\x1b');
        await waitFor(() => cancelCount, n => n >= 1, {label: 'Esc triggers onCancel'});
        await settle();
        assert.equal(countFullClears(stdout.writes), 0, `solid=${solid}: Esc cancel must not full-clear history`);
        assert.equal(stdout.backgroundColors[0]?.[0], expectedBg);
      } finally {
        inst.unmount();
        await inst.waitUntilExit();
        assert.ok(stdout.text.includes('\x1b[?1049l'), 'unmount leaves alternate screen');
        stdin.destroy();
        stdout.destroy();
      }
    }
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}));

test('solid background keeps perch dock skipping and InkShadow restoration intact', withThemeRestore(async () => {
  chalk.level = 3;
  const bgHex = '#171615';
  applyThemePreset('logox-dark');
  applyTheme({...palette, bg: bgHex});
  applyUiSettings({themeBackgrounds: {'logox-dark': true}});

  const H = 18;
  const edge = H;
  const rows = makeHistoryRows(H, 'Perch ');
  const stdin = new Input();
  const stdout = new TrueColorScreen();
  stdout.columns = 80;
  stdout.rows = 24;
  const metrics: PlaneMetrics[] = [];
  let critterX = 30;
  let perchCallbacks = 0;

  function PerchHarness() {
    const plane = useContext(TerminalPlaneContext);
    const [text, setText] = useState('');
    const [ruleTag, setRuleTag] = useState('');
    useEffect(() => {
      plane?.present({
        rows, start: 0, width: 79, height: H, selection: null, motion: false,
        perch: {
          frameMs: 60_000,
          rule: {y: edge, color: () => '#666666'},
          animate: (_now, _motion, bgAt) => {
            perchCallbacks++;
            const cellBg = bgAt(critterX, edge);
            return {
              cells: [{x: critterX, y: edge, text: '▀', color: '#ffaa00', ...(cellBg !== undefined ? {bg: cellBg} : {})}],
              sprites: [],
              busy: false,
            };
          },
        },
      });
    }, [plane]);
    useInput(ch => {
      if (ch === '!') {setRuleTag(' ↓ Latest'); return;}
      setText(t => t + ch);
    });
    const rule = (ruleTag + '─'.repeat(79)).slice(0, 79);
    return <Box flexDirection="column" width={79} height={24} overflow="hidden" backgroundColor={bgHex}>
      <Box height={H} flexShrink={0}/>
      <Box height={1} flexShrink={0}><Text color="#666666">{rule}</Text></Box>
      <Box height={1} flexShrink={0}><Text>{'❯ ' + text}</Text></Box>
      <Box height={4} flexShrink={0}><Text>status</Text></Box>
    </Box>;
  }

  const inst = renderTerminal(<PerchHarness/>, {
    stdin, stdout, stderr: stdout, alternateScreen: true, incrementalRendering: true,
    interactive: true, maxFps: 60, patchConsole: false, exitOnCtrlC: false,
    onHistoryFrame: m => metrics.push(m),
  });
  try {
    await inst.waitUntilRenderFlush();
    assert.equal(stdout.lines[edge]?.[30], '▀', 'critter sits on hairline');

    // Key 1 establishes previousDock (writes row edge+1..23, skips history 0..17).
    stdout.writes.length = 0;
    metrics.length = 0;
    stdin.write('a');
    await inst.waitUntilRenderFlush();
    assert.equal(countFullClears(stdout.writes), 0);
    assert.equal(metrics.reduce((s, m) => s + m.paintedRows, 0), 0);

    // Key 2 skips both history AND identical hairline (starts at row edge+2).
    stdout.writes.length = 0;
    metrics.length = 0;
    const callsBefore = perchCallbacks;
    stdin.write('b');
    await inst.waitUntilRenderFlush();
    assert.equal(countFullClears(stdout.writes), 0);
    assert.equal(metrics.reduce((s, m) => s + m.paintedRows, 0), 0);
    assert.equal(perchCallbacks, callsBefore, 'stationary perch is not recomposed on composer-only edit');
    assert.ok(stdout.writes.some(w => w.includes(`\x1b[${edge + 2};1H\x1b[J`)), 'identical solid-bg dock is skipped through hairline');
    assert.equal(stdout.backgroundColors[edge]?.[0], bgHex);

    // Changing the hairline must NOT be skipped, and must keep solid background and critter intact.
    stdout.writes.length = 0;
    stdin.write('!');
    await inst.waitUntilRenderFlush();
    assert.equal(countFullClears(stdout.writes), 0, 'hairline update still skips history');
    assert.ok(stdout.lines[edge]?.includes('↓ Latest'), 'changed hairline is painted');
    assert.equal(stdout.lines[edge]?.[30], '▀', 'critter recomposites on changed hairline');
    assert.equal(stdout.backgroundColors[edge]?.[0], bgHex);
  } finally {
    inst.unmount();
    await inst.waitUntilExit();
    stdin.destroy();
    stdout.destroy();
  }
}));
