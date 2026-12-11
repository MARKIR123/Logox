import assert from 'node:assert/strict';
import test from 'node:test';
import {idleWalkOffset, stepIdle, type IdleBeat, type IdleMember, type IdleSchedule} from '../src/tui/theater/critter-idle.js';

const cast: IdleMember[] = ['logox', 'techne', 'kalon', 'aletheia'].map((id, index) => ({id, x: 3 + index * 8, y: 20, cols: 6, rows: 4, idle: true}));

function sample(seed: string, until: number) {
  const firstSleep = new Map<string, number>(), poses = new Map<string, Set<string>>();
  const starts: Array<[string, IdleBeat]> = [];
  let schedule: IdleSchedule = new Map();
  for (let tick = 0; tick < until; tick++) {
    schedule = stepIdle(schedule, cast, tick, seed, true);
    let sleeping = 0;
    for (const [id, {beat}] of schedule) {
      if (!beat) continue;
      if (beat.sleeping) {
        sleeping++;
        if (!firstSleep.has(id)) firstSleep.set(id, tick);
      }
      if (beat.since !== tick) continue;
      starts.push([id, beat]);
      const actorPoses = poses.get(id) ?? new Set();
      actorPoses.add(beat.pose);
      poses.set(id, actorPoses);
      if (beat.pose === 'sing') assert.equal(schedule.get(beat.peer!)?.beat?.pose, 'sing');
      if (beat.pose === 'nudge') assert.equal(schedule.get(beat.peer!)?.beat?.pose, 'surprised');
    }
    assert.ok(sleeping <= 2, 'keep at least two of this cast awake');
  }
  return {firstSleep, poses, starts};
}

test('seeded idle beats are reproducible, social and staggered by temperament', () => {
  const first = sample('idle rehearsals', 6500);
  assert.deepEqual(sample('idle rehearsals', 6500), first);
  assert.notDeepEqual(sample('another rehearsal', 900).starts, first.starts.filter(([, beat]) => beat.since < 900));
  assert.deepEqual([...first.firstSleep.keys()], ['kalon', 'aletheia', 'logox', 'techne']);
  assert.notEqual(first.firstSleep.get('kalon'), first.firstSleep.get('aletheia'));
  assert.ok(first.poses.get('kalon')?.has('sleepCurl') && first.poses.get('logox')?.has('sleepLean'));
  for (const [id, pose] of [['logox', 'twirl'], ['techne', 'tinker'], ['kalon', 'paintAir'], ['aletheia', 'inspect']] as const) {
    assert.ok(first.poses.get(id)?.has(pose), id + ' signature beat');
  }
  for (const [id, specials] of Object.entries({logox: ['script', 'conduct', 'toast'], techne: ['bench', 'gear', 'toolbox'],
    kalon: ['easel', 'rose', 'frame'], aletheia: ['ground', 'notebook', 'monocle']})) {
    assert.ok(specials.some(pose => first.poses.get(id)?.has(pose)), id + ' occasional special');
  }
  const seen = new Set(first.starts.map(([, beat]) => beat.pose));
  for (const pose of ['lookAround', 'stretch', 'yawn', 'hop', 'sit', 'walking', 'glance', 'nudge', 'sing'] as const) assert.ok(seen.has(pose), pose);
});

test('work and pointer engagement immediately wake the selected actor and reset their sleep timer', () => {
  let idle: IdleSchedule = new Map();
  let tick = 0;
  while (!idle.get('kalon')?.beat?.sleeping && tick < 2400) idle = stepIdle(idle, cast, tick++, 'wake checks', true);
  assert.ok(idle.get('kalon')?.beat?.sleeping);
  for (const wake of [{idle: false}, {engaged: true}]) {
    const changed = cast.map(actor => actor.id === 'kalon' ? {...actor, ...wake} : actor);
    const awake = stepIdle(idle, changed, tick, 'wake checks', true);
    assert.equal(awake.has('kalon'), false);
    const released = stepIdle(awake, cast, tick + 1, 'wake checks', true);
    assert.equal(released.get('kalon')?.beat, undefined);
    assert.ok(released.get('kalon')!.sleepAt > tick + 300);
  }
  assert.equal(stepIdle(idle, cast, tick, 'wake checks', false).size, 0);
});

test('two simultaneous walkers share their gap, stay inside the stage and return to their slots', () => {
  const a = cast[0]!, b = cast[1]!;
  const left: IdleBeat = {pose: 'walking', direction: 1, since: 0, until: 13};
  const right: IdleBeat = {...left, direction: -1};
  const positions = Array.from({length: 13}, (_, tick) => [idleWalkOffset(a, cast, 40, left, tick), idleWalkOffset(b, cast, 40, right, tick)]);
  assert.deepEqual(positions[0], [0, 0]);
  assert.deepEqual(positions[6], [1, -1]);
  assert.deepEqual(positions[12], [0, 0]);
  for (const [dx, dy] of positions) assert.ok(a.x + dx! + a.cols <= b.x + dy!);
  assert.equal(idleWalkOffset(a, [...cast, {...a, id: 'stacked', y: 16}], 40, left, 6), 0);
  for (const actor of [a, cast.at(-1)!]) {
    const x = actor.x + idleWalkOffset(actor, cast, 34, actor === a ? right : left, 6);
    assert.ok(x >= 0 && x + actor.cols <= 34);
  }
});
