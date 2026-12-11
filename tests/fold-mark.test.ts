import test from 'node:test';
import assert from 'node:assert/strict';
import {displayWidth as stringWidth} from '../src/tui/terminal/text.js';
import {FOLD_MARK_COLS, foldMark, foldMarkText} from '../src/tui/timeline/fold-mark.js';
import {hoverStyle} from '../src/tui/appearance/hover.js';
import {palette} from '../src/tui/appearance/theme.js';
import {createBuilder} from '../src/tui/timeline/scene.js';
import {pushNoticeRow} from '../src/tui/timeline/notice-row.js';
import {noticeFoldId} from '../src/tui/timeline/fold-id.js';

// One fold mark (docs/DESIGN-PRINCIPLES.md principle 3): ` ▸` folded and hovered, ` ▾` open, blank otherwise; always two cells.
test('the fold mark: folded shows nothing until hovered, open always shows ▾, the two cells are always reserved', () => {
  assert.equal(foldMarkText(false, false), '  ');
  assert.equal(foldMarkText(false, true), ' ▸');
  assert.equal(foldMarkText(true, false), ' ▾');
  assert.equal(foldMarkText(true, true), ' ▾', 'open stays ▾ under the pointer');
  for (const open of [false, true]) for (const hovered of [false, true]) assert.equal(stringWidth(foldMarkText(open, hovered)), FOLD_MARK_COLS);
});

test('the fold mark segment takes the one hover look and never a background', () => {
  const rest = foldMark(false, false, '#123456'), lit = foldMark(false, true, '#123456'), open = foldMark(true, false, '#123456');
  assert.equal(rest.color, palette.muted); assert.ok(!rest.bold);
  assert.equal(lit.color, '#123456'); assert.equal(lit.bold, true);
  assert.equal(open.color, palette.muted, 'an open mark is quiet until hovered');
  for (const mark of [rest, lit, open]) assert.ok(!('bg' in mark) && !('underline' in mark));
});

test('hoverStyle: hovered is the window colour and bold, at rest the base look is kept; no background, no underline', () => {
  assert.deepEqual(hoverStyle(true, '#abcdef', {color: palette.muted}), {color: '#abcdef', bold: true});
  assert.deepEqual(hoverStyle(false, '#abcdef', {color: palette.muted}), {color: palette.muted});
  assert.deepEqual(hoverStyle(false, '#abcdef', {color: palette.fg, bold: true}), {color: palette.fg, bold: true}, 'a bold-at-rest control stays bold');
  assert.equal(hoverStyle(true, undefined).color, palette.accent, 'without a window colour the theme accent');
  for (const hovered of [false, true]) {
    const style = hoverStyle(hovered, '#abcdef', {color: palette.muted});
    assert.ok(!('bg' in style) && !('underline' in style));
  }
});

test('a notice row ends in the mark: blank cells while folded, ▸ on hover, ▾ open; the row never changes width', () => {
  const draw = (expanded: boolean, hovered: boolean) => {
    const builder = createBuilder(60, hovered ? noticeFoldId('n1') : null);
    pushNoticeRow(builder, {id: 'n1', label: 'Prosoche · Techne 12m', text: 'Prosoche · Techne 12m on x', expanded, bodyExpanded: false, rail: palette.accent});
    return builder.rows[0]!;
  };
  const folded = draw(false, false), lit = draw(false, true), open = draw(true, false);
  assert.ok(!folded.text.includes('▸') && !folded.text.includes('▾'));
  assert.match(lit.text.trimEnd(), /Techne 12m ▸$/);
  assert.match(open.text.trimEnd(), /Techne 12m ▾$/);
  assert.equal(stringWidth(lit.text), stringWidth(folded.text));
  assert.equal(stringWidth(open.text), stringWidth(folded.text));
  assert.ok(lit.segments!.every(segment => segment.bg === undefined), 'hover sets no background');
  assert.ok(!lit.text.startsWith('▸') && !open.text.startsWith('▾'), 'no leading glyph');
});
