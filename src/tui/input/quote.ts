import {userLabel} from '../../config/user-profile.js';
import type {Activity, Message} from '../../runtime/contracts.js';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import {messageFrame} from '../../runtime/message-frame.js';
import {inputKind} from '../../runtime/provenance.js';
import {ownerStyle} from '../appearance/actor-style.js';
import type {EchoesQuote} from '../panels/echoes-types.js';
import {displayWidth} from '../terminal/text.js';
import {activityLookupId, turnMessageId, unseenMessageId} from '../timeline/fold-id.js';
import {sliceRows} from '../timeline/row-document.js';
import type {SceneRow} from '../timeline/scene.js';
import {railColumns, selectionRange, visibleText} from '../timeline/selection.js';
import {normalizeSelection, rowSelectionBounds, sliceRowText} from '../timeline/viewport.js';
import {graphemes, insert, type Draft} from './editor.js';
import type {ShellContext} from './shell-context.js';

const ANSI_PATTERN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

function cleanText(raw: string): string {
  return raw
    .replace(ANSI_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(CONTROL_PATTERN, '');
}

function cleanExcerpt(raw: string): string {
  return cleanText(raw).replace(/^(?:[ ]*\n)+|(?:\n[ ]*)+$/g, '');
}

function cleanSource(raw: string): string {
  return cleanText(raw)
    .replace(/\n+/g, ' ')
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/[\[\]]/g, '')
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Formats a quote as plain, editable Markdown blockquote lines (no trailing newline). */
export function formatQuote(quote: EchoesQuote): string {
  const body = cleanExcerpt(quote.text);
  if (!body.trim()) return '';
  const source = cleanSource(quote.source);
  const lines = body.split('\n').map(line => (line.length ? '> ' + line : '>'));
  if (source) lines.unshift('> [' + source + ']');
  return lines.join('\n');
}

/**
 * Appends a visible, editable Markdown quote to the end of `draft`, followed by a blank line so the user can type
 * immediately outside the blockquote. Preserves existing draft text and `[Image #N]` attachments regardless of
 * current cursor position or active selection inside the composer.
 */
export function appendQuote(draft: Draft, quote: EchoesQuote): Draft {
  const block = formatQuote(quote);
  if (!block) return draft;
  const separator = !draft.text.length
    ? ''
    : draft.text.endsWith('\n\n')
      ? ''
      : draft.text.endsWith('\n')
        ? '\n'
        : '\n\n';
  const atEnd: Draft = {
    text: draft.text,
    ...(draft.attachments?.length ? {attachments: draft.attachments} : {}),
    cursor: graphemes(draft.text).length,
  };
  return insert(atEnd, separator + block + '\n\n');
}

function knownIds(id: string): readonly string[] {
  const ids = [id];
  for (const mapped of [turnMessageId(id), activityLookupId(id), unseenMessageId(id)]) {
    if (mapped && !ids.includes(mapped)) ids.push(mapped);
  }
  return ids;
}

function actorDisplayName(ownerId: string, ctx: Pick<ShellContext, 'roles'>): string | undefined {
  const style = ownerStyle(ownerId, ctx.roles);
  return style?.name;
}

function speakerForMessage(
  message: Message,
  activityById: (id: string) => Activity | undefined,
  ctx: Pick<ShellContext, 'roles'>,
): string | undefined {
  if (message.reportOf) {
    const reported = activityById(message.reportOf);
    if (reported) return actorDisplayName(reported.ownerId, ctx);
  }
  if (message.role === 'user') {
    const kind = inputKind(message);
    if (kind === 'human') return userLabel();
    if (kind === 'unknown' && (!message.source || message.source === 'user' || message.source === 'steered')) return userLabel();
    if (kind === 'director' || kind === 'collaboration_interrupt') {
      return actorDisplayName(message.source ?? DIRECTOR_ID, ctx);
    }
    if (message.source) return actorDisplayName(message.source, ctx);
    return undefined;
  }
  if (message.role === 'assistant') {
    const fromActivity = message.activityId ? activityById(message.activityId)?.ownerId : undefined;
    return actorDisplayName(fromActivity ?? message.ownerId, ctx);
  }
  if ((message.role === 'notice' || message.role === 'system') && message.source) {
    return actorDisplayName(message.source, ctx);
  }
  return undefined;
}

function speakerForRow(
  row: SceneRow,
  messageById: (id: string) => Message | undefined,
  activityById: (id: string) => Activity | undefined,
  ctx: Pick<ShellContext, 'roles'>,
): string | undefined {
  const ids = knownIds(row.messageId);
  for (const id of ids) {
    const message = messageById(id);
    if (message) return speakerForMessage(message, activityById, ctx);
  }
  for (const id of ids) {
    const activity = activityById(id);
    if (activity) return actorDisplayName(activity.ownerId, ctx);
  }
  return undefined;
}

/**
 * Builds a grounded `EchoesQuote` from the active timeline selection in `ctx`.
 * Always reuses `ctx.copySelection()` so hidden or collapsed content is never leaked, and only emits provenance
 * fields backed by real timeline rows, rounds, messages or activities.
 */
export function selectionQuote(ctx: ShellContext): EchoesQuote | undefined {
  const selection = ctx.contentSelection?.current;
  if (!selection) return undefined;
  const text = cleanExcerpt(ctx.copySelection());
  if (!text.trim()) return undefined;

  const rows = ctx.messageRows;
  const range = rows?.length ? selectionRange(rows, selection) : null;
  if (!range || !rows.length) {
    const viewName = ctx.currentView ? actorDisplayName(ctx.currentView, ctx) : undefined;
    return {source: viewName ? `${viewName} timeline` : 'Timeline', text};
  }

  const {start, end} = normalizeSelection(range);
  const firstY = Math.max(0, start.y);
  const lastY = Math.min(rows.length - 1, end.y);
  if (firstY > lastY) return {source: 'Timeline', text};

  const sessionId = ctx.sessionId;
  const frame = ctx.snapshot ? messageFrame(ctx.snapshot) : undefined;
  const messageById = (id: string): Message | undefined => {
    const message = frame?.byId(id);
    return message && (!sessionId || message.sessionId === sessionId) ? message : undefined;
  };
  let activitiesById: Map<string, Activity> | undefined;
  const activityById = (id: string): Activity | undefined => {
    if (!activitiesById) {
      activitiesById = new Map();
      for (const activity of ctx.snapshot?.activities ?? []) {
        if (!sessionId || activity.sessionId === sessionId) activitiesById.set(activity.activityId, activity);
      }
    }
    return activitiesById.get(id);
  };

  const slice = sliceRows(rows, firstY, lastY - firstY + 1);
  const speakers: string[] = [];
  let activeFirstY: number | undefined;
  let activeLastY: number | undefined;

  for (let offset = 0; offset < slice.length; offset++) {
    const y = firstY + offset;
    const row = slice[offset] as SceneRow | undefined;
    if (!row || row.tone === 'spacer') continue;
    const bounds = rowSelectionBounds(row, y, range);
    if (!bounds) continue;
    const inset = Math.max(0, row.gutterCols - railColumns(row));
    const selected = sliceRowText(visibleText(row), bounds[0], Math.min(bounds[1], inset + displayWidth(row.text))).selected;
    if (!selected.trim()) continue;
    if (activeFirstY === undefined) activeFirstY = y;
    activeLastY = y;
    const speaker = speakerForRow(row, messageById, activityById, ctx);
    if (speaker && !speakers.includes(speaker)) speakers.push(speaker);
  }

  const spanStart = activeFirstY ?? firstY;
  const spanEnd = activeLastY ?? lastY;

  let roundPart: string | undefined;
  const scroller = ctx.scrollerIndex?.(rows);
  if (scroller?.rounds.length) {
    const touched = scroller.rounds.filter(round => round.startRow <= spanEnd && round.endRow >= spanStart);
    if (touched.length === 1) {
      roundPart = `#${touched[0]!.index + 1}`;
    } else if (touched.length > 1) {
      roundPart = `#${touched[0]!.index + 1}–${touched.at(-1)!.index + 1}`;
    }
  }

  const viewName = ctx.currentView ? actorDisplayName(ctx.currentView, ctx) : undefined;
  const nonDirectorView = ctx.currentView && !isDirector(ctx.currentView) ? viewName : undefined;

  const parts: string[] = [];
  if (speakers.length === 1) {
    parts.push(speakers[0]!);
    if (nonDirectorView && speakers[0] !== nonDirectorView) parts.push(`${nonDirectorView} timeline`);
  } else if (speakers.length === 2) {
    parts.push(`${speakers[0]!} & ${speakers[1]!}`);
    if (nonDirectorView && !speakers.includes(nonDirectorView)) parts.push(`${nonDirectorView} timeline`);
  } else if (viewName) {
    parts.push(`${viewName} timeline`);
  }

  if (roundPart) parts.unshift(roundPart);
  if (!parts.length) parts.push('Timeline');

  return {source: parts.join(' · '), text};
}
