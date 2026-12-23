import {isFinished} from './activity-status.js';
import {isOpenStep, type Activity, type Step} from './contracts.js';
import type {RetryInfo} from './retry-notice.js';
import {randomUUID} from 'node:crypto';
import type {ToolCall} from './messages.js';
import {RuntimeStore} from './store.js';
import {defaultToolTitle} from '../tools/ui-format.js';

export function stepElapsed(step: Step, now = Date.now()): number {
  return step.elapsedMs + (step.state === 'running' && step.runningSince !== undefined ? Math.max(0, now - step.runningSince) : 0);
}
export {settleStep} from './contracts.js';
export {defaultToolTitle as toolTitle} from '../tools/ui-format.js';

/** Runtime owns each request/call clock. Rendering samples it without publishing timer ticks. */
export class Steps {
  private readonly ids = new Set<string>();
  private readonly stepsCache = new Map<string, Step>();
  private groupId: string | undefined;
  private groupThinking: string | undefined;
  constructor(private readonly store: RuntimeStore, private readonly identity: {sessionId: string; ownerId: string; activityId: string},
    private readonly now: () => number = Date.now, private readonly currentStage: () => Step['stage'] = () => undefined) {}
  phase(phase: NonNullable<Activity['phase']>): void {
    const activity = this.store.activities.get(this.identity.sessionId, this.identity.activityId);
    if (activity?.phase === phase && activity.retrySince === undefined && activity.retry === undefined) return;
    if (activity && !isFinished(activity.status)) {
      this.store.activities.update(this.identity.sessionId, this.identity.activityId, {phase,
        ...(activity.retrySince !== undefined ? {retrySince: undefined} : {}), ...(activity.retry !== undefined ? {retry: undefined} : {})});
    }
  }
  /**
   * The wait between a failed request attempt and the next one: the activity's live state is `Reconnecting (n/m)` with its own clock
   * (`Activity.retrySince`) and no step is running. The returned function ends the wait; the next `thinking()` starts a fresh row.
   */
  reconnecting(retry?: RetryInfo): () => void {
    const {sessionId, activityId} = this.identity;
    const activity = this.store.activities.get(sessionId, activityId);
    if (activity && !isFinished(activity.status)) this.store.activities.update(sessionId, activityId, {phase: 'retry', retrySince: this.now(), ...(retry ? {retry} : {})});
    let ended = false;
    return () => {if (!ended) {ended = true; this.phase('model');}};
  }
  /** Ends a request attempt the connection dropped on: `failed`, flagged so its row folds into the retry row and never looks live. */
  interrupted(id: string, retry?: Step['retry'], failureReason?: string): Step {
    const previous = this.get(id), {runningSince: _, waiting: __, drafting: ___, briefCheck: ____, ...rest} = previous;
    const step: Step = {...rest, state: 'failed', elapsedMs: stepElapsed(previous, this.now()), interrupted: true,
      ...(retry ? {retry} : {}), ...(failureReason ? {retryFailureReason: failureReason} : {})};
    this.stepsCache.set(id, step);
    try {this.store.updateMessage(id, {step});} catch {}
    return step;
  }
  thinking(): string {
    this.phase('model');
    this.endGroup('completed');
    this.groupId = randomUUID();
    this.groupThinking = this.create('thinking', {title: 'Thinking', groupId: this.groupId, state: 'running', elapsedMs: 0, runningSince: this.now()}, '');
    return this.groupThinking;
  }
  /**
   * A live-only request clock for a response that streams tool arguments after its thinking step already closed (prose came first).
   * It carries no text and no group, so once finished the timeline drops it and group, ledger and summary bookkeeping stay untouched.
   */
  draftStep(): string {
    return this.create('thinking', {title: 'Thinking', state: 'running', elapsedMs: 0, runningSince: this.now()}, '');
  }
  /** Marks a running request as streaming a tool call's arguments; finished steps never carry it. */
  drafting(id: string, drafting: NonNullable<Step['drafting']>): void {
    const step = this.get(id);
    if (step.state !== 'running') return;
    const updated = {...step, drafting};
    this.stepsCache.set(id, updated);
    this.store.updateMessage(id, {step: updated});
  }
  endGroup(state: 'completed' | 'failed' | 'cancelled'): void {
    if (this.groupThinking) this.store.updateMessage(this.groupThinking, {step: {...this.get(this.groupThinking), groupState: state}});
    this.groupId = undefined; this.groupThinking = undefined;
  }
  tool(call: ToolCall, terminalVisibility?: Step['terminalVisibility'], facts?: Step['facts']): string {
    return this.create('tool', {title: defaultToolTitle(call), callId: call.id, call, ...(facts ? {facts} : {}), ...(terminalVisibility ? {terminalVisibility} : {}), ...(this.groupId ? {groupId: this.groupId} : {}), state: 'queued', elapsedMs: 0}, call.name + '\n' + call.arguments);
  }
  private create(kind: 'thinking' | 'tool', step: Step, text: string): string {
    const stage = this.currentStage();
    if (stage) step = {...step, stage};
    const id = this.store.message(this.identity.sessionId, this.identity.ownerId, kind === 'tool' ? 'notice' : 'assistant', text,
      {activityId: this.identity.activityId, kind, step});
    this.ids.add(id);
    this.stepsCache.set(id, step);
    return id;
  }
  get(id: string): Step {
    const fromStore = this.store.currentStep(id);
    if (fromStore) {
      this.stepsCache.set(id, fromStore);
      return fromStore;
    }
    const cached = this.stepsCache.get(id);
    if (cached) return cached;
    throw new Error('Step not found: ' + id);
  }
  start(id: string): void {
    const step = this.get(id);
    if (['completed', 'failed', 'cancelled', 'running'].includes(step.state)) return;
    this.phase('tool');
    const updated = {...step, state: 'running' as const, runningSince: this.now(), waiting: undefined};
    this.stepsCache.set(id, updated);
    this.store.updateMessage(id, {step: updated});
  }
  wait(id: string, reason: string): () => void {
    const previous = this.get(id);
    if (['completed', 'failed', 'cancelled'].includes(previous.state)) return () => {};
    const {runningSince: _, ...step} = previous;
    this.store.updateMessage(id, {step: {...step, state: 'waiting', elapsedMs: stepElapsed(previous, this.now()), waiting: reason}});
    const r = reason.toLowerCase();
    this.phase(r.includes('approval') || r.includes('permission') ? 'approval'
      : r.includes('retry') ? 'retry'
      : 'question');
    let restored = false;
    return () => {
      if (restored || this.get(id).state !== 'waiting') return;
      restored = true;
      this.store.updateMessage(id, {step: {...this.get(id), state: previous.state, waiting: undefined,
        ...(previous.state === 'running' ? {runningSince: this.now()} : {})}});
      this.phase(previous.state === 'running' && step.title === 'Thinking' ? 'model' : 'tool');
    };
  }
  script(id: string, script: NonNullable<Step['script']>): void {
    const updated = {...this.get(id), script};
    this.stepsCache.set(id, updated);
    this.store.updateMessage(id, {step: updated});
  }
  swarm(id: string, swarm: NonNullable<Step['swarm']>): void {
    const step = this.get(id);
    // A background dispatch keeps publishing after its tool step has ended (the step returned a receipt at once).
    if (['completed', 'failed', 'cancelled'].includes(step.state) && !swarm.background) return;
    const updated = {...step, swarm};
    this.stepsCache.set(id, updated);
    this.store.updateMessage(id, {step: updated});
  }
  /** Live-only progress of a brief check running inside an Actor tool call; `undefined` clears it. */
  briefCheck(id: string, status: Step['briefCheck']): void {
    const step = this.get(id);
    if (['completed', 'failed', 'cancelled'].includes(step.state)) return;
    const {briefCheck: _previous, ...rest} = step;
    const updated: Step = status ? {...rest, briefCheck: status} : rest;
    this.stepsCache.set(id, updated);
    this.store.updateMessage(id, {step: updated});
  }
  /** Records that the `auto` approval model decided this call; the step keeps it through `finish` and the ledger. */
  autoReview(id: string, auto: NonNullable<Step['auto']>): void {
    const updated = {...this.get(id), auto};
    this.stepsCache.set(id, updated);
    this.store.updateMessage(id, {step: updated});
  }
  finish(id: string, state: 'completed' | 'failed' | 'cancelled', text?: string, disposition?: Step['disposition'], planOutline?: string, denial?: Step['denial'], facts?: Step['facts']): Step {
    const previous = this.get(id), {runningSince: _, waiting: __, drafting: ___, interrupted: ____, briefCheck: _____, ...rest} = previous;
    const step: Step = {...rest, state, elapsedMs: stepElapsed(previous, this.now()), ...(facts ? {facts: {...previous.facts, ...facts}} : {}), ...(disposition ? {disposition} : {}), ...(denial ? {denial} : {}), ...(planOutline ? {planOutline} : {})};
    this.stepsCache.set(id, step);
    try {
      this.store.updateMessage(id, {step, ...(text !== undefined ? {text} : {})});
    } catch {}
    return step;
  }
  close(state: 'completed' | 'failed' | 'cancelled'): void {
    this.store.batch(() => {
      for (const id of this.ids) if (isOpenStep(this.get(id))) this.finish(id, state);
      this.endGroup(state);
    });
  }
}
