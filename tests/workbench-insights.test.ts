import assert from 'node:assert/strict';
import test from 'node:test';
import {workbenchInsights} from '../src/tui/panels/workbench-insights.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const today = Date.UTC(2026, 11, 19) / 86400000;
const ranked = ['terminal-aesthetic', 'design-tokens', 'design-principles', 'tui-layout-craft', 'paired-state-legibility',
  'responsive-layout-and-states', 'typography-system', 'half-block-pixel-glyphs'].map((name, i) => ({assetId: `skill:project:${name}`, name, count: 9 - i, errors: 0}));
const activity = {today, total: 42, shared: 11, used: 8, calls: 44, errors: 0, status: 'ready' as const, ranked,
  daily: Array.from({length: 98}, (_, i) => ({day: today - i, count: i % 5})),
  learned: ranked.slice(-4).reverse().map((v, i) => ({...v, day: today - i, category: 'craft'})),
  crossed: ranked.slice(-2).map((v, i) => ({...v, from: i ? 'logox' : 'kalon', to: i ? 'kalon' : 'logox', learnedDay: today - 2, readDay: today, count: 2}))};
const base = {activity, actorName: 'Kalon', width: 154, height: 22, kind: 'skill' as const, windowColor: '#ac98da'};
const rows = (grid: ReturnType<typeof workbenchInsights>) => grid.lines.map(line => line.map(s => s.text).join(''));

test('full calendar hits exactly the plotted cells, with UTC hover and independent date pin', () => {
  const grid = workbenchInsights(base);
  const text = rows(grid);
  assert.match(text.join('\n'), /31 specialized · 11 shared[\s\S]*14 weeks[\s\S]*Learned by Kalon[\s\S]*Crossed paths/);
  const days = grid.targets.filter(t => t.kind === 'day');
  assert.equal(days.length, 98);
  const x = 31, y = 12;
  assert.equal(grid.hit(x, y)?.key, `day:${today}`);
  assert.equal(grid.hit(x + 1, y), undefined);
  const hover = workbenchInsights({...base, pointer: {x, y: y - 1}, pinned: today});
  assert.match(rows(hover).join('\n'), /On Dec 19[\s\S]*Dec 18 · 1 read/);
  assert.equal(hover.hit(x, y - 1)?.key, `day:${today - 1}`);
  const shortWeek = workbenchInsights({...base, activity: {...activity, today: today - 3}});
  assert.equal(shortWeek.hit(x, y), undefined);
});

test('both lines of an exchange lead to the asset, never to the neighbouring column or gutter', () => {
  const grid = workbenchInsights(base), lines = rows(grid);
  const y = lines.findIndex(s => s.includes('Kalon → Logox'));
  assert.ok(y > 0);
  const x = lines[y]!.indexOf('Kalon');
  const target = grid.hit(x, y);
  assert.equal(target?.kind === 'asset' && target.assetId, ranked.at(-2)!.assetId);
  assert.equal(grid.hit(x, y - 1), target);
  assert.equal(grid.hit(x - 3, y), undefined);
  assert.equal(grid.hit(x, y + 1), undefined);
  const hover = workbenchInsights({...base, pointer: {x, y}});
  assert.ok(hover.lines[y - 1]!.some(s => s.text === target!.label && s.color === base.windowColor));
});

test('all visible references are reachable by keyboard at representative sizes and never overflow', () => {
  for (const [width, height] of [[154, 22], [98, 14], [80, 13], [56, 12], [38, 11], [26, 5], [18, 3], [12, 1]] as const) {
    const input = {...base, width, height};
    const grid = workbenchInsights(input);
    assert.ok(grid.lines.length <= height);
    assert.ok(rows(grid).every(s => displayWidth(s) <= width));
    const seen = new Set<string>();
    const first = grid.move('up');
    if (first) seen.add(first.key);
    for (const focus of seen) {
      const view = workbenchInsights({...input, focus});
      for (const dir of ['up', 'down', 'left', 'right'] as const) {
        const next = view.move(dir);
        if (next) seen.add(next.key);
      }
    }
    assert.deepEqual(seen, new Set(grid.targets.map(t => t.key)), `${width}×${height}`);
  }
});

test('tools show errors rather than learning, and pending or partial data is not silently treated as complete', () => {
  const tools = {...base, kind: 'tool' as const, activity: {...activity, errors: 2, status: 'partial' as const}};
  const grid = workbenchInsights(tools);
  assert.match(rows(grid).join('\n'), /Partial +42 tools +44 calls · 2 errors/);
  assert.doesNotMatch(rows(grid).join('\n'), /learned|Crossed paths/i);
  const loading = workbenchInsights({...base, activity: {...activity, status: 'loading'}});
  assert.equal(loading.targets.length, 0);
  assert.match(rows(loading)[0]!, /Loading/);
  const empty = workbenchInsights({...base, activity: {...activity, ranked: [], daily: [], learned: [], crossed: [], used: 0}});
  assert.match(rows(empty).join('\n'), /No reads recorded/);
  assert.equal(empty.targets.some(t => t.kind === 'asset'), false);
});
