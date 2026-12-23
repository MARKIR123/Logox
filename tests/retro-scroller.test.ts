import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {applyTheme, palette} from '../src/config/theme-palette.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {SCROLLER_NARROW_RESERVE, SCROLLER_RESERVE, buildScrollerIndex, thumbRange} from '../src/tui/timeline/scroller-geometry.js';
import {paintScroller, type ScrollerPaintInput} from '../src/tui/timeline/scroller.js';

afterEach(() => {applyTheme();});
const rounds = (count: number) => buildScrollerIndex(Array.from({length: count}, (_, at) => ({index: at, startRow: at * 40, endRow: at * 40 + 39, headerMessageId: 'r' + at, prompt: '界面 prompt ' + at, synopsis: 'It went well.', durationMs: 9000})), count * 40);
const height = 24, draw = (more: Partial<ScrollerPaintInput> = {}) => paintScroller({index: rounds(6), start: 0, height, width: SCROLLER_RESERVE, scrollerX: 90, level: 0, hoverY: null, windowColor: palette.accent, ...more});
const wide = (line: readonly {text: string}[]) => line.reduce((sum, part) => sum + displayWidth(part.text), 0);

test('at rest only the piece for the view is there, without a track, dots or lines, and it moves by half rows', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const {lines, overlay} = draw(), size = thumbRange(0, 240, height).size, body = lines[0]!.at(-1)!.bg;
  assert.equal(overlay, undefined); assert.ok(body);
  lines.forEach((line, y) => {assert.equal(line.at(-1)!.bg, y < size ? body : undefined); assert.equal(line.at(-1)!.text, ' ');});
  assert.ok(Array.from({length: 60}, (_, start) => draw({start})).some(({lines: moved}) => moved.some(line => line.at(-1)!.text === '▄')), 'half rows are used');
  const last = draw({start: 240 - height}).lines; assert.equal(last.at(-1)!.at(-1)!.bg, body); assert.equal(last[0]!.at(-1)!.bg, undefined);
});

test('under the pointer the channel and the rounds come up, and the preview is a pane joined to the mark', () => {
  for (const theme of ['moonlight', 'morning'] as const) for (const count of [6, 90]) {
    applyThemePreset(theme, 'retro-modern');
    const {lines, overlay} = draw({index: rounds(count), level: 1, hoverY: count === 6 ? Math.round(80 / 239 * 23) : 12});
    assert.ok(overlay); assert.ok(lines.every(line => line.at(-1)!.bg), 'the channel has no gap');
    const own = lines.findIndex(line => line.at(-1)!.bg === palette.user); assert.ok(own >= overlay.y && own < overlay.y + overlay.lines.length);
    assert.equal(lines[own]![0]!.bg, overlay.lines[own - overlay.y]!.at(-1)!.bg, 'no seam between the pane and the strip');
    for (const line of overlay.lines) {
      assert.equal(wide(line), overlay.width); assert.ok(line.every(part => !/[│╭╮╰╯├┬┴─]/.test(part.text)), 'no frame');
      for (const part of line) if (/[\p{L}\p{N}]/u.test(part.text)) assert.ok(contrastRatio(part.color!, part.bg!) >= 4.5, theme + part.text);
    }
    const [title, prompt] = overlay.lines.map(line => line.map(part => part.text).join('')); assert.equal(title!.search(/[^\s▄]/), 2); assert.ok(title!.replace(/[\s▄]*/, '').startsWith('Round')); assert.ok(prompt);
  }
});

test('every row keeps its columns at any width, level and place', () => {
  applyThemePreset('moonlight', 'retro-modern');
  for (const width of [SCROLLER_NARROW_RESERVE, SCROLLER_RESERVE]) for (const level of [0, 0.4, 1]) for (const count of [1, 6, 90]) for (let start = 0; start < count * 40; start += 37)
    for (const line of draw({index: rounds(count), start, width, level, hoverY: level ? 9 : null}).lines) assert.equal(wide(line), width);
});
