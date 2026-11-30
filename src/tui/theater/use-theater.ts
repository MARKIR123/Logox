import {useEffect, useInsertionEffect, useMemo, useRef, useState} from 'react';
import type {UiSettings} from '../../config/ui-settings.js';
import {palette} from '../appearance/theme.js';
import {imageGraphics} from '../terminal/image-graphics.js';
import type {PlaneBand} from '../terminal/terminal-plane.js';
import {loadArt, spriteFrame, spriteHeight, type Art, type ArtSize} from './art.js';
import {cueDuration, initialDirector, isIdleActor, stageFrame, stepDirector, type DirectorState, type Pose, type StageFacts, type StageReaction} from './director.js';
import {hitActor, slots, theaterRows, THEATER_IDLE_MS, THEATER_STRIP_ROWS, type StageFrame, type StageGeometry} from './layout.js';
import {renderHalfBlock, stagePalette, type SpritePixels} from './render-halfblock.js';
import {prewarmSprites, renderSixel} from './render-sixel.js';

interface TheaterInput {
  readonly sessionId: string;
  readonly facts: StageFacts;
  readonly enabled: boolean;
  readonly covered: boolean;
  readonly hovered: string | null;
  readonly cols: number;
  readonly screenRows: number;
  readonly timelineHeight: number;
  readonly setting: UiSettings['theater'];
  readonly graphics: UiSettings['theaterGraphics'];
}

interface Playback {
  readonly sessionId: string;
  facts: StageFacts;
  state: DirectorState;
  clock: number;
  pausedAt: number | undefined;
  pausedMs: number;
}

const artKey = (id: string, art: string): string => art === 'masked' ? `masked:${id}` : art;
const HALF_BLOCK_CELL = {width: 1, height: 2};
const MAX_FULL_SPRITE_ROWS = 18;
const TICK_MS = 80;

function spriteProvider(arts: ReadonlyMap<string, Art>, size: ArtSize, pixels: SpritePixels, cell: StageGeometry['cell'], maxRows: number, sixel: boolean) {
  const footprints = new Map<string, ReturnType<StageGeometry['spriteCells']>>();
  const lengths = new Map<string, Readonly<Partial<Record<Pose, number>>>>();
  for (const [id, art] of arts) {
    const {width, poses} = art.sizes[size];
    const height = spriteHeight(art, size);
    const mini = art.sizes.mini;
    const targetScale = sixel && size === 'full' && mini.width === width && mini.height === art.sizes[size].height ? 2 : 1;
    const scale = Math.min(targetScale, maxRows * cell.height / height);
    footprints.set(id, {cols: Math.ceil(width * scale / cell.width), rows: Math.min(maxRows, Math.ceil(height * scale / cell.height))});
    lengths.set(id, Object.fromEntries(Object.entries(poses).map(([pose, spec]) => [pose, spec.frames.length])));
  }
  return {size, pixels, spriteCells: (art: string) => footprints.get(art) ?? {cols: 0, rows: 0},
    poseLengths: (art: string) => lengths.get(art) ?? {}};
}

export function theaterUsesSixel(graphics: UiSettings['theaterGraphics']): boolean {
  if (process.env['LOGOX_THEATER_GRAPHICS'] === 'halfblock' || graphics === 'halfblock') return false;
  return graphics === 'sixel' || imageGraphics.active && imageGraphics.cellMeasured;
}

export function useTheater({sessionId, facts, enabled, covered, hovered, cols, screenRows, timelineHeight, setting, graphics}: TheaterInput) {
  const [fullSession, setFullSession] = useState<string>();
  const [reaction, setReaction] = useState<StageReaction & {sessionId: string}>();
  const [, updateIdle] = useState(0);
  const playback = useRef<Playback | undefined>(undefined);
  const painted = useRef<{frame: StageFrame; geometry: StageGeometry} | undefined>(undefined);
  const seenActivity = useRef<{sessionId: string; active: boolean; idleSince?: number} | undefined>(undefined);
  const now = Date.now();
  const active = Object.values(facts.actors).some(({status}) => status === 'running' || status === 'waiting_input' || status === 'queued' || status === 'paused');
  if (seenActivity.current?.sessionId !== sessionId) seenActivity.current = {sessionId, active};
  else if (seenActivity.current.active !== active) seenActivity.current = {sessionId, active, ...(!active && {idleSince: now})};
  const {idleSince} = seenActivity.current;
  const available = enabled && setting !== 'off';
  const full = available && fullSession === sessionId;
  useEffect(() => {
    if (!available && fullSession !== undefined) setFullSession(undefined);
  }, [available, fullSession]);
  useEffect(() => {
    if (!available || setting !== 'auto' || idleSince === undefined) return;
    const timer = setTimeout(() => updateIdle(value => value + 1), Math.max(0, idleSince + THEATER_IDLE_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [available, setting, idleSince]);

  const sixel = theaterUsesSixel(graphics);
  const cell = sixel ? imageGraphics.cell : HALF_BLOCK_CELL;
  const artSignature = available ? JSON.stringify(facts.roster.map(({id, art, color}) => [id, art, art === 'masked' ? color : null])) : '';
  const arts = useMemo(() => new Map<string, Art>(available ? facts.roster.map(actor =>
    [artKey(actor.id, actor.art), loadArt(actor.art, actor.art === 'masked' ? actor.color : undefined)]) : []), [artSignature]);
  const renderFacts = useMemo(() => ({...facts, roster: facts.roster.map(actor => ({...actor, art: artKey(actor.id, actor.art)}))}), [facts]);
  const stripSize = sixel ? 'mini' : 'tiny';
  // These providers identify the Sixel pixel cache and stay stable when the stage is covered or resized.
  const stripPixels = useMemo<SpritePixels>(() => (art, pose, frame) => spriteFrame(arts.get(art)!, stripSize, pose, frame), [arts, stripSize]);
  const fullPixels = useMemo<SpritePixels>(() => (art, pose, frame) => spriteFrame(arts.get(art)!, 'full', pose, frame), [arts]);
  const stripSprites = useMemo(() => spriteProvider(arts, stripSize, stripPixels, cell, THEATER_STRIP_ROWS - 2, sixel), [arts, stripSize, stripPixels, cell, sixel]);
  const stripFits = slots(renderFacts.roster, {cols, rows: THEATER_STRIP_ROWS, size: 'mini', cell, spriteCells: stripSprites.spriteCells}).hidden === 0;
  const rows = available && !covered ? theaterRows({setting, screenRows, cols, rosterCols: stripFits ? cols : cols + 1,
    active, ...(idleSince === undefined ? {} : {idleSince}), now, full, timelineHeight}) : 0;
  const fullSpriteRows = Math.max(1, Math.min(MAX_FULL_SPRITE_ROWS, rows - 2));
  const sprites = useMemo(() => full ? spriteProvider(arts, 'full', fullPixels, cell, fullSpriteRows, sixel) : stripSprites,
    [full, arts, fullPixels, cell, fullSpriteRows, sixel, stripSprites]);
  const geometry = useMemo<StageGeometry>(() => ({cols, rows, size: full ? 'full' : 'mini', cell, spriteCells: sprites.spriteCells}), [cols, rows, full, cell, sprites]);
  const background = palette.surface;

  useInsertionEffect(() => {
    if (!available) {playback.current = undefined; painted.current = undefined; return;}
    const wall = Date.now();
    const paused = rows === 0;
    let play = playback.current;
    if (play?.sessionId !== sessionId) {
      play = {sessionId, facts, state: initialDirector(facts, wall), clock: wall, pausedAt: undefined, pausedMs: 0};
      playback.current = play;
    }
    if (paused) play.pausedAt ??= wall;
    else if (play.pausedAt !== undefined) {
      play.pausedMs += wall - play.pausedAt;
      play.pausedAt = undefined;
    }
    const clock = (play.pausedAt ?? wall) - play.pausedMs;
    if (play.facts !== facts) {
      play.state = stepDirector(play.state, facts, clock, paused);
      play.facts = facts;
      play.clock = clock;
    }
    if (paused) painted.current = undefined;
  }, [available, facts, rows, sessionId]);

  useEffect(() => {
    if (rows && sixel) prewarmSprites([...arts.keys()], geometry.size, cell, background, sprites.pixels, sprites.spriteCells, sprites.poseLengths);
  }, [rows, sixel, arts, geometry.size, cell, background, sprites]);

  const y = timelineHeight - rows;
  const band: PlaneBand | undefined = rows ? {y, height: rows, width: cols, animate(wall, motion) {
    const play = playback.current!;
    const clock = wall - play.pausedMs;
    if (clock > play.clock || !play.state.playing && play.state.queue.length > 0) {
      play.state = stepDirector(play.state, facts, clock);
      play.clock = clock;
    }
    const frame = stageFrame(play.state, renderFacts, geometry, clock, motion, hovered ?? undefined, reaction?.sessionId === sessionId ? reaction : undefined);
    // The director emits 80 ms ticks. The art's own frame duration chooses the frame index shared with prewarming.
    const actors = frame.actors.map(actor => {
      const poses = arts.get(actor.art)!.sizes[sprites.size].poses;
      const pose = actor.pose === 'doze' && !poses.doze ? 'idle' : actor.pose;
      const animation = poses[pose] ?? poses.idle!;
      const index = Math.floor(actor.frame * TICK_MS / animation.frameMs);
      const length = animation.frames.length;
      const frame = animation.loop ? index % length : Math.min(index, length - 1);
      return {...actor, pose, frame};
    });
    const ready = {...frame, actors};
    painted.current = {frame: ready, geometry};
    const timed = play.state.playing && cueDuration(play.state.playing.cue) > 0;
    const animated = motion && actors.some(actor => (sprites.poseLengths(actor.art)[actor.pose] ?? sprites.poseLengths(actor.art).idle ?? 1) > 1);
    const busy = Boolean(timed || animated || actors.some(actor => actor.mark === 'wave') || play.state.queue.length);
    if (sixel) return {...renderSixel(ready, geometry, {x: 0, y}, background, sprites.pixels), busy};
    return {lines: renderHalfBlock(ready, geometry, stagePalette(background), sprites.pixels), sprites: [], busy};
  }} : undefined;

  return {band, rows, full, canToggle: available && !covered && timelineHeight > 1,
    setFull(value: boolean) {if (!value || available && !covered) setFullSession(value ? sessionId : undefined);},
    reactToClick(actor: string) {
      if (isIdleActor(facts.actors[actor])) setReaction({sessionId, actor, since: Date.now() - (playback.current?.pausedMs ?? 0)});
    },
    hit(x: number, row: number): {kind: 'actor'; id: string} | {kind: 'stage'} | undefined {
      if (!band || x < 0 || x >= cols || row < y || row >= y + rows) return undefined;
      const last = painted.current;
      const id = last?.geometry === geometry ? hitActor(last.frame, geometry, x, row - y) : undefined;
      return id ? {kind: 'actor', id} : {kind: 'stage'};
    }};
}
