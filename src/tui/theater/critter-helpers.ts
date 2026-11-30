import type {TeamStatus} from '../../runtime/team-events.js';
import {poseDuration, type CritterPose} from './critter.js';
import type {StageProp, WorkerExit} from './layout.js';

interface VisibleWorker {
  readonly ref: string;
  readonly x: number;
  readonly color: string;
  readonly since: number;
  readonly exit?: WorkerExit;
}
export type HelperPlayback = ReadonlyMap<string, VisibleWorker>;

/** A result only gets a departure if that exact worker was visible. Hidden jobs never claim a slot. */
export function helperDepartures(previous: HelperPlayback, results: ReadonlyMap<string, TeamStatus | undefined>, tick: number): readonly WorkerExit[] {
  const exits: WorkerExit[] = [];
  for (const {ref, x, color, exit} of previous.values()) {
    if (exit) {
      if (tick - exit.since < poseDuration(exit.pose)) exits.push(exit);
    } else if (results.has(ref)) {
      exits.push({ref, x, color, since: tick, pose: results.get(ref) === 'done' ? 'automaDone' : 'automaFail'});
    }
  }
  return exits;
}

export function stepHelpers(previous: HelperPlayback, props: readonly StageProp[], tick: number): HelperPlayback {
  const visible = new Map<string, VisibleWorker>();
  for (const {kind, worker, x, color} of props) {
    if (kind !== 'helper' || !worker) continue;
    const {ref, exit} = worker;
    visible.set(ref, {ref, x, color, since: previous.get(ref)?.since ?? tick, ...(exit && {exit})});
  }
  return visible;
}

export function helperPose(worker: VisibleWorker, tick: number, motion: boolean): {readonly pose: CritterPose; readonly tick: number} {
  if (worker.exit) return {pose: worker.exit.pose, tick: motion ? tick - worker.exit.since : 0};
  const age = tick - worker.since;
  if (motion && age < poseDuration('automaSpawn')) return {pose: 'automaSpawn', tick: age};
  return {pose: 'type', tick: motion ? age - poseDuration('automaSpawn') : 0};
}
