import test from 'node:test';
import assert from 'node:assert/strict';
import {initialDirector, stageFrame, stepDirector, type Cue, type DirectorState, type StageFacts} from '../src/tui/theater/director.js';
import {BUBBLES, critterScale, hitActor, perchLayout, slots, spriteFootprint, spriteTop, stageEdge, type StageGeometry} from '../src/tui/theater/layout.js';
import {animateDrop, carriedBox, dropCritter, moveCritter, placeCritters, pressCritter, type CritterBox} from '../src/tui/theater/critter-drag.js';

const roster = [
  {id: 'logox', name: 'Logox', color: '#7DA1DE', art: 'logox'},
  {id: 'techne', name: 'Techne', color: '#E5C07B', art: 'techne'},
  {id: 'kalon', name: 'Kalon', color: '#B3A0D4', art: 'kalon'},
  {id: 'aletheia', name: 'Aletheia', color: '#7FAE99', art: 'aletheia'},
];
const geometry: StageGeometry = {cols: 100, rows: 8, size: 'full', cell: {width: 10, height: 20}, spriteCells: () => ({cols: 9, rows: 6})};
const facts: StageFacts = {
  roster, events: [], actors: {logox: {status: 'running'}, techne: {status: 'running', tool: 'write', label: 'Edit notes.ts'},
    kalon: {status: 'waiting_input'}, aletheia: {status: 'failed'}},
};
const since = 1000;
const scene = (cue: Cue): DirectorState => ({...initialDirector(facts, since), playing: {cue, since}});

const dragBounds = {cols: 60, edge: 30};
const dragCast: CritterBox[] = ['a', 'b', 'c', 'd'].map((id, i) => ({id, x: 10 + 12 * i, y: 24, cols: 8, rows: 6}));
const grabbed = (box: CritterBox) => pressCritter(box, {x: box.x + 3, y: box.y + 3});
const boxFor = (cast: readonly CritterBox[], id: string) => cast.find(box => box.id === id)!;

test('critter pickup distinguishes a click from a drag and clamps the grabbed offset to the timeline', () => {
  const actor = boxFor(dragCast, 'b');
  const press = grabbed(actor);
  assert.equal(moveCritter(press, {x: press.origin.x + 1, y: press.origin.y - 1}).dragging, false);
  const lift = moveCritter(press, {x: 40, y: 10});
  assert.equal(lift.dragging, true);
  assert.deepEqual(carriedBox(lift, dragBounds), {...actor, x: 37, y: 7});
  assert.deepEqual(carriedBox(moveCritter(lift, {x: -20, y: -20}), dragBounds), {...actor, x: 0, y: 1});
  assert.deepEqual(carriedBox(moveCritter(lift, {x: 100, y: 100}), dragBounds), {...actor, x: 52, y: 24});
  assert.equal(moveCritter(lift, press.origin).dragging, true, 'returning to the press cell remains a drag');
});

test('drops on the perch reorder by x and open-air drops fall to the nearest available ground position', () => {
  const press = grabbed(boxFor(dragCast, 'd'));
  const across = moveCritter(press, {x: 7, y: dragBounds.edge});
  const grounded = dropCritter(across, dragCast, undefined, dragBounds);
  const reordered = placeCritters(dragCast, grounded.arrangement, dragBounds);
  assert.deepEqual(reordered.map(box => box.id), ['d', 'a', 'b', 'c']);
  assert.equal(reordered[0]!.x, 4);
  assert.ok(reordered[0]!.x + reordered[0]!.cols < reordered[1]!.x);

  const inAir = moveCritter(grabbed(reordered[0]!), {x: 90, y: 4});
  const fallen = dropCritter(inAir, dragCast, grounded.arrangement, dragBounds);
  const target = placeCritters(dragCast, fallen.arrangement, dragBounds).at(-1)!;
  assert.deepEqual([target.id, target.x, target.y, fallen.surprised], ['d', 52, 24, undefined]);
  const from = carriedBox(inAir, dragBounds);
  const drop = {actor: 'd', started: 100, from: new Map([['d', from]])};
  assert.equal(animateDrop(target, drop, 100, true).y, from.y);
  assert.ok(animateDrop(target, drop, 250, true).y < (from.y + target.y) / 2);
  assert.deepEqual(animateDrop(target, drop, 400, true), target);
  assert.deepEqual(animateDrop(target, drop, 100, false), target);
});

test('critters stack three high, refuse a fourth, and can be lifted off individually', () => {
  const stack = (actor: string, on: CritterBox, arrangement?: ReturnType<typeof dropCritter>['arrangement']) =>
    dropCritter(moveCritter(grabbed(boxFor(placeCritters(dragCast, arrangement, dragBounds), actor)),
      {x: on.x + 3, y: on.y}), dragCast, arrangement, dragBounds);
  const pair = stack('c', boxFor(dragCast, 'b'));
  assert.equal(pair.surprised, 'b');
  const two = placeCritters(dragCast, pair.arrangement, dragBounds);
  assert.equal(boxFor(two, 'c').y + 6, boxFor(two, 'b').y);
  const pile = stack('d', boxFor(two, 'c'), pair.arrangement);
  assert.equal(pile.surprised, 'c');
  const three = placeCritters(dragCast, pile.arrangement, dragBounds);
  assert.equal(boxFor(three, 'd').y + 6, boxFor(three, 'c').y);
  const refused = stack('a', boxFor(three, 'd'), pile.arrangement);
  assert.equal(refused.surprised, undefined);
  assert.ok(refused.arrangement.every(group => group.members.length <= 3));
  const removed = moveCritter(grabbed(boxFor(three, 'c')), {x: 3, y: 30});
  const unstacked = dropCritter(removed, dragCast, pile.arrangement, dragBounds);
  assert.deepEqual(unstacked.arrangement.find(group => group.members.includes('b'))?.members, ['b', 'd']);
  assert.equal(boxFor(placeCritters(dragCast, unstacked.arrangement, dragBounds), 'c').y, 24);
  const short = placeCritters(dragCast, pile.arrangement, {...dragBounds, edge: 13});
  assert.equal(short.length, three.length);
  assert.ok(short.every(box => box.y >= 1));
});

test('slots put Logox near 45 percent and alternate companions with a two-column gap', () => {
  const sixel = slots(roster, geometry);
  assert.deepEqual(sixel, {placed: {logox: 45, techne: 34, kalon: 56, aletheia: 23}, hidden: 0});
  const halfBlock = slots(roster, {...geometry, spriteCells: () => ({cols: 12, rows: 6})});
  assert.deepEqual(halfBlock, {placed: {logox: 45, techne: 31, kalon: 59, aletheia: 17}, hidden: 0});
});

test('slots hide what does not fit and count it', () => {
  const narrow = {...geometry, cols: 29};
  assert.deepEqual(slots(roster, narrow), {placed: {logox: 13, techne: 2}, hidden: 2});
  assert.equal(stageFrame(initialDirector(facts, since), facts, narrow, since, true).hidden, 2);
  assert.deepEqual(slots(roster, {...geometry, rows: 7}), {placed: {}, hidden: 4});
});

test('Sixel sizes follow cell height and hit testing uses the rounded screen footprint', () => {
  const aspect = {width: 18, height: 18};
  const normal = {width: 10, height: 20};
  const mode = {size: 'perch' as const, cell: normal, pixelScale: critterScale(normal.height, 'small', 'perch')};
  assert.equal(mode.pixelScale, 3);
  assert.equal(critterScale(24, 'small', 'perch'), 4);
  assert.equal(critterScale(3, 'small', 'perch'), 1);
  assert.equal(critterScale(20, 'medium', 'perch'), 5);
  assert.equal(critterScale(20, 'large', 'perch'), 7);
  assert.equal(critterScale(20, 'small', 'full'), 6);
  const box = spriteFootprint(aspect, mode);
  assert.deepEqual(box, {cols: 6, rows: 3});
  assert.deepEqual(spriteFootprint(aspect, {...mode, cell: {width: 12, height: 24}, pixelScale: 4}), box);
  const stage = {...mode, cols: 42, rows: 30, spriteCells: () => box};
  const frame = stageFrame(initialDirector(facts, since), facts, stage, since, false);
  const actor = frame.actors.find(({id}) => id === 'techne')!;
  const top = spriteTop(stage, actor.art);
  assert.equal(hitActor(frame, stage, actor.x + 5, top + 2), actor.id);
  assert.equal(hitActor(frame, stage, actor.x + 6, top + 2), undefined);
  assert.equal(hitActor(frame, stage, actor.x, top - 1), undefined);
  assert.equal(hitActor(frame, stage, actor.x, stageEdge(stage)), undefined);
});

test('the perch is right aligned, follows the composer hairline, and fits inside the timeline', () => {
  const perch: StageGeometry = {...geometry, size: 'perch', rows: 9, spriteCells: () => ({cols: 9, rows: 7})};
  assert.deepEqual(slots(roster, perch).placed, {aletheia: 56, techne: 67, logox: 78, kalon: 89});
  const first = perchLayout(roster, perch, 36, 30)!;
  const multiline = perchLayout(roster, perch, 36, 27)!;
  assert.deepEqual(first, {x: 56, y: 22, right: 98});
  assert.deepEqual(multiline, {...first, y: first.y - 3});
  assert.equal(multiline.y + stageEdge(perch), 27);
  assert.equal(multiline.y + spriteTop(perch, 'logox') + perch.spriteCells('logox').rows, 27, 'feet touch the top of the hairline');
  assert.equal(perchLayout(roster, {...perch, cols: 74}, 36, 27)?.right, 72, 'docked sidebar changes the right edge');
  assert.equal(perchLayout(roster, perch, 29, 23), undefined);
  assert.equal(perchLayout(roster, {...perch, cols: 43}, 36, 30), undefined);
  assert.deepEqual(perchLayout(roster, perch, 36, 30), first, 'a docked menu (shorter timeline) leaves the critters on the hairline');
  assert.equal(perchLayout(roster, perch, 36, undefined), undefined, 'no visible hairline, no perch');
  assert.equal(perchLayout(roster, perch, 36, perch.rows - 3), undefined, 'a hairline too near the top has no room above it');
});

test('card handoffs and completion leave the cast in the same slots', () => {
  const ready: StageFacts = {...facts, actors: {logox: {status: 'running'}}};
  const assigned: StageFacts = {...ready, actors: {...ready.actors, techne: {status: 'running'}, kalon: {status: 'running'}},
    events: [{id: 'batch', kind: 'assign', at: 0, from: 'logox', to: ['techne', 'kalon'], text: '', ref: 'batch'}]};
  const opened = initialDirector(ready, 0);
  const positions = stageFrame(opened, ready, geometry, 0, true).actors.map(({id, x}) => [id, x]);
  let stage = stepDirector(stepDirector(opened, assigned, 0), assigned, 600);
  const first = stageFrame(stage, assigned, geometry, 600, true);
  const midway = stageFrame(stage, assigned, geometry, 850, true);
  assert.notEqual(first.props[0]?.x, midway.props[0]?.x);
  stage = stepDirector(stage, assigned, 1100);
  const next = stageFrame(stage, assigned, geometry, 1100, true);
  const settled = {...assigned, actors: {}};
  stage = stepDirector(stage, settled, 1680);
  const finish = stageFrame(stage, settled, geometry, 1680, true);
  for (const frame of [first, midway, next, finish]) assert.deepEqual(frame.actors.map(({id, x}) => [id, x]), positions);
  assert.equal(finish.actors.find(actor => actor.id === 'techne')?.pose, 'idle');
});

test('motion off uses the target positions and frame zero, with waiting and failure still visible', () => {
  const stage = scene({kind: 'handoff', actor: 'techne'});
  const frame = stageFrame(stage, facts, geometry, since + 240, false);
  const techne = frame.actors.find(actor => actor.id === 'techne');
  const kalon = frame.actors.find(actor => actor.id === 'kalon');
  const aletheia = frame.actors.find(actor => actor.id === 'aletheia');
  assert.equal(techne?.x, 34);
  assert.ok(frame.actors.every(actor => actor.frame === 0));
  assert.equal(kalon?.pose, 'wave');
  assert.equal(kalon?.mark, '!');
  assert.equal(aletheia?.pose, 'faint');
  assert.equal(stageFrame(stage, facts, geometry, since + 240, true).actors.find(actor => actor.id === 'techne')?.frame, 3);
});

test('hitActor uses the bottom-aligned sprite rectangle at its current position', () => {
  const stage = scene({kind: 'handoff', actor: 'techne'});
  const halfBlock: StageGeometry = {...geometry, size: 'full', rows: 14, spriteCells: art => ({cols: 12, rows: art === 'techne' ? 7 : 9})};
  const frame = stageFrame(stage, facts, halfBlock, since + 600, true);
  assert.equal(hitActor(frame, halfBlock, 31, 6), 'techne');
  assert.equal(hitActor(frame, halfBlock, 42, 12), 'techne');
  assert.equal(hitActor(frame, halfBlock, 31, 5), undefined);
  assert.equal(hitActor(frame, halfBlock, 22, 12), 'aletheia');
  assert.equal(hitActor(frame, halfBlock, 31, 13), undefined);
  assert.equal(hitActor(frame, halfBlock, 45, 0), undefined);
});

test('bubbles are English and stable for one cue', () => {
  for (const lines of Object.values(BUBBLES)) {
    assert.ok(lines.length >= 3 && lines.length <= 4);
    assert.equal(new Set(lines).size, lines.length);
    for (const line of lines) assert.match(line, /^[A-Za-z ,.!?']+$/);
  }
  const stage = scene({kind: 'assign', actors: ['techne', 'kalon']});
  const first = stageFrame(stage, facts, geometry, since, true).actors.find(actor => actor.id === 'logox')?.bubble;
  const last = stageFrame(stage, facts, geometry, since + 500, true).actors.find(actor => actor.id === 'logox')?.bubble;
  assert.ok(first && BUBBLES.assign.includes(first));
  assert.equal(last, first);
});

test('the full frame captions the cue actor and shows the review verdict', () => {
  const stage = scene({kind: 'accept', actor: 'techne', verdict: 'redo'});
  assert.equal(stageFrame(stage, facts, {...geometry, size: 'perch'}, since, false).caption, undefined);
  const frame = stageFrame(stage, facts, geometry, since, false);
  assert.equal(frame.caption, 'Techne · Edit notes.ts');
  assert.equal(frame.actors.find(actor => actor.id === 'techne')?.mark, 'cross');
  assert.ok(frame.spotlight);
  assert.ok(frame.spotlight.x <= 34 && frame.spotlight.x + frame.spotlight.width >= 43);
});

test('hover follows the pointer and uses the current activity label', () => {
  const live: StageFacts = {...facts, actors: {...facts.actors, kalon: {status: 'completed', label: 'Old task'}}};
  const state = initialDirector(live, since);
  const ready = stageFrame(state, live, geometry, since, true, 'techne');
  assert.deepEqual(ready.nameplate, {actor: 'techne', text: 'Techne · Edit notes.ts', name: 'Techne', status: 'Edit notes.ts'});
  assert.equal(ready.spotlight?.actor, 'techne');
  assert.equal(stageFrame(state, live, geometry, since, true).nameplate, undefined);
  assert.deepEqual(stageFrame(state, live, geometry, since, true, 'kalon').nameplate,
    {actor: 'kalon', text: 'Kalon · idle', name: 'Kalon', status: 'idle'});
});

test('assignment cards use recipient colors and letters move between the actors', () => {
  const assigning = scene({kind: 'assign', actors: ['techne', 'kalon']});
  const cards = stageFrame(assigning, facts, geometry, since, true).props;
  assert.deepEqual(cards.map(({kind, color}) => [kind, color]), [['card', roster[1]!.color], ['card', roster[2]!.color]]);
  assert.notEqual(cards[0]?.x, cards[1]?.x);
  const letter = scene({kind: 'letter', from: 'kalon', to: 'techne'});
  const start = stageFrame(letter, facts, geometry, since, true).props[0];
  const end = stageFrame(letter, facts, geometry, since + 1000, true).props[0];
  assert.equal(start?.kind, 'letter');
  assert.equal(start?.x, 60);
  assert.equal(end?.x, 38);
  assert.deepEqual(stageFrame(letter, facts, geometry, since, false).props[0], end);
});

test('workers remain visible between cues with one global cap and an overflow count', () => {
  const helpers = new Map([['techne', new Set(['a', 'b'])], ['kalon', new Set(['c', 'd', 'e'])]]);
  const state = {...initialDirector(facts, since), helpers};
  const frame = stageFrame(state, facts, geometry, since, false);
  const helperProps = frame.props;
  assert.equal(helperProps.length, 3);
  assert.ok(helperProps.every(prop => prop.kind === 'helper'));
  assert.equal(new Set(helperProps.map(prop => prop.x)).size, 3);
  assert.ok(helperProps.every(prop => hitActor(frame, geometry, prop.x, prop.y) === undefined));
  assert.equal(helperProps.at(-1)?.overflow, 2);
});

test('helper critters reserve their whole width and report overflow without displacing the roster', () => {
  const helpers = new Map([['techne', new Set(['a', 'b', 'c', 'd', 'e'])]]);
  const state = {...initialDirector(facts, since), helpers};
  const platform = {...geometry, helperArt: 'automa', spriteCells: (art: string) => ({cols: art === 'automa' ? 5 : 9, rows: 4})};
  const frame = stageFrame(state, facts, platform, since, false);
  assert.equal(frame.props.length, 3);
  assert.equal(frame.props.at(-1)?.overflow, 2);
  assert.deepEqual(frame.actors.map(actor => actor.x), stageFrame(initialDirector(facts, since), facts, platform, since, false).actors.map(actor => actor.x));
  const occupied = new Set(frame.actors.flatMap(actor => Array.from({length: 9}, (_, i) => actor.x + i)));
  for (const {x} of frame.props) for (let i = 0; i < 5; i++) {
    assert.equal(occupied.has(x + i), false);
    occupied.add(x + i);
  }
  const crowded = stageFrame(state, facts, {...platform, spriteCells: art => ({cols: art === 'automa' ? platform.cols : 9, rows: 4})}, since, false);
  assert.deepEqual(crowded.props.map(prop => [prop.kind, prop.overflow]), [['overflow', 5]]);
});
