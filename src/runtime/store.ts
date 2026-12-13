import {randomUUID} from 'node:crypto';
import {Activities} from './activities.js';
import {Interactions} from './interactions.js';
import {immutable, settleStep, type Message, type PendingInput, type RuntimeSnapshot} from './contracts.js';
import type {SystemEvent} from './system-events.js';

/** Coalescing window (ms) for streaming `appendMessage` chunks (~20 Hz). */
export const STREAM_COALESCE_MS = 50;
/** Prefix length where early `⏵` narration / empty-to-non-empty transitions can still change structural metadata. */
const EARLY_STREAM_STRUCTURE_CHARS = 200;

export class RuntimeStore {
  private readonly listeners = new Set<() => void>();
  private readonly messages: Message[] = [];
  private readonly messageIndex = new Map<string, number>();
  private readonly pendingAppends = new Map<string, string>();
  private pending: readonly PendingInput[] = [];
  private snapshot: RuntimeSnapshot = immutable({revision: 0, pending: [], activities: [], interactions: [], messages: []});
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private _structureRevision = 0;
  private batchDepth = 0;
  private batchDirty = false;

  readonly activities = new Activities(() => this.publish(), (sessionId, activityId, status) => this.settleActivitySteps(sessionId, activityId, status));
  readonly interactions = new Interactions(() => this.publish());
  /**
   * Moves on every structural change (new/updated messages, activities, interactions, pending inputs, or early streaming
   * transitions that can affect status/narration), and stays unchanged during steady-state mid-reply text streaming.
   */
  get structureRevision(): number {
    return this._structureRevision;
  }
  readonly getSnapshot = (): RuntimeSnapshot => {
    // Synchronous callers with no subscribers (e.g. unit tests) see appended text immediately; with live UI subscribers,
    // keep the snapshot reference stable between coalesced publishes so React concurrent renders never tear/restart.
    if (this.pendingAppends.size > 0 && this.listeners.size === 0) this.materializeAppends();
    return this.snapshot;
  };
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Runs bulk mutations (such as session replay) and publishes one snapshot when the outermost batch exits. */
  batch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.publish();
      }
    }
  }

  flush(): void {
    const hadTimer = this.publishTimer !== undefined;
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
    }
    const materialized = this.materializeAppends();
    if (hadTimer || materialized) {
      for (const listener of this.listeners) listener();
    }
  }

  message(sessionId: string, ownerId: string, role: Message['role'], text: string, origin: Pick<Message, 'activityId' | 'source' | 'kind' | 'time' | 'inputKind' | 'step' | 'notice' | 'networkNotice' | 'reportOf'> = {}): string {
    this.applyPendingAppends();
    const id = randomUUID();
    this.messageIndex.set(id, this.messages.length);
    this.messages.push(immutable({id, sessionId, ownerId, role, text, time: Date.now(), ...origin}));
    this.publish();
    return id;
  }
  system(event: Pick<SystemEvent, 'id' | 'sessionId' | 'ownerId' | 'text' | 'time' | 'activityId' | 'presentation' | 'title' | 'networkNotice'> &
    Partial<Pick<SystemEvent, 'kind'>>, replay = false): void {
    this.applyPendingAppends();
    if (this.messageIndex.has(event.id)) return;
    const {id, sessionId, ownerId, text, time, activityId, presentation, title} = event;
    const entry = immutable({id, sessionId, ownerId, text, time, role: 'system' as const, systemReplay: replay,
      ...(activityId ? {activityId} : {}), ...(presentation !== undefined ? {systemPresentation: presentation} : {}),
      ...(title !== undefined ? {systemTitle: title} : {}), ...(event.kind !== undefined ? {systemEventKind: event.kind} : {}),
      ...(event.networkNotice ? {networkNotice: event.networkNotice} : {})});
    const lastTime = this.messages.at(-1)?.time ?? -Infinity;
    this.messages.push(entry);
    if ((entry.time ?? 0) < lastTime) {
      this.messages.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
      this.rebuildIndex();
    } else {
      this.messageIndex.set(id, this.messages.length - 1);
    }
    this.publish();
  }
  appendMessage(id: string, text: string): void {
    const index = this.messageIndex.get(id);
    if (index === undefined || !this.messages[index]) throw new Error('Message not found: ' + id);
    if (!text) return;
    const existing = this.pendingAppends.get(id);
    this.pendingAppends.set(id, existing !== undefined ? existing + text : text);
    if (!this.publishTimer) {
      this.publishTimer = setTimeout(() => {
        this.publishTimer = undefined;
        if (this.materializeAppends()) {
          for (const listener of this.listeners) listener();
        }
      }, STREAM_COALESCE_MS);
      this.publishTimer.unref?.();
    }
  }
  updateMessage(id: string, patch: Partial<Pick<Message, 'text' | 'step' | 'role' | 'droppedByAttempt'>>): void {
    this.applyPendingAppends();
    const index = this.messageIndex.get(id);
    const message = index !== undefined ? this.messages[index] : undefined;
    if (index === undefined || !message) throw new Error('Message not found: ' + id);
    this.messages[index] = immutable({...message, ...patch});
    this.publish();
  }
  /** Messages waiting for a busy target (shown above the composer, never in the timeline). */
  addPending(input: Pick<PendingInput, 'sessionId' | 'ownerId' | 'windowId' | 'text'> & Partial<Pick<PendingInput, 'id' | 'time' | 'restored'>>): string {
    this.applyPendingAppends();
    const id = input.id ?? randomUUID();
    this.pending = immutable([...this.pending, immutable({time: Date.now(), ...input, id})]);
    this.publish();
    return id;
  }
  takePending(id: string): PendingInput | undefined {
    this.applyPendingAppends();
    const item = this.pending.find(entry => entry.id === id);
    if (!item) return undefined;
    this.pending = immutable(this.pending.filter(entry => entry.id !== id));
    this.publish();
    return item;
  }
  clearTimeline(sessionId: string): void {
    this.applyPendingAppends();
    this.pending = immutable(this.pending.filter(item => item.sessionId !== sessionId));
    this.activities.clearSession(sessionId);
    for (let index = this.messages.length - 1; index >= 0; index--) if (this.messages[index]?.sessionId === sessionId) this.messages.splice(index, 1);
    this.rebuildIndex();
    this.publish();
  }
  /** Removes a recalled activity and all of its messages from the live store so the round reads as if it was never sent. */
  purgeActivity(sessionId: string, activityId: string): void {
    this.applyPendingAppends();
    let changed = this.activities.purge(sessionId, activityId);
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const msg = this.messages[index];
      if (msg?.sessionId === sessionId && msg.activityId === activityId) {
        this.pendingAppends.delete(msg.id);
        this.messages.splice(index, 1);
        changed = true;
      }
    }
    if (!changed) return;
    this.rebuildIndex();
    this.publish();
  }
  /** A finished activity owns no running step: a clock must not outlive the work it times. */
  private settleActivitySteps(sessionId: string, activityId: string, status: 'completed' | 'failed' | 'cancelled'): void {
    this.applyPendingAppends();
    this.messages.forEach((message, index) => {
      if (message.sessionId !== sessionId || message.activityId !== activityId || !message.step) return;
      const step = settleStep(message.step, status);
      if (step !== message.step) this.messages[index] = immutable({...message, step});
    });
  }
  private rebuildIndex(): void {
    this.messageIndex.clear();
    for (let i = 0; i < this.messages.length; i++) this.messageIndex.set(this.messages[i]!.id, i);
  }
  private applyPendingAppends(): {applied: boolean; structural: boolean} {
    if (this.pendingAppends.size === 0) return {applied: false, structural: false};
    let structural = false;
    for (const [id, delta] of this.pendingAppends) {
      const index = this.messageIndex.get(id);
      const message = index !== undefined ? this.messages[index] : undefined;
      if (index === undefined || !message) continue;
      const before = message.text;
      const nextText = before + delta;
      // Structural metadata can change on empty->non-empty visibility (`Thinking` -> `Replying`) or while an opening `⏵` status line is still streaming.
      const crossedVisible = !before.trim() && Boolean(nextText.trim());
      const streamingNarration = before.length < EARLY_STREAM_STRUCTURE_CHARS && !before.includes('\n') && /^\s*[`*_]*⏵/.test(nextText);
      if (message.role !== 'assistant' || crossedVisible || streamingNarration) {
        structural = true;
      }
      this.messages[index] = immutable({...message, text: nextText});
    }
    this.pendingAppends.clear();
    return {applied: true, structural};
  }
  private materializeAppends(): boolean {
    const {applied, structural} = this.applyPendingAppends();
    if (!applied) return false;
    if (structural) this._structureRevision++;
    // Reuse frozen activities, interactions, and pending arrays by reference so subscribers keyed on them do not recompute.
    this.snapshot = Object.freeze({
      revision: this.snapshot.revision + 1,
      pending: this.snapshot.pending,
      activities: this.snapshot.activities,
      interactions: this.snapshot.interactions,
      messages: Object.freeze([...this.messages]),
    });
    return true;
  }
  private publish(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
    }
    this.applyPendingAppends();
    this._structureRevision++;
    // Every element in messages, activities, interactions, and pending is already deep-frozen via immutable() on insertion.
    this.snapshot = Object.freeze({
      revision: this.snapshot.revision + 1,
      pending: this.pending,
      activities: Object.freeze([...this.activities.list()]),
      interactions: Object.freeze([...this.interactions.list()]),
      messages: Object.freeze([...this.messages]),
    });
    for (const listener of this.listeners) listener();
  }
}
