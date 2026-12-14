import test from 'node:test';
import assert from 'node:assert/strict';
import {TerminalPlane, type PlaneFrame} from '../src/tui/terminal/terminal-plane.js';
import {TerminalScreen} from './terminal-screen.js';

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
