import assert from 'node:assert/strict';
import test from 'node:test';
import {startModel, startSurface, type StartPaint, type StartShell} from '../src/tui/timeline/start-shell.js';

const recent = ['a', 'b', 'c', 'd'].map(sessionId => ({sessionId, title: 'Draft\n' + sessionId, status: '', when: '2m ago'}));
const model = startModel({systemTitle: 'Logox', text: 'One\tline\nNext\n\nBody\n\nAfter'}, '1.0', recent);
const paint: StartPaint = {width: 120, height: 34, pointer: {x: 8, y: 0}, now: 1000, motion: true};

test('start facts keep Classic paragraph boundaries and only three supplied sessions', () => {
  assert.deepEqual(model.info, ['One  line', 'Next']);
  assert.deepEqual(model.details, ['Body', '', 'After']);
  assert.equal(model.version, '1.0');
  assert.deepEqual(model.recent.map(row => row.title), ['Draft a', 'Draft b', 'Draft c']);
  assert.equal(startModel({text: 'Empty'}).details, undefined);
  assert.deepEqual(startModel({text: 'Empty'}).recent, []);
});

test('regular and compact surfaces update click targets with the plane clock and stop on loss of motion', () => {
  for (const width of [120, 24]) {
    const calls: number[] = [];
    const shell: StartShell = (facts, frame) => {
      assert.equal(facts, model);
      assert.equal(frame.width, width);
      assert.equal(frame.pointer?.x, 8);
      calls.push(frame.now);
      return {lines: [[{text: String(frame.now)}]], busy: true, hits: [
        {x0: 1, x1: 9, y: 0, sessionId: frame.now === 1000 ? 'a' : 'b'},
        {x0: 10, x1: 11, y: 0, sessionId: 'd'},
      ]};
    };
    const surface = startSurface(shell, model, {...paint, width}, true)!;
    assert.equal(surface.hitAt(8, 0), 'a');
    assert.equal(surface.hitAt(9, 0), undefined);
    assert.equal(surface.hitAt(10, 0), undefined);
    assert.equal(surface.animate(1000, true).lines, surface.lines);
    assert.equal(surface.animate(1033, true).lines[0]?.[0]?.text, '1033');
    assert.equal(surface.hitAt(1, 0), 'b');
    assert.ok(!surface.animate(1066, false).busy);
    assert.ok(!surface.animate(1100, false).busy);
    assert.ok(surface.animate(1133, true).busy);
    assert.deepEqual(calls, [1000, 1033, 1066, 1133]);
  }
});

test('inactive and reduced motion show a still without scheduling, only the latter accepts hits', () => {
  for (const active of [false, true]) {
    let calls = 0;
    const surface = startSurface((_, frame) => {
      calls++;
      assert.equal(frame.motion, false);
      return {lines: [[{text: 'still'}]], busy: true, hits: [{x0: 0, x1: 5, y: 0, sessionId: 'a'}]};
    }, model, {...paint, motion: !active}, active)!;
    assert.equal(surface.lines[0]?.[0]?.text, 'still');
    assert.equal(surface.hitAt(0, 0), active ? 'a' : undefined);
    assert.equal(surface.animate(1033, true).busy, false);
    assert.equal(calls, 1);
  }
  assert.equal(startSurface(() => undefined, model, paint, true), undefined);
});

test('a page that takes no clicks can still move', () => {
  const surface = startSurface((_, frame) => ({lines: [[{text: String(frame.now)}]], busy: true, hits: [{x0: 0, x1: 5, y: 0, sessionId: 'a'}]}), model, paint, false, true)!;
  const next = surface.animate(1033, true);
  assert.deepEqual([surface.moves, next.busy, next.lines[0]?.[0]?.text, surface.hitAt(0, 0)], [true, true, '1033', undefined]);
  for (const [busy, motion] of [[false, true], [true, false]] as const)
    assert.equal(startSurface(() => ({lines: [], busy}), model, {...paint, motion}, false, true)!.moves, false, 'a page of plain words, or one without motion, does not move');
});
