import test from 'node:test';
import assert from 'node:assert/strict';
import {initialDirector, stageFrame, stepDirector, type Cue, type DirectorState, type StageFacts} from '../src/tui/theater/director.js';
import {BUBBLES, hitActor, slots, type StageGeometry} from '../src/tui/theater/layout.js';

const roster = [
  {id: 'logox', name: 'Logox', color: '#7DA1DE', art: 'logox'},
  {id: 'techne', name: 'Techne', color: '#E5C07B', art: 'techne'},
  {id: 'kalon', name: 'Kalon', color: '#B3A0D4', art: 'kalon'},
  {id: 'aletheia', name: 'Aletheia', color: '#7FAE99', art: 'aletheia'},
];
const geometry: StageGeometry = {cols: 100, rows: 8, size: 'mini', cell: {width: 10, height: 20}, spriteCells: () => ({cols: 9, rows: 7})};
const facts: StageFacts = {
  roster, events: [], actors: {logox: {status: 'running'}, techne: {status: 'running', tool: 'write', label: 'Edit notes.ts'},
    kalon: {status: 'waiting_input'}, aletheia: {status: 'failed'}},
};
const since = 1000;
const scene = (cue: Cue): DirectorState => ({...initialDirector(facts, since), playing: {cue, since}});

test('slots put Logox near 45 percent and alternate companions with a two-column gap', () => {
  const sixel = slots(roster, geometry);
  assert.deepEqual(sixel, {placed: {logox: 45, techne: 34, kalon: 56, aletheia: 23}, hidden: 0});
  const halfBlock = slots(roster, {...geometry, spriteCells: () => ({cols: 12, rows: 7})});
  assert.deepEqual(halfBlock, {placed: {logox: 45, techne: 31, kalon: 59, aletheia: 17}, hidden: 0});
});

test('slots hide what does not fit and count it', () => {
  const narrow = {...geometry, cols: 29};
  assert.deepEqual(slots(roster, narrow), {placed: {logox: 13, techne: 2}, hidden: 2});
  assert.equal(stageFrame(initialDirector(facts, since), facts, narrow, since, true).hidden, 2);
  assert.deepEqual(slots(roster, {...geometry, rows: 7}), {placed: {}, hidden: 4});
});

test('an entering actor walks from the wing to its slot even after the next entrance starts', () => {
  const ready: StageFacts = {...facts, actors: {logox: {status: 'running'}}};
  const assigned: StageFacts = {...ready, actors: {...ready.actors, techne: {status: 'running'}, kalon: {status: 'running'}},
    events: [{id: 'batch', kind: 'assign', at: 0, from: 'logox', to: ['techne', 'kalon'], text: '', ref: 'batch'}]};
  let stage = stepDirector(initialDirector(ready, 0), assigned, 0);
  stage = stepDirector(stage, assigned, 600);
  assert.equal(stageFrame(stage, assigned, geometry, 600, true).actors.find(actor => actor.id === 'techne')?.x, -9);
  stage = stepDirector(stage, assigned, 1100);
  const overlap = stageFrame(stage, assigned, geometry, 1100, true).actors;
  assert.equal(overlap.find(actor => actor.id === 'techne')?.x, 9);
  assert.equal(overlap.find(actor => actor.id === 'kalon')?.x, 100);
  const finish = stageFrame(stage, assigned, geometry, 1800, true).actors;
  assert.equal(finish.find(actor => actor.id === 'techne')?.x, 34);
  assert.notEqual(finish.find(actor => actor.id === 'kalon')?.x, 56);
});

test('motion off uses the target positions and frame zero, with waiting and failure still visible', () => {
  const stage = scene({kind: 'enter', actor: 'techne'});
  const walking = {...stage, onStage: {...stage.onStage, techne: {pose: 'walk' as const, since}}};
  const frame = stageFrame(walking, facts, geometry, since + 240, false);
  const techne = frame.actors.find(actor => actor.id === 'techne');
  const kalon = frame.actors.find(actor => actor.id === 'kalon');
  const aletheia = frame.actors.find(actor => actor.id === 'aletheia');
  assert.equal(techne?.x, 34);
  assert.ok(frame.actors.every(actor => actor.frame === 0));
  assert.equal(kalon?.pose, 'wave');
  assert.equal(kalon?.mark, '!');
  assert.equal(aletheia?.pose, 'faint');
  assert.equal(stageFrame(walking, facts, geometry, since + 240, true).actors.find(actor => actor.id === 'techne')?.frame, 3);
});

test('hitActor uses the bottom-aligned sprite rectangle at its current position', () => {
  const stage = scene({kind: 'enter', actor: 'techne'});
  const walking = {...stage, onStage: {...stage.onStage, techne: {pose: 'walk' as const, since}}};
  const halfBlock: StageGeometry = {...geometry, size: 'full', rows: 14, spriteCells: art => ({cols: 12, rows: art === 'techne' ? 7 : 9})};
  const frame = stageFrame(walking, facts, halfBlock, since + 600, true);
  assert.equal(hitActor(frame, halfBlock, 10, 7), 'techne');
  assert.equal(hitActor(frame, halfBlock, 21, 13), 'techne');
  assert.equal(hitActor(frame, halfBlock, 10, 6), undefined);
  assert.equal(hitActor(frame, halfBlock, 22, 13), 'aletheia');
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
  assert.equal(stageFrame(stage, facts, geometry, since, false).caption, undefined);
  const frame = stageFrame(stage, facts, {...geometry, size: 'full'}, since, false);
  assert.equal(frame.caption, 'Techne · Edit notes.ts');
  assert.equal(frame.actors.find(actor => actor.id === 'techne')?.mark, 'cross');
  assert.ok(frame.spotlight);
  assert.ok(frame.spotlight.x <= 34 && frame.spotlight.x + frame.spotlight.width >= 43);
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
