/**
 * The team event stream: every dispatch and every reply of the team as one ordered list, a pure projection of the runtime snapshot (and the pending
 * deliveries), never stored. The task sidebar's Team tab (`src/tui/panels/team-sidebar.ts`) draws it, the session hub and the headless report carry it, and the
 * graph with replay of a later step reads the same events and the same selected index. An event with no timestamp takes the time of the message record it sits at.
 *
 * Where each kind comes from:
 *  - `user`: a human message (`inputKind` human) in any window; `to` is the window's owner.
 *  - `assign`: a companion activity started by the Director (`inputKind` director); one event per batch (or per round and moment), `to` the owners, `text` the titles.
 *  - `message`: `SendMessage` as the recipient received it (a user-role message with `inputKind` collaboration, envelope `[Event ...]` / `[Message from X · ...]`
 *    removed), and a still pending collaboration or help delivery; one event for a broadcast.
 *  - `workers`: the Automa swarm of a tool message (`step.swarm`): `items` are the jobs; `result` is each settled job (`status` from its state).
 *  - `report`: a settled companion activity handing back its result (`Delegation.result`), to whoever dispatched it.
 *  - `waiting`: work ordered `after` others (`Delegation.after`), and work waiting for an approval or an answer.
 */
import {isDeepStrictEqual} from 'node:util';
import {messageFrame, changedIndices, type MessageFrame} from './message-frame.js';
import {isFinished, isQueuedOrPaused} from './activity-status.js';
import type {Message, RuntimeSnapshot} from './contracts.js';
import {isDirector, DIRECTOR_ID} from './director-id.js';
import {projectDelegations, type Delegation} from './delegations.js';
import {oneLine} from './narration.js';
import {isEchoedEnvelope, isReportEnvelope, parseTeamEnvelope} from './envelope.js';
import {inputKind} from './provenance.js';
import {USER_STEER_NOTICE} from '../prompts/runtime/interruption.js';

export type TeamKind = 'assign' | 'message' | 'workers' | 'result' | 'report' | 'waiting' | 'user';
export type TeamStatus = 'done' | 'blocked' | 'failed' | 'interrupted';
/** One job of a `workers` event: its title, whether it is a fork, and the name its dispatcher gave it (absent for an unnamed worker). */
export interface TeamItem {readonly title: string; readonly fork: boolean; readonly name?: string}
export interface TeamEvent {
  /** Stable across projections (`user:<messageId>`, `assign:<activityId>`, ...). */
  readonly id: string;
  /** Epoch ms. */
  readonly at: number;
  /** An actor id, `user`, or `automa` (a worker: `worker` is its readable id, `dispatcher` the actor that dispatched it). */
  readonly from: string;
  readonly to: readonly string[];
  readonly kind: TeamKind;
  readonly status?: TeamStatus;
  /** A label the sender gave (a message summary, a job title). */
  readonly title?: string;
  /** One line, no message envelope. */
  readonly text: string;
  /** What the detail page opens: a delegation id (`<activityId>` or `<activityId>/<jobId>`), or the id of the message record (then `detail` holds its text). */
  readonly ref: string;
  /** `assign` of a batch of more than one activity, `workers` of more than one job: every delegation id of the dispatch, `ref` being the first (the acts of `team-acts.ts` need them all to follow the work). */
  readonly refs?: readonly string[];
  /** `assign` only: start times of dispatched tasks. Null means the task is still queued or was stopped before starting. */
  readonly starts?: Readonly<Record<string, number | null>>;
  /** `assign` and `workers` only: the Director asked that this dispatch reopen the previous act of the team stage if its round started after that act closed (`continueAct`; only a Director's dispatch carries it). */
  readonly continueAct?: true;
  /** `workers` only: the jobs, in dispatch order. */
  readonly items?: readonly TeamItem[];
  /** `message` and `user`: the full text without its envelope. */
  readonly detail?: string;
  readonly worker?: string;
  /** `result` and `waiting` of a worker: the name its dispatcher gave it, when it has one. */
  readonly workerName?: string;
  readonly dispatcher?: string;
}

export interface TeamInput {
  readonly snapshot: RuntimeSnapshot;
  readonly sessionId: string;
  readonly deliveries?: readonly TeamDelivery[] | undefined;
  readonly now?: number;
}
export interface TeamDelivery {
  readonly id: string; readonly kind: string; readonly status: string; readonly ownerId: string; readonly source: string; readonly text: string; readonly time: number; readonly notice?: unknown;
}

const MERGE_MS = 3000, ASSIGN_MERGE_MS = 5000;
const KIND_RANK: Record<TeamKind, number> = {user: 0, assign: 1, workers: 2, message: 3, waiting: 4, result: 5, report: 6};

interface Candidate {readonly event: Omit<TeamEvent, 'at'>; readonly at: number | undefined; readonly seq: number; readonly order: number}

const jobStatus = (state: string): TeamStatus | undefined =>
  state === 'done' ? 'done' : state === 'blocked' ? 'blocked' : state === 'failed' || state === 'denied' ? 'failed' : state === 'cancelled' || state === 'interrupted' ? 'interrupted' : undefined;
function reportStatus(item: Delegation): TeamStatus {
  const stop = item.stopReason;
  if (item.result?.question) return 'blocked';
  if (item.status === 'cancelled' || stop === 'interrupted' || stop === 'shutdown' || stop === 'cancelled_by_user' || stop === 'cancelled_by_director') return 'interrupted';
  if (item.status === 'failed' || stop === 'error' || stop === 'max_tokens' || stop === 'stalled' || stop === 'refusal') return 'failed';
  return 'done';
}

/** One cursor per consumer. Keep source order (even for equal timestamps)
 * and only revisit replaced records. A reordered ledger starts a new index. */
class TeamRecords {
  readonly posts: Candidate[] = [];
  postRevision = 0;
  readonly first = new Map<string, number>();
  readonly last = new Map<string, number>();
  readonly directed = new Set<string>();
  readonly spoken = new Map<string, string>();
  readonly swarms = new Map<number, Message>();
  readonly known: number[] = [];
  readonly times: (number | undefined)[] = [];
  usesLastTime = false;
  readonly broadcasts = new Map<string, Map<number, number>>();
  private readonly latestSpeech = new Map<string, number>();
  private readonly positions = new Map<number, number>();
  private settledMessageCount = 0;
  private frame?: MessageFrame;
  readonly open = new Set<string>();
  constructor(readonly sessionId: string) {}

  private post(message: Message, seq: number) {
    if (message.role !== 'user' || message.kind !== undefined || message.notice || !message.text.trim() || isReportEnvelope(message.text)) return;
    const kind = inputKind(message);
    if (kind === 'human') {
      const body = message.text.startsWith(USER_STEER_NOTICE) ? message.text.slice(USER_STEER_NOTICE.length).trim() : message.text.trim();
      if (!body) return;
      this.postRevision++;
      this.posts.push({event: {id: 'user:' + message.id, from: 'user', to: [message.ownerId], kind: 'user', text: oneLine(body), ref: message.id, detail: body}, at: message.time, seq, order: seq});
    } else if (kind === 'collaboration' || kind === 'collaboration_interrupt') {
      const parsed = parseTeamEnvelope(message.text);
      const from = parsed.from ?? (message.source && message.source !== 'coordination' ? message.source.toLowerCase() : undefined);
      if (!from || !parsed.body) return;
      const key = from + '\0' + parsed.body;
      // At most one unmerged copy fits in each 3s bucket. Probe both
      // neighbours too, choosing the latest source record even on replay.
      const time = message.time ?? 0, bucket = Math.floor(time / MERGE_MS);
      const buckets = this.broadcasts.get(key) ?? new Map<number, number>();
      let index = -1;
      for (const slot of [bucket - 1, bucket, bucket + 1]) {
        const i = buckets.get(slot);
        if (i !== undefined && Math.abs(time - (this.posts[i]!.at ?? 0)) <= MERGE_MS) index = Math.max(index, i);
      }
      if (index >= 0) {
        const prior = this.posts[index]!;
        if (!prior.event.to.includes(message.ownerId)) {
          this.postRevision++;
          this.posts[index] = {...prior, event: {...prior.event, to: [...prior.event.to, message.ownerId]}};
        }
        return;
      }
      this.postRevision++;
      buckets.set(bucket, this.posts.length);
      this.broadcasts.set(key, buckets);
      this.posts.push({event: {id: 'msg:' + message.id, from, to: [message.ownerId], kind: 'message', ...(parsed.title ? {title: oneLine(parsed.title, 120)} : {}), text: oneLine(parsed.body),
        ref: message.id, detail: parsed.body}, at: message.time, seq, order: seq});
    }
  }

  /** undefined asks the caller to rebuild after deletion, replay or a rewritten post. */
  advance(snapshot: RuntimeSnapshot): boolean | undefined {
    const frame = messageFrame(snapshot);
    let changed = false;
    if (this.frame) {
      const edits = changedIndices(this.frame, frame);
      if (!edits) return;
      for (const i of edits) {
        if (i >= this.settledMessageCount) continue;
        const a = this.frame.at(i)!, b = frame.at(i)!;
        if (a === b) continue;
        if (a.role === 'user' || b.role === 'user' || a.role !== b.role) return;
        if (a.step?.swarm !== b.step?.swarm) {
          const seq = this.positions.get(i);
          if (seq !== undefined) {
            if (!a.step?.swarm || !b.step?.swarm) return;
            this.swarms.set(seq, b);
            changed = true;
          }
        }
        if (b.activityId && b.role === 'assistant' && b.kind !== 'thinking' && a.text !== b.text) {
          const last = this.latestSpeech.get(b.activityId) ?? -1;
          if (last === i && !b.text.trim()) return;
          if (last <= i && b.text.trim()) {
            this.latestSpeech.set(b.activityId, i);
            this.spoken.set(b.activityId, b.text);
            if (!this.open.has(b.activityId)) changed = true;
          }
        }
      }
    }
    for (let i = this.settledMessageCount; i < frame.length; i++) {
      const m = frame.at(i)!, id = m.activityId;
      if (id && m.role === 'assistant' && m.kind !== 'thinking' && m.text.trim()) {
        this.spoken.set(id, m.text);
        this.latestSpeech.set(id, i);
      }
      if (m.sessionId !== this.sessionId) continue;
      const seq = this.known.length;
      this.positions.set(i, seq);
      this.times.push(m.time);
      this.known.push(m.time ?? this.known.at(-1) ?? 0);
      if (id) {
        if (!this.first.has(id)) this.first.set(id, seq);
        this.last.set(id, seq);
        if (m.role === 'user' && m.kind === undefined && inputKind(m) === 'director') this.directed.add(id);
      }
      if (m.step?.swarm) this.swarms.set(seq, m);
      if (m.role === 'user') this.post(m, seq);
      // Ordinary text and tools of an already-known running activity
      // affect neither its assignment nor a report until it settles.
      if (this.usesLastTime || m.role === 'user' || m.step?.swarm || id && (!this.open.has(id) || this.first.get(id) === seq)) changed = true;
    }
    this.frame = frame;
    this.settledMessageCount = frame.length;
    return changed;
  }
}

/** The team event stream of one session, ordered by time (equal times keep record order). */
export function teamEvents(input: TeamInput): TeamEvent[] {
  const records = new TeamRecords(input.sessionId);
  records.advance(input.snapshot);
  return ordered(records, dynamicEvents(input, records));
}

function dynamicEvents(input: TeamInput, records: TeamRecords, delegations = projectDelegations({...input, now: input.now ?? 0}, records)) {
  const {snapshot, sessionId} = input;
  const {first, last, times, broadcasts} = records;
  const activities = snapshot.activities.filter(activity => activity.sessionId === sessionId && activity.kind !== 'anamnesis');
  const byId = new Map(activities.map(activity => [activity.activityId, activity] as const));
  const delegationById = new Map(delegations.map(item => [item.id, item] as const));
  const candidates: Candidate[] = [];
  let order = 0;
  const add = (event: Omit<TeamEvent, 'at'>, at: number | undefined, seq: number) => {candidates.push({event, at, seq, order: order++});};

  const startOf = (activityId: string, depth = 0): number | undefined => {
    const index = first.get(activityId), activity = byId.get(activityId);
    const time = index === undefined ? undefined : times[index];
    if (time !== undefined) return time;
    if (activity?.startedAt !== undefined) return activity.startedAt;
    return activity?.parentActivityId && depth < 8 ? startOf(activity.parentActivityId, depth + 1) : undefined;
  };
  const seqOf = (activityId: string, where: Map<string, number>, depth = 0): number => {
    const index = where.get(activityId);
    if (index !== undefined) return index;
    const parent = byId.get(activityId)?.parentActivityId;
    return parent && depth < 8 ? seqOf(parent, where, depth + 1) : Number.POSITIVE_INFINITY;
  };

  // ------------------------------------------------------------------------------------------------------------------------------ messages
  // A collaboration or help delivery that has not reached its recipient yet.
  for (const delivery of input.deliveries ?? []) {
    if (delivery.status !== 'pending' || delivery.notice || (delivery.kind !== 'collaboration' && delivery.kind !== 'help')) continue;
    const parsed = parseTeamEnvelope(delivery.text);
    const from = parsed.from ?? delivery.source.toLowerCase();
    if (!parsed.body || broadcasts.has(from + '\0' + parsed.body)) continue;
    add({id: 'msg:' + delivery.id, from, to: [delivery.ownerId], kind: 'message', ...(parsed.title ? {title: oneLine(parsed.title, 120)} : {}), text: oneLine(parsed.body), ref: delivery.id, detail: parsed.body}, delivery.time, Number.POSITIVE_INFINITY);
  }

  // ------------------------------------------------------------------------------------------------------------------------------ assignments
  interface Assign {readonly from: string; readonly activities: typeof activities; readonly at: number | undefined; readonly seq: number}
  const assigns: Assign[] = [];
  const dispatched = activities.filter(activity => !isDirector(activity.ownerId) && (activity.inputKind === 'director' ||
    activity.inputKind === undefined && records.directed.has(activity.activityId)));
  const dispatchedIds = new Set(dispatched.map(a => a.activityId));
  const groups = new Map<string, Assign>();
  for (const activity of [...dispatched].sort((a, b) => (startOf(a.activityId) ?? 0) - (startOf(b.activityId) ?? 0))) {
    const parent = activity.parentActivityId ? byId.get(activity.parentActivityId) : undefined;
    const from = parent?.ownerId ?? DIRECTOR_ID, at = startOf(activity.activityId), seq = seqOf(activity.activityId, first);
    const key = JSON.stringify([from, activity.batchId, activity.batchId === undefined ? activity.parentActivityId : null]);
    const group = groups.get(key);
    if (group && (activity.batchId !== undefined || (at ?? 0) - (group.at ?? 0) <= ASSIGN_MERGE_MS)) group.activities.push(activity);
    else {
      const next = {from, activities: [activity], at, seq};
      groups.set(key, next);
      assigns.push(next);
    }
  }
  for (const item of assigns) {
    const titles = item.activities.map(activity => oneLine(delegationById.get(activity.activityId)?.title ?? activity.taskTitle ?? activity.title, 120));
    const starts = Object.fromEntries(item.activities.flatMap<readonly [string, number | null]>(activity => activity.startedAt !== undefined && (item.at === undefined || activity.startedAt >= item.at)
      ? [[activity.activityId, activity.startedAt] as const]
      : isQueuedOrPaused(activity.status) ? [[activity.activityId, null] as const] : []));
    add({id: 'assign:' + item.activities[0]!.activityId, from: item.from, to: [...new Set(item.activities.map(activity => activity.ownerId))], kind: 'assign',
      text: oneLine(titles.join(' ／ ')), ref: item.activities[0]!.activityId, ...(item.activities.length > 1 ? {refs: item.activities.map(activity => activity.activityId)} : {}),
      ...(Object.keys(starts).length ? {starts} : {}),
      ...(item.activities.some(activity => activity.continueAct) ? {continueAct: true as const} : {})}, item.at, item.seq);
  }

  // ------------------------------------------------------------------------------------------------------------------------------ Automa
  const jobAt = new Map<string, {at: number | undefined; seq: number}>();
  records.swarms.forEach((message, seq) => {
    const swarm = message.step?.swarm, dispatcher = message.activityId ? byId.get(message.activityId) : undefined;
    if (!swarm || !dispatcher || !swarm.jobs.length) return;
    const ids = swarm.jobs.map((job, index) => dispatcher.activityId + '/' + (job.id ?? '#' + (index + 1)));
    ids.forEach(id => {if (!jobAt.has(id)) jobAt.set(id, {at: message.time, seq});});
    const forks = swarm.jobs.filter(job => job.kind === 'fork').length;
    add({id: 'workers:' + message.id, from: dispatcher.ownerId, to: [], kind: 'workers', text: swarm.jobs.length + (forks === swarm.jobs.length ? (forks === 1 ? ' fork' : ' forks') : swarm.jobs.length === 1 ? ' worker' : ' workers'),
      ref: ids[0]!, ...(ids.length > 1 ? {refs: ids} : {}), ...(swarm.continueAct ? {continueAct: true as const} : {}), items: swarm.jobs.map(job => ({title: oneLine(job.title, 80), fork: job.kind === 'fork', ...(job.name ? {name: job.name} : {})}))}, message.time, seq);
  });

  // ------------------------------------------------------------------------------------------------------------------------------ results, reports, waits
  for (const item of delegations) {
    if (item.kind === 'automa') {
      const status = jobStatus(item.status);
      if (item.result && status) {
        const where = jobAt.get(item.id);
        add({id: 'result:' + item.id, from: 'automa', to: [item.ownerId], kind: 'result', status, title: oneLine(item.title, 80), text: oneLine(item.result.summary),
          ref: item.id, ...(item.jobId ? {worker: item.jobId} : {}), ...(item.workerName ? {workerName: item.workerName} : {}), dispatcher: item.ownerId},
        where?.at === undefined ? undefined : where.at + (item.durationMs ?? 0), where?.seq ?? Number.POSITIVE_INFINITY);
      }
      if (item.after?.length && item.status !== 'skipped') {
        const where = jobAt.get(item.id);
        const owners = item.after.map(id => delegationById.get(id)?.workerName ?? delegationById.get(id)?.jobId ?? id.split('/')[1] ?? id);
        add({id: 'wait:' + item.id, from: 'automa', to: [item.ownerId], kind: 'waiting', text: 'waiting on ' + owners.join(', '), ref: item.id, ...(item.jobId ? {worker: item.jobId} : {}), ...(item.workerName ? {workerName: item.workerName} : {}), dispatcher: item.ownerId}, where?.at, where?.seq ?? Number.POSITIVE_INFINITY);
      }
      continue;
    }
    if (item.kind !== 'actor') continue;
    const activity = byId.get(item.id);
    if (!activity) continue;
    const parent = activity.parentActivityId ? byId.get(activity.parentActivityId) : undefined;
    const directed = activity.inputKind === 'director' || activity.inputKind === undefined && dispatchedIds.has(activity.activityId);
    if (item.result) {
      const status = reportStatus(item);
      // A task woken by a message reports through its messages; only how it went wrong is told.
      if (directed || status !== 'done') {
        const summary = item.result.summary && !isEchoedEnvelope(item.result.summary) ? item.result.summary : item.title;
        const to = directed ? [parent?.ownerId ?? DIRECTOR_ID] : [DIRECTOR_ID];
        const finished = item.result.finishedAt ?? (last.has(item.id) ? times[last.get(item.id)!] : undefined);
        add({id: 'report:' + item.id, from: item.ownerId, to, kind: 'report', status, text: oneLine(summary), ref: item.id}, finished, seqOf(item.id, last));
      }
    }
    const waitAt = startOf(item.id);
    if (item.after?.length) {
      const names = [...new Set(item.after.map(id => delegationById.get(id)?.ownerId ?? id))];
      // Only a wait that held up the work: a prerequisite that had already ended when this was dispatched is not one.
      const held = item.after.some(id => {const other = delegationById.get(id); return !other || other.finishedAt === undefined || waitAt === undefined || other.finishedAt > waitAt;});
      if (held) add({id: 'wait:' + item.id, from: item.ownerId, to: names, kind: 'waiting', text: 'waiting on ' + names.join(', '), ref: item.id}, waitAt, seqOf(item.id, first));
    }
    if (item.waiting && (item.waiting.kind === 'approval' || item.waiting.kind === 'question')) {
      add({id: 'wait:' + item.id + (item.after?.length ? ':user' : ''), from: item.ownerId, to: ['user'], kind: 'waiting', text: item.waiting.text, ref: item.id}, last.has(item.id) ? times[last.get(item.id)!] : waitAt, seqOf(item.id, last));
    }
  }

  // ------------------------------------------------------------------------------------------------------------------------------ order
  // A record without a time takes the time of the nearest earlier message record to preserve message order.
  return candidates;
}

function ordered(records: TeamRecords, dynamic: Candidate[]) {
  const {known} = records;
  const timed = records.posts.concat(dynamic).map(item => {
    const at = item.at ?? (Number.isFinite(item.seq) ? known[item.seq] : known.at(-1)) ?? 0;
    return {event: {...item.event, at} as TeamEvent, seq: item.seq, order: item.order};
  });
  timed.sort((a, b) => a.event.at - b.event.at || (a.seq === b.seq ? 0 : a.seq - b.seq) || KIND_RANK[a.event.kind] - KIND_RANK[b.event.kind] || a.order - b.order);
  return timed.map(item => item.event);
}

/** The ids of the members that took part in a list of events (senders and recipients, `user` last), in order of first appearance. */
export function teamMembers(events: readonly TeamEvent[]): string[] {
  const members: string[] = [];
  for (const event of events) for (const id of [event.kind === 'result' || event.kind === 'waiting' && event.from === 'automa' ? event.dispatcher ?? event.from : event.from, ...event.to]) {
    if (id !== 'automa' && !members.includes(id)) members.push(id);
  }
  return [...members.filter(id => id !== 'user'), ...members.filter(id => id === 'user')];
}
/** Whether a member took part in an event (as the sender, a recipient, or the dispatcher of a worker). */
export const involves = (event: TeamEvent, member: string): boolean => event.from === member || event.to.includes(member) || event.dispatcher === member;

// Parsing a phase update also copies nested data such as after and actorDispatch.
// Compare only changed records and keep new activity fields significant by default.
function sameTeamActivities(before: RuntimeSnapshot['activities'], after: RuntimeSnapshot['activities']) {
  if (before === after) return true;
  if (before.length !== after.length) return false;
  const fields = ({phase, retrySince, retry, fingerprint, version, ...rest}: typeof before[number]) => rest;
  return before.every((a, i) => a === after[i] || isDeepStrictEqual(fields(a), fields(after[i]!)));
}

/** Sidebar and team events depend on message membership, conversations and swarms, not
 * running tool internals or thinking text. Check the entire delta even after skipped publications. */
export function sameTeamInputs(before: RuntimeSnapshot, after: RuntimeSnapshot): boolean {
  if (before.interactions !== after.interactions || !sameTeamActivities(before.activities, after.activities)) return false;
  const old = messageFrame(before), next = messageFrame(after);
  if (old.length !== next.length) return false;
  const indices = changedIndices(old, next);
  for (let n = 0; n < (indices?.length ?? old.length); n++) {
    const i = indices?.[n] ?? n;
    const a = old.at(i)!, b = next.at(i)!;
    if (a === b) continue;
    if (a.id !== b.id || a.time !== b.time || a.sessionId !== b.sessionId || a.activityId !== b.activityId || a.ownerId !== b.ownerId ||
        a.kind !== b.kind || a.role !== b.role || (a.kind !== 'tool' && a.kind !== 'thinking') || a.step?.swarm !== b.step?.swarm ||
        a.step?.state !== 'running' || b.step?.state !== 'running') return false;
  }
  return true;
}

/**
 * Memoises the projection: the same events (the same array) while the store revision, the session and the pending deliveries are unchanged, and also while
 * a new revision projects to an identical list, so a view that lays the stream out again only when it changes never does for an unrelated store change.
 */
export class TeamStream {
  private static readonly stores = new WeakMap<object, TeamStream>();
  /** Board and sidebar read the same store-only projection. Pending mailbox events belong to the hub. */
  static forStore(store: object): TeamStream {
    let stream = this.stores.get(store);
    if (!stream) this.stores.set(store, stream = new TeamStream());
    return stream;
  }
  private previous?: RuntimeSnapshot;
  private deliveries: TeamInput['deliveries'];
  private records?: TeamRecords;
  private dynamic: Candidate[] = [];
  private fallback: (number | undefined)[] = [];
  private postRevision = -1;
  private projected: Delegation[] = [];
  get delegations(): readonly Delegation[] {return this.projected;}
  private events: readonly TeamEvent[] = [];
  /** Counts projections computed; tests assert an unchanged revision computes none. */
  computed = 0;
  /** Moves exactly when the list of events changes (the revision the hub reports). */
  changes = 0;
  get(input: TeamInput): readonly TeamEvent[] {
    const {snapshot, sessionId} = input;
    const deliveries = input.deliveries;
    const stable = this.records?.sessionId === sessionId && deliveries === this.deliveries;
    if (stable && this.previous && (snapshot === this.previous ||
        snapshot.revision < this.previous.revision && snapshot.activities === this.previous.activities && snapshot.interactions === this.previous.interactions)) {
      return this.events;
    }
    const prior = this.previous;
    this.previous = snapshot;
    this.deliveries = deliveries;
    const changed = this.records?.sessionId === sessionId ? this.records.advance(snapshot) : undefined;
    if (changed === undefined) {
      this.records = new TeamRecords(sessionId);
      this.records.advance(snapshot);
    } else if (!changed && stable && prior && prior.interactions === snapshot.interactions && sameTeamActivities(prior.activities, snapshot.activities)) {
      return this.events;
    }
    this.computed++;
    const records = this.records!;
    records.open.clear();
    for (const a of snapshot.activities) if (a.sessionId === sessionId && !isFinished(a.status) && a.status !== 'waiting_input') records.open.add(a.activityId);
    this.projected = projectDelegations(input, records);
    const candidates = dynamicEvents(input, records, this.projected);
    // Posted messages are immutable. Compare only derived dispatches,
    // pending deliveries and results, including their fallback times.
    records.usesLastTime = candidates.some(item => item.at === undefined && item.seq === Infinity);
    const times = candidates.map(item => item.at ?? records.known.at(item.seq === Infinity ? -1 : item.seq));
    if (changed !== undefined && this.postRevision === records.postRevision && isDeepStrictEqual(times, this.fallback) &&
        isDeepStrictEqual(candidates, this.dynamic)) return this.events;
    this.dynamic = candidates;
    this.fallback = times;
    this.postRevision = records.postRevision;
    const next = ordered(records, candidates);
    // On reset only, equivalent replayed records still preserve the consumer's identity.
    if (this.computed > 1 && next.length === this.events.length &&
        changed === undefined &&
        isDeepStrictEqual(next, this.events)) return this.events;
    this.events = next;
    this.changes++;
    return next;
  }
}
