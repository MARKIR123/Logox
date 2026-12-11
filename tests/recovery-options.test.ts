import test from 'node:test';
import assert from 'node:assert/strict';
import {recoveryOptions, recoveryOptionsText, resumeVerdict, findContinuation} from '../src/actors/recovery-options.js';
import type {TaskCheckpoint} from '../src/store/journal.js';

const target = {ownerId: 'techne', activityId: 'a1', title: 'Fix the parser'};
const verbs = (input: Parameters<typeof recoveryOptions>[0]) => recoveryOptions(input).map(option => option.verb);
const checkpoint = (fields: Partial<TaskCheckpoint>): TaskCheckpoint => ({activityId: 'a1', ownerId: 'techne', status: 'failed', ...fields}) as TaskCheckpoint;
const ctx = (saved: TaskCheckpoint[], userStopped = false) => ({saved: new Map(saved.map(task => [task.activityId, task])), ended: new Set<string>(), origins: new Map(), userStopped});

test('a failed resumable task offers resume, reassign to idle companions and take over', () => {
  const input = {target, live: false, resume: true, idle: ['kalon', 'aletheia']};
  assert.deepEqual(verbs(input), ['resume', 'reassign', 'take over']);
  const text = recoveryOptionsText(input);
  console.log(text);
  assert.equal(text, [
    'Options:',
    '- resume: Actor({"tasks":[{"ownerId":"techne","resumeTask":"a1","prompt":"<what remains>"}]})',
    '- reassign: Actor({"tasks":[{"ownerId":"kalon|aletheia","title":"Fix the parser","prompt":"<self-contained brief>"}]})',
    '- take over: do it yourself',
  ].join('\n'));
});

test('no idle companion means no reassign, and an unknown or refused resume means no resume', () => {
  assert.deepEqual(verbs({target, live: false, resume: true, idle: []}), ['resume', 'take over']);
  assert.deepEqual(verbs({target, live: false, resume: false, idle: []}), ['take over']);
  assert.deepEqual(verbs({target, live: false, resume: undefined, idle: ['kalon']}), ['reassign', 'take over']);
});

test('a human stop or exhausted recovery offers no verb and no block', () => {
  for (const blocked of ['user_stop', 'exhausted'] as const) {
    assert.deepEqual(recoveryOptions({target, live: false, resume: true, idle: ['kalon'], blocked}), []);
    assert.equal(recoveryOptionsText({target, live: false, resume: true, idle: ['kalon'], blocked}), '');
  }
});

test('a suspect running activity offers steer and stop, never resume or reassign', () => {
  const input = {target, live: true, resume: true, idle: ['kalon']};
  assert.deepEqual(verbs(input), ['steer', 'stop', 'take over']);
  const text = recoveryOptionsText(input);
  console.log(text);
  assert.equal(text, [
    'Options:',
    '- steer: SendMessage({"to":"techne","message":"<guidance>","mode":"interrupt"})',
    '- stop: CancelActor({"actor":"techne","scope":"activity","activity_id":"a1","reason":"<why>"})',
    '- take over: do it yourself',
  ].join('\n'));
});

test('resumeVerdict shares the Actor tool checks: failed only, no deliberate stop, no continuation, known checkpoint', () => {
  const failed = checkpoint({});
  assert.equal(resumeVerdict(failed, ctx([failed])), true);
  assert.equal(resumeVerdict(undefined, ctx([])), undefined);
  assert.equal(resumeVerdict(failed, ctx([failed], true)), false, 'told it was stopped by the human');
  const stopped = checkpoint({status: 'cancelled', stopReason: 'cancelled_by_user'} as Partial<TaskCheckpoint>);
  assert.equal(resumeVerdict(stopped, ctx([stopped])), false, 'a deliberate stop needs a later human instruction');
  const running = checkpoint({status: 'running'} as Partial<TaskCheckpoint>);
  assert.equal(resumeVerdict(running, ctx([running])), false);
  const continued = checkpoint({activityId: 'a2', resumeTaskId: 'a1', status: 'completed'} as Partial<TaskCheckpoint>);
  assert.deepEqual(findContinuation(ctx([failed, continued]).saved, failed, new Set(), new Map()), {activityId: 'a2', ownerId: 'techne', status: 'completed'});
  assert.equal(resumeVerdict(failed, ctx([failed, continued])), false, 'a continuation already exists');
  const queued = new Map([['a3', {resumeTaskId: 'a1'}]]);
  assert.equal(resumeVerdict(failed, {...ctx([failed]), origins: queued}), false, 'a queued continuation counts too');
});
