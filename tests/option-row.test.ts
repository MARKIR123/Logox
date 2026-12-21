import test from 'node:test';
import assert from 'node:assert/strict';
import {planOptionRow, type OptionSegment} from '../src/tui/components/option-row.js';
import {palette} from '../src/tui/appearance/theme.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {settingsLayout, type SettingsView} from '../src/tui/panels/settings-layout.js';

const text = (segments: readonly OptionSegment[]) => segments.map(part => part.text).join('');
const base = {x: 2, y: 7, width: 100, windowColor: palette.link, label: 'Appearance'};
const view: SettingsView = {drafts: {}, query: '', searching: false, selected: 0, scroll: 0, confirming: false, saving: false, error: '', notice: ''};
const items = [
  {key: 'sample', label: 'Wide 界'.repeat(10), group: 'visual', kind: 'select', options: ['A', 'B'], value: 'A', description: 'Describe me'},
  {key: 'other', label: 'Other', group: 'system', kind: 'boolean', options: [], value: false, description: 'Toggle me'},
] as const;

for (const width of [38, 49, 50, 89, 90, 120]) for (const height of [12, 24]) {
  test('settings layout at ' + width + ' × ' + height, () => {
    const plan = settingsLayout({items, pages: [], view, width, height, y: 3, pointer: null, hoverColor: palette.link});
    const rows = plan.rows.map(text);
    const focus = rows.findIndex(row => row.includes('❯ Wide'));
    assert.ok(focus > 0 && rows[focus - 1]!.includes('Visual'));
    assert.match(rows[focus]!, /❯ Wide.*… +‹ A ›/);
    const description = rows.findIndex(row => row.includes('Describe me'));
    assert.ok(description > focus, 'the description follows its control, not the footer');
    assert.equal(rows.slice(focus + 1, description).join('').replace(/[\s┃]/g, ''), items[0].label.replace(/\s/g, ''));
    assert.match(rows[description + 1]!, /A +B/);
    assert.match(plan.footer.text, /Esc Close$/);
    assert.ok(displayWidth(plan.footer.text) <= width - 4);
    assert.equal(plan.footer.actions.map(action => action.label).join(' · '), plan.footer.text);
    assert.match(text(plan.header), /1\/2$/);
    assert.equal(displayWidth(text(plan.header)), width - 6);
    assert.ok(rows.every(row => displayWidth(row) <= width));
    const second = settingsLayout({items, pages: [], view: {...view, selected: 1}, width, height, y: 3, pointer: null, hoverColor: palette.link});
    const visible = second.rows.map(text), other = visible.findIndex(row => row.includes('❯ Other'));
    assert.ok(other > 0 && visible[other - 1]!.includes('System'));
    assert.match(visible[other]!, /Other +\[ \] Off/);
    const region = second.hits.find(hit => hit.command.kind === 'toggle')!.region;
    assert.equal(region.y, 3 + 2 + other);
    assert.equal(region.x0, displayWidth(visible[other]!.split('[ ]')[0]!));
  });
}

test('step controls reserve arrow and custom slots in every state, with exact screen coordinates', () => {
  const input = {...base, control: {kind: 'step', value: '界e\u0301'} as const};
  const idle = planOptionRow(input);
  const custom = planOptionRow({...input, customized: true});
  const focus = planOptionRow({...input, customized: true, focused: true});
  const over = planOptionRow({...input, pointer: {x: 73, y: 7}});
  for (const row of [idle, custom, focus, over]) {
    assert.equal(displayWidth(text(row.segments)), 72);
    assert.equal(text(row.segments).indexOf('界'), text(idle.segments).indexOf('界'));
    assert.deepEqual(row.hits.row, {x0: 2, x1: 74, y: 7});
  }
  assert.equal(idle.hits.left, undefined);
  assert.doesNotMatch(text(idle.segments), /[‹›•]/);
  assert.match(text(focus.segments), /^❯ Appearance +•‹ 界é ›$/);
  assert.equal(text(over.segments), text(idle.segments));
  assert.deepEqual(focus.hits.left, {x0: 67, x1: 68, y: 7});
  assert.deepEqual(focus.hits.right, {x0: 73, x1: 74, y: 7});
  assert.deepEqual(over.hits, idle.hits);
  const value = (row: typeof idle) => row.segments.find(part => part.text.includes('界'))!;
  assert.equal(value(idle).color, palette.muted);
  assert.equal(value(custom).color, palette.strong);
  assert.equal(custom.segments.find(part => part.text === '•')?.color, palette.link);
  assert.equal(value(focus).color, palette.link);
  assert.ok(value(over).bold);
});

test('toggle, navigation and text edit controls occupy only the cells they draw', () => {
  for (const checked of [false, true]) {
    const row = planOptionRow({...base, focused: true, control: {kind: 'toggle', checked}});
    assert.deepEqual(row.hits.toggle, {x0: 71, x1: 74, y: 7});
    assert.equal(text(row.segments).slice(-3), checked ? '[✓]' : '[ ]');
    assert.equal(row.hits.left, undefined);
  }
  const page = planOptionRow({...base, control: {kind: 'page'}});
  assert.deepEqual(page.hits.right, {x0: 73, x1: 74, y: 7});
  assert.equal(page.segments.at(-1)?.color, palette.muted);
  const editor = planOptionRow({...base, focused: true, control: {kind: 'text', value: '界'.repeat(40) + 'tail', editing: true}});
  assert.match(text(editor.segments), /…界+tail▌$/);
  assert.equal(editor.hits.edit?.x1, 74);
  assert.equal(displayWidth(text(editor.segments)), 72);
});
