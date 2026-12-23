import {isDirector} from '../runtime/director-id.js';
import {randomUUID} from 'node:crypto';
import {deliverySchema, deliveryPriority, type Delivery, type DeliveryInput} from '../runtime/delivery.js';
import {immutable, type TaskOriginData} from '../runtime/contracts.js';
import {formatEventHeader} from '../runtime/envelope.js';
import {DIRECTOR_RESULTS_READY} from '../prompts/runtime/director.js';
import {steeredModelText} from '../prompts/runtime/interruption.js';
import {EXTERNAL_REPLY, inputMessage, type RuntimeNotice} from '../runtime/provenance.js';
import {loadReferencedImages} from '../context/images.js';
import type {ModelMessage} from '../runtime/messages.js';
import type {HistoryStore, TaskCheckpoint} from '../store/journal.js';
import {reportBlocks, type ReportBlock} from '../runtime/mailbox.js';

function withoutHold(item: Delivery): Delivery {const {hold: _, ...rest} = item; return rest;}

/** Durable admission and boundary receipts, not task acceptance or exactly-once execution. */
export class DeliveryQueue {
  private records: readonly Delivery[] = [];
  private loaded = false;
  private tail: Promise<void> = Promise.resolve();
  /** `pastedImages`: the session's pasted-image directory, where human `[Image #N]` references resolve (`src/kernel/scratchpad.ts:pastedImageDir`). */
  constructor(readonly sessionId: string, private readonly history: HistoryStore, readonly pastedImages?: string) {}
  private readonly listeners = new Set<() => void>();
  private changes = 0;
  snapshot(): readonly Delivery[] {return this.records;}
  /** Moves whenever the stored records change (the mailbox rows follow it). */
  revision(): number {return this.changes;}
  subscribe(listener: () => void): () => void {this.listeners.add(listener); return () => {this.listeners.delete(listener);};}
  private addressed(ownerId: string, activityId?: string): Delivery[] {
    return this.records.filter(item => item.status === 'pending' && item.ownerId === ownerId &&
      (!item.targetActivityId || item.targetActivityId === activityId));
  }
  /** Wake and wait checks exclude reports that can ride along with an already scheduled step. */
  pending(ownerId: string, activityId?: string): readonly Delivery[] {
    return this.addressed(ownerId, activityId).filter(item => !item.hold);
  }
  /** Reports still waiting for a step or a batch wake. */
  held(ownerId: string): readonly Delivery[] {
    return this.records.filter(item => item.status === 'pending' && item.hold && item.ownerId === ownerId);
  }
  /**
   * Clears the hold of matching deliveries; true when anything changed. `wake` (the user releasing the mailbox) also turns matching passive informs into
   * ordinary pending items, so a wake-up that ignores passive ones picks them up.
   */
  release(ownerId: string, match: (item: Delivery) => boolean = () => true, options: {wake?: boolean} = {}): Promise<boolean> {
    return this.run(async () => {
      const next = this.records.map(item => {
        if (item.status !== 'pending' || item.ownerId !== ownerId || !match(item)) return item;
        if (item.hold) return withoutHold(item);
        if (options.wake && item.passive) {const {passive: _, ...rest} = item; return rest;}
        return item;
      });
      if (!next.some((item, index) => item !== this.records[index])) return false;
      await this.save(next);
      return true;
    });
  }
  recoveryFor(activityId: string, rootActivityId: string, inherited?: TaskOriginData['recovery']): TaskOriginData['recovery'] {
    // `at` is the drain that delivered what `current` came from (0 for the activity's own starting state).
    return this.records.filter(item => item.status === 'delivered' && item.recipientActivityId === activityId &&
      item.rootActivityId === rootActivityId && item.recoveryGrantActivityId !== activityId).reduce<{value: TaskOriginData['recovery']; at: number}>((state, item) => {
        const {value: current, at} = state;
        // A successful result that reaches the activity in a later drain than the failure resolves it; reports delivered together with the failure (older siblings) never weaken it, and a later failure restricts again.
        if (item.kind === 'report' && current && (item.deliveredAt ?? 0) > at) return {value: undefined, at: item.deliveredAt!};
        const next = item.origin?.recovery;
        if (!next || current?.exhausted && !next.exhausted) return state;
        return !current || next.exhausted || next.attempt >= current.attempt ? {value: next, at: item.deliveredAt ?? at} : state;
      }, {value: inherited, at: 0}).value;
  }
  grantRecovery(rootActivityId: string, activityId: string): Promise<void> {
    return this.run(async () => {
      const next = this.records.map(item => item.rootActivityId === rootActivityId && item.origin?.recovery
        ? {...item, recoveryGrantActivityId: activityId} : item);
      if (next.some((item, index) => item !== this.records[index])) await this.save(next);
    });
  }
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      if (!this.loaded) {
        const saved = await this.history.loadDeliveries?.(this.sessionId) ?? [];
        this.records = immutable(saved.map(item => deliverySchema.parse(item))); this.loaded = true;
        this.changes++; for (const listener of [...this.listeners]) listener();
      }
      return operation();
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }
  private async save(records: readonly Delivery[]): Promise<void> {
    await this.history.saveDeliveries?.(this.sessionId, records);
    this.records = immutable([...records]);
    this.changes++;
    for (const listener of [...this.listeners]) listener();
  }
  enqueue(input: DeliveryInput): Promise<Delivery> {
    return this.run(async () => {
      const item = deliverySchema.parse({...input, id: input.id ?? randomUUID(), sessionId: this.sessionId,
        time: input.time ?? Date.now(), status: 'pending'});
      const previous = this.records.find(record => record.id === item.id);
      if (previous) return previous;
      const prior = item.kind === 'failure' && isDirector(item.source) ? this.records.map(record =>
        record.status === 'delivered' && record.recipientActivityId === item.sourceActivityId ? {...record, successorId: item.id} : record) : this.records;
      // Urgent news for an owner that will act on it carries that owner's held reports along in the same write.
      const urgent = !item.deferredUntilHuman && !item.hold && ['failure', 'help', 'human_steer'].includes(item.kind);
      const released = urgent ? prior.map(record => record.status === 'pending' && record.hold && record.ownerId === item.ownerId ? withoutHold(record) : record) : prior;
      await this.save([...released, item]);
      return item;
    });
  }
  /** Render time-sensitive advice into the receiving ledger only. Redelivery recomputes from the immutable observation. */
  onProviderFailures?: (items: readonly Delivery[]) => Promise<ReadonlyMap<string, string>>;
  drain(ownerId: string, activityId: string, boundary: 'step' | 'close' = 'step'): Promise<{messages: ModelMessage[]; humanInputs: string[]; userOrDirector: boolean; notes: readonly Delivery[]; reports: readonly ReportBlock[]; notices: readonly {readonly notice: RuntimeNotice; readonly source: string; readonly text: string}[]}> {
    return this.run(async () => {
      // A hold coalesces wakes, not reads. At close a partial batch alone must not force another model request.
      const selected = this.addressed(ownerId, activityId).filter(item => !item.deferredUntilHuman);
      if (!selected.length || (boundary === 'close' && selected.every(item => item.hold))) return {messages: [], humanInputs: [], userOrDirector: false, notes: [], reports: [], notices: []};
      selected.sort((a, b) => deliveryPriority[a.kind] - deliveryPriority[b.kind]);
      const entries = await this.history.load(this.sessionId, ownerId);
      const received = new Set(entries.filter(entry => entry.activityId === activityId).flatMap(entry => entry.deliveryIds ?? []));
      const fresh = selected.filter(item => !received.has(item.id));
      // A runtime notice is its own ledger entry (one row in the timeline, live and restored), never merged with peer traffic.
      const groups: Delivery[][] = fresh.filter(item => item.kind === 'human_steer' || item.notice || item.source === EXTERNAL_REPLY).map(item => [item]);
      const coordination = fresh.filter(item => item.kind !== 'human_steer' && !item.notice && item.source !== EXTERNAL_REPLY);
      if (coordination.length) groups.push(coordination);
      const failures = coordination.filter(item => item.kind === 'failure' && item.providerInterruption);
      const advice = failures.length && isDirector(ownerId) ? await this.onProviderFailures?.(failures) : undefined;
      const messages: ModelMessage[] = [], notices: {notice: RuntimeNotice; source: string; text: string}[] = [];
      for (const group of groups) {
        const first = group[0]!;
        const human = first.kind === 'human_steer';
        const source = group.length === 1 ? first.source : 'coordination';
        const kind = human ? 'human' : group.every(item => item.inputKind === first.inputKind) ? first.inputKind : 'actor';
        const body = (group.some(item => item.kind === 'report') ? DIRECTOR_RESULTS_READY + '\n\n' : '') + group.map(item => formatEventHeader(item) + '\n' + (advice?.get(item.id) ?? '') + item.text).join('\n\n');
        const text = human ? first.text : body;
        // The ledger stores exactly what the model saw (notice included) so resume reproduces it; the timeline strips the notice with `steeredText()`.
        const modelText = human ? steeredModelText(text) : text;
        const images = human ? await loadReferencedImages(text, this.pastedImages, first.attachments) : undefined;
        await this.history.append({version: 1, sessionId: this.sessionId, ownerId, activityId, source, inputKind: kind,
          ...(human ? {time: first.time, attachments: first.attachments} : {}), ...(first.notice ? {notice: first.notice} : {}),
          role: 'user', text: modelText, message: images ? {role: 'user', text: modelText, images} : {role: 'user', text: modelText}, deliveryIds: group.map(item => item.id)});
        messages.push(inputMessage(modelText, {ownerId, source, inputKind: kind}, images));
        // A targeted notification was already drawn by injectTaskMessage at admission.
        if (first.notice && !first.targetActivityId) notices.push({notice: first.notice, source, text: modelText});
      }
      const ids = new Set(selected.map(item => item.id));
      const deliveredAt = Math.max(Date.now(), ...this.records.map(item => (item.deliveredAt ?? 0) + 1));
      await this.save(this.records.map(item => ids.has(item.id) ? {...item, status: 'delivered', recipientActivityId: activityId, deliveredAt} : item));
      return {messages, humanInputs: selected.filter(item => item.kind === 'human_steer').map(item => item.text),
        userOrDirector: fresh.some(item => item.kind === 'human_steer' || isDirector(item.source)), notes: fresh.filter(item => item.passive),
        reports: reportBlocks(fresh.filter(item => item.kind === 'report')), notices};
    });
  }
  settle(activityId: string, status: string): Promise<void> {
    return this.run(async () => {
      const next = this.records.map(item => {
        if (item.targetActivityId === activityId && item.status === 'pending') return {...item, status: 'cancelled' as const};
        if (item.recipientActivityId === activityId && item.status === 'delivered' && status !== 'completed' && !item.targetActivityId && !item.successorId) {
          const {recipientActivityId: _, ...pending} = item;
          return {...pending, status: 'pending' as const};
        }
        return item;
      });
      if (next.some((item, index) => item !== this.records[index])) await this.save(next);
    });
  }
  recover(tasks: readonly TaskCheckpoint[] = []): Promise<void> {
    return this.run(async () => {
      const next = this.records.map(item => {
        if (item.status === 'pending' && item.targetActivityId) return {...item, status: 'cancelled' as const};
        if (item.status === 'delivered' && !item.targetActivityId && !item.successorId &&
          tasks.find(task => task.activityId === item.recipientActivityId)?.status !== 'completed') {
          const {recipientActivityId: _, ...pending} = item;
          return {...pending, status: 'pending' as const};
        }
        return item;
      });
      if (next.some((item, index) => item !== this.records[index])) await this.save(next);
    });
  }
  /** Makes deferred items deliverable again; `rewrite` may adjust each item first. */
  releaseDeferred(rewrite: (item: Delivery) => Delivery = item => item): Promise<void> {
    return this.run(async () => {
      if (!this.records.some(item => item.status === 'pending' && item.deferredUntilHuman)) return;
      await this.save(this.records.map(item => item.status === 'pending' && item.deferredUntilHuman ? {...rewrite(item), deferredUntilHuman: false} : item));
    });
  }
  async flush(): Promise<void> {await this.tail;}
}
