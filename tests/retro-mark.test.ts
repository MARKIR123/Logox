import test from 'node:test';
import assert from 'node:assert/strict';
import {EMBLEM_WORDMARK_PIXELS} from '../src/tui/appearance/emblem.js';
import {uiSettings, applyUiSettings} from '../src/config/ui-settings.js';
import {MARK_LARGEST, MARK_SIZE, markArt, markSizeFor} from '../src/tui/retro/mark.js';
import {startLayout} from '../src/tui/retro/start.js';

const model = {info: ['x', '  /studio  Open'], recent: [{sessionId: 'a', title: 'One', status: 'Done', when: '1h ago'}]};

test('at its own size the name is the hand-set drawing', () => {
  const art = markArt('full');
  assert.deepEqual(art.rows.map(row => row.slice(20)), EMBLEM_WORDMARK_PIXELS);
  assert.equal(markArt('word', 40), markArt('word'));
});

test('a larger name keeps its proportions: symmetric badge, even strokes, an empty place for the light', () => {
  for (let size = MARK_SIZE + 4; size <= MARK_LARGEST; size += 4) {
    const {rows, width, lightX, lightY, scale} = markArt('full', size), badge = rows.map(row => row.slice(0, size));
    assert.equal(rows.length, size); assert.ok(rows.every(row => row.length === width));
    assert.deepEqual(badge, badge.map(row => [...row].reverse().join('')), `badge ${size}`);
    assert.deepEqual(badge, [...badge].reverse(), `badge ${size} upside down`);
    rows.forEach((row, y) => {for (let x = 0; x < width; x++) if (Math.hypot(x - lightX, y - lightY) < 9 * scale) assert.equal(row[x], '.', `${size}: ${x},${y}`);});
    const stem = rows[size >> 1]!.slice(Math.round(20 * scale)).match(/^\.?(t+)/)![1]!.length;
    assert.ok(Math.abs(stem - 2 * scale) <= 1, `stem ${size}: ${stem}`);
  }
});

test('the name grows with the window, never past it, and `Emblem size` is obeyed', t => {
  const saved = uiSettings(); t.after(() => applyUiSettings(saved));
  const at = (width: number, height: number, emblem: 'auto' | 'small' | 'large' = 'auto') => {applyUiSettings({...uiSettings(), emblem}); return startLayout(model, width, height)!;};
  assert.deepEqual([[100, 30], [130, 36], [160, 42], [213, 50], [320, 80]].map(([w, h]) => at(w!, h!).size), [16, 20, 24, 32, 48]);
  assert.equal(at(213, 50, 'small').size, MARK_SIZE);
  assert.ok(at(213, 50, 'large').size >= at(213, 50).size);
  for (const emblem of ['auto', 'large'] as const) for (let width = 28; width <= 340; width += 13) for (let height = 9; height <= 90; height += 4) {
    const layout = at(width, height, emblem), art = markArt(layout.mark, layout.size), where = `${emblem} ${width}x${height}`;
    assert.ok(layout.markX >= 0 && layout.markX + art.width <= width, where);
    assert.ok(layout.markRow >= 0 && layout.title >= 0, where);
    if (layout.size > MARK_SIZE) assert.ok(layout.markRow + layout.size / 2 <= height * 0.62, where + ' leaves the water');
    if (layout.list) assert.ok(layout.list.y > layout.markRow + layout.size / 2 && layout.list.y + layout.list.lines.length < height, where);
  }
  assert.equal(markSizeFor(10), MARK_SIZE);
});
