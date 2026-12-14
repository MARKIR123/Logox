import test from 'node:test';
import assert from 'node:assert/strict';
import type {TeamEvent} from '../src/runtime/team-events.js';
import {cueDuration, initialDirector, stageActorLabel, stepDirector, type Cue, type DirectorState, type StageFacts} from '../src/tui/theater/director.js';

const roster = ['logox', 'techne', 'kalon', 'aletheia'].map(id => ({id, name: id, color: '', art: id}));
const facts = (actors: StageFacts['actors'] = {}, events: readonly TeamEvent[] = []): StageFacts => ({roster, actors, events});
const event = (fields: Partial<TeamEvent> & Pick<TeamEvent, 'kind' | 'id'>): TeamEvent => ({
  at: 0, from: 'logox', to: [], text: '', ref: fields.id, ...fields,
});
const cues = ({playing, queue}: DirectorState): readonly Cue[] => playing ? [playing.cue, ...queue] : queue;

test('animation ticks reuse the event index and new deliveries leave previous frames intact', () => {
  const history = [event({id: 'past', kind: 'message', to: ['techne']})];
  const initial = initialDirector(facts({}, history), 0);
  const tick = stepDirector(initial, facts({}, history), 1);
  assert.equal(tick.seen, initial.seen);
  const next = event({id: 'new', kind: 'message', to: ['kalon']});
  const update = stepDirector(tick, facts({}, [...history, next, next]), 2);
  assert.equal(initial.seen.has('new'), false);
  assert.deepEqual([...update.seen], ['past', 'new']);
  assert.equal(cues(update).filter(cue => cue.kind === 'letter').length, 1);
  assert.equal(stepDirector(update, facts({}, [next]), 3).seen, update.seen);
});

test('all actors start idle and batch assignment hands off cards at their slots', () => {
  const live = facts({logox: {status: 'running'}, techne: {status: 'running'}, kalon: {status: 'running'}}, [
    event({id: 'batch', kind: 'assign', to: ['techne', 'kalon']}),
  ]);
  const idle = initialDirector(facts(), 0);
  assert.deepEqual(Object.keys(idle.onStage), roster.map(actor => actor.id));
  assert.ok(Object.values(idle.onStage).every(actor => actor.pose === 'idle'));
  let state = stepDirector(idle, live, 0);
  assert.deepEqual(cues(state).slice(0, 3), [
    {kind: 'assign', actors: ['techne', 'kalon']}, {kind: 'handoff', actor: 'techne'}, {kind: 'handoff', actor: 'kalon'},
  ]);
  assert.deepEqual(state.onStage.techne, idle.onStage.techne);
  state = stepDirector(state, live, 600);
  assert.equal(state.onStage.logox?.pose, 'cane-raise');
  assert.deepEqual(state.playing, {cue: {kind: 'handoff', actor: 'techne'}, since: 600});
  assert.equal(stepDirector(state, live, 1099).playing?.cue.kind, 'handoff');
  state = stepDirector(state, live, 1100);
  assert.deepEqual(state.playing, {cue: {kind: 'handoff', actor: 'kalon'}, since: 1100});
  state = stepDirector(state, live, 1600);
  state = stepDirector(state, live, 1680);
  assert.equal(state.onStage.techne?.pose, 'think');
  assert.equal(stepDirector(state, live, 1760).onStage.kalon?.pose, 'think');
});

test('waiting jumps the queue', () => {
  const stage = initialDirector(facts(), 0);
  const line: Cue[] = [{kind: 'handoff', actor: 'techne'}, {kind: 'letter', from: 'techne', to: 'kalon'}, {kind: 'curtain'}];
  const live = facts({aletheia: {status: 'waiting_input'}});
  const state = stepDirector({...stage, queue: line}, live, 100);
  assert.deepEqual(state.playing?.cue, {kind: 'wait', actor: 'aletheia'});
  assert.deepEqual(state.queue, line);
  assert.equal(state.onStage.aletheia?.pose, 'wave');
});

test('work switches merge', () => {
  const stage = initialDirector(facts(), 0);
  const first = facts({techne: {status: 'running', tool: 'read', activityId: 'first'}});
  const repeated = facts({techne: {status: 'running', tool: 'read', activityId: 'second'}});
  const changed = facts({techne: {status: 'running', tool: 'write', activityId: 'second'}});
  let state = stepDirector({...stage, playing: {cue: {kind: 'curtain'}, since: 0}}, first, 100);
  state = stepDirector(state, repeated, 200);
  state = stepDirector(state, changed, 300);
  assert.deepEqual(state.queue, [{kind: 'work', actor: 'techne', tool: 'read'}, {kind: 'work', actor: 'techne', tool: 'write'}]);
});

test('backlog drops work switches only', () => {
  const live = facts({techne: {status: 'running', tool: 'read'}});
  const stage = initialDirector(live, 0);
  const kept: Cue[] = [
    {kind: 'handoff', actor: 'techne'}, {kind: 'handoff', actor: 'kalon'},
    {kind: 'letter', from: 'techne', to: 'kalon'}, {kind: 'accept', actor: 'techne', verdict: 'done'},
    {kind: 'curtain'}, {kind: 'curtain'}, {kind: 'curtain'}, {kind: 'curtain'},
  ];
  const queue: Cue[] = [...kept.slice(0, 2), {kind: 'work', actor: 'techne', tool: 'read'}, ...kept.slice(2)];
  assert.ok(queue.reduce((ms, cue) => ms + cueDuration(cue), 0) > 8000);
  const state = stepDirector({...stage, playing: {cue: {kind: 'assign', actors: []}, since: 0}, queue}, live, 100);
  assert.deepEqual(state.queue, kept);
});

test('restores the whole roster without replaying past cue sequences', () => {
  const live = facts({techne: {status: 'running', tool: 'write'}, kalon: {status: 'waiting_input'}, aletheia: {status: 'failed'}}, [
    event({id: 'past', kind: 'assign', to: ['techne', 'kalon', 'aletheia']}),
  ]);
  const stage = initialDirector(live, 100);
  assert.equal(stage.onStage.logox?.pose, 'idle');
  assert.equal(stage.onStage.techne?.pose, 'work-write');
  assert.equal(stage.onStage.kalon?.pose, 'wave');
  assert.equal(stage.onStage.aletheia?.pose, 'faint');
  assert.deepEqual(cues(stepDirector(stage, live, 200)), []);
});

test('truth correction', () => {
  const live = facts({techne: {status: 'running', tool: 'write'}});
  const queue: Cue[] = [{kind: 'handoff', actor: 'techne'}, {kind: 'work', actor: 'techne', tool: 'write'}];
  const stage = stepDirector({...initialDirector(live, 0), queue}, live, 0);
  assert.equal(stage.onStage.techne?.pose, 'work-write');
  const cancelled = facts({techne: {status: 'cancelled'}});
  const state = stepDirector(stage, cancelled, 1200);
  assert.deepEqual(cues(state), []);
  assert.equal(state.onStage.techne?.pose, 'idle');
});

test('report verdict', () => {
  const live = facts({logox: {status: 'running'}}, [
    event({id: 'success', kind: 'report', from: 'techne', status: 'done'}),
    event({id: 'blocked', kind: 'report', from: 'kalon', status: 'blocked'}),
  ]);
  const state = stepDirector(initialDirector(facts(), 0), live, 0);
  assert.deepEqual(cues(state).slice(0, 4), [
    {kind: 'report', actor: 'techne', verdict: 'done'}, {kind: 'accept', actor: 'techne', verdict: 'done'},
    {kind: 'report', actor: 'kalon', verdict: 'redo'}, {kind: 'accept', actor: 'kalon', verdict: 'redo'},
  ]);
});

test('curtain after the act', () => {
  const assign = event({id: 'assign', kind: 'assign', to: ['techne']});
  let state = stepDirector(initialDirector(facts(), 0), facts({techne: {status: 'running'}}, [assign]), 0);
  assert.equal(cues(state).some(cue => cue.kind === 'curtain'), false);
  const settled = facts({techne: {status: 'completed'}}, [assign, event({id: 'report', kind: 'report', from: 'techne', status: 'done'})]);
  state = stepDirector(state, settled, 100);
  assert.deepEqual(state.queue.slice(-3), [
    {kind: 'report', actor: 'techne', verdict: 'done'}, {kind: 'accept', actor: 'techne', verdict: 'done'}, {kind: 'curtain'},
  ]);
  for (const now of [700, 1900, 2500, 3300, 4800, 4900]) state = stepDirector(state, settled, now);
  assert.deepEqual(cues(state), []);
  assert.equal(state.onStage.logox?.pose, 'idle');
  assert.equal(state.onStage.techne?.pose, 'idle');
});

test('failure interrupts a timed cue and preserves it for playback', () => {
  const letter: Cue = {kind: 'letter', from: 'techne', to: 'logox'};
  const stage = {...initialDirector(facts(), 0), playing: {cue: letter, since: 0}};
  const live = facts({techne: {status: 'failed'}});
  let state = stepDirector(stage, live, 100);
  assert.deepEqual(state.playing?.cue, {kind: 'fail', actor: 'techne'});
  assert.equal(state.onStage.techne?.pose, 'faint');
  assert.deepEqual(state.queue, [letter]);
  state = stepDirector(state, live, 200);
  assert.deepEqual(state.playing?.cue, letter);
  assert.equal(state.onStage.techne?.pose, 'faint');
});

test('helpers stay until their results, including those beyond the display cap', () => {
  const workers = event({id: 'workers', kind: 'workers', from: 'techne', ref: 'job-1', refs: ['job-1', 'job-2', 'job-3', 'job-4']});
  const result = (ref: string) => event({id: `result:${ref}`, kind: 'result', from: 'automa', dispatcher: 'techne', ref});
  const stage = initialDirector(facts(), 0);
  const started = stepDirector(stage, facts({}, [workers]), 0);
  assert.deepEqual(started.playing?.cue, {kind: 'helpers', actor: 'techne', count: 3});
  const endedOne = stepDirector(started, facts({}, [workers, result('job-1')]), 100);
  assert.equal(endedOne.helpers?.get('techne')?.size, 3);
  const endedTwo = stepDirector(endedOne, facts({}, [workers, result('job-1'), result('job-2')]), 200);
  assert.deepEqual(endedTwo.playing?.cue, {kind: 'helpers', actor: 'techne', count: 2});
  const endedAll = stepDirector(endedTwo, facts({}, [workers, result('job-3'), result('job-4')]), 300);
  assert.deepEqual(cues(endedAll), []);
  assert.equal(endedAll.helpers?.has('techne'), false);
});

test('a solo round plays think, work and curtain in order', () => {
  const live = facts({logox: {status: 'running', tool: 'read'}});
  const thinking = stepDirector(initialDirector(facts(), 0), live, 0);
  assert.deepEqual(thinking.playing?.cue, {kind: 'think'});
  const working = stepDirector(thinking, live, 80);
  assert.deepEqual(working.playing?.cue, {kind: 'work', actor: 'logox', tool: 'read'});
  assert.equal(working.onStage.logox?.pose, 'work-read');
  assert.deepEqual(stepDirector(working, facts(), 160).playing?.cue, {kind: 'curtain'});
});

test('an approval ask on a running actor waves it and jumps the queue like a question', () => {
  const stage = initialDirector(facts({techne: {status: 'running', tool: 'run'}}), 0);
  const live = facts({techne: {status: 'running', tool: 'run', asking: 'approval'}});
  const state = stepDirector({...stage, queue: [{kind: 'curtain'}]}, live, 100);
  assert.deepEqual(state.playing?.cue, {kind: 'wait', actor: 'techne'});
  assert.equal(state.onStage.techne?.pose, 'wave');
  assert.equal(stageActorLabel(live.actors.techne), 'Awaiting your approval');
  assert.equal(stageActorLabel({status: 'waiting_input'}), 'Awaiting your answer');
});
