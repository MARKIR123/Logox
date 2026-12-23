import {isUnfinished} from '../../runtime/activity-status.js';
import {useEffect, useInsertionEffect, useMemo, useRef, useState} from 'react';
import type {UiSettings} from '../../config/ui-settings.js';
import {DIRECTOR_ID} from '../../runtime/director-id.js';
import {canvasBg} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {imageGraphics} from '../terminal/image-graphics.js';
import type {PlaneBand, PlanePerch} from '../terminal/terminal-plane.js';
import {loadCritter, loadCritterSymbols, type CritterArtSize} from './critter-art.js';
import {CritterClicks, POKE_NUDGE_TICK} from './critter-click.js';
import {animateDrop, carriedBox, dropCritter, DROP_MS, LAND_MS, moveCritter, placeCritters, pressCritter,
  type CritterArrangement, type CritterBox, type CritterDrop, type CritterPress, type StagePoint} from './critter-drag.js';
import {critterShadows} from './critter-ground.js';
import {helperDepartures, helperPose, stepHelpers, type HelperPlayback} from './critter-helpers.js';
import {critterSeed, idleWalkOffset, stepIdle, type IdleSchedule} from './critter-idle.js';
import {stepSymbol, symbolFrames, type SymbolClock} from './critter-symbols.js';
import {composeCritter, critterCommand, critterPose, CRITTER_TICK_MS, lookAt, stepCritter, type CritterClock, type CritterPose} from './critter.js';
import {cueDuration, initialDirector, isIdleActor, stageActorLabel, stageFrame, stepDirector, waitsOn, type DirectorState, type StageFacts} from './director.js';
import {actorTop, critterFootprint, critterScale, hitActor, perchLayout, slots, spriteTop, stageEdge, theaterVisible, THEATER_IDLE_MS, type ActorView, type StageFrame, type StageGeometry} from './layout.js';
import {renderPerch, renderStage, stagePalette} from './render-halfblock.js';
import {critterSixels, theaterUsesSixel} from './render-sixel.js';

export interface StageHover {readonly id: string}
interface Gesture {readonly sessionId: string; readonly actor: string; readonly since: number; readonly pose: 'plan' | 'compact'}
interface StageArrangement {
  readonly sessionId: string;
  readonly clicks: CritterClicks;
  arrangement?: CritterArrangement;
  drop: CritterDrop | undefined;
}

interface TheaterInput {
  readonly modeState?: ReturnType<typeof useTheaterMode>;
  readonly sessionId: string;
  readonly facts: StageFacts;
  readonly enabled: boolean;
  readonly covered: boolean;
  readonly hovered: StageHover | null;
  readonly cols: number;
  readonly screenRows: number;
  readonly timelineHeight: number;
  readonly composerBorder: number | undefined;
  /** The member an open sheet speaks for: they alone stand on it, in their own column. */
  readonly standing?: {readonly id: string; readonly asking: 'question' | 'approval'} | undefined;
  /** First row docked in front of the critters, down to the composer; they keep their place behind it. */
  readonly front?: number | undefined;
  /** First of those rows that Ink draws; a floating sheet above it belongs to the plane. */
  readonly inkFront?: number | undefined;
  readonly setting: UiSettings['theater'];
  readonly graphics: UiSettings['theaterGraphics'];
  readonly size: UiSettings['theaterSize'];
  readonly shadow: UiSettings['theaterShadow'];
  readonly ruleColor: () => string;
}

interface Playback {
  readonly sessionId: string;
  facts: StageFacts;
  state: DirectorState;
  clock: number;
  readonly began: number;
  pausedAt: number | undefined;
  pausedMs: number;
  readonly critters: Map<string, CritterClock>;
  readonly symbols: Map<string, SymbolClock>;
  ambient: IdleSchedule;
  helpers: HelperPlayback;
}

const artKey = (id: string, art: string): string => art === 'masked' ? `masked:${id}` : art;
const HALF_BLOCK_CELL = {width: 1, height: 2};
const AUTOMA_ART = 'automa';
const COMMAND_GESTURE_TICKS = 10;

export function useTheaterMode() {return useState<string>();}

export function useTheater({sessionId, facts, enabled, covered, hovered, cols, screenRows, timelineHeight, composerBorder, standing, front, inkFront, setting, graphics, size, shadow, ruleColor, modeState}: TheaterInput) {
  const localMode = useTheaterMode();
  const [fullSession, setFullSession] = modeState ?? localMode;
  const [gesture, setGesture] = useState<Gesture>();
  const [, updateIdle] = useState(0);
  const playback = useRef<Playback | undefined>(undefined);
  const painted = useRef<{frame: StageFrame; geometry: StageGeometry} | undefined>(undefined);
  const pointer = useRef<CritterPress | 'discard' | undefined>(undefined);
  const arrangement = useRef<StageArrangement | undefined>(undefined);
  if (arrangement.current?.sessionId !== sessionId) arrangement.current = {sessionId, clicks: new CritterClicks(sessionId), drop: undefined};
  const layout = arrangement.current;
  const {clicks} = layout;
  const seenActivity = useRef<{sessionId: string; active: boolean; idleSince?: number} | undefined>(undefined);
  const now = Date.now();
  const active = Object.values(facts.actors).some(({status}) => status !== 'idle' && isUnfinished(status));
  if (seenActivity.current?.sessionId !== sessionId) seenActivity.current = {sessionId, active};
  else if (seenActivity.current.active !== active) seenActivity.current = {sessionId, active, ...(!active && {idleSince: now})};
  const {idleSince} = seenActivity.current;
  const available = enabled && setting !== 'off';
  const full = available && !standing && fullSession === sessionId;
  useEffect(() => {
    if (!available && fullSession !== undefined) setFullSession(undefined);
  }, [available, fullSession]);
  useEffect(() => {
    if (!available || setting !== 'auto' || idleSince === undefined) return;
    const timer = setTimeout(() => updateIdle(value => value + 1), Math.max(0, idleSince + THEATER_IDLE_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [available, setting, idleSince]);

  const sixel = theaterUsesSixel(graphics);
  const artSize: CritterArtSize = sixel ? 'full' : 'mini';
  const cell = sixel ? imageGraphics.cell : HALF_BLOCK_CELL;
  const mode: StageGeometry['size'] = full ? 'full' : 'perch';
  const pixelScale = sixel ? critterScale(cell.height, size, mode) : undefined;
  const artSignature = available ? JSON.stringify(facts.roster.map(({id, art, color}) => [id, art, art === 'masked' ? color : null])) : '';
  const arts = useMemo(() => {
    const cast = new Map(available ? facts.roster.map(actor => [artKey(actor.id, actor.art),
      actor.art === 'masked' ? loadCritter('logox', actor.color, artSize) : loadCritter(actor.art, undefined, artSize)] as const) : []);
    if (available) cast.set(AUTOMA_ART, loadCritter(AUTOMA_ART, undefined, artSize));
    return cast;
  }, [artSignature, artSize]);
  const renderFacts = useMemo(() => ({...facts, roster: facts.roster.map(actor => ({...actor, art: artKey(actor.id, actor.art)}))}), [facts]);
  const workerResults = useMemo(() => new Map(facts.events.filter(event => event.kind === 'result').map(event => [event.ref, event.status])), [facts.events]);
  const rows = full && !covered && cols > 0 && timelineHeight > 1 ? timelineHeight : 0;
  const baseGeometry = useMemo<StageGeometry>(() => {
    const raster = {size: mode, cell, ...(pixelScale !== undefined && {pixelScale}), ...(!full && {composerLedge: true as const})};
    const footprints = new Map([...arts].map(([id, art]) => [id, critterFootprint(art, raster)]));
    return {cols, rows: full ? rows : 2 + Math.max(0, ...[...footprints.values()].map(footprint => footprint.rows)),
      ...raster, helperArt: AUTOMA_ART,
      spriteCells: art => footprints.get(art) ?? {cols: 0, rows: 0}};
  }, [arts, cols, full, rows, mode, cell, pixelScale]);
  const perchArea = available && !full && !covered && (standing || theaterVisible(setting, active, idleSince, now))
    ? perchLayout(renderFacts.roster, baseGeometry, screenRows, composerBorder) : undefined;
  // The hairline the critters stand on: the timeline's last row, or lower when a menu or list is docked above the composer.
  const ledge = composerBorder ?? timelineHeight;
  const top = rows ? 0 : perchArea?.y;
  const visible = top !== undefined;
  const background = palette.surface;
  const geometry = useMemo<StageGeometry>(() => full ? baseGeometry : {...baseGeometry, rows: ledge + 2},
    [full, baseGeometry, ledge]);
  const bounds = {cols, edge: stageEdge(geometry)};
  const asker = standing?.id, asking = standing?.asking;
  const standingFacts = useMemo(() => asker === undefined ? renderFacts
    : {...renderFacts, roster: renderFacts.roster.filter(actor => actor.id === asker)}, [renderFacts, asker]);
  const natural = useMemo(() => {
    const {placed} = slots(renderFacts.roster, geometry);
    return standingFacts.roster.flatMap(({id, art}) => Object.hasOwn(placed, id)
      ? [{id, x: placed[id]!, y: spriteTop(geometry, art), ...geometry.spriteCells(art)}] : []);
  }, [renderFacts, standingFacts, geometry]);

  useInsertionEffect(() => {
    if (pointer.current) {
      pointer.current = 'discard';
      clicks.cancel();
    }
    layout.drop = undefined;
  }, [visible, layout, geometry]);

  useInsertionEffect(() => {
    if (!available) {playback.current = undefined; painted.current = undefined; return;}
    const wall = Date.now();
    const paused = !visible;
    let play = playback.current;
    if (play?.sessionId !== sessionId) {
      play = {sessionId, facts, state: initialDirector(facts, wall), clock: wall, began: wall, pausedAt: undefined, pausedMs: 0,
        critters: new Map(), symbols: new Map(), ambient: new Map(), helpers: new Map()};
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
        if (!next || before?.activityId !== next.activityId || before?.status !== next.status) {
          play.critters.delete(id);
          play.symbols.delete(id);
        }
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

  function animateFrame(wall: number, motion: boolean) {
    const play = playback.current!;
    const clock = wall - play.pausedMs;
    if (clock > play.clock || !play.state.playing && play.state.queue.length > 0) {
      play.state = stepDirector(play.state, facts, clock);
      play.clock = clock;
    }
    const tick = Math.floor(wall / CRITTER_TICK_MS), idleTick = Math.max(0, Math.floor((clock - play.began) / CRITTER_TICK_MS));
    const exits = helperDepartures(play.helpers, workerResults, idleTick);
    const press = pointer.current;
    const held = press && press !== 'discard' && press.dragging ? carriedBox(press, bounds) : undefined;
    clicks.advance(wall);
    const destinations = placeCritters(natural, layout.arrangement, bounds);
    const drop = layout.drop;
    const elapsed = drop ? wall - drop.started : Infinity;
    if (elapsed >= DROP_MS + LAND_MS) layout.drop = undefined;
    const positions = new Map(destinations.map(box => [box.id, held?.id === box.id ? held : animateDrop(box, drop, wall, motion)]));
    let frame = stageFrame(play.state, standingFacts, geometry, clock, motion, held?.id ?? hovered?.id, positions, exits);
    const symbols = loadCritterSymbols(artSize);
    const gestureTick = gesture?.sessionId === sessionId ? Math.floor((clock - gesture.since) / CRITTER_TICK_MS) : COMMAND_GESTURE_TICKS;
    const reacting = !!gesture && gestureTick < COMMAND_GESTURE_TICKS;
    const bases = new Map(frame.actors.map(actor => [actor.id,
      actor.id === asker ? 'wave' as const : reacting && gesture.actor === actor.id ? gesture.pose : critterPose(actor.id, actor.pose, play.state.playing?.cue, facts.actors[actor.id])]));
    const idleCast = destinations.map(box => ({...box, idle: bases.get(box.id) === 'idle' && isIdleActor(facts.actors[box.id]),
      engaged: box.id === held?.id}));
    play.ambient = stepIdle(play.ambient, idleCast, idleTick, sessionId, motion);
    if (!press && !layout.drop && !frame.props.some(prop => prop.kind === 'helper')) {
      let walking = false;
      for (const box of destinations) {
        const beat = play.ambient.get(box.id)?.beat;
        if (beat?.pose !== 'walking' || box.y + box.rows !== bounds.edge) continue;
        const offset = idleWalkOffset(box, destinations, cols, beat, idleTick);
        if (offset) {positions.set(box.id, {...box, x: box.x + offset}); walking = true;}
      }
      if (walking) frame = stageFrame(play.state, standingFacts, geometry, clock, motion, hovered?.id, positions, exits);
    }
    const pokingNeighbors = new Map<string, CritterBox>();
    const nudged = new Set<string>();
    if (motion && !held && !drop) for (const box of positions.values()) {
      const poke = clicks.poke(box.id);
      if (!poke?.nudge || wall - poke.since < POKE_NUDGE_TICK * CRITTER_TICK_MS) continue;
      const nearby = [...positions.values()].filter(peer => peer.id !== box.id && peer.y + peer.rows === box.y + box.rows &&
        !clicks.poke(peer.id) && isIdleActor(facts.actors[peer.id]) &&
        Math.min(Math.abs(peer.x - box.x - box.cols), Math.abs(box.x - peer.x - peer.cols)) <= 3);
      const peer = nearby.sort((a, b) => Math.abs(a.x - box.x) - Math.abs(b.x - box.x))[0];
      if (peer) {pokingNeighbors.set(box.id, peer); nudged.add(peer.id);}
    }
    const cast = frame.actors.map(actor => {
      const reactingHere = reacting && gesture.actor === actor.id;
      const ambient = play.ambient.get(actor.id)?.beat;
      const beat = ambient && idleTick >= ambient.since ? ambient : undefined;
      const state = stepCritter(play.critters.get(actor.id), beat?.pose ?? bases.get(actor.id)!, tick, critterSeed(sessionId + actor.id));
      play.critters.set(actor.id, state);
      const target = positions.get(actor.id)!;
      const poke = clicks.poke(actor.id);
      const nudging = pokingNeighbors.get(actor.id);
      let pose: CritterPose = state.pose;
      let frameTick = reactingHere ? gestureTick : beat ? idleTick - beat.since : tick - state.since;
      if (held?.id === actor.id) {pose = 'carried'; frameTick = tick;}
      else if (clicks.flinching(actor.id, wall)) {pose = 'flinch'; frameTick = 0;}
      else if (drop && elapsed < DROP_MS + LAND_MS) {
        const from = drop.from.get(actor.id);
        if (actor.id === drop.surprised) pose = 'surprised';
        else if (motion && actor.id === drop.actor) {
          pose = elapsed < DROP_MS ? 'carried' : drop.surprised ? 'balance' : 'landing';
        } else if (motion && elapsed < DROP_MS && from && (from.x !== target.x || from.y !== target.y)) pose = 'walking';
        if (pose !== state.pose) frameTick = Math.floor((pose === 'balance' || pose === 'landing' ? elapsed - DROP_MS : elapsed) / CRITTER_TICK_MS);
      } else if (poke) {
        pose = nudging ? 'nudge' : 'poke';
        frameTick = Math.floor((wall - poke.since) / CRITTER_TICK_MS) - (nudging ? POKE_NUDGE_TICK - 3 : 0);
      } else if (nudged.has(actor.id)) {pose = 'surprised'; frameTick = 0;}
      const watching = held && held.id !== actor.id && pose !== 'faint';
      const peer = beat?.peer ? positions.get(beat.peer) : undefined;
      const look = watching && !beat?.sleeping && pose !== 'poke' && pose !== 'flinch' ? lookAt(held.x + held.cols / 2, actor.x, target.cols)
        : nudging && pose === 'nudge' ? lookAt(nudging.x + nudging.cols / 2, actor.x, target.cols)
        : peer && (pose === 'glance' || pose === 'nudge') ? lookAt(peer.x + peer.cols / 2, actor.x, target.cols) : undefined;
      const art = arts.get(actor.art)!;
      const sprite = composeCritter(art, pose, frameTick,
        {motion, ...(look && {look}), ...(!held && pose === state.pose && state.eyes && {blink: state.eyes})});
      const review = actor.pose !== 'faint' && (actor.mark === 'check' || actor.mark === 'cross') ? actor.mark : undefined;
      const showingPoke = poke && (pose === 'poke' || pose === 'nudge' && nudging);
      // An actor waiting on the person holds `?` (answer) or `!` (approval) over every other symbol until it is answered.
      const waits = actor.id === asker ? asking : waitsOn(facts.actors[actor.id]);
      const symbol = waits ? (waits === 'approval' ? 'exclaim' : 'question')
        : showingPoke ? poke.symbol : pose === state.pose && !reactingHere ? review ?? sprite.symbol : sprite.symbol;
      const trigger = waits ? undefined : showingPoke ? poke.since : reactingHere ? gesture.since : review ? play.state.playing?.since : undefined;
      const icon = motion ? stepSymbol(play.symbols.get(actor.id), symbol, idleTick, trigger) : undefined;
      if (icon) play.symbols.set(actor.id, icon);
      else play.symbols.delete(actor.id);
      const drawnSymbol = icon?.kind ?? symbol;
      // The parts use screen-relative eye directions, independent of the director's chibi facing.
      return {...actor, facing: 1 as const, sprite, plateColor: art.palette.c ?? actor.color, ...(drawnSymbol && {symbol: symbols[drawnSymbol]}),
        ...(icon && {symbolFrames: symbolFrames(icon.kind, idleTick - icon.since, true, icon.stopped === undefined ? Infinity : icon.stopped - icon.since)})};
    });
    const carried = held && cast.find(actor => actor.id === held.id);
    const actors = cast.filter(actor => actor !== carried).sort((a, b) => actorTop(geometry, b) - actorTop(geometry, a));
    if (carried) actors.push(carried);
    const symbolBackground = full ? background : canvasBg() ?? imageGraphics.background ?? palette.bg;
    play.helpers = stepHelpers(play.helpers, frame.props, idleTick);
    const helpers: ActorView[] = standing ? [] : [...play.helpers.values()].map(worker => {
      const {pose, tick} = helperPose(worker, idleTick, motion);
      const sprite = composeCritter(arts.get(AUTOMA_ART)!, pose, tick, {motion, background: symbolBackground});
      return {id: 'helper:' + worker.ref, art: AUTOMA_ART, color: worker.color, x: worker.x, pose: 'work-run', frame: 0, facing: 1, sprite};
    });
    const props = standing ? [] : frame.props.flatMap(prop => {
      if (prop.kind !== 'helper') return [prop];
      return prop.overflow ? [{...prop, kind: 'overflow' as const, y: spriteTop(geometry, AUTOMA_ART) - 1}] : [];
    });
    const captionActor = full && !frame.caption ? renderFacts.roster.find(actor => actor.id === (held?.id ?? hovered?.id))
      ?? renderFacts.roster.find(actor => !isIdleActor(facts.actors[actor.id]))
      ?? renderFacts.roster.find(actor => actor.id === DIRECTOR_ID) : undefined;
    const caption = captionActor && captionActor.name + ' · ' + stageActorLabel(facts.actors[captionActor.id]);
    const dropTarget = held && press && press !== 'discard' ? placeCritters(natural, dropCritter(press, natural, layout.arrangement, bounds).arrangement, bounds)
      .find(box => box.id === held.id) : undefined;
    const shadows = critterShadows([...helpers, ...actors], new Map(destinations.map(box => [box.id, box])), geometry,
      shadow, held && {id: held.id, x: dropTarget?.x ?? held.x});
    const ready = {...frame, actors, helpers, props, shadows, symbolBackground, ...(caption && {caption})};
    painted.current = {frame: ready, geometry};
    const timed = play.state.playing && cueDuration(play.state.playing.cue) > 0;
    const busy = Boolean(timed || reacting || clicks.busy || elapsed < DROP_MS + LAND_MS || exits.length || motion && (actors.length || helpers.length) || play.state.queue.length);
    return {ready, busy};
  }
  const band: PlaneBand | undefined = rows ? {y: 0, height: rows, width: cols, frameMs: CRITTER_TICK_MS, animate(wall, motion) {
    const {ready, busy} = animateFrame(wall, motion);
    const graphics = sixel ? critterSixels(ready, geometry, arts, background) : undefined;
    return {lines: renderStage(ready, geometry, stagePalette(background), undefined, graphics?.placeIcon), sprites: graphics?.sprites ?? [], busy};
  }} : undefined;
  // Typing changes neither the playback inputs nor the ledge. Keep the plane's frame cache live.
  const perch = useMemo<PlanePerch | undefined>(() => top !== undefined && !full ? {frameMs: CRITTER_TICK_MS, rule: {y: ledge, color: ruleColor},
    ...(inkFront !== undefined && inkFront <= ledge && {front: {y: inkFront, height: ledge + 1 - inkFront}}), animate(wall, motion, backgroundAt) {
    const {ready, busy} = animateFrame(wall, motion);
    const graphics = sixel ? critterSixels(ready, geometry, arts, background) : undefined;
    return {cells: renderPerch(ready, geometry, 0, backgroundAt, undefined, graphics?.placeIcon, front), sprites: graphics?.sprites ?? [], busy};
  }} : undefined, [top, full, ledge, front, inkFront, ruleColor, geometry, asking, standingFacts, natural, layout, facts, gesture, hovered, sixel, background, shadow]);
  const react = (actor: string, pose: Gesture['pose']) => {
    if (available) setGesture({sessionId, actor, pose, since: (playback.current?.pausedAt ?? Date.now()) - (playback.current?.pausedMs ?? 0)});
  };
  const boxOf = (actor: ActorView): CritterBox => ({id: actor.id, x: actor.x, y: actorTop(geometry, actor), ...geometry.spriteCells(actor.art)});
  const startDrop = (press: CritterPress, cancel: boolean) => {
    const from = new Map(painted.current?.frame.actors.map(actor => [actor.id, boxOf(actor)]));
    from.set(press.actor.id, carriedBox(press, bounds));
    const result = cancel ? undefined : dropCritter(press, natural, layout.arrangement, bounds);
    if (result) layout.arrangement = result.arrangement;
    layout.drop = {actor: press.actor.id, started: Date.now(), from, ...(result?.surprised && {surprised: result.surprised})};
  };

  return {band, perch, perchArea, rows, top, full, canToggle: available && !covered && timelineHeight > 1,
    setFull(value: boolean) {if (!value || available && !covered) setFullSession(value ? sessionId : undefined);},
    reactToCommand(actor: string, text: string) {
      const pose = critterCommand(text);
      if (pose) react(actor, pose);
    },
    pointerCaptured: () => pointer.current !== undefined,
    pressCritter(id: string, point: StagePoint) {
      const actor = painted.current?.frame.actors.find(actor => actor.id === id);
      if (actor) {
        pointer.current = pressCritter(boxOf(actor), point);
        clicks.start(id, Date.now());
      }
    },
    moveCritter(point: StagePoint) {
      if (!pointer.current || pointer.current === 'discard') return false;
      pointer.current = moveCritter(pointer.current, point);
      if (pointer.current.dragging) {
        clicks.cancel();
        layout.drop = undefined;
      }
      return pointer.current.dragging;
    },
    releaseCritter(point: StagePoint): string | undefined {
      const press = pointer.current;
      pointer.current = undefined;
      if (!press || press === 'discard') return undefined;
      const released = moveCritter(press, point);
      if (!released.dragging) return clicks.release(press.actor.id, Date.now()) ? press.actor.id : undefined;
      clicks.cancel();
      startDrop(released, false);
    },
    cancelDrag(): boolean {
      const press = pointer.current;
      if (!press || press === 'discard') return false;
      pointer.current = 'discard';
      clicks.cancel();
      if (press.dragging) startDrop(press, true);
      return true;
    },
    hit(x: number, row: number): ({kind: 'actor'} & StageHover) | {kind: 'stage'} | undefined {
      if (top === undefined || x < 0 || x >= cols || row < 0 || row >= (full ? rows : bounds.edge)) return undefined;
      if (!full && front !== undefined && row >= front) return undefined;
      const last = painted.current;
      if (last?.geometry === geometry) {
        const id = hitActor(last.frame, geometry, x, row);
        const actor = last.frame.actors.find(actor => actor.id === id);
        if (actor) return {kind: 'actor', id: actor.id};
        // Below the timeline only a critter itself answers: the docked menu or list keeps every other cell.
        if (!full && row >= timelineHeight) return undefined;
        if (perchArea && row >= top && last.frame.actors.length) {
          const cast = last.frame.actors.map(boxOf);
          const left = Math.min(...cast.map(box => box.x));
          const right = Math.max(...cast.map(box => box.x + box.cols));
          return x >= left && x < right ? {kind: 'stage'} : undefined;
        }
      }
      if (full || perchArea && row < ledge && row < timelineHeight && row >= top && x >= perchArea.x && x < perchArea.right) return {kind: 'stage'};
      return undefined;
    }};
}
