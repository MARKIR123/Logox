import assert from 'node:assert/strict';
import test from 'node:test';
import {renderToString} from 'ink';
import stringWidth from 'string-width';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {componentStates} from '../src/commands/gallery.js';
import {palette} from '../src/tui/appearance/theme.js';
import {Specimen, specimenHeight, specimens} from '../src/tui/gallery/specimens.js';

function draw(name: string, state: number, width = 44, height = 10) {
  return renderToString(<Specimen {...{name, state, width, height}} accent={palette.accent}/>, {columns: width});
}

const families = [['logox-dark', 'classic'], ['moonlight', 'retro-modern']] as const;

test('every declared component sample has a specimen', () => {
  assert.deepEqual(specimens.map(item => item.name), componentStates.map(item => item.name));
});

for (const [theme, family] of families) test(`${family}: each component state is distinct without colour and fits its frame`, t => {
  const name = activeTheme(), before = activeThemeFamily(), saved = {...palette};
  t.after(() => {setActiveTheme(name, before); applyTheme(saved);});
  applyThemePreset(theme, family);
  for (const [width, height] of [[72, 14], [44, 10], [24, 9], [18, 3], [12, 1]] as const) {
    for (const {name, states} of specimens) {
      const frames = states.map((_, i) => draw(name, i, width, height));
      for (const [state, frame] of frames.entries()) {
        assert.equal(frame.split('\n').length, specimenHeight({name, state, width, height, accent: palette.accent}));
        assert.ok(frame.trim());
        assert.ok(frame.split('\n').length <= height);
        assert.ok(frame.split('\n').every(line => stringWidth(line) <= width));
      }
      assert.equal(new Set(frames).size, states.length, `${name} at ${width}x${height}`);
      assert.equal(draw(name, states.length, width, height), frames[0]);
    }
  }
});

test('cards keep the selected tool in view across column and height changes', () => {
  for (const [state, title] of ['Read', 'Edit', 'Shell'].entries()) {
    for (const width of [32, 65, 66, 99, 100]) {
      const frame = draw('Cards', state, width, 4);
      assert.equal(frame.split('\n').length, 4);
      assert.equal(frame.match(/❯/g)?.length, 1);
      assert.ok(frame.includes('❯ ' + title));
    }
    assert.equal(draw('Cards', state, 12, 1), '❯ ' + title);
  }
  assert.match(draw('Cards', 1, 100, 4), /Read.*❯ Edit.*Shell/);
  assert.match(draw('Cards', 2, 36, 9), /Edit.*❯ Shell/s);
  assert.equal(specimenHeight({name: 'Cards', state: 0, width: 36, height: 0, accent: palette.accent}), 0);
});

test('settings keep a committed check during editing and the modules thumb moves', () => {
  assert.match(draw('Settings', 3), /Motion +\[✓\][\s\S]*Lin▌/);
  assert.match(draw('Modules', 0).split('\n')[1]!, /Role.*┃$/);
  assert.match(draw('Modules', 2).split('\n').at(-1)!, /Git.*┃$/);
});

test('the calendar and meter fall back to measured numbers in tight spaces', () => {
  assert.match(draw('Activity', 0, 24, 9), /Mon[\s\S]*Less.*More/);
  assert.match(draw('Activity', 0, 23, 9), /14d calls[\s\S]*Active days: 10/);
  assert.match(draw('Context', 2), /━+ 100%/);
  assert.match(draw('Context', 2, 12, 1), /: 100%/);
});
