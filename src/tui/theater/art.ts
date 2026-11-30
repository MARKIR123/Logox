import {readFileSync} from 'node:fs';
import {z} from 'zod';
import type {Pose} from './director.js';

const colorSchema = z.string().regex(/^#[\da-f]{6}$/i);
const poseSchema = z.strictObject({loop: z.boolean(), frameMs: z.number().int().positive(), frames: z.array(z.array(z.string())).min(1)});
const sizeSchema = z.strictObject({width: z.number().int().positive(), height: z.number().int().positive(), poses: z.record(z.string(), poseSchema)});
const artSchema = z.strictObject({
  id: z.string(), palette: z.record(z.string().length(1).refine(character => character !== '.'), colorSchema),
  sizes: z.strictObject({tiny: sizeSchema, mini: sizeSchema, full: sizeSchema, perch: sizeSchema.optional()}),
});

export type Art = z.infer<typeof artSchema>;
export type ArtSize = keyof Art['sizes'];
interface Sprite {readonly width: number; readonly height: number; readonly pixels: readonly (string | null)[]}

const catalogue = new Map<string, Art>();
const frames = new WeakMap<Art, Map<string[][], Sprite[]>>();
const spriteHeights = new WeakMap<NonNullable<Art['sizes'][ArtSize]>, number>();

export function artSize(art: Art, size: ArtSize): NonNullable<Art['sizes'][ArtSize]> {
  return art.sizes[size] ?? art.sizes.mini;
}

/** The lowest opaque row of the idle art is the standing baseline for every pose. */
export function spriteHeight(art: Art, size: ArtSize): number {
  const sheet = artSize(art, size);
  const known = spriteHeights.get(sheet);
  if (known !== undefined) return known;
  const bottom = Math.max(...sheet.poses.idle!.frames.map(frame => frame.findLastIndex(row => /[^.]/.test(row))));
  const height = bottom >= 0 ? bottom + 1 : sheet.height;
  spriteHeights.set(sheet, height);
  return height;
}

export function loadArt(id: string, tint?: string): Art {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid theater art id');
  if (id === 'masked' && tint !== undefined) {
    const color = colorSchema.parse(tint).toLowerCase();
    const key = id + ':' + color;
    const cached = catalogue.get(key);
    if (cached) return cached;
    const base = loadArt(id);
    const art = {...base, palette: {...base.palette, c: color}};
    catalogue.set(key, art);
    return art;
  }
  const cached = catalogue.get(id);
  if (cached) return cached;
  const art = artSchema.parse(JSON.parse(readFileSync(new URL(`./art/${id}.json`, import.meta.url), 'utf8')));
  if (art.id !== id || id === 'masked' && !Object.hasOwn(art.palette, 'c')) throw new Error(`Invalid theater art: ${id}`);
  for (const size of Object.values(art.sizes)) {
    if (!size) continue;
    if (!size.poses.idle) throw new Error(`Theater art has no idle pose: ${id}`);
    for (const {frames} of Object.values(size.poses)) for (const frame of frames) {
      if (frame.length !== size.height || frame.some(row => row.length !== size.width ||
        row.split('').some(character => character !== '.' && !Object.hasOwn(art.palette, character)))) {
        throw new Error(`Invalid theater art frame: ${id}`);
      }
    }
  }
  catalogue.set(id, art);
  return art;
}

export function spriteFrame(art: Art, size: ArtSize, pose: Pose, index: number): Sprite {
  const {width, poses} = artSize(art, size);
  const height = spriteHeight(art, size);
  const animation = poses[pose] ?? poses.idle!;
  const tick = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  const frameIndex = animation.loop ? tick % animation.frames.length : Math.min(tick, animation.frames.length - 1);
  let byPose = frames.get(art);
  if (!byPose) frames.set(art, byPose = new Map());
  let sprites = byPose.get(animation.frames);
  if (!sprites) byPose.set(animation.frames, sprites = []);
  return sprites[frameIndex] ??= {width, height, pixels: animation.frames[frameIndex]!.slice(0, height).flatMap(row =>
    row.split('').map(character => character === '.' ? null : art.palette[character]!))};
}
