import {isQueuedOrPaused, isUnfinished} from '../../runtime/activity-status.js';
import {defaultPalette} from '../../config/theme-palette.js';
import type {ActivityStatus} from '../../runtime/contracts.js';
import {DIRECTOR_ID} from '../../runtime/director-id.js';
import type {TeamEvent} from '../../runtime/team-events.js';
import {BUBBLES, slots, spriteTop, stageEdge, type ActorView, type StageFrame, type StageGeometry, type StageProp, type WorkerExit} from './layout.js';
import type {StagePoint} from './critter-drag.js';

export type Pose = 'idle' | 'walk' | 'work-read' | 'work-write' | 'work-run' | 'work-browse' | 'think' | 'wave' |
  'faint' | 'doze' | 'hold-report' | 'bow' | 'cane-raise' | 'nod' | 'shake' | 'curtain';
export type ToolClass = 'read' | 'write' | 'run' | 'browse' | 'think';

export interface StageActor {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly art: string;
}

export interface ActorFact {
  readonly status: ActivityStatus | 'idle';
  readonly tool?: ToolClass;
  readonly activityId?: string;
  readonly label?: string;
  readonly streaming?: boolean;
  readonly command?: 'compact';
  /** The actor waits on the person: an answer (`waiting_input` or a pending question) or an approval (a pending permission ask, while still `running`). */
  readonly asking?: 'question' | 'approval';
}

export interface StageFacts {
  readonly roster: readonly StageActor[];
  readonly actors: Readonly<Record<string, ActorFact>>;
  readonly events: readonly TeamEvent[];
}

type Verdict = 'done' | 'redo';
export type Cue = {kind: 'think'} | {kind: 'assign'; actors: string[]} | {kind: 'handoff'; actor: string} |
  {kind: 'work'; actor: string; tool: ToolClass} | {kind: 'letter'; from: string; to: string} |
  {kind: 'helpers'; actor: string; count: number} | {kind: 'report'; actor: string; verdict: Verdict} |
  {kind: 'accept'; actor: string; verdict: Verdict} | {kind: 'curtain'} | {kind: 'wait'; actor: string} |
  {kind: 'fail'; actor: string};

interface OnStage {pose: Pose; since: number}
export interface DirectorState {
  readonly queue: readonly Cue[];
  readonly playing?: {readonly cue: Cue; readonly since: number};
  readonly onStage: Readonly<Record<string, OnStage>>;
  readonly seen: ReadonlySet<string>;
  /** TeamStream shares the same event array across clock ticks and unrelated updates. */
  readonly observedEvents?: StageFacts['events'];
  /** Outstanding worker refs by dispatcher, including helpers beyond the display cap. */
  readonly helpers?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly observed?: StageFacts['actors'];
  /** An empty set is a solo act. */
  readonly act?: ReadonlySet<string>;
}

const durations: Record<Cue['kind'], number> = {
  think: 0, assign: 600, handoff: 500, work: 0, letter: 1000, helpers: 600, report: 600,
  accept: 800, curtain: 1500, wait: 0, fail: 0,
};
const HELPER_CAP = 3;
const QUEUE_LIMIT = 6;
const QUEUE_TIME_LIMIT = 8000;

export function cueDuration(cue: Cue): number {
  return durations[cue.kind];
}

function active(fact: ActorFact | undefined): boolean {
  return fact !== undefined && fact.status !== 'idle' && isUnfinished(fact.status);
}

function workPose(tool: ToolClass = 'think'): Pose {
  return tool === 'think' ? 'think' : `work-${tool}`;
}

/** What the actor waits on the person for, if anything: `asking`, or an answer while `waiting_input` without a known ask. */
export function waitsOn(fact: ActorFact | undefined): 'question' | 'approval' | undefined {
  if (!active(fact)) return undefined;
  return fact!.asking ?? (fact!.status === 'waiting_input' ? 'question' : undefined);
}

function restingPose(fact: ActorFact | undefined): Pose {
  if (waitsOn(fact)) return 'wave';
  if (fact?.status === 'running') return workPose(fact.tool);
  if (fact?.status === 'waiting_input') return 'wave';
  if (fact && fact.status !== 'idle' && isQueuedOrPaused(fact.status)) return 'doze';
  return 'idle';
}

export function isIdleActor(fact: ActorFact | undefined): boolean {
  return !active(fact) && fact?.status !== 'failed';
}

const statusLabel: Record<ActorFact['status'], string> = {
  idle: 'idle', completed: 'idle', cancelled: 'idle', queued: 'Queued', running: 'Working',
  waiting_input: 'Awaiting input', paused: 'Paused', failed: 'Failed',
};

export function stageActorLabel(fact: ActorFact | undefined): string {
  if (!fact || isIdleActor(fact)) return statusLabel.idle;
  const waits = waitsOn(fact);
  if (waits) return waits === 'approval' ? 'Awaiting your approval' : 'Awaiting your answer';
  return fact.label ?? statusLabel[fact.status];
}

function updateHelpers(helpers: Map<string, ReadonlySet<string>>, event: TeamEvent, actor: string): number {
  const jobs = new Set(helpers.get(actor));
  if (event.kind === 'workers') {
    for (const ref of event.refs ?? [event.ref]) jobs.add(ref);
  } else {
    jobs.delete(event.ref);
  }
  if (jobs.size) helpers.set(actor, jobs);
  else helpers.delete(actor);
  return Math.min(HELPER_CAP, jobs.size);
}

export function initialDirector(facts: StageFacts, now: number): DirectorState {
  const onStage = Object.fromEntries(facts.roster.map(({id}) => {
    const fact = facts.actors[id];
    const pose = fact?.status === 'failed' ? 'faint' : restingPose(fact);
    return [id, {pose, since: now}];
  }));
  const targets = new Set<string>();
  const helpers = new Map<string, ReadonlySet<string>>();
  for (const event of facts.events) {
    if (event.kind === 'assign') {
      for (const actor of event.to) {
        const fact = facts.actors[actor];
        if (active(fact) && fact?.activityId !== undefined && (event.refs ?? [event.ref]).includes(fact.activityId)) targets.add(actor);
      }
    } else if (event.kind === 'workers' && active(facts.actors[event.from])) {
      updateHelpers(helpers, event, event.from);
    } else if (event.kind === 'result') {
      const actor = event.dispatcher ?? event.to[0];
      if (actor !== undefined) updateHelpers(helpers, event, actor);
    }
  }
  const act = targets.size || active(facts.actors[DIRECTOR_ID]) ? targets : undefined;
  return {queue: [], onStage, seen: new Set(facts.events.map(event => event.id)), observedEvents: facts.events,
    helpers, observed: facts.actors, ...(act && {act})};
}

function cueApplies(cue: Cue, actors: StageFacts['actors']): boolean {
  switch (cue.kind) {
    case 'think': return actors[DIRECTOR_ID]?.status === 'running';
    case 'work': return actors[cue.actor]?.status === 'running';
    case 'wait': return waitsOn(actors[cue.actor]) !== undefined;
    case 'fail': return actors[cue.actor]?.status === 'failed';
    case 'handoff': return actors[cue.actor]?.status !== 'cancelled';
    default: return true;
  }
}

function enqueueWork(queue: Cue[], cue: Extract<Cue, {kind: 'work'}>): void {
  const previous = queue.findLastIndex(other => other.kind === 'work' && other.actor === cue.actor);
  const last = queue[previous];
  if (last?.kind === 'work' && last.tool === cue.tool) queue[previous] = cue;
  else queue.push(cue);
}

function withHelperCount(cue: Cue, helpers: ReadonlyMap<string, ReadonlySet<string>>): Cue | undefined {
  if (cue.kind !== 'helpers') return cue;
  const count = Math.min(HELPER_CAP, helpers.get(cue.actor)?.size ?? 0);
  if (count === cue.count) return cue;
  return count ? {...cue, count} : undefined;
}

function stagePoses(state: DirectorState, facts: StageFacts, queue: readonly Cue[], playing: DirectorState['playing'], now: number): DirectorState['onStage'] {
  const cue = playing?.cue;
  const subject = cue && 'actor' in cue ? cue.actor : undefined;
  const curtainEnded = state.playing?.cue.kind === 'curtain' && now - state.playing.since >= durations.curtain;
  const pendingWork = new Set(queue.flatMap(cue => cue.kind === 'work' ? [cue.actor] : []));
  const onStage: Record<string, OnStage> = Object.fromEntries(facts.roster.map(({id}) => {
    const fact = facts.actors[id], previous = state.onStage[id];
    let pose = restingPose(fact);
    if (fact?.status === 'running' && !waitsOn(fact) && pendingWork.has(id)) {
      const previousPose = previous?.pose;
      pose = previousPose === 'think' || previousPose?.startsWith('work-') ? previousPose : 'idle';
    }
    if (fact?.status === 'failed' && previous?.pose === 'faint' && !curtainEnded) pose = 'faint';
    return [id, previous?.pose === pose ? previous : {pose, since: now}];
  }));
  const place = (actor: string, pose: Pose) => {
    if (onStage[actor]) onStage[actor] = {pose, since: playing?.since ?? now};
  };
  if (cue?.kind === 'fail') place(cue.actor, 'faint');
  if (cue?.kind === 'wait') place(cue.actor, 'wave');
  if (cue?.kind === 'handoff') {
    if (onStage[DIRECTOR_ID]?.pose !== 'wave' && onStage[DIRECTOR_ID]?.pose !== 'faint') place(DIRECTOR_ID, 'cane-raise');
  }
  if (subject !== undefined && !['faint', 'wave'].includes(onStage[subject]?.pose ?? 'idle')) {
    if (cue?.kind === 'work') place(subject, workPose(cue.tool));
    if (cue?.kind === 'report' || cue?.kind === 'accept') place(subject, 'hold-report');
  }
  if (onStage[DIRECTOR_ID]?.pose !== 'wave' && onStage[DIRECTOR_ID]?.pose !== 'faint') {
    if (cue?.kind === 'think') place(DIRECTOR_ID, 'think');
    if (cue?.kind === 'accept') place(DIRECTOR_ID, cue.verdict === 'done' ? 'nod' : 'shake');
    if (cue?.kind === 'curtain') place(DIRECTOR_ID, 'curtain');
  }
  return onStage;
}

export function stepDirector(state: DirectorState, facts: StageFacts, now: number, paused = false): DirectorState {
  let queue = [...state.queue];
  let added: Set<string> | undefined;
  const helpers = new Map(state.helpers);
  let act = state.act;
  // Recheck an act's pending curtain after new events and activity changes.
  if (act && queue.at(-1)?.kind === 'curtain') queue.pop();
  if (state.observedEvents !== facts.events) for (const event of facts.events) {
    if ((added ?? state.seen).has(event.id)) continue;
    added ??= new Set(state.seen);
    added.add(event.id);
    switch (event.kind) {
      case 'assign': {
        const actors = [...new Set(event.to)];
        act = new Set([...(act ?? []), ...actors]);
        queue.push({kind: 'assign', actors}, ...actors.map((actor): Cue => ({kind: 'handoff', actor})));
        break;
      }
      case 'message':
        for (const to of event.to) queue.push({kind: 'letter', from: event.from, to});
        break;
      case 'workers':
        queue.push({kind: 'helpers', actor: event.from, count: updateHelpers(helpers, event, event.from)});
        break;
      case 'result': {
        const actor = event.dispatcher ?? event.to[0];
        if (actor !== undefined) updateHelpers(helpers, event, actor);
        break;
      }
      case 'report': {
        const verdict = event.status === 'done' ? 'done' : 'redo';
        queue.push({kind: 'report', actor: event.from, verdict}, {kind: 'accept', actor: event.from, verdict});
        break;
      }
    }
  }

  const urgent: Cue[] = [];
  const director = facts.actors[DIRECTOR_ID];
  const {observed} = state;
  if (!act && active(director) && !active(observed?.[DIRECTOR_ID])) {
    act = new Set();
    if (director?.status === 'running') queue.push({kind: 'think'});
  } else if (act?.size === 0 && director?.status === 'running' && observed?.[DIRECTOR_ID]?.status === 'queued') {
    queue.push({kind: 'think'});
  }
  for (const [actor, fact] of Object.entries(facts.actors)) {
    const before = observed?.[actor];
    const changed = before?.status !== fact.status || before.activityId !== fact.activityId;
    if (waitsOn(fact) && (changed || waitsOn(before) !== waitsOn(fact))) urgent.push({kind: 'wait', actor});
    if (changed && fact.status === 'failed') urgent.push({kind: 'fail', actor});
    if (fact.status === 'running' && (changed || before?.tool !== fact.tool)) {
      enqueueWork(queue, {kind: 'work', actor, tool: fact.tool ?? 'think'});
    }
  }
  if (act && !active(director) && [...act].every(actor => !active(facts.actors[actor]))) queue.push({kind: 'curtain'});

  let playing = state.playing;
  if (playing && !paused) {
    const current = playing.cue;
    const following = queue[0];
    const duration = cueDuration(current);
    const elapsed = now - playing.since;
    if (!cueApplies(current, facts.actors)) playing = undefined;
    else if (duration > 0 && elapsed >= duration) playing = undefined;
    else if (urgent.length || following && (following.kind === 'wait' || following.kind === 'fail') && cueApplies(following, facts.actors)) {
      if (duration > 0) queue.unshift(current);
      playing = undefined;
    } else if (!duration && queue.length) playing = undefined;
    else {
      const updated = withHelperCount(current, helpers);
      playing = updated && {cue: updated, since: playing.since};
    }
  }
  queue.unshift(...urgent);
  queue = queue.flatMap(cue => {
    const updated = withHelperCount(cue, helpers);
    return updated && cueApplies(updated, facts.actors) ? [updated] : [];
  });
  const queuedMs = queue.reduce((ms, cue) => ms + cueDuration(cue), 0);
  let excess = queuedMs > QUEUE_TIME_LIMIT ? queue.length : queue.length - QUEUE_LIMIT;
  if (excess > 0) queue = queue.filter(cue => {
    if (cue.kind !== 'work' || excess <= 0) return true;
    excess -= 1;
    return false;
  });
  if (!playing && !paused) {
    const next = queue.shift();
    if (next) {
      playing = {cue: next, since: now};
      if (next.kind === 'curtain') act = undefined;
    }
  }
  const onStage = stagePoses(state, facts, queue, playing, now);
  return {queue, onStage, seen: added ?? state.seen, observedEvents: facts.events,
    helpers, observed: facts.actors, ...(act && {act}), ...(playing && {playing})};
}

const FRAME_MS = 80;

function bubbleFor(playing: NonNullable<DirectorState['playing']>): string | undefined {
  const {cue, since} = playing;
  const key = cue.kind === 'accept' ? `accept-${cue.verdict}` : cue.kind;
  if (key === 'think' || key === 'assign' || key === 'handoff' || key === 'accept-done' || key === 'accept-redo' || key === 'curtain') {
    const lines = BUBBLES[key];
    return lines[Math.floor(Math.max(0, since) / FRAME_MS) % lines.length];
  }
}

function progress(elapsed: number, duration: number, motion: boolean): number {
  return motion ? Math.min(1, Math.max(0, elapsed / duration)) : 1;
}

function interpolate(from: number, to: number, fraction: number): number {
  return Math.round(from + (to - from) * fraction);
}

interface PropAnchor {readonly x: number; readonly y: number; readonly color: string}

function stageProps(state: DirectorState, facts: StageFacts, geometry: StageGeometry, anchors: ReadonlyMap<string, PropAnchor>,
  actors: readonly ActorView[], now: number, motion: boolean, exits: readonly WorkerExit[]): StageProp[] {
  const props: StageProp[] = [];
  const {playing} = state;
  const cue = playing?.cue;
  const director = anchors.get(DIRECTOR_ID);
  const column = (x: number) => Math.min(geometry.cols - 1, Math.max(0, x));
  if (cue?.kind === 'assign' && director) {
    const colors = new Map(facts.roster.map(actor => [actor.id, actor.color]));
    const first = Math.max(0, Math.min(director.x - cue.actors.length + 1, geometry.cols - cue.actors.length * 2 + 1));
    cue.actors.forEach((actor, index) => {
      const color = colors.get(actor);
      if (color !== undefined) props.push({kind: 'card', x: column(first + 2 * index), y: director.y, color});
    });
  }
  if (playing && cue?.kind === 'handoff' && director) {
    const target = anchors.get(cue.actor);
    if (target) {
      const fraction = progress(now - playing.since, durations.handoff, motion);
      props.push({kind: 'card', x: column(interpolate(director.x, target.x, fraction)),
        y: interpolate(director.y, target.y, fraction), color: target.color});
    }
  }
  if (playing?.cue.kind === 'letter') {
    const from = anchors.get(playing.cue.from), to = anchors.get(playing.cue.to);
    if (from && to) {
      const fraction = progress(now - playing.since, durations.letter, motion);
      props.push({kind: 'letter', x: column(interpolate(from.x, to.x, fraction)),
        y: Math.max(1, interpolate(from.y, to.y, fraction) - Math.round(2 * Math.sin(Math.PI * fraction))), color: from.color});
    }
  }

  if (!state.helpers?.size && cue?.kind !== 'helpers' && !exits.length) return props;
  const helpers: StageProp[] = [];
  const helperColor = facts.roster.find(actor => actor.art === 'automa')?.color ?? defaultPalette.automa;
  const helper = geometry.helperArt ? geometry.spriteCells(geometry.helperArt) : {cols: 1, rows: 1};
  const occupied = new Set<number>();
  for (const actor of actors) {
    const end = Math.min(geometry.cols, actor.x + geometry.spriteCells(actor.art).cols);
    for (let x = Math.max(0, actor.x); x < end; x += 1) occupied.add(x);
  }
  const put = (x: number, color: string, worker: NonNullable<StageProp['worker']>): boolean => {
    if (helpers.length >= HELPER_CAP || x < 0 || x + helper.cols > geometry.cols || helper.rows >= stageEdge(geometry) ||
        Array.from({length: helper.cols}, (_, column) => x + column).some(column => occupied.has(column))) return false;
    helpers.push({kind: 'helper', x, y: stageEdge(geometry), color, worker});
    for (let column = x; column < x + helper.cols; column++) occupied.add(column);
    return true;
  };
  for (const exit of exits) put(exit.x, exit.color, {ref: exit.ref, exit});
  const departing = new Set(exits.map(exit => exit.ref));
  let totalHelpers = 0, visibleWorkers = 0;
  let firstDispatcher: PropAnchor | undefined;
  for (const [actor, anchor] of anchors) {
    const refs = state.helpers?.get(actor);
    const jobs = refs ? [...refs].filter(ref => !departing.has(ref)) : cue?.kind === 'helpers' && cue.actor === actor
      ? Array.from({length: cue.count}, (_, index) => `cue:${actor}:${index}`) : [];
    if (jobs.length) firstDispatcher ??= anchor;
    totalHelpers += jobs.length;
    let next = 0;
    for (let distance = 0; distance < geometry.cols && next < jobs.length && helpers.length < HELPER_CAP; distance += 1) {
      for (const x of [anchor.x + distance, anchor.x - distance]) {
        if (!put(x, helperColor, {ref: jobs[next]!})) continue;
        next++;
        visibleWorkers++;
        if (next === jobs.length || helpers.length === HELPER_CAP) break;
      }
    }
  }
  const last = helpers.at(-1);
  if (last && totalHelpers > visibleWorkers) helpers[helpers.length - 1] = {...last, overflow: totalHelpers - visibleWorkers};
  if (!last && firstDispatcher && geometry.helperArt) {
    helpers.push({kind: 'overflow', x: firstDispatcher.x, y: firstDispatcher.y, color: helperColor, overflow: totalHelpers});
  }
  return [...props, ...helpers];
}

export function stageFrame(state: DirectorState, facts: StageFacts, geometry: StageGeometry, now: number, motion: boolean, hovered?: string,
  positions?: ReadonlyMap<string, StagePoint>, exits: readonly WorkerExit[] = []): StageFrame {
  const {placed, hidden} = slots(facts.roster, geometry);
  const {playing} = state;
  const cue = playing?.cue;
  const subject = cue && ('actor' in cue ? cue.actor : cue.kind === 'letter' ? cue.from : DIRECTOR_ID);
  const directorX = positions?.get(DIRECTOR_ID)?.x ?? placed[DIRECTOR_ID];
  const bubble = playing && bubbleFor(playing);
  const actors: ActorView[] = [];
  const anchors = new Map<string, PropAnchor>();
  for (const actor of facts.roster) {
    if (!Object.hasOwn(placed, actor.id)) continue;
    const position = positions?.get(actor.id);
    const target = position?.x ?? placed[actor.id]!;
    const sprite = geometry.spriteCells(actor.art);
    anchors.set(actor.id, {x: target + Math.floor(sprite.cols / 2), y: (position?.y ?? spriteTop(geometry, actor.art)) - 1, color: actor.color});
    const live = state.onStage[actor.id];
    if (!live || !Object.hasOwn(state.onStage, actor.id)) continue;
    const left = target < (directorX ?? geometry.cols * 0.45);
    const mark: ActorView['mark'] = live.pose === 'wave' ? '!' : live.pose === 'faint' ? 'cross' :
      cue?.kind === 'accept' && subject === actor.id ? cue.verdict === 'done' ? 'check' : 'cross' : undefined;
    let facing: ActorView['facing'] = left || actor.id === DIRECTOR_ID ? 1 : -1;
    if (actor.id === DIRECTOR_ID && cue?.kind === 'accept' && Object.hasOwn(placed, cue.actor)) facing = placed[cue.actor]! < target ? -1 : 1;
    actors.push({id: actor.id, art: actor.art, color: actor.color, pose: live.pose, x: target, ...(position && {y: position.y}), facing,
      frame: motion ? Math.floor(Math.max(0, now - live.since) / FRAME_MS) : 0,
      ...(mark && {mark}), ...(actor.id === DIRECTOR_ID && bubble && {bubble})});
  }
  const subjectActor = facts.roster.find(actor => actor.id === subject);
  const caption = geometry.size === 'full' && subjectActor ? actorCaption(subjectActor, facts) : undefined;
  const hoveredActor = facts.roster.find(actor => actor.id === hovered);
  const focused = actors.find(actor => actor.id === hovered) ?? actors.find(actor => actor.id === subject);
  const props = stageProps(state, facts, geometry, anchors, actors, now, motion, exits);
  if (!focused) return {actors, props, hidden, ...(caption && {caption})};
  const x = Math.max(0, Math.min(geometry.cols - 1, focused.x - 1));
  const end = Math.min(geometry.cols, focused.x + geometry.spriteCells(focused.art).cols + 1);
  const nameplate = hoveredActor?.id === focused.id ? {actor: focused.id, text: actorCaption(hoveredActor, facts), name: hoveredActor.name,
    status: stageActorLabel(facts.actors[focused.id])} : undefined;
  return {actors, props, hidden, spotlight: {actor: focused.id, x, width: Math.max(1, end - x)}, ...(caption && {caption}), ...(nameplate && {nameplate})};
}

function actorCaption(actor: StageActor, facts: StageFacts): string {
  return actor.name + ' · ' + stageActorLabel(facts.actors[actor.id]);
}
