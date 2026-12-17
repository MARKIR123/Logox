import type {ProjectHost, SessionApplication} from '../project-host.js';
import type {SessionLease} from '../store/sessions.js';
import {TeamStream} from '../runtime/team-events.js';
import type {SessionListState} from '../session-hub.js';

interface Persistence {pendingTitle?: string; saved: boolean; save(): Promise<void>}
export interface Live {
  readonly id: string;
  state: SessionListState;
  app: SessionApplication | undefined;
  lease: SessionLease | undefined;
  persistence: Persistence;
  title: string | undefined;
  error: string | undefined;
  created: number;
  updated: number;
  opening: Promise<void> | undefined;
  closing: Promise<void> | undefined;
  stopData: (() => void) | undefined;
  stopStatus: (() => void) | undefined;
  stopPlans: (() => void) | undefined;
  readonly team: TeamStream;
}

export async function sessionPersistence(host: ProjectHost, id: string): Promise<Persistence> {
  const {manager} = host;
  let saving: Promise<void> | undefined;
  const state: Persistence = {saved: await manager.hasContent(id), async save() {
    if (state.saved) return;
    saving ??= (async () => {
      // A title chosen while the session was blank is not a reason to persist the session, but the first real task keeps it.
      await manager.touch(id, state.pendingTitle, state.pendingTitle ? 'user' : undefined);
      await manager.remember(id);
      state.saved = true;
    })();
    try {await saving;} finally {saving = undefined;}
  }};
  return state;
}

/** One owner of live sessions, resource teardown and writer leases for either adapter.
 * Only the GUI projects all sessions. The TUI watches background interactions. */
export function createSessionPool(host: ProjectHost, publish = () => {}, removed?: (entry: Live) => Promise<void>) {
  host.permissions.isolateSessions();
  const {tools, extensions, permissions} = host;
  const live = new Map<string, Live>();
  const beginOpen = (id: string): Live => {
    const existing = live.get(id);
    if (existing) return existing;
    const now = Date.now();
    const entry: Live = {id, state: 'opening', persistence: {saved: false, async save() {}}, created: now, updated: now,
      app: undefined, lease: undefined, title: undefined, error: undefined, opening: undefined, closing: undefined, stopData: undefined, stopStatus: undefined, stopPlans: undefined, team: new TeamStream()};
    live.set(id, entry);
    return entry;
  };

  const closeLive = (entry: Live): Promise<void> => {
    if (entry.closing) return entry.closing;
    entry.state = 'closing';
    publish();
    const task = (async () => {
      const failures: unknown[] = [];
      let appClosed = entry.app === undefined;
      if (entry.app) {
        try {await entry.app.close(); appClosed = true;} catch (error) {failures.push(error);}
      }
      if (appClosed) {
        // The session runtime confirmed it stopped; only then release its scoped registrations and writer lease.
        try {await tools.releaseSession(entry.id);} catch (error) {failures.push(error);}
        try {await extensions.mcp.releaseSession(entry.id);} catch (error) {failures.push(error);}
        permissions.releaseSession(entry.id);
        if (entry.lease) try {await entry.lease.release(); entry.lease = undefined;} catch (error) {failures.push(error);}
        entry.stopData?.(); entry.stopStatus?.(); entry.stopPlans?.();
        entry.stopData = undefined; entry.stopStatus = undefined; entry.stopPlans = undefined;
        live.delete(entry.id);
        await removed?.(entry);
      } else {
        // The writer did not confirm it stopped: keep the lease, registrations and subscriptions for a close retry.
        entry.state = 'failed';
        entry.error = failures[0] instanceof Error ? failures[0].message : String(failures[0] ?? 'Session close did not complete');
      }
      publish();
      if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'Session close did not complete');
    })();
    entry.closing = task;
    task.catch(() => {entry.closing = undefined;}).finally(() => {if (entry.closing === task) entry.closing = undefined;});
    return task;
  };

  async function shutdown() {
    const failures: unknown[] = [];
    for (const entry of [...live.values()]) {
      try {await closeLive(entry);} catch (error) {failures.push(error);}
    }
    try {await host.close();} catch (error) {failures.push(error);}
    if (failures.length) throw new AggregateError(failures, 'Some sessions or project services did not close');
  }

  return {
    live, beginOpen, closeLive, shutdown,
    get(id: string) {return live.get(id)?.app;},
    *sessions() {for (const entry of live.values()) if (entry.app) yield entry.app;},
    // The terminal prepares a candidate (including recovery/rewind) before committing
    // the selection. On rewind the previous writer has stopped and the lease stays held.
    attach(app: SessionApplication, lease: SessionLease, persistence: Persistence) {
      const entry = beginOpen(app.sessionId);
      if (entry.lease && entry.lease !== lease) throw new Error('Session is already open: ' + app.sessionId);
      entry.app = app;
      entry.lease = lease;
      entry.persistence = persistence;
      entry.state = 'open';
      return entry;
    },
    lease(id: string) {return live.get(id)!.lease!;},
  };
}
