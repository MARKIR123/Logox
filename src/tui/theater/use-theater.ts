import {useEffect, useInsertionEffect, useMemo, useRef, useState} from 'react';
import type {UiSettings} from '../../config/ui-settings.js';
import {DIRECTOR_ID} from '../../runtime/director-id.js';
import {palette} from '../appearance/theme.js';
import type {PlaneBand, PlanePerch} from '../terminal/terminal-plane.js';
import {loadCritter, loadCritterSymbols} from './critter-art.js';
import {composeCritter, critterCommand, critterPose, CRITTER_TICK_MS, lookAt, PET_TICKS, stepCritter, type CritterClock} from './critter.js';
import {cueDuration, initialDirector, isIdleActor, stageActorLabel, stageFrame, stepDirector, type DirectorState, type StageFacts} from './director.js';
import {hitActor, perchLayout, spriteTop, stageEdge, theaterVisible, THEATER_IDLE_MS, type ActorView, type StageFrame, type StageGeometry} from './layout.js';
import {renderHalfBlock, renderPerch, stagePalette} from './render-halfblock.js';

export interface StageHover {readonly id: string; readonly look: 'lookL' | 'lookR'}
interface Gesture {readonly sessionId: string; readonly actor: string; readonly since: number; readonly pose: 'pet' | 'plan' | 'compact'}

interface TheaterInput {
  readonly sessionId: string;
  readonly facts: StageFacts;
  readonly enabled: boolean;
  readonly covered: boolean;
  readonly hovered: StageHover | null;
  readonly cols: number;
  readonly screenRows: number;
  readonly timelineHeight: number;
  readonly composerBorder: number | undefined;
  readonly setting: UiSettings['theater'];
}

interface Playback {
  readonly sessionId: string;
  facts: StageFacts;
  state: DirectorState;
  clock: number;
  pausedAt: number | undefined;
  pausedMs: number;
  readonly critters: Map<string, CritterClock>;
}

const artKey = (id: string, art: string): string => art === 'masked' ? `masked:${id}` : art;
const HALF_BLOCK_CELL = {width: 1, height: 2};
const AUTOMA_ART = 'automa';
const critterSeed = (id: string) => [...id].reduce((seed, char) => Math.imul(seed, 31) + char.codePointAt(0)!, 0);

export function useTheater({sessionId, facts, enabled, covered, hovered, cols, screenRows, timelineHeight, composerBorder, setting}: TheaterInput) {
  const [fullSession, setFullSession] = useState<string>();
  const [gesture, setGesture] = useState<Gesture>();
  const [, updateIdle] = useState(0);
  const playback = useRef<Playback | undefined>(undefined);
  const painted = useRef<{frame: StageFrame; geometry: StageGeometry; y: number} | undefined>(undefined);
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

  const artSignature = available ? JSON.stringify(facts.roster.map(({id, art, color}) => [id, art, art === 'masked' ? color : null])) : '';
  const arts = useMemo(() => {
    const cast = new Map(available ? facts.roster.map(actor => [artKey(actor.id, actor.art),
      actor.art === 'masked' ? loadCritter('logox', actor.color) : loadCritter(actor.art)] as const) : []);
    if (available) cast.set(AUTOMA_ART, loadCritter(AUTOMA_ART));
    return cast;
  }, [artSignature]);
  const renderFacts = useMemo(() => ({...facts, roster: facts.roster.map(actor => ({...actor, art: artKey(actor.id, actor.art)}))}), [facts]);
  const rows = full && !covered && cols > 0 && timelineHeight > 1 ? timelineHeight : 0;
  const geometry = useMemo<StageGeometry>(() => {
    const footprints = new Map([...arts].map(([id, art]) => [id, {cols: art.width * (full ? 2 : 1),
      rows: full ? art.height : Math.ceil(art.height / 2)}]));
    return {cols, rows: full ? rows : 2 + Math.max(0, ...[...footprints.values()].map(footprint => footprint.rows)),
      size: full ? 'full' : 'perch', cell: HALF_BLOCK_CELL, helperArt: AUTOMA_ART,
      spriteCells: art => footprints.get(art) ?? {cols: 0, rows: 0}};
  }, [arts, cols, full, rows]);
  const perchArea = available && !full && !covered && theaterVisible(setting, active, idleSince, now)
    ? perchLayout(renderFacts.roster, geometry, screenRows, timelineHeight, composerBorder) : undefined;
  const top = rows ? 0 : perchArea?.y;
  const visible = top !== undefined;
  const background = palette.surface;

  useInsertionEffect(() => {
    if (!available) {playback.current = undefined; painted.current = undefined; return;}
    const wall = Date.now();
    const paused = !visible;
    let play = playback.current;
    if (play?.sessionId !== sessionId) {
      play = {sessionId, facts, state: initialDirector(facts, wall), clock: wall, pausedAt: undefined, pausedMs: 0, critters: new Map()};
      playback.current = play;
    }
    if (paused) play.pausedAt ??= wall;
    else if (play.pausedAt !== undefined) {
      play.pausedMs += wall - play.pausedAt;
      play.pausedAt = undefined;
    }
    const clock = (play.pausedAt ?? wall) - play.pausedMs;
    if (play.facts !== facts) {
      for (const id of play.critters.keys()) {
        const before = play.facts.actors[id], next = facts.actors[id];
        if (!next || before?.activityId !== next.activityId || before?.status !== next.status) play.critters.delete(id);
      }
      play.state = stepDirector(play.state, facts, clock, paused);
      play.facts = facts;
      play.clock = clock;
    }
    for (const {id} of facts.roster) if (!play.critters.has(id) && isIdleActor(facts.actors[id])) {
      play.critters.set(id, stepCritter(undefined, 'idle', Math.floor(wall / CRITTER_TICK_MS), critterSeed(sessionId + id)));
    }
    if (paused) painted.current = undefined;
  }, [available, facts, visible, sessionId]);

  function animateFrame(y: number, wall: number, motion: boolean) {
    const play = playback.current!;
    const clock = wall - play.pausedMs;
    if (clock > play.clock || !play.state.playing && play.state.queue.length > 0) {
      play.state = stepDirector(play.state, facts, clock);
      play.clock = clock;
    }
    const tick = Math.floor(wall / CRITTER_TICK_MS);
    const frame = stageFrame(play.state, renderFacts, geometry, clock, motion, hovered?.id);
    const symbols = loadCritterSymbols();
    const gestureTick = gesture?.sessionId === sessionId ? Math.floor((clock - gesture.since) / CRITTER_TICK_MS) : PET_TICKS;
    const reacting = !!gesture && gestureTick < PET_TICKS;
    const actors = frame.actors.map(actor => {
      const reactingHere = reacting && gesture.actor === actor.id;
      const base = reactingHere ? gesture.pose : critterPose(actor.id, actor.pose, play.state.playing?.cue, facts.actors[actor.id]);
      const state = stepCritter(play.critters.get(actor.id), base, tick, critterSeed(sessionId + actor.id));
      play.critters.set(actor.id, state);
      const sprite = composeCritter(arts.get(actor.art)!, state.pose, reactingHere ? gestureTick : tick - state.since,
        {motion, ...(hovered?.id === actor.id && {look: hovered.look}), ...(state.eyes && {blink: state.eyes})});
      const review = actor.pose !== 'faint' && (actor.mark === 'check' || actor.mark === 'cross') ? actor.mark : undefined;
      const symbol = reactingHere ? sprite.symbol : review ?? sprite.symbol;
      // The parts use screen-relative eye directions, independent of the director's chibi facing.
      return {...actor, facing: 1 as const, sprite, ...(symbol && {symbol: symbols[symbol]})};
    });
    const helpers: ActorView[] = [];
    const props = frame.props.flatMap(prop => {
      if (prop.kind !== 'helper') return [prop];
      const sprite = composeCritter(arts.get(AUTOMA_ART)!, 'type', tick + helpers.length, {motion});
      helpers.push({id: 'helper-' + helpers.length, art: AUTOMA_ART, color: prop.color, x: prop.x, pose: 'work-run', frame: 0, facing: 1, sprite});
      return prop.overflow ? [{...prop, kind: 'overflow' as const, y: spriteTop(geometry, AUTOMA_ART) - 1}] : [];
    });
    const captionActor = full && !frame.caption ? renderFacts.roster.find(actor => actor.id === hovered?.id)
      ?? renderFacts.roster.find(actor => !isIdleActor(facts.actors[actor.id]))
      ?? renderFacts.roster.find(actor => actor.id === DIRECTOR_ID) : undefined;
    const caption = captionActor && captionActor.name + ' · ' + stageActorLabel(facts.actors[captionActor.id]);
    const ready = {...frame, actors, helpers, props, ...(caption && {caption})};
    painted.current = {frame: ready, geometry, y};
    const timed = play.state.playing && cueDuration(play.state.playing.cue) > 0;
    const waitingToDoze = actors.some(actor => play.critters.get(actor.id)?.pose === 'idle');
    const busy = Boolean(timed || reacting || motion && (actors.length || helpers.length) || waitingToDoze || play.state.queue.length);
    return {ready, busy};
  }
  const band: PlaneBand | undefined = rows ? {y: 0, height: rows, width: cols, frameMs: CRITTER_TICK_MS, animate(wall, motion) {
    const {ready, busy} = animateFrame(0, wall, motion);
    return {lines: renderHalfBlock(ready, geometry, stagePalette(background)), sprites: [], busy};
  }} : undefined;
  const perch: PlanePerch | undefined = perchArea ? {frameMs: CRITTER_TICK_MS, animate(wall, motion, backgroundAt) {
    const y = perchArea.y;
    const {ready, busy} = animateFrame(y, wall, motion);
    return {cells: renderPerch(ready, geometry, y, backgroundAt), sprites: [], busy};
  }} : undefined;
  const react = (actor: string, pose: Gesture['pose']) => {
    if (available) setGesture({sessionId, actor, pose, since: (playback.current?.pausedAt ?? Date.now()) - (playback.current?.pausedMs ?? 0)});
  };

  return {band, perch, rows, top, full, canToggle: available && !covered && timelineHeight > 1,
    setFull(value: boolean) {if (!value || available && !covered) setFullSession(value ? sessionId : undefined);},
    reactToClick(actor: string) {react(actor, 'pet');},
    reactToCommand(actor: string, text: string) {
      const pose = critterCommand(text);
      if (pose) react(actor, pose);
    },
    hit(x: number, row: number): ({kind: 'actor'} & StageHover) | {kind: 'stage'} | undefined {
      if (top === undefined || x < 0 || x >= cols || row < top || row >= top + (full ? rows : stageEdge(geometry))) return undefined;
      const last = painted.current;
      if (last?.geometry === geometry && last.y === top) {
        const id = hitActor(last.frame, geometry, x, row - top);
        const actor = last.frame.actors.find(actor => actor.id === id);
        if (actor) return {kind: 'actor', id: actor.id, look: lookAt(x, actor.x, geometry.spriteCells(actor.art).cols)!};
      }
      if (full || perchArea && x >= perchArea.x && x < perchArea.right) return {kind: 'stage'};
      return undefined;
    }};
}
