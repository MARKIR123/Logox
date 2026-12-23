import test from 'node:test';
import assert from 'node:assert/strict';
import {TerminalPlane, type PlaneFrame} from '../src/tui/terminal/terminal-plane.js';
import {TerminalScreen} from './terminal-screen.js';
import {extractSelection} from '../src/tui/timeline/viewport.js';
import {toolFixture} from './tool-fixture.js';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';

test('expanded Shell tabs overwrite old text and background without shifting paths or selection', () => {
  const width = 220;
  const output = ['6\t20\tsrc/runtime/delegations.ts', '4\t72\tsrc/runtime/narration.ts', '14\t22\tsrc/tui/timeline/live-status.ts'];
  const rows = toolFixture('Shell', {command: 'git diff --numstat'}, output.join('\n')).rows({}, null, width);
  const screen = new TerminalScreen();
  screen.resize(width + 1, rows.length);
  const plane = new TerminalPlane(chunk => screen.write(chunk));
  try {
    plane.afterInkWrite('\x1b[?1049h');
    // With a scrollbar the plane overwrites cells instead of clearing the whole line first.
    const scroller = {x: width, width: 1, hovered: false, paint: () => ({lines: rows.map(() => [{text: '│'}])})};
    const frame = {width, height: rows.length, start: 0, selection: null, motion: false, scroller};
    plane.present({...frame, rows: rows.map(row => ({...row, text: '旧内容 3 tool calls '.repeat(8), bg: '#555555'}))});
    plane.flush();
    screen.text = '';
    plane.present({...frame, rows});
    plane.flush();
    for (const line of output) {
      const path = line.split('\t')[2]!;
      const y = rows.findIndex(row => row.text.includes(path));
      const expected = line.replaceAll('\t', '    ');
      assert.ok(screen.lines[y]?.includes(expected), screen.lines[y]);
      const start = rows[y]!.gutterCols, x = start + expected.indexOf(path);
      const bg = screen.backgroundColors[y]!;
      assert.deepEqual(bg.slice(start, x), Array(x - start).fill(bg[x]));
      assert.equal(extractSelection(rows, {anchor: {x, y}, focus: {x: x + path.length - 1, y}}), path);
    }
    assert.ok(!screen.text.includes('\t'));
  } finally {plane.dispose(); screen.destroy();}
});

function frame(start: number, height: number, preview = false): PlaneFrame {
  const rows = Array.from({length: height}, (_, i) => {
    const id = start + i;
    // One long line becomes short even as most of the body moves up intact.
    const text = id === 4 && start ? '短' : '内容🙂 ' + id + ' 旧文字';
    return {messageId: String(id), line: 0, text, railColor: '#888888', gutterCols: 0,
      softWrap: false, noSelect: false, tone: 'body' as const,
      segments: [{text, color: '#f0c080', bg: id % 2 ? '#012345' : '#543210'}]};
  });
  return {
    rows, start, width: 16, height, selection: null, motion: false, streaming: true,
    side: {x: 18, width: 8, lines: rows.map((_, i) => [{
      text: i < 2 ? '人物 ' + i : '静止', bg: i === 2 ? '#445566' : '#112233',
      color: i === height - 1 ? '#abcdef' : '#fedcba',
    }])},
    scroller: {x: 16, width: 2, hovered: preview, paint: () => ({
      lines: rows.map((_, i) => [{text: i === 1 ? '┃' : '│', color: '#bb4455'}]),
      ...(preview ? {overlay: {x: 0, y: 1, width: 4, lines: [[{text: '预览'}]]}} : {}),
    })},
  };
}

function render(before: PlaneFrame | undefined, after: PlaneFrame) {
  const screen = new TerminalScreen();
  screen.resize(26, 11);
  const plane = new TerminalPlane(chunk => screen.write(chunk));
  try {
    plane.afterInkWrite('\x1b[?1049h');
    if (before) {plane.present(before); plane.flush();}
    screen.text = '';
    plane.present(after);
    // Ink draws its new composer after the old viewport has been released.
    for (let y = after.height; y < screen.rows; y++) screen.write('\x1b[' + (y + 1) + ';1H\x1b[2K> draft ' + y);
    screen.write('\x1b[11;5H\x1b[48;2;11;22;33m');
    plane.flush();
    return {
      ansi: screen.text,
      grid: {lines: screen.lines, fg: screen.foregroundColors, bg: screen.backgroundColors, cursor: screen.cursorPosition},
    };
  } finally {plane.dispose(); screen.destroy();}
}

test('manual scroll supersedes a pending stream frame and coalesces consecutive inputs', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(chunk => {writes.push(chunk);});
  try {
    plane.afterInkWrite('\x1b[?1049h');
    plane.present(frame(0, 6));
    plane.flush();
    writes.length = 0;
    plane.present(frame(1, 6));
    plane.present({...frame(3, 6), streaming: false}, true);
    plane.present({...frame(7, 6), streaming: false}, true);
    assert.equal(writes.length, 0);
    await Promise.resolve();
    assert.equal(writes.length, 1);
    assert.equal(plane.rows[0]?.messageId, '7');
  } finally {plane.dispose();}
});

test('stream scroll repairs edited text and full-width columns without moving the composer', () => {
  for (const delta of [1, 2]) {
    const next = frame(delta, 9);
    const warm = render(frame(0, 9), next), cold = render(undefined, next);
    assert.ok(warm.ansi.includes('\x1b[1;9r\x1b[' + delta + 'S\x1b[r'));
    assert.ok(Buffer.byteLength(warm.ansi) < Buffer.byteLength(cold.ansi));
    assert.deepEqual(warm.grid, cold.grid);
    assert.equal(warm.grid.lines[10], '> draft 10');
    assert.deepEqual(warm.grid.cursor, {x: 4, y: 10});
  }
});

test('partial scroll falls back on composer reflow, preview changes and viewport-sized jumps', () => {
  for (const [before, after] of [
    [frame(0, 9), frame(1, 8)], [frame(0, 8), frame(1, 9)],
    [frame(0, 9, true), frame(1, 9)], [frame(0, 9), frame(1, 9, true)],
    [frame(0, 9), frame(9, 9)],
  ] as const) {
    const warm = render(before, after);
    assert.doesNotMatch(warm.ansi, /\x1b\[\d+S/);
    assert.deepEqual(warm.grid, render(undefined, after).grid);
  }
});

function theater(start: number, top: number, changed: boolean): PlaneFrame {
  const base = frame(start, 9);
  const rows = base.rows.map((row, i) => {
    if (i !== 8) return row;
    const segments = [
      {text: '中🙂', color: '#eeeeff'},
      {text: changed ? '⋄' : '·', bold: true, color: '#123456', bg: '#345678'},
      ...(changed ? [{text: 'G', color: '#abcdef', bg: '#456789', bold: true}, {text: 'o'}] : [{text: 'Go'}]),
      {text: '   Running', color: '#667788'},
    ];
    return {...row, text: segments.map(s => s.text).join(''), segments};
  });
  return {...base, rows,
    scroller: {x: 16, width: 2, hovered: false, paint: () => ({
      lines: rows.map((_, i) => [{text: ' '}, {text: i % 2 ? '┃' : '•',
        color: i % 2 ? '#334455' : '#8899aa', bg: '#112233', bold: true}]),
    })},
    perch: {animate: () => ({sprites: [], busy: false, cells: [
      {x: 0, y: top, text: '▀', color: '#447788', bg: '#223344'},
      {x: 1, y: top, text: '▄', color: '#447788', bg: '#223344'},
      {x: 5, y: 8, text: '▀', color: '#ff4422'},
      {x: 12, y: 8, text: '▄', color: '#aa4422'},
    ]})},
  };
}

test('streaming scroll stops above the old perch, repairs exposed marks and follows a lifted actor', () => {
  for (const [delta, top] of [[1, 7], [2, 5], [1, 0]] as const) {
    const next = theater(delta, top, true);
    const warm = render(theater(0, 7, false), next);
    assert.ok(warm.ansi.includes('\x1b[1;7r\x1b[' + delta + 'S\x1b[r'));
    assert.deepEqual(warm.grid, render(undefined, next).grid);
    if (delta === 1) {
      // The same track mark resets and sets its complete style only once for three rows.
      assert.ok(warm.ansi.includes('\x1b[0m\x1b[38;2;51;68;85m\x1b[48;2;17;34;51m\x1b[1m\x1b[2;18H┃\x1b[4;18H┃\x1b[6;18H┃'));
    }
  }
  const next = theater(1, 7, true);
  const lifted = render(theater(0, 0, false), next);
  assert.doesNotMatch(lifted.ansi, /\x1b\[\d+S/);
  assert.deepEqual(lifted.grid, render(undefined, next).grid);
});

test('equal-width status patches preserve wide prefixes and only repaint overlapping half blocks', () => {
  const next = theater(0, 7, true);
  const warm = render(theater(0, 7, false), next);
  assert.deepEqual(warm.grid, render(undefined, next).grid);
  assert.ok(warm.ansi.includes('\x1b[9;5H\x1b[0m\x1b[38;2;18;52;86m\x1b[48;2;52;86;120m\x1b[1m⋄'));
  assert.ok(warm.ansi.includes('▀'));
  assert.ok(!warm.ansi.includes('Running') && !warm.ansi.includes('▄'));
});

test('stationary tail cards still update when the shortened region would be too small to scroll', () => {
  function cards(start: number, top = 6) {
    const base = frame(start, 9);
    const rows = base.rows.map((row, i) => {
      if (i < top) return row;
      const text = i === 7 && start ? 'Completed' : 'Streaming';
      return {...row, messageId: 'actor-' + i, animation: {active: true}, text, segments: [{text}]};
    });
    return {...base, rows};
  }
  for (const delta of [1, 2, 6, 7]) {
    const warm = render(cards(0), cards(delta));
    if (delta < 6) assert.ok(warm.ansi.includes('\x1b[1;6r\x1b[' + delta + 'S\x1b[r'));
    else assert.doesNotMatch(warm.ansi, /\x1b\[\d+S/);
    assert.ok(warm.grid.lines[7]!.includes('Completed'));
    assert.deepEqual(warm.grid, render(undefined, cards(delta)).grid);
  }
  for (const [from, to] of [[0, 0], [1, 1], [5, 6], [6, 5]] as const) {
    const next = cards(1, to);
    const warm = render(cards(0, from), next);
    if (to < 2) assert.doesNotMatch(warm.ansi, /\x1b\[1;\d+r|\x1b\[\d+S/);
    assert.deepEqual(warm.grid, render(undefined, next).grid);
  }
});

test('width changes repaint the row and style boundaries never split a grapheme', () => {
  const sample = (a: string, b: string) => {
    const base = frame(0, 9);
    const segments = [{text: a}, {text: b, color: '#123456'}, {text: ' end'}];
    const row = {...base.rows[0]!, text: a + b + ' end', segments};
    return {...base, rows: [row, ...base.rows.slice(1)]};
  };
  for (const [a, b, c] of [['A', 'x', '中'], ['e', '\u0301x', '\u0301y'], ['👩', '\u200d💻a', '\u200d💻b']] as const) {
    const next = sample(a, c);
    const warm = render(sample(a, b), next);
    if (a === 'A') assert.ok(warm.ansi.includes(' end'));
    assert.ok(warm.grid.lines[0]!.startsWith(a + c + ' end'));
    assert.ok(warm.grid.lines[0]!.includes('│'));
    assert.deepEqual(warm.grid, render(undefined, next).grid);
  }
});

test('rows a scroll brings in are filled whole, so a terminal that uses its own ground for them shows no stripe', t => {
  const name = activeTheme(), family = activeThemeFamily(); t.after(() => {setActiveTheme(name, family); applyTheme();});
  applyThemePreset('moonlight', 'retro-modern');
  const height = 9, opened = render(frame(0, height), frame(2, height)).ansi, back = render({...frame(7, height), streaming: false}, {...frame(5, height), streaming: false}).ansi;
  for (const [ansi, rows, scroll] of [[opened, [8, 9], '2S'], [back, [1, 2], '2T']] as const) {
    const at = ansi.indexOf(`\x1b[${scroll}\x1b[r`); assert.ok(at >= 0, scroll);
    const ground = /\x1b\[48;2;[\d;]+m[^m]*$/.exec(ansi.slice(0, at))?.[0]; assert.ok(ground, 'the page colour is set before');
    assert.ok(ansi.slice(at).startsWith(`\x1b[${scroll}\x1b[r` + rows.map(y => `\x1b[${y};1H\x1b[2K`).join('')), scroll);
  }
});
