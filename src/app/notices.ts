/**
 * The session's read notices: the board the footer shows (`src/runtime/notices.ts:NoticeBoard`) restored from `notices.json` of the session
 * tree at startup and saved after every change, one write at a time. It owns the save chain, which `close()` awaits.
 */
import {harvestRecord, NoticeBoard, type NoticePart, type ReadNotice} from '../runtime/notices.js';
import type {PendingFold} from '../context/contracts.js';
import type {Journal} from '../store/journal.js';
import type {Notice} from './state.js';

type Fold = Pick<PendingFold, 'status' | 'before' | 'after' | 'window'> | {status: 'discarded'};
export function foldParts(owner: string, name: string, fold: Fold): NoticePart[] {
  const prefix = name ? name + ': ' : '';
  if (fold.status === 'kept') return [{text: prefix + 'full context kept', quiet: true}];
  if (fold.status === 'restored') return [{text: prefix + 'full context restored', quiet: true}];
  if (fold.status === 'discarded') return [{text: prefix + 'compaction not applied', quiet: true}];
  const pending = fold.status === 'pending', percent = (tokens: number) => Math.round(tokens / fold.window * 100) + '%';
  return [{text: (name ? name + ' ' : '') + (pending ? 'estimated ' : 'compacted ') + percent(fold.before) + ' → ' + percent(fold.after)},
    {text: (pending ? 'Keep' : 'Restore') + ' full context' + (name ? ' (' + name + ')' : ''), button: true,
      action: {kind: 'command', name: 'fold', args: (pending ? 'keep ' : 'restore ') + owner}}];
}

function foldOwner(part: NoticePart): string | undefined {
  const action = part.action;
  return part.button && action?.kind === 'command' && action.name === 'fold'
    ? /^(?:keep|restore) ([\w-]+)$/.exec(action.args ?? '')?.[1] : undefined;
}
/** Only replace the estimate and matching button. Preserve other actors and failed writes in a merged receipt. */
export function updateFold(record: ReadNotice, owner: string, fold: Fold): ReadNotice {
  if (!harvestRecord(record)) return record;
  const index = record.parts.findIndex(part => foldOwner(part) === owner);
  if (index < 1 || record.parts[index - 1]!.action) return record;
  const parts = [...record.parts], name = / full context \((.+)\)$/.exec(parts[index]!.text)?.[1] ?? '';
  parts.splice(index - 1, 2, ...foldParts(owner, name, fold));
  return {...record, parts};
}

export interface SessionNotices {
  readonly board: NoticeBoard;
  /** The latest queued save, awaited on close. */
  tail(): Promise<void>;
}

export async function createNotices({session, journal, notice}: {session: string; journal: Journal; notice: Notice}): Promise<SessionNotices> {
  let saving: Promise<void> = Promise.resolve();
  const board = new NoticeBoard(session, items => {
    saving = saving.then(() => journal.saveNotices(session, items)).catch(() => {notice('Notices could not be saved.', 'command_error');});
  });
  const saved = await journal.loadNotices(session).catch(() => {notice('Notices could not be restored.', 'command_error'); return [];});
  // The fold may have changed while another process owned the session. Never infer a target from a label.
  const owners = new Set(saved.filter(harvestRecord).flatMap(item => item.parts.map(foldOwner)));
  for (const owner of owners) {
    if (!owner) continue;
    const fold = await journal.loadPendingFold(session, owner).catch(() => null);
    if (fold === null) continue; // Read failure is not proof that a control is obsolete.
    const discarded = {status: 'discarded' as const};
    let matched = false;
    for (const [i, item] of saved.entries()) {
      const active = !matched && fold && fold.stagedAt <= item.at;
      saved[i] = updateFold(item, owner, active ? fold : discarded);
      if (saved[i] !== item) matched = true;
    }
  }
  board.restore(saved);
  return {board, tail: () => saving};
}
