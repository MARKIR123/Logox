import {DIRECTOR_ID} from '../../runtime/director-id.js';
import type {Pose, StageActor} from './director.js';

export interface StageGeometry {
  readonly cols: number;
  readonly rows: number;
  readonly size: 'mini' | 'full';
  readonly cell: {readonly width: number; readonly height: number};
  readonly spriteCells: (art: string) => {readonly cols: number; readonly rows: number};
}

export interface ActorView {
  readonly id: string;
  readonly art: string;
  readonly color: string;
  readonly pose: Pose;
  readonly frame: number;
  readonly x: number;
  readonly facing: 1 | -1;
  readonly mark?: '!' | 'check' | 'cross' | 'wave';
  readonly bubble?: string;
}

export interface StageProp {
  readonly kind: 'card' | 'letter' | 'helper';
  readonly x: number;
  readonly y: number;
  readonly color: string;
  /** Additional helpers represented by the final visible helper's +N label. */
  readonly overflow?: number;
}

export interface StageFrame {
  readonly actors: readonly ActorView[];
  readonly spotlight?: {readonly actor: string; readonly x: number; readonly width: number};
  readonly nameplate?: {readonly actor: string; readonly text: string};
  readonly props: readonly StageProp[];
  readonly hidden: number;
  readonly caption?: string;
}

const SLOT_GAP = 2;
const DIRECTOR_COLUMN = 0.45;

export const THEATER_STRIP_ROWS = 8;
export const THEATER_IDLE_MS = 8000;

export function stageEdge(geometry: StageGeometry): number {
  return geometry.rows - 1;
}

export function spriteTop(geometry: StageGeometry, art: string): number {
  return stageEdge(geometry) - geometry.spriteCells(art).rows;
}

export function theaterRows({setting, screenRows, cols, rosterCols, active, idleSince, now, full, timelineHeight = screenRows}: {
  setting: 'auto' | 'always' | 'off'; screenRows: number; cols: number; rosterCols: number;
  active: boolean; idleSince?: number; now: number; full: boolean; timelineHeight?: number;
}): number {
  if (setting === 'off' || cols < 1 || timelineHeight < 2) return 0;
  if (full) return timelineHeight;
  if (screenRows < 30 || cols < rosterCols || timelineHeight < THEATER_STRIP_ROWS) return 0;
  if (setting === 'auto' && !active && (idleSince === undefined || now - idleSince >= THEATER_IDLE_MS)) return 0;
  return THEATER_STRIP_ROWS;
}

export function slots(roster: readonly StageActor[], geometry: StageGeometry): {readonly placed: Readonly<Record<string, number>>; readonly hidden: number} {
  const fitting = roster.map(actor => ({id: actor.id, ...geometry.spriteCells(actor.art)}))
    .filter(sprite => sprite.cols > 0 && sprite.cols <= geometry.cols && sprite.rows > 0 && sprite.rows < stageEdge(geometry));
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
    return x >= actor.x && x < actor.x + sprite.cols && y >= spriteTop(geometry, actor.art);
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
