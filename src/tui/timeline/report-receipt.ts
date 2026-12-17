// What a released report's receipt shows (`peer-message.ts:ReportReceipt`), read from the snapshot: the reported activity's end state, the report's first
// sentence, and what the runtime recorded while the activity ran (its tool messages), never what the report claims.
import type {Activity, Message} from '../../runtime/contracts.js';
import {MessageFrame} from '../../runtime/message-frame.js';
import {palette} from '../appearance/theme.js';
import type {ReportReceipt} from './peer-message.js';
import {leaf, summarizeRun} from './tool-groups.js';

/** Files the receipt names before it counts the rest. */
const NAMED_FILES = 2;
const STATUS: Partial<Record<Activity['status'], {text: string; tone: 'muted' | 'error'}>> = {
  failed: {text: 'Failed', tone: 'error'}, cancelled: {text: 'Stopped', tone: 'muted'},
};

/** The report's first sentence as plain text (inline code and emphasis marks dropped), for the one-row conclusion. */
export function firstSentence(body: string): string {
  const line = body.split('\n').map(text => text.replace(/^#+\s*|^[-*>]\s+/, '').trim()).find(Boolean) ?? '';
  const plain = line.replace(/[`*_]/g, '');
  const end = /[。！？]|[.!?](?=\s|$)/.exec(plain);
  return (end ? plain.slice(0, end.index + (end[0] === '.' || end[0] === '!' || end[0] === '?' ? 1 : 0)) : plain).trim();
}

/** Scratchpad scripts are the actor's own tools, not project changes. */
const scratch = (path: string): boolean => /logox-scratchpad/i.test(path);

/** `pelican.svg +412 −0 · rig.md +38 −0 · 3 more files · 1 failed call`: the recorded changes of the activity, empty when nothing was recorded. */
export function recordedFacts(messages: readonly Message[]): string {
  const run = summarizeRun(messages);
  const files = run.files.filter(file => !scratch(file.path));
  const parts = files.slice(0, NAMED_FILES).map(file => `${leaf(file.path)} +${file.added} −${file.removed}`);
  if (files.length > NAMED_FILES) parts.push(`${files.length - NAMED_FILES} more file${files.length - NAMED_FILES === 1 ? '' : 's'}`);
  if (run.failed) parts.push(`${run.failed} failed call${run.failed === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/** The receipt of a report on `activity` (undefined when the activity is not in this session: the block then reads as a plain report). */
export function reportReceipt(activity: Activity | undefined, messages: readonly Message[] | MessageFrame, body: string, attempts?: readonly Activity[]): ReportReceipt | undefined {
  if (!activity) return undefined;
  const ids = [...new Set((attempts ?? [activity]).map(item => item.activityId))];
  const own = messages instanceof MessageFrame
    ? ids.flatMap(id => messages.forActivity(id)).filter(message => message.ownerId === activity.ownerId)
    : (() => {
        const set = new Set(ids);
        return messages.filter(message => message.activityId && set.has(message.activityId) && message.ownerId === activity.ownerId);
      })();
  const status = STATUS[activity.status];
  return {status: status ? {text: status.text, color: status.tone === 'error' ? palette.error : palette.muted} : {text: '', color: palette.muted},
    conclusion: firstSentence(body), facts: recordedFacts(own), card: attempts?.[0]?.activityId ?? activity.activityId};
}
