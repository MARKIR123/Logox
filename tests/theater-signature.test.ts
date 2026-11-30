import assert from 'node:assert/strict';
import test from 'node:test';
import type {TeamEvent} from '../src/runtime/team-events.js';
import {loadCritter, partSlots, type PartSlot} from '../src/tui/theater/critter-art.js';
import {helperDepartures, helperPose, stepHelpers, type HelperPlayback} from '../src/tui/theater/critter-helpers.js';
import {composeCritter, critterPose, critterRecipes, poseDuration, type CritterPose} from '../src/tui/theater/critter.js';
import {initialDirector, stageFrame, stepDirector, type StageFacts} from '../src/tui/theater/director.js';
import type {StageGeometry} from '../src/tui/theater/layout.js';

const roles = {
  logox: ['script', 'conduct', 'toast'], techne: ['bench', 'gear', 'toolbox'], kalon: ['easel', 'rose', 'frame'],
  aletheia: ['ground', 'notebook', 'monocle'], automa: ['automaSpawn', 'automaDone', 'automaFail'],
} as const satisfies Readonly<Record<string, readonly CritterPose[]>>;

test('every signature recipe resolves authored stamps in both art sizes and holds still in reduced motion', () => {
  for (const size of ['full', 'mini'] as const) for (const [id, poses] of Object.entries(roles)) {
    const art = loadCritter(id, undefined, size);
    for (const pose of poses) {
      let tick = 0;
      let before: ReturnType<typeof composeCritter> | undefined;
      const still = composeCritter(art, pose, 0, {motion: false});
      for (const {parts, ticks} of critterRecipes[pose].frames) {
        const selected: Readonly<Partial<Record<PartSlot, string>>> = parts;
        for (const slot of partSlots) if (selected[slot]) {
          assert.ok(Object.hasOwn(art.parts[slot] ?? {}, selected[slot]), `${id}/${size}/${pose}: ${slot}/${selected[slot]}`);
        }
        const sprite = composeCritter(art, pose, tick, {background: '#333333'});
        assert.equal(sprite.pixels.length, art.width * art.height);
        assert.ok(sprite.pixels.some(Boolean));
        if (before) assert.notDeepEqual(sprite.pixels, before.pixels, `${id}/${size}/${pose} frame at ${tick}`);
        assert.deepEqual(composeCritter(art, pose, tick, {motion: false}), still);
        before = sprite;
        tick += ticks;
      }
      assert.equal(tick, poseDuration(pose));
    }
  }
  const kalon = loadCritter('kalon');
  assert.deepEqual(composeCritter(kalon, 'easel', 21), composeCritter(kalon, 'easel', 1000), 'work holds the finished painting');
});

test('signature work preferences preserve wait, assignment and unrelated work', () => {
  const running = (label: string) => ({status: 'running' as const, label});
  assert.equal(critterPose('logox', 'work-read', undefined, running('Reading AGENTS.md')), 'script');
  assert.equal(critterPose('logox', 'nod', {kind: 'accept', actor: 'kalon', verdict: 'done'}, undefined), 'script');
  assert.equal(critterPose('logox', 'work-read', {kind: 'assign', actors: ['techne']}, undefined), 'letter');
  assert.equal(critterPose('techne', 'work-run', undefined, running('npm run build')), 'bench');
  assert.equal(critterPose('techne', 'work-run', undefined, running('git status')), 'toolbox');
  assert.equal(critterPose('kalon', 'work-write', undefined, running('Edit docs/usage.md')), 'easel');
  assert.equal(critterPose('kalon', 'work-write', undefined, running('Edit kernel/store.ts')), 'write');
  assert.equal(critterPose('aletheia', 'work-read', undefined, running('Grep for edge cases')), 'ground');
  assert.equal(critterPose('aletheia', 'think', undefined, running('Review changes')), 'notebook');
  assert.equal(critterPose('aletheia', 'wave', undefined, running('Review changes')), 'wave');
});

test('Automa smoke frames paint only their prop, and failure fades toward the stage color', () => {
  for (const size of ['full', 'mini'] as const) {
    const art = loadCritter('automa', undefined, size);
    for (const [pose, tick, variant] of [['automaSpawn', 0, 'spawn1'], ['automaDone', 9, 'done3']] as const) {
      const grid = composeCritter(art, pose, tick);
      const stamp = art.parts.prop![variant]!;
      const expected = Array<string | null>(art.width * art.height).fill(null);
      for (const [y, row] of stamp.rows.entries()) for (const [x, glyph] of [...row].entries()) {
        if (glyph !== '.') expected[(stamp.y + y) * art.width + stamp.x + x] = art.palette[glyph]!;
      }
      assert.equal(grid.smoke, true);
      assert.deepEqual(grid.pixels, expected);
    }
    const fade = composeCritter(art, 'automaFail', 10, {background: '#808080'});
    assert.notDeepEqual(fade.pixels, composeCritter(art, 'automaFail', 10).pixels);
    assert.equal(composeCritter(art, 'automaDone', 5).lift, 1);
  }
});

test('Automa shows success and failure in their old slots before admitting overflow workers', () => {
  const geometry: StageGeometry = {size: 'perch', cols: 80, rows: 20, cell: {width: 1, height: 2}, helperArt: 'automa',
    spriteCells: key => key === 'automa' ? {cols: 4, rows: 3} : {cols: 12, rows: 6}};
  const jobs = ['a', 'b', 'c', 'd', 'e'];
  const roster = [{id: 'techne', art: 'techne', name: 'Techne', color: '#c8b188'}];
  const dispatch: TeamEvent = {id: 'dispatch', kind: 'workers', from: 'techne', to: [], text: 'workers', at: 1, ref: 'a', refs: jobs};
  const facts: StageFacts = {roster, actors: {techne: {status: 'running'}}, events: []};
  const firstFacts = {...facts, events: [dispatch]};
  const started = stepDirector(initialDirector(facts, 0), firstFacts, 1);
  const cast = stageFrame(started, firstFacts, geometry, 1, true).props;
  const first = stepHelpers(new Map(), cast, 1);
  assert.deepEqual([...first.keys()], ['a', 'b', 'c']);
  assert.equal(cast.at(-1)?.overflow, 2);
  assert.deepEqual(helperPose(first.get('a')!, 1, true), {pose: 'automaSpawn', tick: 0});
  assert.deepEqual(helperPose(first.get('a')!, 1, false), {pose: 'type', tick: 0});
  assert.equal(helperPose(first.get('a')!, 13, true).pose, 'type');

  const outcomes = new Map([['a', 'done'], ['b', 'failed'], ['e', 'done']] as const);
  const results = [...outcomes].map(([ref, status]): TeamEvent => ({id: 'result:' + ref, kind: 'result', from: 'automa', dispatcher: 'techne',
    to: ['techne'], text: '', at: 1300, ref, status}));
  const nextFacts = {...facts, events: [dispatch, ...results]};
  const settled = stepDirector(started, nextFacts, 1300);
  const settle = (previous: HelperPlayback, tick: number) => {
    const exits = helperDepartures(previous, outcomes, tick);
    const props = stageFrame(settled, nextFacts, geometry, tick * 100, true, undefined, undefined, exits).props;
    return {props, visible: stepHelpers(previous, props, tick)};
  };
  const closing = settle(first, 13);
  assert.deepEqual([...closing.visible.keys()], ['a', 'b', 'c']);
  assert.equal(closing.props.at(-1)?.overflow, 1);
  assert.equal(closing.visible.get('a')!.x, first.get('a')!.x);
  assert.deepEqual(helperPose(closing.visible.get('a')!, 16, true), {pose: 'automaDone', tick: 3});
  assert.deepEqual(helperPose(closing.visible.get('b')!, 23, false), {pose: 'automaFail', tick: 0});
  const after = settle(closing.visible, 27);
  assert.deepEqual([...after.visible.keys()], ['c', 'd']);
  assert.equal(after.props.at(-1)?.overflow, undefined);
  assert.deepEqual(helperPose(after.visible.get('d')!, 27, true), {pose: 'automaSpawn', tick: 0});
  assert.deepEqual(helperDepartures(after.visible, outcomes, 40), []);
});
