import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {SessionApplication} from '../project-host.js';
import type {PickerItem} from '../runtime/command-surface.js';
import type {SessionInfo} from '../store/sessions.js';
import {formatSessionStopHint, type SessionStopEvidence} from './reentry.js';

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

export function sessionRows(
  source: SessionApplication,
  sessions: readonly SessionInfo[],
  evidence?: ReadonlyMap<string, SessionStopEvidence>,
): readonly PickerItem[] {
  const items: PickerItem[] = [];
  const date = new Intl.DateTimeFormat('en-US', {month: 'short', day: 'numeric', year: 'numeric'});
  const time = new Intl.DateTimeFormat('en-GB', {hour: '2-digit', minute: '2-digit'});
  const today = date?.format(Date.now());
  for (const info of sessions) {
    const day = date?.format(info.updated);
    const baseTime = day === today ? time?.format(info.updated) : day;
    const stopHint = evidence?.get(info.id) ? formatSessionStopHint(evidence.get(info.id)!) : '';
    const description = stopHint ? `${baseTime} · ${stopHint}` : baseTime;
    items.push({id: sessionItemId(info.id), deletable: info.id !== source.sessionId, label: info.title, detail: info.id,
      description, session: {state: 'history', created: info.created, updated: info.updated}});
  }
  items.push({id: JSON.stringify([randomUUID(), 'new']), label: 'New temporary session',
    description: 'Saved only after the first real task', session: {state: 'new'}});
  return items;
}
