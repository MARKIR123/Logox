import {randomUUID} from 'node:crypto';
import {MessageFrame, messageFrame} from './message-frame.js';
export {appendedMessageIndices} from './message-frame.js';
import {Activities, activityKey} from './activities.js';
import {Interactions} from './interactions.js';
import {immutable, isOpenStep, settleStep, type Message, type PendingInput, type RuntimeSnapshot, type Step} from './contracts.js';
import type {SystemEvent} from './system-events.js';

/** Coalescing window (ms) for streaming `appendMessage` chunks (~20 Hz). */
export const STREAM_COALESCE_MS = 50;
export const BACKGROUND_STREAM_MS = 250;
type Collection = 'messages' | 'activities' | 'interactions' | 'pending';

export class RuntimeStore {
  private readonly listeners = new Set<() => void>();
  private readonly messages: Message[] = [];
  private readonly messageIndex = new Map<string, number>();
  // IDs survive replay sorting and in-place compaction. Finished history needs no entries.
  private readonly openSteps = new Map<string, Set<string>>();
  private readonly dirty = new Set<number>();
  private reordered = false;
  private chronological = true;
  private readonly pendingAppends = new Map<string, string>();
  private pending: readonly PendingInput[] = Object.freeze([]);
  private snapshot: RuntimeSnapshot = new MessageFrame([]).publish({revision: 0, pending: this.pending, activities: Object.freeze([]), interactions: Object.freeze([])});
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private streamCadence = STREAM_COALESCE_MS;
  private _structureRevision = 0;
  private batchDepth = 0;
  private readonly changed = new Set<Collection>();
  private flushRequested = false;

  readonly activities = new Activities(() => this.publish('activities'), (sessionId, activityId, status) => this.settleActivitySteps(sessionId, activityId, status));
  readonly interactions = new Interactions(() => this.publish('interactions'));
  /**
   * Moves on every structural change (new/updated messages, activities, interactions, pending inputs, or early streaming
   * transitions that can affect status), and stays unchanged during steady-state mid-reply text streaming.
   */
  get structureRevision(): number {
    return this._structureRevision;
  }
  readonly getSnapshot = (): RuntimeSnapshot => {
    // Synchronous callers with no subscribers (e.g. unit tests) see appended text immediately; with live UI subscribers,
    // keep the snapshot reference stable between coalesced publishes so React concurrent renders never tear/restart.
    if (!this.batchDepth && this.pendingAppends.size > 0 && this.listeners.size === 0) this.flush();
    return this.snapshot;
  };
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Observe changes to any selected collection, always from one committed snapshot.
   * Like subscribe(), registration does not emit an initial value. */
  subscribeTo(collections: readonly Collection[], listener: (snapshot: RuntimeSnapshot) => void): () => void {
    let seen = this.snapshot;
    return this.subscribe(() => {
      const previous = seen;
      // Advance before calling out: a listener may synchronously publish again.
      seen = this.snapshot;
      if (collections.some(key => key === 'messages' ? messageFrame(previous) !== messageFrame(seen) : previous[key] !== seen[key])) listener(seen);
    });
  }

  /** Runs bulk mutations (such as session replay) and publishes one snapshot when the outermost batch exits. */
  batch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (!this.batchDepth && this.flushRequested) this.flush();
    }
  }

  /** Startup replay can yield to other sessions without publishing partial history. */
  async replay(fn: () => Promise<void>): Promise<void> {
    this.batchDepth++;
    try {await fn();}
    finally {
      this.batchDepth--;
      if (!this.batchDepth && this.flushRequested) this.flush();
    }
  }

  flush(): void {
    if (this.batchDepth) {
      this.flushRequested = true;
      return;
    }
    this.flushRequested = false;
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
    }
    if (!this.changed.size && !this.pendingAppends.size) return;
    const indices: number[] | undefined = !this.changed.has('messages') && this.pendingAppends.size ? [] : undefined;
    const {applied, structural} = this.applyPendingAppends(indices);
    if (this.changed.size || structural) this._structureRevision++;
    // One revision includes both the buffered tail and the control event.
    // Collections own frozen entries. Keep untouched arrays stable for selectors.
    const previous = this.snapshot;
    const prior = messageFrame(previous);
    const frame = applied || this.changed.has('messages')
      ? this.reordered ? new MessageFrame(this.messages) : new MessageFrame(this.messages, {previous: prior, changed: [...this.dirty], appended: indices})
      : prior;
    this.dirty.clear();
    this.reordered = false;
    this.snapshot = frame.publish({
      revision: previous.revision + 1,
      pending: this.pending,
      activities: this.changed.has('activities') ? this.activities.list() : previous.activities,
      interactions: this.changed.has('interactions') ? this.interactions.list() : previous.interactions,
    });
    this.changed.clear();
    for (const listener of this.listeners) listener();
  }

  private publish(collection: Collection): void {
    this.changed.add(collection);
    this.flush();
  }

  message(sessionId: string, ownerId: string, role: Message['role'], text: string, origin: Pick<Message, 'attachments' | 'activityId' | 'source' | 'kind' | 'reasoningSource' | 'time' | 'inputKind' | 'step' | 'notice' | 'networkNotice' | 'reportOf'> = {}): string {
    const id = randomUUID();
    this.messageIndex.set(id, this.messages.length);
    const message = immutable({id, sessionId, ownerId, role, text, time: Date.now(), ...origin});
    this.dirty.add(this.messages.length);
    if ((message.time ?? 0) < (this.messages.at(-1)?.time ?? -Infinity)) this.chronological = false;
    this.messages.push(message);
    if (isOpenStep(message.step)) this.trackStep(message, true);
    this.publish('messages');
    return id;
  }
  system(event: Pick<SystemEvent, 'id' | 'sessionId' | 'ownerId' | 'text' | 'time' | 'activityId' | 'presentation' | 'title' | 'networkNotice' | 'externalReport' | 'reentry'> &
    Partial<Pick<SystemEvent, 'kind'>>, replay = false): void {
    if (this.messageIndex.has(event.id)) return;
    const {id, sessionId, ownerId, text, time, activityId, presentation, title} = event;
    const entry = immutable({id, sessionId, ownerId, text, time, role: 'system' as const, systemReplay: replay,
      ...(activityId ? {activityId} : {}), ...(presentation !== undefined ? {systemPresentation: presentation} : {}),
      ...(title !== undefined ? {systemTitle: title} : {}), ...(event.kind !== undefined ? {systemEventKind: event.kind} : {}),
      ...(event.externalReport ? {externalReport: event.externalReport} : {}),
      ...(event.networkNotice ? {networkNotice: event.networkNotice} : {}),
      ...(event.reentry ? {reentry: true} : {})});
    const lastTime = this.messages.at(-1)?.time ?? -Infinity;
    this.dirty.add(this.messages.length);
    this.messages.push(entry);
    if ((entry.time ?? 0) < lastTime) {
      this.reordered = true;
      if (!this.chronological) {
        this.messages.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
        this.chronological = true;
        this.rebuildIndex();
      } else {
        // Late notices usually trail the latest message by one slot. Preserve equal-time order.
        let i = this.messages.length - 1;
        while (i && (this.messages[i - 1]!.time ?? 0) > time) {
          const previous = this.messages[i - 1]!;
          this.messages[i--] = previous;
          this.messageIndex.set(previous.id, i + 1);
        }
        this.messages[i] = entry;
        this.messageIndex.set(id, i);
      }
    } else {
      this.messageIndex.set(id, this.messages.length - 1);
    }
    this.publish('messages');
  }
  /** Only display deltas wait. Structural updates (including completion) still flush immediately. */
  setStreamCadence(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) throw new RangeError('Invalid stream cadence');
    if (ms === this.streamCadence) return;
    const faster = ms < this.streamCadence;
    this.streamCadence = ms;
    if (this.publishTimer) {
      if (faster) this.flush();
      else {clearTimeout(this.publishTimer); this.scheduleStream();}
    }
  }
  private scheduleStream() {
    this.publishTimer = setTimeout(() => this.flush(), this.streamCadence);
    this.publishTimer.unref?.();
  }
  appendMessage(id: string, text: string): void {
    const index = this.messageIndex.get(id);
    if (index === undefined || !this.messages[index]) throw new Error('Message not found: ' + id);
    if (!text) return;
    const existing = this.pendingAppends.get(id);
    this.pendingAppends.set(id, existing !== undefined ? existing + text : text);
    if (!this.publishTimer) this.scheduleStream();
  }
  /** The stop button tracks a single running call, including calls without an activity. */
  runningStep(id: string): Step | undefined {
    const step = this.currentStep(id);
    return step?.state === 'running' ? step : undefined;
  }
  /** For step writers only. Within a batch the last published snapshot may be behind. */
  currentStep(id: string): Step | undefined {
    const index = this.messageIndex.get(id);
    return index === undefined ? undefined : this.messages[index]?.step;
  }
  updateMessage(id: string, patch: Partial<Pick<Message, 'text' | 'step' | 'role' | 'reasoningSource' | 'droppedByAttempt' | 'externalReport'>>): void {
    const index = this.messageIndex.get(id);
    if (index === undefined) throw new Error('Message not found: ' + id);
    // An explicit replacement wins over chunks already received for this ID.
    if (this.pendingAppends.has(id)) this.applyPendingAppends();
    const previous = this.messages[index]!;
    const next = immutable({...previous, ...patch});
    this.dirty.add(index);
    this.messages[index] = next;
    if (previous.step !== next.step) {
      const open = isOpenStep(next.step);
      if (isOpenStep(previous.step) !== open) this.trackStep(next, open);
    }
    this.publish('messages');
  }
  /** Messages waiting for a busy target (shown above the composer, never in the timeline). */
  addPending(input: Pick<PendingInput, 'sessionId' | 'ownerId' | 'windowId' | 'text'> & Partial<Pick<PendingInput, 'id' | 'time' | 'restored' | 'attachments' | 'commandKey'>>): string {
    const id = input.id ?? randomUUID();
    this.pending = immutable([...this.pending, immutable({time: Date.now(), ...input, id})]);
    this.publish('pending');
    return id;
  }
  takePending(id: string): PendingInput | undefined {
    const item = this.pending.find(entry => entry.id === id);
    if (!item) return undefined;
    this.pending = immutable(this.pending.filter(entry => entry.id !== id));
    this.publish('pending');
    return item;
  }
  clearTimeline(sessionId: string): void {
    this.batch(() => {
      // Validate the session before touching drafts or messages.
      this.activities.clearSession(sessionId);
      if (this.pending.some(item => item.sessionId === sessionId)) {
        this.pending = immutable(this.pending.filter(item => item.sessionId !== sessionId));
        this.publish('pending');
      }
      this.removeMessages(message => message.sessionId === sessionId);
    });
  }
  /** Removes a recalled activity and all of its messages from the live store so the round reads as if it was never sent. */
  purgeActivity(sessionId: string, activityId: string): void {
    this.batch(() => {
      if (this.activities.purge(sessionId, activityId)) this.publish('activities');
      this.removeMessages(message => message.sessionId === sessionId && message.activityId === activityId);
    });
  }
  /** Compact in place. Published arrays are separate, and retained IDs keep their order. */
  private removeMessages(remove: (message: Message) => boolean): void {
    let write = 0;
    for (let index = 0; index < this.messages.length; index++) {
      const message = this.messages[index]!;
      if (remove(message)) {
        if (isOpenStep(message.step)) this.trackStep(message, false);
        this.messageIndex.delete(message.id);
        this.pendingAppends.delete(message.id);
        continue;
      }
      if (write !== index) {
        this.messages[write] = message;
        this.messageIndex.set(message.id, write);
      }
      write++;
    }
    if (write === this.messages.length) return;
    this.reordered = true;
    this.messages.length = write;
    this.publish('messages');
  }
  private trackStep(message: Message, open: boolean): void {
    if (!message.activityId) return;
    const key = activityKey(message.sessionId, message.activityId);
    const ids = this.openSteps.get(key);
    if (open) {
      if (ids) ids.add(message.id);
      else this.openSteps.set(key, new Set([message.id]));
    } else if (ids) {
      ids.delete(message.id);
      if (!ids.size) this.openSteps.delete(key);
    }
  }
  /** A finished activity owns no running step: a clock must not outlive the work it times. */
  private settleActivitySteps(sessionId: string, activityId: string, status: 'completed' | 'failed' | 'cancelled'): void {
    const key = activityKey(sessionId, activityId);
    const ids = this.openSteps.get(key);
    if (!ids) return;
    const at = Date.now();
    for (const id of ids) {
      const index = this.messageIndex.get(id)!;
      const message = this.messages[index]!;
      this.dirty.add(index);
      this.messages[index] = immutable({...message, step: settleStep(message.step!, status, at)});
    }
    this.openSteps.delete(key);
    this.changed.add('messages');
  }
  private rebuildIndex(): void {
    this.messageIndex.clear();
    for (let i = 0; i < this.messages.length; i++) this.messageIndex.set(this.messages[i]!.id, i);
  }
  private applyPendingAppends(indices?: number[]): {applied: boolean; structural: boolean} {
    if (this.pendingAppends.size === 0) return {applied: false, structural: false};
    let structural = false;
    for (const [id, delta] of this.pendingAppends) {
      const index = this.messageIndex.get(id);
      const message = index !== undefined ? this.messages[index] : undefined;
      if (index === undefined || !message) continue;
      this.dirty.add(index);
      indices?.push(index);
      const before = message.text;
      const nextText = before + delta;
      // Structural metadata can change on empty->non-empty visibility (`Thinking` -> `Replying`).
      const crossedVisible = !before.trim() && Boolean(nextText.trim());
      if (message.role !== 'assistant' || crossedVisible) {
        structural = true;
      }
      this.messages[index] = immutable({...message, text: nextText});
    }
    this.pendingAppends.clear();
    return {applied: true, structural};
  }
}
