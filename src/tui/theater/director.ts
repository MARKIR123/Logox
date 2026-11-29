import type {ActivityStatus} from '../../runtime/contracts.js';
import {DIRECTOR_ID} from '../../runtime/director-id.js';
import type {TeamEvent} from '../../runtime/team-events.js';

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
}

export interface StageFacts {
  readonly roster: readonly StageActor[];
  readonly actors: Readonly<Record<string, ActorFact>>;
  readonly events: readonly TeamEvent[];
}

type Verdict = 'done' | 'redo';
export type Cue = {kind: 'think'} | {kind: 'assign'; actors: string[]} | {kind: 'enter'; actor: string} |
  {kind: 'work'; actor: string; tool: ToolClass} | {kind: 'letter'; from: string; to: string} |
  {kind: 'helpers'; actor: string; count: number} | {kind: 'report'; actor: string; verdict: Verdict} |
  {kind: 'accept'; actor: string; verdict: Verdict} | {kind: 'curtain'} | {kind: 'wait'; actor: string} |
  {kind: 'fail'; actor: string} | {kind: 'exit'; actor: string};

interface OnStage {pose: Pose; since: number}
export interface DirectorState {
  readonly queue: readonly Cue[];
  readonly playing?: {readonly cue: Cue; readonly since: number};
  readonly onStage: Readonly<Record<string, OnStage>>;
  readonly seen: ReadonlySet<string>;
  /** Outstanding worker refs by dispatcher, including helpers beyond the display cap. */
  readonly helpers?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly observed?: StageFacts['actors'];
  /** An empty set is a solo act. */
  readonly act?: ReadonlySet<string>;
}

const durations: Record<Cue['kind'], number> = {
  think: 0, assign: 600, enter: 1200, work: 0, letter: 1000, helpers: 600, report: 600,
  accept: 800, curtain: 1500, wait: 0, fail: 0, exit: 0,
};
const ENTRANCE_INTERVAL = 500;
const HELPER_CAP = 3;
const QUEUE_LIMIT = 6;
const QUEUE_TIME_LIMIT = 8000;

export function cueDuration(cue: Cue): number {
  return durations[cue.kind];
}

function active(fact: ActorFact | undefined): boolean {
  return fact?.status === 'running' || fact?.status === 'waiting_input' || fact?.status === 'queued' || fact?.status === 'paused';
}

function workPose(tool: ToolClass = 'think'): Pose {
  return tool === 'think' ? 'think' : `work-${tool}`;
}

function restingPose(actor: string, fact: ActorFact | undefined, busy: boolean): Pose {
  if (fact?.status === 'running') return workPose(fact.tool);
  if (fact?.status === 'waiting_input') return 'wave';
  if (fact?.status === 'queued' || fact?.status === 'paused') return 'doze';
  return actor === DIRECTOR_ID || busy ? 'idle' : 'doze';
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
  const busy = Object.values(facts.actors).some(active);
  const onStage = Object.fromEntries(facts.roster.flatMap(({id}) => {
    const fact = facts.actors[id];
    if (id !== DIRECTOR_ID && !active(fact) && fact?.status !== 'failed') return [];
    const pose = fact?.status === 'failed' ? 'faint' : restingPose(id, fact, busy);
    return [[id, {pose, since: now}]];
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
  return {queue: [], onStage, seen: new Set(facts.events.map(event => event.id)), helpers, observed: facts.actors, ...(act && {act})};
}

function cueApplies(cue: Cue, actors: StageFacts['actors']): boolean {
  switch (cue.kind) {
    case 'think': return actors[DIRECTOR_ID]?.status === 'running';
    case 'work': return actors[cue.actor]?.status === 'running';
    case 'wait': return actors[cue.actor]?.status === 'waiting_input';
    case 'fail': return actors[cue.actor]?.status === 'failed';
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
  const busy = !!cue || queue.length > 0 || Object.values(facts.actors).some(active);
  const curtainEnded = state.playing?.cue.kind === 'curtain' && now - state.playing.since >= durations.curtain;
  const entering = new Set(queue.flatMap(cue => cue.kind === 'enter' ? [cue.actor] : []));
  const pendingWork = new Set(queue.flatMap(cue => cue.kind === 'work' ? [cue.actor] : []));
  const onStage: Record<string, OnStage> = Object.fromEntries(facts.roster.flatMap(({id}) => {
    const fact = facts.actors[id], previous = state.onStage[id];
    const offstage = entering.has(id) && fact?.status !== 'waiting_input';
    if (!previous && id !== DIRECTOR_ID && id !== subject && (offstage || !active(fact))) return [];
    let pose = restingPose(id, fact, busy);
    if (fact?.status === 'running' && offstage) pose = 'idle';
    else if (fact?.status === 'running' && pendingWork.has(id) && previous?.pose !== 'walk') {
      const previousPose = previous?.pose;
      pose = previousPose === 'think' || previousPose?.startsWith('work-') ? previousPose : 'idle';
    }
    if (fact?.status === 'failed' && previous?.pose === 'faint' && !curtainEnded) pose = 'faint';
    if (previous?.pose === 'walk' && now - previous.since < durations.enter &&
        fact?.status !== 'cancelled' && fact?.status !== 'failed' && fact?.status !== 'waiting_input') pose = 'walk';
    if (fact?.status === 'cancelled' && state.observed?.[id]?.status !== 'cancelled') pose = 'idle';
    return [[id, previous?.pose === pose ? previous : {pose, since: now}]];
  }));
  const place = (actor: string, pose: Pose) => {
    if (onStage[actor]) onStage[actor] = {pose, since: playing?.since ?? now};
  };
  if (cue?.kind === 'fail') place(cue.actor, 'faint');
  if (cue?.kind === 'wait') place(cue.actor, 'wave');
  if (cue?.kind === 'exit') place(cue.actor, 'idle');
  if (cue?.kind === 'enter') {
    const status = facts.actors[cue.actor]?.status;
    if (status !== 'waiting_input' && status !== 'failed' && status !== 'cancelled') place(cue.actor, 'walk');
    if (onStage[DIRECTOR_ID]?.pose !== 'wave' && onStage[DIRECTOR_ID]?.pose !== 'faint') place(DIRECTOR_ID, 'cane-raise');
  }
  if (subject !== undefined && !['walk', 'faint', 'wave'].includes(onStage[subject]?.pose ?? 'idle')) {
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

export function stepDirector(state: DirectorState, facts: StageFacts, now: number): DirectorState {
  let queue = [...state.queue];
  const seen = new Set(state.seen);
  const helpers = new Map(state.helpers);
  let act = state.act;
  // Recheck an act's pending curtain after new events and activity changes.
  if (act && queue.at(-1)?.kind === 'curtain') queue.pop();
  for (const event of facts.events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    switch (event.kind) {
      case 'assign': {
        const actors = [...new Set(event.to)];
        act = new Set([...(act ?? []), ...actors]);
        queue.push({kind: 'assign', actors}, ...actors.map((actor): Cue => ({kind: 'enter', actor})));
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
    if (changed && fact.status === 'waiting_input') urgent.push({kind: 'wait', actor});
    if (changed && fact.status === 'failed') urgent.push({kind: 'fail', actor});
    if (fact.status === 'running' && (changed || before?.tool !== fact.tool)) {
      enqueueWork(queue, {kind: 'work', actor, tool: fact.tool ?? 'think'});
    }
  }
  if (act && !active(director) && [...act].every(actor => !active(facts.actors[actor]))) queue.push({kind: 'curtain'});

  let playing = state.playing;
  if (playing) {
    const current = playing.cue;
    const following = queue[0];
    const duration = current.kind === 'enter' && following?.kind === 'enter' ? ENTRANCE_INTERVAL : cueDuration(current);
    const elapsed = now - playing.since;
    if (!cueApplies(current, facts.actors)) playing = undefined;
    else if (duration > 0 && elapsed >= duration) playing = undefined;
    else if (urgent.length) {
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
  if (!playing) {
    const next = queue.shift();
    if (next) {
      playing = {cue: next, since: now};
      if (next.kind === 'curtain') act = undefined;
    }
  }
  const onStage = stagePoses(state, facts, queue, playing, now);
  return {queue, onStage, seen, helpers, observed: facts.actors, ...(act && {act}), ...(playing && {playing})};
}
