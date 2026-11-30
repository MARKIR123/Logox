import {DIRECTOR_ID} from '../../runtime/director-id.js';
import {defaultPart, partSlots, type CritterArt, type CritterSymbol, type PartSlot} from './critter-art.js';
import type {ActorFact, Cue, Pose} from './director.js';

type Eye = 'open' | 'half' | 'closed' | 'happy' | 'wide' | 'squint' | 'lookL' | 'lookR';
type Look = Extract<Eye, 'lookL' | 'lookR'>;
type Variants = Partial<Record<PartSlot, string | readonly string[]>>;
interface Frame {
  readonly ticks: number;
  readonly parts?: Variants;
  readonly dx?: number;
  readonly dy?: number;
  readonly bodyDx?: number;
  readonly lift?: number;
  readonly symbol?: CritterSymbol;
}
interface Recipe {readonly loop: boolean; readonly frames: readonly Frame[]}

const recipeDefaults: Partial<Record<PartSlot, string>> = {prop: 'work'};

/** Non-looping gestures return to idle after the last frame. A one-frame loop holds a pose. */
const recipes = {
  idle: {loop: true, frames: [{ticks: 7}, {ticks: 6, dy: -1}]},
  lookAround: {loop: false, frames: [{ticks: 5, parts: {eyes: 'lookL'}}, {ticks: 6, parts: {eyes: 'lookR'}}]},
  stretch: {loop: false, frames: [{ticks: 4, parts: {eyes: 'half'}},
    {ticks: 8, dy: -1, parts: {eyes: 'happy', armL: ['stretch', 'up'], armR: ['stretch', 'up']}}]},
  yawn: {loop: false, frames: [{ticks: 9, parts: {eyes: 'closed', mouth: ['yawn', 'sad'], armL: 'front'}},
    {ticks: 4, parts: {eyes: 'half'}}]},
  hop: {loop: false, frames: [{ticks: 2, dy: 1, parts: {legs: 'crouch'}},
    {ticks: 2, lift: 1, parts: {legs: ['hop', 'tuck'], eyes: 'wide'}}, {ticks: 2, lift: 2, parts: {legs: ['hop', 'tuck'], eyes: 'happy'}},
    {ticks: 2, lift: 1, parts: {legs: ['hop', 'tuck']}}, {ticks: 2, dy: 1, parts: {legs: 'crouch'}}]},
  sit: {loop: true, frames: [{ticks: 13, dy: 1, parts: {legs: ['sit', 'crouch']}}]},
  twirl: {loop: false, frames: [{ticks: 4, parts: {armR: 'front'}},
    {ticks: 5, parts: {armR: 'up', prop: 'work2', eyes: 'happy'}}, {ticks: 4, parts: {armR: 'front'}}]},
  tinker: {loop: false, frames: [{ticks: 4, parts: {armR: 'write1', eyes: 'squint'}},
    {ticks: 5, parts: {armR: 'write2', prop: 'work2', eyes: 'squint'}}, {ticks: 4, parts: {armR: 'write1'}}]},
  paintAir: {loop: false, frames: [{ticks: 4, parts: {armR: 'front'}},
    {ticks: 5, parts: {armR: 'up', prop: 'work2', eyes: 'happy'}, symbol: 'spark'}, {ticks: 4, parts: {armR: 'front'}}]},
  inspect: {loop: false, frames: [{ticks: 4, parts: {armR: 'front', eyes: 'lookR'}},
    {ticks: 8, parts: {armR: 'up', prop: 'work2', eyes: 'squint'}}]},
  glance: {loop: true, frames: [{ticks: 6, parts: {eyes: 'open'}}]},
  nudge: {loop: false, frames: [{ticks: 3, parts: {armL: 'front'}},
    {ticks: 4, bodyDx: 1, parts: {armL: 'up', eyes: 'happy'}}, {ticks: 4, parts: {armL: 'front'}}]},
  sing: {loop: true, frames: [{ticks: 4, parts: {eyes: 'happy', mouth: ['yawn', 'smile']}, symbol: 'note'},
    {ticks: 4, dy: -1, parts: {eyes: 'closed', mouth: 'smile'}, symbol: 'note'}]},
  think: {loop: true, frames: [{ticks: 9, parts: {eyes: 'squint', armL: 'front'}, symbol: 'question'}, {ticks: 5, parts: {armL: 'front'}}]},
  readAlong: {loop: true, frames: [{ticks: 4, parts: {eyes: 'lookL', armL: 'front'}}, {ticks: 4, parts: {eyes: 'lookR', armL: 'front'}}]},
  write: {loop: true, frames: [{ticks: 2, parts: {armR: 'write1'}}, {ticks: 2, dy: -1, parts: {armR: 'write2'}}]},
  type: {loop: true, frames: [{ticks: 2, parts: {armL: 'front', armR: 'write1', prop: 'keyboard'}}, {ticks: 2, parts: {armL: 'write2', armR: 'front', prop: 'keyboard'}}]},
  read: {loop: true, frames: [{ticks: 7, parts: {armL: 'front', armR: 'front', eyes: 'lookL', prop: 'book'}}, {ticks: 7, parts: {armL: 'front', armR: 'front', eyes: 'lookR', prop: 'book'}}]},
  letter: {loop: true, frames: [{ticks: 3, parts: {armR: 'up', prop: 'letter'}, symbol: 'note'}, {ticks: 3, parts: {armR: 'front', prop: 'letter'}, symbol: 'note'}]},
  report: {loop: true, frames: [{ticks: 5, parts: {armR: 'front', prop: 'report'}, symbol: 'note'}]},
  salute: {loop: true, frames: [{ticks: 5, parts: {armL: 'up', eyes: 'happy'}}, {ticks: 5, dy: 1, parts: {eyes: 'closed', legs: 'crouch'}}]},
  happy: {loop: true, frames: [{ticks: 4, dy: 1, parts: {eyes: 'happy', legs: 'crouch', mouth: 'smile'}, symbol: 'spark'},
    {ticks: 4, dy: -1, parts: {eyes: 'happy', mouth: 'smile'}, symbol: 'heart'}]},
  worry: {loop: true, frames: [{ticks: 5, parts: {eyes: 'wide', mouth: 'sad'}, symbol: 'sweat'}, {ticks: 5, parts: {eyes: 'squint', mouth: 'sad'}}]},
  faint: {loop: true, frames: [{ticks: 3, dx: -1, dy: 1, parts: {eyes: 'closed', mouth: 'sad', legs: 'tuck'}, symbol: 'spark'},
    {ticks: 5, dy: 1, parts: {eyes: 'closed', mouth: 'sad', legs: 'tuck'}, symbol: 'cross'}]},
  wave: {loop: true, frames: [
    {ticks: 3, parts: {armL: ['wave1', 'wave2', 'up'], eyes: 'wide'}, symbol: 'exclaim'},
    {ticks: 2, bodyDx: 1, parts: {armL: ['wave2', 'wave1', 'up'], eyes: 'wide'}, symbol: 'exclaim'},
  ]},
  doze: {loop: true, frames: [{ticks: 9, dy: 1, parts: {eyes: 'closed', legs: 'crouch'}, symbol: 'z'},
    {ticks: 7, parts: {eyes: 'half', legs: ['sit', 'crouch']}, symbol: 'z'}]},
  sleepCurl: {loop: true, frames: [{ticks: 14, dy: 1, parts: {body: ['curl', 'base'], eyes: 'closed', legs: ['sit', 'tuck']}, symbol: 'z'},
    {ticks: 9, dy: 1, parts: {body: ['curl', 'base'], eyes: 'closed', legs: ['sit', 'tuck']}, symbol: 'z'}]},
  sleepLean: {loop: true, frames: [{ticks: 13, dy: 1, bodyDx: 1, parts: {eyes: 'closed', armR: 'front', legs: ['sit', 'crouch']}, symbol: 'z'},
    {ticks: 8, dy: 1, bodyDx: 1, parts: {eyes: 'half', armR: 'front', legs: ['sit', 'crouch']}, symbol: 'z'}]},
  pet: {loop: false, frames: [{ticks: 4, dy: 1, parts: {eyes: 'happy', legs: 'crouch', mouth: 'smile'}, symbol: 'heart'},
    {ticks: 6, dy: -1, parts: {eyes: 'happy', armL: 'up', mouth: 'smile'}, symbol: 'heart'}]},
  carried: {loop: true, frames: [{ticks: 2, parts: {eyes: 'wide', legs: 'tuck'}},
    {ticks: 2, dx: 1, parts: {eyes: 'wide', legs: 'tuck'}}]},
  landing: {loop: false, frames: [{ticks: 1, dy: 1, parts: {legs: 'crouch'}}, {ticks: 1}]},
  balance: {loop: false, frames: [{ticks: 1, dx: -1, parts: {armL: 'up', armR: 'up'}}, {ticks: 1}]},
  surprised: {loop: true, frames: [{ticks: 1, parts: {eyes: 'wide', mouth: 'sad'}, symbol: 'exclaim'}]},
  walking: {loop: true, frames: [{ticks: 1, parts: {legs: 'walkA'}}, {ticks: 1, parts: {legs: 'walkB'}}]},
  plan: {loop: true, frames: [{ticks: 5, parts: {armL: 'front', armR: 'front', prop: 'blueprint'}, symbol: 'note'}]},
  compact: {loop: true, frames: [{ticks: 6, parts: {armR: 'up', prop: 'cloud'}, symbol: 'spark'}, {ticks: 5, parts: {armR: 'front', prop: 'cloud'}}]},
} satisfies Record<string, Recipe>;

export type CritterPose = keyof typeof recipes;
export interface CritterGrid {
  readonly width: number;
  readonly height: number;
  readonly pixels: readonly (string | null)[];
  readonly symbol?: CritterSymbol;
  readonly lift?: number;
}
export interface CritterOverlays {readonly motion?: boolean; readonly look?: Look; readonly blink?: Eye}
export const CRITTER_TICK_MS = 100;
export const PET_TICKS = 10;

function poseFrame(pose: CritterPose, tick: number, motion: boolean): Frame {
  const {loop, frames}: Recipe = recipes[pose];
  const length = frames.reduce((sum, frame) => sum + frame.ticks, 0);
  let offset = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  if (!loop && offset >= length) return poseFrame('idle', offset - length, motion);
  if (!motion) return frames[0]!;
  offset %= length;
  for (const frame of frames) {
    if (offset < frame.ticks) return frame;
    offset -= frame.ticks;
  }
  return frames[0]!;
}

export function composeCritter(art: CritterArt, pose: CritterPose, tick: number, overlays: CritterOverlays = {}): CritterGrid {
  const {width, height, palette, parts} = art;
  const frame = poseFrame(pose, tick, overlays.motion !== false);
  const lift = overlays.motion === false ? 0 : frame.lift ?? 0;
  const bodyDx = (pose === 'nudge' && overlays.look === 'lookL' ? -1 : 1) * (frame.bodyDx ?? 0);
  const pixels = new Array<string | null>(width * height).fill(null);
  const eyes = (overlays.motion !== false && overlays.blink) || (pose !== 'doze' && pose !== 'faint' && pose !== 'pet' && overlays.look);
  for (const slot of partSlots) {
    const variants = parts[slot];
    if (!variants) continue;
    const choice = pose === 'carried' && Object.hasOwn(variants, 'carried') ? 'carried'
      : (slot === 'eyes' && eyes) || frame.parts?.[slot];
    const variant = typeof choice === 'string' ? choice : choice?.find(name => Object.hasOwn(variants, name));
    const fallback = recipeDefaults[slot];
    const part = (variant && variants[variant]) || (fallback && variants[fallback]) || variants[defaultPart[slot]];
    if (!part) continue;
    const moves = slot !== 'legs' && overlays.motion !== false;
    const followsBody = slot === 'body' || slot === 'hat' || slot === 'eyes' || slot === 'mouth';
    const x0 = part.x + (moves ? (frame.dx ?? 0) + (followsBody ? bodyDx : 0) : 0);
    const y0 = part.y + (moves ? frame.dy ?? 0 : 0) - lift;
    for (const [y, row] of part.rows.entries()) for (const [x, glyph] of [...row].entries()) {
      const dx = x0 + x, dy = y0 + y;
      if (glyph !== '.' && dx >= 0 && dx < width && dy >= 0 && dy < height) pixels[dy * width + dx] = palette[glyph]!;
    }
  }
  return {width, height, pixels, ...(frame.symbol && {symbol: frame.symbol}), ...(lift && {lift})};
}

const poseMap: Readonly<Record<Pose, CritterPose>> = {
  idle: 'idle', walk: 'idle', 'work-read': 'read', 'work-write': 'write', 'work-run': 'type', 'work-browse': 'read',
  think: 'think', wave: 'wave', faint: 'faint', doze: 'worry', 'hold-report': 'report', bow: 'salute',
  'cane-raise': 'letter', nod: 'happy', shake: 'worry', curtain: 'salute',
};

export function critterPose(id: string, pose: Pose, cue: Cue | undefined, fact: ActorFact | undefined): CritterPose {
  if (pose === 'faint' || pose === 'wave') return pose;
  if (fact?.command === 'compact' && fact.status === 'running') return 'compact';
  if ((id === DIRECTOR_ID && (cue?.kind === 'assign' || cue?.kind === 'handoff')) || (cue?.kind === 'letter' && cue.from === id)) return 'letter';
  if (pose === 'think' && fact?.streaming) return 'readAlong';
  return poseMap[pose];
}

export function critterCommand(text: string): 'plan' | 'compact' | undefined {
  const command = text.trim().split(/\s+/, 1)[0];
  if (command === '/plan') return 'plan';
  if (command === '/compact') return 'compact';
}

export function lookAt(pointer: number | undefined, x: number, width: number): Look | undefined {
  return pointer === undefined ? undefined : pointer < x + width / 2 ? 'lookL' : 'lookR';
}

interface Blink {readonly start: number; readonly double: boolean; readonly seed: number}
const nextRandom = (seed: number): number => (Math.imul(seed, 1664525) + 1013904223) >>> 0;
function nextBlink(after: number, seed: number): Blink {
  const delay = nextRandom(seed), choice = nextRandom(delay);
  return {start: after + 20 + delay % 41, double: (choice >>> 28) < 4, seed: choice};
}
const singleEyes = ['half', 'closed', 'half'] as const;
const doubleEyes = [...singleEyes, undefined, ...singleEyes] as const;

export interface CritterClock {
  readonly pose: CritterPose;
  readonly since: number;
  readonly blink?: Blink;
  readonly eyes?: Eye;
}
export function stepCritter(previous: CritterClock | undefined, pose: CritterPose, tick: number, seed: number): CritterClock {
  const since = previous?.pose === pose ? previous.since : tick;
  if (pose !== 'idle') return {pose, since};
  let blink = previous?.blink ?? nextBlink(since, seed ^ since);
  let sequence = blink.double ? doubleEyes : singleEyes;
  while (tick >= blink.start + sequence.length) {
    blink = nextBlink(blink.start + sequence.length, blink.seed);
    sequence = blink.double ? doubleEyes : singleEyes;
  }
  const eyes = sequence[tick - blink.start];
  return {pose, since, blink, ...(eyes && {eyes})};
}
