import test from 'node:test';
import assert from 'node:assert/strict';
import {createBuilder, appendActorCard} from '../src/tui/timeline/scene.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import {spinnerFrame, spinnerPresets, stepIcon} from '../src/tui/appearance/animation.js';
import {cast} from '../src/actors/ensemble.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {copySelectedRows} from '../src/tui/timeline/use-reading.js';
import {contentPoint} from '../src/tui/timeline/selection.js';
import {customActivityFrames} from '../src/tui/appearance/actor-style.js';

test('a project export of a stock motif uses shared dots; one edited frame remains a custom animation', () => {
  const frames = [...'·⋄✧✦★✦✧⋄'];
  const role = {...cast.kalon, thinkingAnimation: frames};
  assert.equal(customActivityFrames('kalon', role), undefined);
  assert.equal(customActivityFrames('guest', role), frames);
  frames[4] = '✧';
  assert.equal(customActivityFrames('kalon', role), frames);
});

test('stock and newly created actors share one three-dot orbit without moving identity or task text', () => {
  const roles = {...cast, nova: {name: 'Nova', title: 'Writer', color: '#88aaee', symbol: 'N'}};
  for (const [owner, role] of Object.entries(roles)) {
    const card = (width: number, hover = false, open = false, active = true) => {
      const b = createBuilder(width, hover ? owner : null, roles);
      appendActorCard(b, {id: owner, owner, roles, status: 'Running', open, railColor: role.color,
        task: 'Review the change', active, renderBody: () => {}});
      return b.rows.find(r => r.messageId === owner)!;
    };
    for (const width of [80, 26]) {
      const row = card(width);
      const cycle = Array.from({length: 8}, (_, i) => decorateRow(row, i * 100));
      const badge = role.symbol + ' ' + role.name;
      assert.equal(cycle.map(r => r.displayText!.match(/[\u2800-\u28ff]/u)?.[0]).join(''), '⠋⠙⠸⢰⣠⣄⡆⠇');
      for (const frame of cycle) {
        assert.ok(frame.displayText!.includes(badge));
        assert.equal(displayWidth(frame.displayText!), displayWidth(row.displayText!));
      }
      assert.equal(decorateRow(row, 800).displayText, cycle[0]!.displayText);
      if (width === 80) {
        const selection = {anchor: contentPoint([row], 0, row.gutterCols), focus: contentPoint([row], 0, row.gutterCols + 28)};
        assert.ok(copySelectedRows([row], selection, 200, true).includes(badge + ' · Review'));
      }
      assert.equal(decorateRow(row, 300, false).displayText, row.displayText);
      assert.match(decorateRow(card(width, true), 100).displayText!, /▸/);
      assert.doesNotMatch(decorateRow(card(width, false, true), 100).displayText!, /[\u2800-\u28ff]/u);
      assert.doesNotMatch(decorateRow(card(width, false, false, false), 100).displayText!, /[\u2800-\u28ff]/u);
    }
  }
});

test('stepIcon uses natural frame pacing for breathing rhythm', () => {
  const custom8Frames = ['·', '○', '⊙', '⊚', '◉', '⊚', '⊙', '○'];
  // ≤ 8 frames: 200ms per frame
  assert.equal(stepIcon({state: 'running'} as any, 0, true, custom8Frames), '·');
  assert.equal(stepIcon({state: 'running'} as any, 199, true, custom8Frames), '·');
  assert.equal(stepIcon({state: 'running'} as any, 200, true, custom8Frames), '○');
  assert.equal(stepIcon({state: 'running'} as any, 400, true, custom8Frames), '⊙');
  assert.equal(stepIcon({state: 'running'} as any, 800, true, custom8Frames), '◉');
  assert.equal(stepIcon({state: 'running'} as any, 1600, true, custom8Frames), '·');

  // Motion false returns static bullet
  assert.equal(stepIcon({state: 'running'} as any, 400, false, custom8Frames), '·');
});

test('a custom sequence animates the separator, never the identity or title', () => {
  const roles = {
    techne: {
      symbol: '⬡',
      name: 'Techne',
      title: '精工',
      color: '#e5b567',
      thinkingAnimation: ['▖', '▌', '▘', '▀', '▝', '▐', '▗', '▄'],
    },
  };

  // Collapsed active card: only the activity slot changes.
  const b1 = createBuilder(80, null, roles);
  appendActorCard(b1, {
    id: 'techne-task',
    owner: 'techne',
    roles,
    task: 'Refactor transport layer',
    status: '运行中',
    open: false,
    railColor: '#e5b567',
    active: true,
    renderBody: () => {},
  });

  const rowCollapsed = b1.rows.find(r => r.messageId === 'techne-task')!;
  const decEarly = decorateRow(rowCollapsed, 0, true);
  const decMid = decorateRow(rowCollapsed, 400, true);

  assert.match(decEarly.displayText!, /⬡ Techne ▖ Refactor/);
  assert.match(decMid.displayText!, /⬡ Techne ▘ Refactor/);

  // Title stays stable without breathing distraction
  const titleEarly = decEarly.segments?.filter(s => s.selectionKey === 'techne-task:title');
  const titleMid = decMid.segments?.filter(s => s.selectionKey === 'techne-task:title');
  assert.ok(titleEarly && titleEarly.length > 0);
  assert.deepEqual(titleEarly, titleMid, 'Title text color stays stable without visual distraction');

  // 2. Inactive card (completed): restores static symbol and clean title
  const b2 = createBuilder(80, null, roles);
  appendActorCard(b2, {
    id: 'techne-task-done',
    owner: 'techne',
    roles,
    task: 'Refactor transport layer',
    status: '已完成',
    open: false,
    railColor: '#e5b567',
    active: false,
    renderBody: () => {},
  });
  const rowDone = b2.rows.find(r => r.messageId === 'techne-task-done')!;
  const decDone = decorateRow(rowDone, 400, true);
  const iconDone = decDone.segments?.find(s => s.selectionKey === 'techne-task-done:icon')?.text;
  assert.equal(iconDone, '⬡');
});

test('spinnerPresets expose fixed-width braille and matrix presets with true-clockwise antigravity frames', () => {
  const braille = spinnerPresets.filter(p => p.category === 'braille');
  const matrix = spinnerPresets.filter(p => p.category === 'matrix');
  assert.deepEqual(braille.map(p => p.id), ['orbit', 'pi', 'antigravity', 'gear']);
  assert.deepEqual(matrix.map(p => p.id), ['helix', 'wave', 'cascade', 'scanner']);

  for (const preset of braille) {
    for (const frame of preset.frames) assert.equal(displayWidth(frame), 1, `${preset.id} frame width`);
  }
  for (const preset of matrix) {
    const expectedWidth = preset.id === 'scanner' ? 6 : 4;
    for (const frame of preset.frames) assert.equal(displayWidth(frame), expectedWidth, `${preset.id} frame width`);
  }

  const ag = braille.find(p => p.id === 'antigravity')!;
  assert.equal(ag.frames.join(''), '⣾⣷⣯⣟⡿⢿⣻⣽');
  const perimeterBits = [0x01, 0x08, 0x10, 0x20, 0x80, 0x40, 0x04, 0x02];
  assert.deepEqual(ag.frames.map(ch => 0xff ^ (ch.codePointAt(0)! - 0x2800)), perimeterBits);

  const gear = braille.find(p => p.id === 'gear')!;
  assert.equal(gear.frames.join(''), '⡏⡗⡧⣇⣸⢼⢺⢹');

  const pi = braille.find(p => p.id === 'pi')!;
  assert.equal(spinnerFrame(pi, 0), pi.frames[0]);
  assert.equal(spinnerFrame(pi, pi.intervalMs - 1), pi.frames[0]);
  assert.equal(spinnerFrame(pi, pi.intervalMs), pi.frames[1]);
  assert.equal(spinnerFrame(pi, pi.intervalMs * pi.frames.length), pi.frames[0]);
  assert.equal(spinnerFrame(ag, ag.intervalMs * 3), '⣟');
});
