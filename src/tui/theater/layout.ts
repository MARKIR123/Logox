import {DIRECTOR_ID} from '../../runtime/director-id.js';
import type {UiSettings} from '../../config/ui-settings.js';
import type {CritterSymbolArt} from './critter-art.js';
import type {Pose, StageActor} from './director.js';
import type {CritterGrid} from './critter.js';
import type {SymbolFrame} from './critter-symbols.js';

export interface StageGeometry {
  readonly cols: number;
  readonly rows: number;
  readonly size: 'perch' | 'full';
  readonly cell: {readonly width: number; readonly height: number};
  readonly pixelScale?: number;
  readonly composerLedge?: true;
  readonly spriteCells: (art: string) => {readonly cols: number; readonly rows: number};
  readonly helperArt?: string;
}

export interface ActorView {
  readonly id: string;
  readonly art: string;
  readonly color: string;
  readonly pose: Pose;
  readonly frame: number;
  readonly x: number;
  readonly y?: number;
  readonly facing: 1 | -1;
  readonly mark?: '!' | 'check' | 'cross';
  readonly bubble?: string;
  readonly sprite?: CritterGrid;
  readonly symbol?: CritterSymbolArt;
  readonly symbolFrames?: readonly SymbolFrame[];
  readonly plateColor?: string;
}

export interface StageProp {
  readonly kind: 'card' | 'letter' | 'helper' | 'overflow';
  readonly x: number;
  readonly y: number;
  readonly color: string;
  /** Additional helpers represented by the final visible helper's +N label. */
  readonly overflow?: number;
  readonly worker?: {readonly ref: string; readonly exit?: WorkerExit};
}

export interface WorkerExit {
  readonly ref: string;
  readonly x: number;
  readonly color: string;
  readonly since: number;
  readonly pose: 'automaDone' | 'automaFail';
}

export interface StageShadow {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly topPadding: number;
  readonly sprite: Pick<CritterGrid, 'width' | 'height' | 'pixels'>;
  readonly onActor?: string;
}

export interface StageFrame {
  readonly actors: readonly ActorView[];
  readonly spotlight?: {readonly actor: string; readonly x: number; readonly width: number};
  readonly nameplate?: {readonly actor: string; readonly text: string; readonly name?: string; readonly status?: string};
  readonly props: readonly StageProp[];
  readonly helpers?: readonly ActorView[];
  readonly shadows?: readonly StageShadow[];
  readonly symbolBackground?: string;
  readonly hidden: number;
  readonly caption?: string;
}

const SLOT_GAP = 2;
const DIRECTOR_COLUMN = 0.45;

const PERCH_MARGIN = 2;
export const THEATER_IDLE_MS = 8000;
/** Art pixels of depth below the center of the composer's hairline. */
export const PERCH_DEPTH = 1;

const sizeDivisors: Readonly<Record<UiSettings['theaterSize'], number>> = {small: 6, medium: 4, large: 3};

export function critterScale(cellHeight: number, preference: UiSettings['theaterSize'], size: StageGeometry['size']): number {
  return Math.max(1, Math.round(cellHeight / sizeDivisors[preference])) * (size === 'full' ? 2 : 1);
}

export function spriteFootprint({width, height}: {readonly width: number; readonly height: number},
  {size, cell, pixelScale}: Pick<StageGeometry, 'size' | 'cell' | 'pixelScale'>): {readonly cols: number; readonly rows: number} {
  if (pixelScale !== undefined) return {cols: Math.ceil(width * pixelScale / cell.width), rows: Math.ceil(height * pixelScale / cell.height)};
  return size === 'full' ? {cols: 2 * width, rows: height} : {cols: width, rows: Math.ceil(height / 2)};
}

/** The body ends inside the hairline cell, leaving room for its shadow and the input below. */
export function footInset(geometry: Pick<StageGeometry, 'cell' | 'pixelScale' | 'composerLedge'>): number {
  if (!geometry.composerLedge || geometry.pixelScale === undefined) return 0;
  const height = geometry.cell.height;
  return Math.max(0, height - Math.floor(height / 2) - geometry.pixelScale * PERCH_DEPTH);
}

export function critterFootprint(art: {readonly width: number; readonly height: number},
  geometry: Pick<StageGeometry, 'size' | 'cell' | 'pixelScale' | 'composerLedge'>): {readonly cols: number; readonly rows: number} {
  const box = spriteFootprint(art, geometry);
  if (!geometry.composerLedge || geometry.pixelScale === undefined) return box;
  return {...box, rows: Math.ceil((art.height * geometry.pixelScale + footInset(geometry)) / geometry.cell.height)};
}

/** The critter directly below a stacked one: its top row meets this box's bottom row and the columns overlap. */
export function actorBelow(geometry: StageGeometry, actor: ActorView, actors: readonly ActorView[], skip?: string): ActorView | undefined {
  const box = geometry.spriteCells(actor.art), top = actorTop(geometry, actor);
  return actors.find(other => other.id !== actor.id && other.id !== skip && actorTop(geometry, other) === top + box.rows &&
    other.x < actor.x + box.cols && other.x + geometry.spriteCells(other.art).cols > actor.x);
}

/** Pixels from a sprite's cell box down to its first painted row, measured over the middle half where a rider stands. */
export function headroom(geometry: StageGeometry, actor: ActorView): number {
  const sprite = actor.sprite, scale = geometry.pixelScale;
  if (!sprite || scale === undefined) return 0;
  const pad = geometry.spriteCells(actor.art).rows * geometry.cell.height - sprite.height * scale - footInset(geometry);
  const from = Math.floor(sprite.width / 4), to = Math.ceil(sprite.width * 3 / 4);
  let head = sprite.height;
  for (let row = 0; row < sprite.height && head === sprite.height; row++) {
    for (let col = from; col < to; col++) if (sprite.pixels[row * sprite.width + col]) {head = row; break;}
  }
  return pad + (head === sprite.height ? 0 : head) * scale;
}

/** Rows snap to whole cells, so a stacked critter would float above the one it stands on; this many pixels drop its feet onto
 * that critter's head (sinking one art pixel, as on the perch). Piles add up from the bottom. */
export function stackSink(geometry: StageGeometry, actor: ActorView, actors: readonly ActorView[], depth = 0): number {
  const scale = geometry.pixelScale;
  if (scale === undefined || depth > 4) return 0;
  const lower = actorBelow(geometry, actor, actors);
  if (!lower?.sprite) return 0;
  return Math.max(0, stackSink(geometry, lower, actors, depth + 1) + footInset(geometry) + headroom(geometry, lower) + scale * PERCH_DEPTH);
}

export function stageEdge(geometry: StageGeometry): number {
  return geometry.rows - 1;
}

export function spriteTop(geometry: StageGeometry, art: string): number {
  return stageEdge(geometry) - geometry.spriteCells(art).rows;
}

export function actorTop(geometry: StageGeometry, actor: ActorView): number {
  return actor.y ?? spriteTop(geometry, actor.art);
}

export function theaterVisible(setting: 'auto' | 'always' | 'off', active: boolean, idleSince: number | undefined, now: number): boolean {
  return setting === 'always' || setting === 'auto' && (active || idleSince !== undefined && now - idleSince < THEATER_IDLE_MS);
}

/**
 * The critters always stand on the composer's hairline (`composerBorder`), whatever Ink docks between it and the timeline (menu,
 * pending list, activity strip): they may cover docked rows, and the plane restores those from what Ink drew.
 */
export function perchLayout(roster: readonly StageActor[], geometry: StageGeometry, screenRows: number,
  composerBorder: number | undefined): {readonly x: number; readonly y: number; readonly right: number} | undefined {
  const rowsAboveBorder = stageEdge(geometry) - (geometry.composerLedge ? 1 : 0);
  if (screenRows < 30 || composerBorder === undefined || composerBorder < rowsAboveBorder || !roster.length) return undefined;
  const {placed, hidden} = slots(roster, geometry);
  if (hidden) return undefined;
  return {x: Math.min(...Object.values(placed)), y: composerBorder - rowsAboveBorder, right: geometry.cols - PERCH_MARGIN};
}

export function slots(roster: readonly StageActor[], geometry: StageGeometry): {readonly placed: Readonly<Record<string, number>>; readonly hidden: number} {
  const fitting = roster.map(actor => ({id: actor.id, ...geometry.spriteCells(actor.art)}))
    .filter(sprite => sprite.cols > 0 && sprite.cols <= geometry.cols && sprite.rows > 0 && sprite.rows < stageEdge(geometry));
  if (geometry.size === 'perch') {
    const ordered = fitting.reduce<typeof fitting>((cast, sprite, index) => {
      if (index % 2) cast.unshift(sprite);
      else cast.push(sprite);
      return cast;
    }, []);
    const width = ordered.reduce((columns, sprite) => columns + sprite.cols, Math.max(0, ordered.length - 1) * SLOT_GAP);
    let x = geometry.cols - PERCH_MARGIN - width;
    if (x < 0) return {placed: {}, hidden: roster.length};
    const entries = ordered.map(({id, cols}): [string, number] => {
      const left = x;
      x += cols + SLOT_GAP;
      return [id, left];
    });
    return {placed: Object.fromEntries(entries), hidden: roster.length - entries.length};
  }
  const anchor = fitting.find(sprite => sprite.id === DIRECTOR_ID) ?? fitting[0];
  if (!anchor) return {placed: {}, hidden: roster.length};

  const x = Math.min(Math.round(geometry.cols * DIRECTOR_COLUMN), geometry.cols - anchor.cols);
  const entries: Array<[string, number]> = [[anchor.id, x]];
  let leftEdge = x;
  let rightEdge = x + anchor.cols;
  let preferLeft = true;
  for (const sprite of fitting) {
    if (sprite === anchor) continue;
    const left = leftEdge - SLOT_GAP - sprite.cols;
    const right = rightEdge + SLOT_GAP;
    const fitsRight = right + sprite.cols <= geometry.cols;
    if (left >= 0 && (preferLeft || !fitsRight)) {
      entries.push([sprite.id, left]);
      leftEdge = left;
    } else if (fitsRight) {
      entries.push([sprite.id, right]);
      rightEdge = right + sprite.cols;
    }
    preferLeft = !preferLeft;
  }
  return {placed: Object.fromEntries(entries), hidden: roster.length - entries.length};
}

export function hitActor(frame: StageFrame, geometry: StageGeometry, x: number, y: number): string | undefined {
  if (x < 0 || x >= geometry.cols || y < 1 || y >= stageEdge(geometry)) return undefined;
  return frame.actors.findLast(actor => {
    const sprite = geometry.spriteCells(actor.art);
    const top = actorTop(geometry, actor) + Math.floor(stackSink(geometry, actor, frame.actors) / geometry.cell.height);
    return x >= actor.x && x < actor.x + sprite.cols && y >= top && y < top + sprite.rows;
  })?.id;
}

export const BUBBLES: Readonly<Record<'think' | 'assign' | 'handoff' | 'accept-done' | 'accept-redo' | 'curtain', readonly string[]>> = {
  think: ['Let me read the scene.', 'A moment to consider.', 'The stage is set.'],
  assign: ['This scene is yours.', 'Here are your parts.', 'We begin with these.'],
  handoff: ['Here is your part.', 'The light is yours.', 'Over to you.'],
  'accept-done': ['That will do.', 'The scene holds.', 'Well played.'],
  'accept-redo': ['Once more, before the curtain.', 'Take it from the top.', 'This needs another pass.'],
  curtain: ['Curtain.', 'This act is complete.', 'We leave it there.'],
};
