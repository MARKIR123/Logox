import assert from 'node:assert/strict';
import test from 'node:test';
import {workbenchGrid} from '../src/tui/panels/workbench-grid.js';
import {palette} from '../src/tui/appearance/theme.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const items = Array.from({length: 11}, (_, i) => ({title: `Item ${i}`, description: 'Inspect an image and report what is visible.'}));
const base = {items, width: 102, height: 9, selected: 2, kind: 'tools' as const, windowColor: '#52abcd'};
const text = (grid: ReturnType<typeof workbenchGrid>) => grid.lines.map(row => row.map(cell => cell.text).join(''));

test('tools reserve the cursor slot and only the selected border takes the window colour', () => {
  const grid = workbenchGrid({...base, pointer: {x: 4, y: 3}});
  assert.equal(grid.columns, 3);
  assert.equal(workbenchGrid({...base, kind: 'skills'}).columns, 2);
  const [top, body] = grid.lines;
  assert.equal(top![0]!.color, palette.borderMuted);
  assert.equal(top![1]!.color, base.windowColor);
  assert.equal(top!.at(-1)!.color, base.windowColor);
  assert.equal(body!.at(-1)!.color, base.windowColor);
  assert.equal(body!.at(-2)!.color, palette.fg);
  assert.ok(grid.lines.flat().every(cell => !cell.bg));
  assert.match(text(grid)[0]!, /^╭─  Item 0 ─+╮  ╭─  Item 1 ─+╮  ╭─❯ Item 2 ─+╮$/);
  assert.deepEqual(text(grid).map(row => row.replace('❯', ' ')), text(workbenchGrid({...base, selected: 0})).map(row => row.replace('❯', ' ')));
});

test('natural breaks and truncation are explicit for real prose, CJK and long identifiers', () => {
  const grid = workbenchGrid({...base, selected: 0, width: 24, items: [
    {title: 'Inspect', description: 'Read\tany\nfile with accurate colours and an exact timestamp.'},
    {title: '核对'.repeat(20), description: '📚阅览e\u0301'.repeat(20)},
  ]});
  const rows = text(grid);
  assert.match(rows[1]!, /Read any file with +│$/);
  assert.match(rows[2]!, /accurate colours and…|accurate colours an…/);
  assert.equal(rows[4], '');
  assert.equal(grid.hit(1, 4), undefined);
  assert.match(rows[5]!, /核对.*… ─+╮$/);
  assert.match(rows[7]!, /… +│$/);
  assert.ok(rows.every(line => !line || displayWidth(line) === 24));
  assert.ok(!rows.join('').includes('\t'));
});

test('every painted cell hits its card; gutters, missing tail slots and short viewport slack do not', () => {
  for (const width of [9, 26, 38, 65, 66, 101, 146, 220]) for (const height of [2, 3, 9]) {
    const grid = workbenchGrid({...base, width, height, selected: 10});
    const rows = text(grid);
    assert.ok(rows.length <= height);
    assert.equal(grid.hit(0, rows.length), undefined);
    assert.equal(grid.hit(-1, 0), undefined);
    assert.equal(grid.hit(width, 0), undefined);
    const hits = new Set<number>();
    rows.forEach((line, y) => {
      assert.ok(displayWidth(line) <= width);
      for (let x = 0; x < width; x++) {
        const index = grid.hit(x, y);
        if (index === undefined) assert.equal((line[x] ?? ' '), ' ');
        else {
          hits.add(index);
          const titleRow = rows.slice(0, y + 1).reverse().find(row => row.includes('Item '))!;
          if (width >= 10) assert.ok(titleRow.includes(`Item ${index}`));
        }
      }
    });
    assert.ok(hits.has(10));
  }
});

test('selection follows the column, clamps in a short tail row and scrolls in complete bands', () => {
  const grid = workbenchGrid(base);
  assert.deepEqual(grid.move('right'), {selected: 2, offset: 0});
  assert.deepEqual(grid.move('up'), {selected: 2, offset: 0});
  assert.deepEqual(grid.move('down'), {selected: 5, offset: 0});
  assert.deepEqual(grid.move('pageDown'), {selected: 8, offset: 2});
  const lastPage = workbenchGrid({...base, ...grid.move('pageDown')});
  assert.deepEqual(lastPage.move('down'), {selected: 10, offset: 2});
  assert.deepEqual(lastPage.move('pageUp'), {selected: 2, offset: 0});
  assert.deepEqual(lastPage.move('end'), {selected: 10, offset: 2});
  assert.equal(lastPage.hit(33, 7), undefined);
  assert.equal(lastPage.hit(35, 7), 10);
  assert.equal(lastPage.hit(80, 7), undefined);
  const narrow = workbenchGrid({...base, width: 38, ...lastPage.move('end')});
  assert.equal(narrow.hit(1, 7), 10);
  assert.equal(narrow.offset, 9);
  assert.deepEqual(narrow.move('home'), {selected: 0, offset: 0});
  assert.equal(workbenchGrid({...base, items: []}).hit(0, 0), undefined);
});
