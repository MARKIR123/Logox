import {DIRECTOR_ID} from '../../runtime/director-id.js';
import {mixHex} from '../appearance/colors.js';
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
  readonly propOnly?: true;
  readonly hide?: readonly PartSlot[];
  readonly opacity?: number;
}
interface Recipe {readonly loop: boolean; readonly frames: readonly Frame[]; readonly hold?: true}

const recipeDefaults: Partial<Record<PartSlot, string>> = {prop: 'work'};
const flinch = {ticks: 1, dy: 1, parts: {legs: 'crouch', eyes: 'wide'}} satisfies Frame;

/** Non-looping gestures return to idle after the last frame. A one-frame loop holds a pose. */
export const critterRecipes = {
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
  flinch: {loop: false, frames: [flinch]},
  poke: {loop: false, frames: [flinch,
    {ticks: 1, lift: 1, parts: {legs: ['hop', 'tuck'], eyes: 'wide'}},
    {ticks: 2, lift: 2, parts: {legs: ['hop', 'tuck'], eyes: 'happy'}},
    {ticks: 1, lift: 1, parts: {legs: ['hop', 'tuck'], eyes: 'happy'}},
    {ticks: 3, parts: {eyes: 'happy', mouth: 'smile'}}]},
  carried: {loop: true, frames: [{ticks: 2, parts: {eyes: 'wide', legs: 'tuck'}},
    {ticks: 2, dx: 1, parts: {eyes: 'wide', legs: 'tuck'}}]},
  landing: {loop: false, frames: [{ticks: 1, dy: 1, parts: {legs: 'crouch'}}, {ticks: 1}]},
  balance: {loop: false, frames: [{ticks: 1, dx: -1, parts: {armL: 'up', armR: 'up'}}, {ticks: 1}]},
  surprised: {loop: true, frames: [{ticks: 1, parts: {eyes: 'wide', mouth: 'sad'}, symbol: 'exclaim'}]},
  walking: {loop: true, frames: [{ticks: 1, parts: {legs: 'walkA'}}, {ticks: 1, parts: {legs: 'walkB'}}]},
  plan: {loop: true, frames: [{ticks: 5, parts: {armL: 'front', armR: 'front', prop: 'blueprint'}, symbol: 'note'}]},
  compact: {loop: true, frames: [{ticks: 6, parts: {armR: 'up', prop: 'cloud'}, symbol: 'spark'}, {ticks: 5, parts: {armR: 'front', prop: 'cloud'}}]},
  script: {loop: true, frames: [
    {ticks: 7, parts: {eyes: 'reading', armL: 'front', armR: 'front', prop: 'script1'}},
    {ticks: 4, dy: -1, parts: {eyes: 'reading', armL: 'front', armR: 'up', prop: 'script2'}, symbol: 'note'},
    {ticks: 4, dy: 1, parts: {eyes: 'closed', armL: 'front', armR: 'front', prop: 'script3'}},
    {ticks: 8, parts: {eyes: 'reading', armL: 'front', armR: 'front', prop: 'script3'}},
  ]},
  conduct: {loop: true, frames: [
    {ticks: 4, parts: {armR: 'conduct1', prop: 'conduct1'}}, {ticks: 3, dy: 1, parts: {armR: 'conduct2', prop: 'conduct2'}},
    {ticks: 5, bodyDx: 1, parts: {armR: 'conduct3', prop: 'conduct3', eyes: 'happy'}, symbol: 'note'},
  ]},
  toast: {loop: false, frames: [
    {ticks: 5, parts: {armR: 'front', prop: 'cup1'}}, {ticks: 9, parts: {armR: 'up', prop: 'cup2', eyes: 'happy'}, symbol: 'spark'},
    {ticks: 4, parts: {armR: 'front', prop: 'cup1', mouth: 'smile'}},
  ]},
  bench: {loop: true, frames: [
    {ticks: 6, parts: {armR: 'up', prop: 'bench1', eyes: 'squint'}},
    {ticks: 2, dy: 1, parts: {armR: 'write1', prop: 'bench2', eyes: 'closed'}},
    {ticks: 4, dy: -1, parts: {armR: 'write2', prop: 'bench3', eyes: 'wide'}, symbol: 'spark'},
  ]},
  gear: {loop: true, frames: [
    {ticks: 7, parts: {hat: 'goggles-up', eyes: 'goggles-up', armR: 'front', prop: 'gear1'}},
    {ticks: 8, dy: -1, parts: {hat: 'goggles-up', eyes: 'goggles-up', armR: 'up', prop: 'gear2'}, symbol: 'question'},
  ]},
  toolbox: {loop: true, frames: [
    {ticks: 5, parts: {armL: 'front', armR: 'front', prop: 'toolbox1'}},
    {ticks: 6, dy: 1, parts: {armL: 'write1', armR: 'front', prop: 'toolbox2'}},
    {ticks: 6, parts: {armR: 'up', eyes: 'happy', prop: 'toolbox3'}, symbol: 'spark'},
  ]},
  easel: {loop: false, hold: true, frames: [
    {ticks: 5, parts: {armL: 'rest', prop: 'easel1'}},
    {ticks: 6, parts: {armL: 'up', eyes: 'lookR', prop: 'easel2'}},
    {ticks: 5, parts: {armL: 'write1', eyes: 'lookR', prop: 'easel3'}},
    {ticks: 5, parts: {armL: 'write2', eyes: 'lookR', prop: 'easel4'}},
    {ticks: 13, parts: {armL: 'up', eyes: 'happy', prop: 'easel5'}, symbol: 'spark'},
  ]},
  rose: {loop: false, frames: [
    {ticks: 7, parts: {hat: 'rose', armR: 'rose1', prop: 'rose1', eyes: 'happy'}, symbol: 'note'},
    {ticks: 8, parts: {hat: 'rose', armR: 'rose2', prop: 'rose2', eyes: 'happy'}},
  ]},
  frame: {loop: false, frames: [
    {ticks: 6, hide: ['prop'], parts: {armL: 'frame', armR: 'frame', eyes: 'lookL'}},
    {ticks: 8, bodyDx: 1, hide: ['prop'], parts: {armL: 'frame2', armR: 'frame2', eyes: 'squint'}, symbol: 'spark'},
  ]},
  ground: {loop: true, frames: [
    {ticks: 6, dy: 1, parts: {legs: 'crouch', eyes: 'lookR', prop: 'ground1'}},
    {ticks: 8, dy: 1, parts: {legs: 'crouch', eyes: 'squint', armR: 'front', prop: 'ground2'}},
  ]},
  notebook: {loop: true, frames: [
    {ticks: 5, parts: {armR: 'front', prop: 'notebook1'}}, {ticks: 4, parts: {armL: 'write1', prop: 'notebook2'}},
    {ticks: 8, parts: {armL: 'write2', prop: 'notebook3', eyes: 'squint'}},
  ]},
  monocle: {loop: false, frames: [
    {ticks: 5, parts: {armL: 'monocle', eyes: 'wide'}},
    {ticks: 8, bodyDx: -1, parts: {armL: 'monocle2', eyes: 'squint'}, symbol: 'question'},
    {ticks: 4, parts: {armL: 'monocle', eyes: 'open'}},
  ]},
  automaSpawn: {loop: false, frames: [
    {ticks: 3, propOnly: true, parts: {prop: 'spawn1'}},
    {ticks: 4, parts: {body: 'spawn2', legs: 'crouch', eyes: 'half', prop: 'spawn2'}},
    {ticks: 4, parts: {prop: 'spawn3', eyes: 'wide'}},
  ]},
  automaDone: {loop: false, frames: [
    {ticks: 5, parts: {prop: 'done1', eyes: 'happy'}, symbol: 'check'},
    {ticks: 4, lift: 1, parts: {prop: 'done2', eyes: 'happy'}, symbol: 'check'},
    {ticks: 4, propOnly: true, parts: {prop: 'done3'}},
  ]},
  automaFail: {loop: false, frames: [
    {ticks: 5, parts: {prop: 'fail1', eyes: 'wide', mouth: 'sad'}, symbol: 'cross'},
    {ticks: 5, opacity: 0.72, parts: {body: 'fail2', prop: 'fail2', eyes: 'closed', legs: 'crouch'}, symbol: 'cross'},
    {ticks: 4, opacity: 0.34, hide: ['mouth', 'legs', 'armL', 'armR'], parts: {body: 'fail3', eyes: 'fail3', prop: 'fail3'}},
  ]},
} satisfies Record<string, Recipe>;

export type CritterPose = keyof typeof critterRecipes;
export interface CritterGrid {
  readonly width: number;
  readonly height: number;
  readonly pixels: readonly (string | null)[];
  readonly symbol?: CritterSymbol;
  readonly lift?: number;
  readonly smoke?: true;
}
export interface CritterOverlays {readonly motion?: boolean; readonly look?: Look; readonly blink?: Eye; readonly background?: string}
export const CRITTER_TICK_MS = 100;
export const poseDuration = (pose: CritterPose): number => critterRecipes[pose].frames.reduce((sum, frame) => sum + frame.ticks, 0);

function poseFrame(pose: CritterPose, tick: number, motion: boolean): Frame {
  const {loop, frames, hold}: Recipe = critterRecipes[pose];
  const length = poseDuration(pose);
  let offset = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  if (!loop && offset >= length) return hold ? motion ? frames.at(-1)! : frames[0]! : poseFrame('idle', offset - length, motion);
  if (!motion) return frames[0]!;
  offset %= length;
  for (const frame of frames) {
    if (offset < frame.ticks) return frame;
    offset -= frame.ticks;
  }
  return frames[0]!;
}

const composedCache = new WeakMap<CritterArt, Map<string, CritterGrid>>();
const frameIds = new WeakMap<Frame, number>();
let nextFrameId = 1;
function frameIdOf(frame: Frame): number {
  let id = frameIds.get(frame);
  if (id === undefined) {id = nextFrameId++; frameIds.set(frame, id);}
  return id;
}

export function composeCritter(art: CritterArt, pose: CritterPose, tick: number, overlays: CritterOverlays = {}): CritterGrid {
  const {width, height, palette, parts} = art;
  const motion = overlays.motion !== false;
  const frame = poseFrame(pose, tick, motion);
  const bgKey = frame.opacity !== undefined && overlays.background !== undefined ? overlays.background : '';
  const eyes = (motion && overlays.blink) || (pose !== 'doze' && pose !== 'faint' && overlays.look) || '';
  const carried = pose === 'carried' ? 1 : 0;
  const nudgeLeft = pose === 'nudge' && overlays.look === 'lookL' ? 1 : 0;
  const cacheKey = `${frameIdOf(frame)}|${motion ? 1 : 0}|${carried}|${nudgeLeft}|${eyes}|${bgKey}`;
  let byKey = composedCache.get(art);
  if (!byKey) {byKey = new Map(); composedCache.set(art, byKey);}
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const colors = frame.opacity !== undefined && overlays.background !== undefined
    ? Object.fromEntries(Object.entries(palette).map(([glyph, color]) => [glyph, mixHex(color, overlays.background, frame.opacity)])) : palette;
  const lift = !motion ? 0 : frame.lift ?? 0;
  const bodyDx = (nudgeLeft ? -1 : 1) * (frame.bodyDx ?? 0);
  const pixels = new Array<string | null>(width * height).fill(null);
  for (const slot of partSlots) {
    if (frame.propOnly && slot !== 'prop' || frame.hide?.includes(slot)) continue;
    const variants = parts[slot];
    if (!variants) continue;
    const choice = pose === 'carried' && Object.hasOwn(variants, 'carried') ? 'carried'
      : (slot === 'eyes' && eyes) || frame.parts?.[slot];
    const variant = typeof choice === 'string' ? choice : choice?.find(name => Object.hasOwn(variants, name));
    const fallback = recipeDefaults[slot];
    const part = (variant && variants[variant]) || (fallback && variants[fallback]) || variants[defaultPart[slot]];
    if (!part) continue;
    const moves = slot !== 'legs' && motion;
    const followsBody = slot === 'body' || slot === 'hat' || slot === 'eyes' || slot === 'mouth';
    const x0 = part.x + (moves ? (frame.dx ?? 0) + (followsBody ? bodyDx : 0) : 0);
    const y0 = part.y + (moves ? frame.dy ?? 0 : 0) - lift;
    for (const [y, row] of part.rows.entries()) for (const [x, glyph] of [...row].entries()) {
      const dx = x0 + x, dy = y0 + y;
      if (glyph !== '.' && dx >= 0 && dx < width && dy >= 0 && dy < height) pixels[dy * width + dx] = colors[glyph]!;
    }
  }
  const result: CritterGrid = {width, height, pixels, ...(frame.symbol && {symbol: frame.symbol}), ...(lift && {lift}), ...(frame.propOnly && {smoke: true})};
  if (byKey.size >= 256) byKey.delete(byKey.keys().next().value!);
  byKey.set(cacheKey, result);
  return result;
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
  if (id === DIRECTOR_ID && (pose === 'work-read' || pose === 'work-browse' || cue?.kind === 'accept' && (pose === 'nod' || pose === 'shake'))) return 'script';
  const label = fact?.label ?? '';
  if (id === 'techne' && pose === 'work-run') return /\b(?:build|test|compile|check|lint|tsc|cargo|make)\b/i.test(label) || !label ? 'bench' : 'toolbox';
  if (id === 'kalon' && pose.startsWith('work-') && /\b(?:design|ui|ux|docs?|documentation|readme|styles?|css|specs?|mockup)\b|\.(?:tsx|jsx|svg|md)\b/i.test(label)) return 'easel';
  if (id === 'aletheia' && (pose === 'work-read' || pose === 'work-write' || pose === 'work-browse' || pose === 'think' && /review/i.test(label))) {
    return pose === 'work-browse' || /\b(?:search(?:ing)?|grep|glob|find)\b/i.test(label) ? 'ground' : 'notebook';
  }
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
