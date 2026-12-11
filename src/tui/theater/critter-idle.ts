import type {CritterBox} from './critter-drag.js';
import {poseDuration, type CritterPose} from './critter.js';

export interface IdleMember extends CritterBox {readonly idle: boolean; readonly engaged?: boolean}
export interface IdleBeat {
  readonly pose: CritterPose;
  readonly since: number;
  readonly until: number;
  readonly peer?: string;
  readonly direction?: -1 | 1;
  readonly sleeping?: true;
}
interface IdleClock {
  readonly random: number;
  readonly next: number;
  readonly sleepAt: number;
  readonly beat?: IdleBeat;
}
export type IdleSchedule = ReadonlyMap<string, IdleClock>;

const temperaments: Readonly<Record<string, {readonly fidget: CritterPose; readonly sleep: CritterPose; readonly drowsy: number}>> = {
  kalon: {fidget: 'paintAir', sleep: 'sleepCurl', drowsy: 900},
  aletheia: {fidget: 'inspect', sleep: 'doze', drowsy: 1200},
  logox: {fidget: 'twirl', sleep: 'sleepLean', drowsy: 1500},
  techne: {fidget: 'tinker', sleep: 'doze', drowsy: 1800},
};
const generic = {fidget: 'lookAround', sleep: 'doze', drowsy: 1300} as const;
const signatures: Readonly<Record<string, readonly CritterPose[]>> = {
  logox: ['script', 'conduct', 'toast'], techne: ['bench', 'gear', 'toolbox'], kalon: ['easel', 'rose', 'frame'], aletheia: ['ground', 'notebook', 'monocle'],
};
const choices = ['lookAround', 'stretch', 'yawn', 'hop', 'sit', 'walking', 'fidget', 'fidget', 'glance', 'nudge', 'sing', 'signature'] as const;
const lengths = {lookAround: 11, stretch: 12, yawn: 13, hop: 10, sit: 30, walking: 13, fidget: 13, glance: 9, nudge: 11, sing: 20};
const random = (seed: number): number => (Math.imul(seed, 1664525) + 1013904223) >>> 0;
export const critterSeed = (text: string): number => [...text].reduce((seed, char) => Math.imul(seed ^ char.codePointAt(0)!, 16777619), 2166136261) >>> 0;
const temperament = (id: string) => Object.hasOwn(temperaments, id) ? temperaments[id]! : generic;

function idleClock(id: string, tick: number, seed: number): IdleClock {
  const value = random(seed);
  return {random: value, next: tick + 10 + value % 31, sleepAt: tick + temperament(id).drowsy + random(value) % 55};
}

function neighbor(member: IdleMember, cast: readonly IdleMember[], direction: -1 | 1): IdleMember | undefined {
  const peers = cast.filter(peer => peer.id !== member.id && peer.y + peer.rows === member.y + member.rows);
  const left = peers.filter(peer => peer.x + peer.cols <= member.x).sort((a, b) => b.x + b.cols - a.x - a.cols)[0];
  const right = peers.filter(peer => peer.x >= member.x + member.cols).sort((a, b) => a.x - b.x)[0];
  return direction < 0 ? left ?? right : right ?? left;
}

/** Schedule in cast order. Every actor has its own seed, delay and sleep deadline. */
export function stepIdle(previous: IdleSchedule, cast: readonly IdleMember[], tick: number, session: string, motion: boolean): IdleSchedule {
  const awake = new Map<string, IdleClock>();
  if (!motion) return awake;
  const eligible = new Set(cast.filter(member => member.idle && !member.engaged).map(member => member.id));
  const sleepLimit = Math.max(0, cast.length - (cast.length >= 4 ? 2 : 1));
  let sleeping = 0;
  for (const {id} of cast) {
    if (!eligible.has(id)) continue;
    let clock = previous.get(id) ?? idleClock(id, tick, critterSeed(`${session}:${id}:${tick}`));
    const beat = clock.beat;
    if (beat && (tick >= beat.until || beat.peer && !eligible.has(beat.peer) || beat.sleeping && sleeping === sleepLimit)) {
      const {random: seed, next, sleepAt} = clock;
      clock = beat.sleeping ? idleClock(id, tick, seed) : {random: seed, next, sleepAt};
    }
    if (clock.beat?.sleeping) sleeping++;
    awake.set(id, clock);
  }
  for (const member of cast) {
    const clock = awake.get(member.id);
    if (!clock || clock.beat) continue;
    const {id} = member;
    const value = random(clock.random), direction: -1 | 1 = value >>> 31 ? 1 : -1;
    if (tick >= clock.sleepAt && sleeping < sleepLimit) {
      const until = tick + 160 + value % 73;
      awake.set(id, {...clock, random: value, next: until, beat: {pose: temperament(id).sleep, since: tick, until, sleeping: true}});
      sleeping++;
      continue;
    }
    if (tick < clock.next) continue;
    const choice = choices[(value >>> 16) % choices.length]!;
    const social = choice === 'glance' || choice === 'nudge' || choice === 'sing';
    const near = social ? neighbor(member, cast, direction) : undefined;
    const peer = near && awake.get(near.id);
    const partner = peer && !peer.beat && near;
    const variants = choice === 'signature' && Object.hasOwn(signatures, id) ? signatures[id] : undefined;
    const signature = variants?.[random(value) % variants.length];
    const pose = choice === 'fidget' || choice === 'signature' ? signature ?? temperament(id).fidget : social && !partner ? 'lookAround' : choice;
    const until = tick + (choice === 'signature' ? poseDuration(pose) : lengths[choice]);
    const next = until + 8 + (random(value) % 27);
    const beat = {pose, since: tick, until, ...(partner && {peer: partner.id}), ...(choice === 'walking' && {direction})};
    awake.set(id, {...clock, random: value, next, beat});
    if (peer && partner && choice !== 'glance') {
      awake.set(partner.id, {...peer, next: Math.max(next, peer.next), beat: {
        pose: choice === 'sing' ? 'sing' : 'surprised', since: tick + (choice === 'nudge' ? 3 : 0), until, peer: id,
      }});
    }
  }
  return awake;
}

/** Share the gap between neighbors, even if both choose to walk at the same time. */
export function idleWalkOffset(box: CritterBox, obstacles: readonly CritterBox[], cols: number, beat: IdleBeat, tick: number): number {
  if (!beat.direction) return 0;
  let left = box.x, right = cols - box.x - box.cols;
  for (const other of obstacles) {
    if (other.id === box.id) continue;
    if (other.x + other.cols <= box.x) left = Math.min(left, Math.floor((box.x - other.x - other.cols) / 2));
    else if (other.x >= box.x + box.cols) right = Math.min(right, Math.floor((other.x - box.x - box.cols) / 2));
    else return 0;
  }
  const distance = beat.direction < 0 ? -left || right : right || -left;
  const phase = (tick - beat.since) / Math.max(1, beat.until - beat.since - 1);
  const progress = Math.max(0, 1 - Math.abs(2 * phase - 1));
  const steps = Math.round(Math.min(6, Math.abs(distance)) * progress);
  return steps === 0 ? 0 : Math.sign(distance) * steps;
}
