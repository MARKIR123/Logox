import {imageGraphics, type EncodeSpec} from '../terminal/image-graphics.js';
import type {UiSettings} from '../../config/ui-settings.js';
import {parseHex} from '../terminal/image-raster.js';
import type {DecodedImage} from '../terminal/image-source.js';
import type {Placed, SideSegment} from '../terminal/terminal-plane.js';
import type {Pose} from './director.js';
import {actorTop, footInset, spriteTop, stackSink, stageEdge, type ActorView, type StageFrame, type StageGeometry, type StageShadow} from './layout.js';
import {renderStage, spriteBackground, stagePalette, type PixelGrid, type PlaceIcon, type SpritePixels} from './render-halfblock.js';

export function theaterUsesSixel(graphics: UiSettings['theaterGraphics']): boolean {
  if (process.env['LOGOX_THEATER_GRAPHICS'] === 'halfblock' || graphics === 'halfblock') return false;
  return graphics === 'sixel' || imageGraphics.active && imageGraphics.cellMeasured;
}

type Sprite = ReturnType<SpritePixels>;
type Facing = ActorView['facing'];
type Views = Partial<Record<Facing, DecodedImage>>;
interface Assets {
  readonly bySprite: WeakMap<Sprite, Views>;
  readonly byPixels: Map<string, Views>;
}
const sources = new WeakMap<object, Map<string | undefined, Assets>>();

// The director's frame is a clock tick. Looping and held frames must share the same DecodedImage
// even when the art provider returns a fresh array: imageGraphics keys the encoding by image identity.
function imageFor(source: object, sprite: Sprite, facing: Facing, background: string | undefined, internPixels = true): DecodedImage {
  let backgrounds = sources.get(source);
  if (!backgrounds) sources.set(source, backgrounds = new Map());
  let assets = backgrounds.get(background);
  if (!assets) {
    assets = {bySprite: new WeakMap(), byPixels: new Map()};
    backgrounds.set(background, assets);
  }
  const {width, height} = sprite;
  let views = assets.bySprite.get(sprite);
  if (!views) {
    if (internPixels) {
      const key = width + 'x' + height + ':' + sprite.pixels.join(',');
      views = assets.byPixels.get(key) ?? {};
      assets.byPixels.set(key, views);
    } else views = {};
    assets.bySprite.set(sprite, views);
  }
  const known = views[facing];
  if (known) return known;
  const data = new Uint8Array(width * height * 4);
  const colors = new Map<string, ReturnType<typeof parseHex>>();
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = sprite.pixels[y * width + (facing === 1 ? x : width - 1 - x)] ?? background;
    if (!color) continue;
    let rgb = colors.get(color);
    if (!rgb) {rgb = parseHex(color); colors.set(color, rgb);}
    data.set([rgb.r, rgb.g, rgb.b, 255], (y * width + x) * 4);
  }
  const raster = {width, height, data};
  return views[facing] = {width, height, format: 'png', raster, mip: raster};
}

/** Collects composed art and the icons accepted by the shared label layout. The art catalogue owns the raster cache. */
export function critterSixels(frame: StageFrame, geometry: StageGeometry, catalogue: object, background: string): {
  readonly sprites: Placed[]; readonly placeIcon: PlaceIcon;
} {
  const sprites: Placed[] = [];
  const scale = geometry.pixelScale;
  if (scale === undefined) return {sprites, placeIcon() {}};
  const add = (id: string, x: number, y: number, bitmap: PixelGrid, zoom: number, topPadding: number, facing: Facing = 1, leftPadding = 0) => {
    const outWidth = bitmap.width * zoom, outHeight = bitmap.height * zoom;
    const cols = Math.ceil((outWidth + leftPadding) / geometry.cell.width), rows = Math.ceil((topPadding + outHeight) / geometry.cell.height);
    if (x < 0 || y < 0 || x + cols > geometry.cols || y + rows > stageEdge(geometry)) return;
    // Plate bitmaps already have a bounded cache. A transient status should not live in the art catalogue forever.
    const image = imageFor(catalogue, bitmap, facing, undefined, !id.startsWith('critter-icon:plate:'));
    sprites.push({id, x, y, cols, rows, spec: {image, crop: {x: 0, y: 0, width: image.width, height: image.height},
      outWidth, outHeight, bg: background, transparent: true, topPadding, ...(leftPadding && {leftPadding})}});
  };
  const shadow = (spot: StageShadow) => add('critter-shadow:' + spot.id, spot.x, spot.y, spot.sprite, 1, spot.topPadding);
  for (const spot of frame.shadows ?? []) if (!spot.onActor) shadow(spot);
  for (const actor of [...frame.helpers ?? [], ...frame.actors]) if (actor.sprite) {
    const pad = geometry.spriteCells(actor.art).rows * geometry.cell.height - actor.sprite.height * scale - footInset(geometry);
    const drop = pad + stackSink(geometry, actor, frame.actors), cellH = geometry.cell.height;
    add('critter:' + actor.id, actor.x, actorTop(geometry, actor) + Math.floor(drop / cellH), actor.sprite, scale, drop % cellH, actor.facing);
    for (const spot of frame.shadows ?? []) if (spot.onActor === actor.id) shadow(spot);
  }
  return {sprites, placeIcon(id, x, y, bitmap) {
    const cell = geometry.cell;
    add('critter-icon:' + id, Math.floor(x / cell.width), Math.floor(y / cell.height), bitmap, scale,
      y % cell.height, 1, x % cell.width);
  }};
}

function spriteSpec(image: DecodedImage, cols: number, rows: number, cell: StageGeometry['cell'], bg: string, transparent: boolean): EncodeSpec {
  return {image, crop: {x: 0, y: 0, width: image.width, height: image.height},
    outWidth: cols * cell.width, outHeight: rows * cell.height, bg, ...(transparent && {transparent})};
}

export function sixelSprites(frame: StageFrame, geometry: StageGeometry, origin: {readonly x: number; readonly y: number},
  background: string, pixels: SpritePixels): Placed[] {
  const sprites: Placed[] = [];
  const colors = stagePalette(background);
  const transparent = geometry.size === 'perch';
  for (const actor of frame.actors) {
    const box = geometry.spriteCells(actor.art);
    const x = Math.max(0, actor.x), top = spriteTop(geometry, actor.art), y = Math.max(1, top);
    const cols = Math.min(geometry.cols, actor.x + box.cols) - x, rows = stageEdge(geometry) - y;
    if (cols <= 0 || rows <= 0) continue;
    const bg = spriteBackground(frame, actor.id, colors);
    const image = imageFor(pixels, pixels(actor.art, actor.pose, actor.frame), actor.facing, transparent ? undefined : bg);
    const spec = spriteSpec(image, cols, rows, geometry.cell, bg, transparent);
    const crop = {x: (x - actor.x) * image.width / box.cols, y: (y - top) * image.height / box.rows,
      width: cols * image.width / box.cols, height: rows * image.height / box.rows};
    sprites.push({id: `theater:${actor.id}:${actor.pose}:${actor.frame}`, x: origin.x + x, y: origin.y + y, cols, rows, spec: {...spec, crop}});
  }
  return sprites;
}

export function renderSixel(frame: StageFrame, geometry: StageGeometry, origin: {readonly x: number; readonly y: number},
  background: string, pixels: SpritePixels): {readonly lines: (readonly SideSegment[])[]; readonly sprites: Placed[]} {
  return {lines: renderStage(frame, geometry, stagePalette(background)), sprites: sixelSprites(frame, geometry, origin, background, pixels)};
}

const warming = new Map<string, EncodeSpec>();
let unsubscribe: (() => void) | undefined;
function warmNext(): void {
  for (const [key, spec] of warming) {
    if (imageGraphics.encoded(spec, 'theater') === undefined) return;
    warming.delete(key);
  }
  unsubscribe?.();
  unsubscribe = undefined;
}

/** Bind pixels to this size just as for renderSixel. The art catalogue supplies the pose lengths and the layout supplies
 * the cell footprint. Feed both facings to the latest-wins lane one at a time so it cannot discard the middle frames. */
export function prewarmSprites(arts: readonly string[], size: StageGeometry['size'], cell: StageGeometry['cell'], background: string,
  pixels: SpritePixels, spriteCells: StageGeometry['spriteCells'],
  poseLengths: (art: string, size: StageGeometry['size']) => Readonly<Partial<Record<Pose, number>>>): void {
  const colors = stagePalette(background);
  const transparent = size === 'perch';
  for (const bg of new Set(transparent ? [background] : [colors.stage, colors.light])) for (const art of arts) {
    const {cols, rows} = spriteCells(art);
    if (cols <= 0 || rows <= 0) continue;
    const poses = poseLengths(art, size);
    for (const pose of Object.keys(poses) as Pose[]) for (let frame = 0; frame < poses[pose]!; frame++) {
      const sprite = pixels(art, pose, frame);
      for (const facing of [1, -1] as const) {
        const spec = spriteSpec(imageFor(pixels, sprite, facing, transparent ? undefined : bg), cols, rows, cell, bg, transparent);
        if (imageGraphics.cached(spec) === undefined) warming.set(imageGraphics.keyOf(spec), spec);
      }
    }
  }
  unsubscribe ??= imageGraphics.subscribe(warmNext);
  warmNext();
}
