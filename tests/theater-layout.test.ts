import test from 'node:test';
import assert from 'node:assert/strict';
import {initialDirector, stageFrame, stepDirector, type Cue, type DirectorState, type StageFacts} from '../src/tui/theater/director.js';
import {BUBBLES, hitActor, perchLayout, slots, spriteTop, stageEdge, type StageGeometry} from '../src/tui/theater/layout.js';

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

test('the perch is right aligned, follows the composer hairline, and fits inside the timeline', () => {
  const perch: StageGeometry = {...geometry, size: 'perch', rows: 9, spriteCells: () => ({cols: 9, rows: 7})};
  assert.deepEqual(slots(roster, perch).placed, {aletheia: 56, techne: 67, logox: 78, kalon: 89});
  const first = perchLayout(roster, perch, 36, 30, 30)!;
  const multiline = perchLayout(roster, perch, 36, 27, 27)!;
  assert.deepEqual(first, {x: 56, y: 22, right: 98});
  assert.deepEqual(multiline, {...first, y: first.y - 3});
  assert.equal(multiline.y + stageEdge(perch), 27);
  assert.equal(multiline.y + spriteTop(perch, 'logox') + perch.spriteCells('logox').rows, 27, 'feet touch the top of the hairline');
  assert.equal(perchLayout(roster, {...perch, cols: 74}, 36, 27, 27)?.right, 72, 'docked sidebar changes the right edge');
  assert.equal(perchLayout(roster, perch, 29, 23, 23), undefined);
  assert.equal(perchLayout(roster, {...perch, cols: 43}, 36, 30, 30), undefined);
  assert.equal(perchLayout(roster, perch, 36, 25, 30), undefined, 'an open menu separates the timeline and composer');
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
  assert.deepEqual(ready.nameplate, {actor: 'techne', text: 'Techne · Edit notes.ts'});
  assert.equal(ready.spotlight?.actor, 'techne');
  assert.equal(stageFrame(state, live, geometry, since, true).nameplate, undefined);
  assert.deepEqual(stageFrame(state, live, geometry, since, true, 'kalon').nameplate, {actor: 'kalon', text: 'Kalon · idle'});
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
