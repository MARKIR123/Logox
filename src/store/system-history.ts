import {DIRECTOR_ID} from '../runtime/director-id.js';
import {randomUUID} from 'node:crypto';
import {messageFrame} from '../runtime/message-frame.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {SystemEvent, SystemPresentation} from '../runtime/system-events.js';
import type {Journal} from './journal.js';

/** The UI and persistent history share event identity; temporary sessions buffer first and save after the formal commit. */
export class SystemHistory {
  private readonly pending: SystemEvent[] = [];
  private tail: Promise<void> = Promise.resolve();
  private reports?: Set<string>;
  constructor(private readonly sessionId: string, private readonly store: RuntimeStore,
    private readonly journal: Journal, private readonly isPersistent: () => boolean) {}
  async restore(): Promise<void> {
    const events = await this.journal.systemEvents(this.sessionId);
    if (!events.length) return;
    this.store.batch(() => {for (const event of events) this.store.system(event, true);});
  }
  recordAction(action: NonNullable<SystemEvent['action']>, ownerId: string, activityId?: string): void {
    this.emit(action, 'task_notice', ownerId, activityId, true, {presentation: 'silent', action});
  }
  emit(text: string, kind: SystemEvent['kind'] = 'command_result', ownerId = DIRECTOR_ID, activityId?: string, persist = true,
    options?: {action?: NonNullable<SystemEvent['action']>; presentation?: SystemPresentation; title?: string; diagnostic?: string; networkNotice?: NonNullable<SystemEvent['networkNotice']>;
      externalReport?: NonNullable<SystemEvent['externalReport']>; time?: number; reentry?: boolean}): boolean {
    const report = options?.externalReport;
    if (report) {
      // Replay has already populated the store, including after a restart. Index only if a plugin publishes.
      const key = (r: typeof report) => JSON.stringify([r.source, r.key]);
      if (!this.reports) {
        const seen = new Set<string>();
        for (const m of messageFrame(this.store.getSnapshot())) if (m.externalReport) seen.add(key(m.externalReport));
        this.reports = seen;
      }
      if (this.reports.has(key(report))) {
        // A display-only report can be correlated later. Never rewrite history or wake twice.
        if (report.replyTo) {
          const message = messageFrame(this.store.getSnapshot()).findLast(m => !!m.externalReport && key(m.externalReport) === key(report));
          if (message?.externalReport && !message.externalReport.replyTo) this.store.updateMessage(message.id,
            {externalReport: {...message.externalReport, replyTo: report.replyTo}});
        }
        return false;
      }
      this.reports.add(key(report));
    }
    const event: SystemEvent = {version: 1, id: randomUUID(), sessionId: this.sessionId, ownerId, kind, text,
      time: options?.time ?? Date.now(), ...(report ? {externalReport: report} : {}), ...(options?.action ? {action: options.action} : {}), ...(activityId ? {activityId} : {}),
      ...(options?.presentation !== undefined ? {presentation: options.presentation} : {}),
      ...(options?.title !== undefined ? {title: options.title} : {}),
      ...(options?.diagnostic ? {diagnostic: options.diagnostic} : {}),
      ...(options?.networkNotice ? {networkNotice: options.networkNotice} : {}),
      ...(options?.reentry ? {reentry: true} : {})};
    this.store.system(event);
    if (!persist) return true;
    this.pending.push(event);
    if (this.isPersistent()) void this.flush().catch(() => {
      this.emit('System history save failed; the UI record is kept and will be retried on the next save.', 'task_notice', ownerId, undefined, false);
    });
    return true;
  }
  /** Drops any buffered, not-yet-flushed system events belonging to a recalled activity. */
  discardActivity(activityId: string): void {
    for (let index = this.pending.length - 1; index >= 0; index--) {
      if (this.pending[index]?.activityId === activityId) this.pending.splice(index, 1);
    }
  }
  flush(): Promise<void> {
    if (!this.isPersistent()) return Promise.resolve();
    const operation = this.tail.then(async () => {
      while (this.pending.length) {
        const batch = this.pending.slice();
        await this.journal.appendSystems(this.sessionId, batch);
        // A recall can remove pending events while the write is in flight.
        const saved = new Set(batch);
        let count = 0;
        while (this.pending[count] && saved.has(this.pending[count]!)) count++;
        this.pending.splice(0, count);
      }
    });
    this.tail = operation.catch(() => {});
    return operation;
  }
}
