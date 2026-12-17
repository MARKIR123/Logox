import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {SessionApplication} from '../project-host.js';
import type {PickerItem} from '../runtime/command-surface.js';
import type {SessionInfo} from '../store/sessions.js';

export const resumeTitle = 'Resume Session';
export const sessionItemId = (id: string) => JSON.stringify([id, false]);

/** Formats an error thrown while opening a session into a concise single-line English message. */
export function formatSessionOpenError(error: unknown): string {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    if (!issue) return 'Cannot open session: incompatible data format.';
    const detail = issue.code === 'unrecognized_keys' && issue.keys.length
      ? (issue.keys.length === 1 ? 'unrecognized key ' : 'unrecognized keys ') +
        issue.keys.slice(0, 3).map(key => JSON.stringify(key)).join(', ') +
        (issue.keys.length > 3 ? ', …' : '')
      : issue.message.replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
    return detail
      ? `Cannot open session: incompatible data format (${detail}).`
      : 'Cannot open session: incompatible data format.';
  }
  if (error instanceof Error) {
    const text = error.message.replace(/\s+/g, ' ').trim();
    return text || 'Cannot open session.';
  }
  return 'Cannot open session.';
}

/** One row per session. Freeze order and catalog metadata until the next browse.
 * A running task can change badges but never move another row under the cursor. */
export function sessionRows(source: SessionApplication, sessions: readonly SessionInfo[], open: SessionApplication[],
  hasWork: (app: SessionApplication) => boolean, signal: AbortSignal, pinned?: ReadonlySet<string>): readonly PickerItem[] {
  const catalog = new Map(sessions.map(info => [info.id, info]));
  const items: PickerItem[] = [];
  function liveRow(app: SessionApplication, previous?: PickerItem): PickerItem {
    const pending = app.store.getSnapshot().interactions.find(item => item.status === 'pending');
    const busy = hasWork(app);
    const state = pending ? pending.kind === 'permission' ? 'approval' : 'question' : busy ? 'running' : 'open';
    const editable = app !== source && !busy;
    const id = app.sessionId, info = catalog.get(id);
    const label = (info && previous?.label) ?? info?.title ?? (app.isPersistent() ? 'New session' : 'Temporary session') + ' · ' + id.slice(0, 8);
    if (previous?.session?.state === state && previous.editable === editable && previous.label === label) return previous;
    const status = {approval: 'Needs approval', question: 'Needs input', running: 'Running', open: 'Open'}[state];
    return {id: sessionItemId(id), editable, label, detail: id, description: (app === source ? 'Current · ' : '') + status,
      session: {state, pinned: previous?.session?.pinned ?? pinned?.has(id) ?? false, ...(info ? {created: info.created, updated: info.updated} : {})}};
  }
  for (const app of open) items.push(liveRow(app));
  const activeIds = new Set(open.map(app => app.sessionId));
  // The terminal formats only visible dates. The single-session picker consumes a ready-to-print description.
  const date = open.length ? undefined : new Intl.DateTimeFormat('en-US', {month: 'short', day: 'numeric', year: 'numeric'});
  const time = open.length ? undefined : new Intl.DateTimeFormat('en-GB', {hour: '2-digit', minute: '2-digit'});
  const today = date?.format(Date.now());
  for (const info of sessions) {
    if (activeIds.has(info.id)) continue;
    const day = date?.format(info.updated);
    items.push({id: sessionItemId(info.id), deletable: info.id !== source.sessionId, label: info.title, detail: info.id,
      description: day === today ? time?.format(info.updated) : day, session: {state: 'history', pinned: pinned?.has(info.id) ?? false, created: info.created, updated: info.updated}});
  }
  items.push({id: JSON.stringify([randomUUID(), 'new']), label: 'New temporary session',
    description: 'Saved only after the first real task', session: {state: 'new'}});
  if (!open.length || signal.aborted) return items;

  const surfaces = source.surfaces, surfaceId = surfaces.getSnapshot()?.id;
  let scheduled = false, deferred = false;
  const dirty = new Set<number>();
  function refresh() {
    scheduled = false;
    const surface = surfaces.getSnapshot();
    if (signal.aborted || surface?.id !== surfaceId || surface?.kind !== 'picker') return;
    if (surface.status !== 'ready') {deferred = true; return;}
    deferred = false;
    let changed: PickerItem[] | undefined;
    for (const i of dirty) {
      const previous = surface.items[i], next = liveRow(open[i]!, previous);
      if (next !== previous) (changed ??= surface.items.slice())[i] = next;
    }
    dirty.clear();
    if (changed) surfaces.setPickerItems(resumeTitle, changed);
  }
  function schedule() {
    if (!scheduled) {scheduled = true; queueMicrotask(refresh);}
  }
  const stops = open.map((app, i) => app.store.subscribeTo(['activities', 'pending', 'interactions'], () => {
    dirty.add(i); schedule();
  }));
  // Job notifications are project-wide. Subscribe once, not once per session.
  stops.push(source.shellJobs.subscribe(() => {open.forEach((_, i) => dirty.add(i)); schedule();}));
  stops.push(surfaces.subscribe(() => {if (deferred) schedule();}));
  signal.addEventListener('abort', () => {for (const stop of stops) stop();}, {once: true});
  return items;
}
