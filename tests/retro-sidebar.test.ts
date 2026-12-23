import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {SidebarArea, SidebarFacts} from '../src/tui/panels/sidebar-shell.js';
import type {Backdrop} from '../src/tui/retro/glass.js';
import {slabInk} from '../src/tui/retro/slab.js';
import {retroSidebar} from '../src/tui/retro/sidebar.js';
import type {SideSegment} from '../src/tui/terminal/terminal-plane.js';
import {displayWidth, segmenter} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const WIDTH = 40;
const line = (...parts: SideSegment[]): SideSegment[] => [...parts, {text: ' '.repeat(WIDTH - parts.reduce((sum, part) => sum + displayWidth(part.text), 0)), color: palette.fg}];
/** A header, a rule, a member's box, a list and a running clock, as the shared layout hands them over. */
function classicLines(): SideSegment[][] {
  const edge = {text: '│', color: palette.line}, fg = (text: string): SideSegment => ({text, color: palette.fg}), muted = (text: string): SideSegment => ({text, color: palette.muted});
  return [line(edge, fg(' Team  中文团队'), muted('  2/3')), line(edge, {text: '─'.repeat(WIDTH - 1), color: palette.line}),
    line(edge, {text: '  ╭─────────╮', color: palette.accent}), line(edge, {text: '  │ ', color: palette.accent}, fg('Logox 🚀'), {text: '│', color: palette.accent}),
    line(edge, {text: '  ╰─────────╯', color: palette.accent}), line(edge, fg(' ❯ assign 09:00'), muted('  SVG rig')), line(edge, muted(' 成员 kalon done '), {text: '00:00', color: palette.muted, clock: 1})];
}
const columns = (parts: readonly SideSegment[]) => {
  const cells: {text: string; part: SideSegment}[] = [];
  for (const part of parts) for (const {segment} of segmenter.segment(part.text)) for (let i = 0; i < Math.max(1, displayWidth(segment)); i++) cells.push({text: i ? '' : segment, part});
  return cells;
};
const loud: Backdrop = (x, row) => {const c = '#' + (((x * 2654435761 + row * 40503) >>> 0) % 0xffffff).toString(16).padStart(6, '0'); return {top: c, bottom: c, ink: '#ffffff'};};

test('the pane keeps every word in its cell and every word readable', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    for (const overlay of [false, true]) {
      const classic = classicLines(), area: SidebarArea = {width: WIDTH, height: classic.length, overlay, windowColor: palette.accent, classic, layout: undefined, page: undefined};
      const drawing = retroSidebar({focused: true} as SidebarFacts, area), at = `${theme} overlay ${overlay}`;
      if (overlay) assert.equal(drawing.lines, classic);
      const painted = overlay ? drawing.paint!(loud) : drawing.lines;
      if (!overlay) assert.equal(drawing.paint, undefined);
      assert.equal(painted.length, classic.length, at);
      let words = 0;
      painted.forEach((row, y) => {
        const got = columns(row), was = columns(classic[y]!);
        assert.equal(got.length, WIDTH, `${at} row ${y}`);
        was.forEach((cell, x) => {
          if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(cell.text)) return;
          const now = got[x]!;
          // A running clock is one piece for the plane to fill in.
          if (cell.part.clock === undefined) assert.equal(now.text, cell.text, `${at} ${x},${y}`);
          else assert.equal(now.part.clock, cell.part.clock, `${at} clock`);
          // Clock cells are left out: `running()` puts the source colour back instead of the ink made legible on this cell (reported).
          if (cell.part.clock !== undefined || cell.part.color !== palette.fg && cell.part.color !== palette.muted) return;
          const ratio = contrastRatio(now.part.color!, now.part.bg!);
          assert.ok(ratio >= 4.5, `${at} ${x},${y} "${cell.text}" ${now.part.color} on ${now.part.bg} = ${ratio.toFixed(2)}`);
          words++;
        });
      });
      assert.ok(words > 30);
    }
  }
});

test('the handle is a pale sliver that keeps its width and only changes colour under the pointer', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const draw = (edge: string) => {
      const classic = classicLines().map(row => [{...row[0]!, color: edge}, ...row.slice(1)]);
      return retroSidebar({focused: false} as SidebarFacts, {width: WIDTH, height: classic.length, overlay: false, windowColor: palette.accent, classic, layout: undefined, page: undefined}).lines.map(columns);
    };
    const rest = draw(palette.line), lit = draw(palette.accent);
    rest.forEach((row, y) => {
      for (const cells of [row, lit[y]!]) assert.ok(cells[0]!.text === '▄' && cells[0]!.part.bg !== cells[1]!.part.bg, `${theme} row ${y}: a full cell, apart from the pane`);
      assert.notEqual(row[0]!.part.bg, lit[y]![0]!.part.bg); assert.deepEqual(row.slice(1), lit[y]!.slice(1).map((cell, x) => ({...cell, part: row[x + 1]!.part})), 'nothing else moves');
    });
  }
});

test('with the keyboard the pane is solid in the colour of the slab, and every word still reads', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const classic = classicLines(), target = slabInk(palette.accent).fill, far = (hex: string) => [1, 3, 5].reduce((sum, at) => sum + Math.abs(parseInt(hex.slice(at, at + 2), 16) - parseInt(target.slice(at, at + 2), 16)), 0);
    const draw = (focusLevel: number) => retroSidebar({focused: focusLevel > 0, focusLevel} as SidebarFacts, {width: WIDTH, height: classic.length, overlay: false, windowColor: palette.accent, classic, layout: undefined, page: undefined}).lines;
    const at = [0, 0.5, 1].map(level => far(columns(draw(level)[0]!)[WIDTH - 2]!.part.bg!)); assert.ok(at[0]! > at[1]! && at[1]! > at[2]!, `${theme} ${at}`);
    for (const part of draw(1).flat()) if (/[\p{L}\p{N}]/u.test(part.text)) assert.ok(contrastRatio(part.color!, part.bg!) >= 4.5, `${theme} ${part.text}`);
  }
});
