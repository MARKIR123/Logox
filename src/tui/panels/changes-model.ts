import {changedIndices, type MessageFrame} from '../../runtime/message-frame.js';
import type {Message} from '../../runtime/contracts.js';
import type {FileChange as FileFact} from '../../tools/WriteTool/record.js';

export interface FileEdit {
  readonly messageId: string;
  readonly ownerId: string;
  readonly kind: 'edit' | 'write';
  readonly added: number;
  readonly removed: number;
  readonly created: boolean;
  readonly unknown: boolean;
  /** The unified diff lines of this call (`+`, `-`, space and `@@` lines), or the head of a new file as `+` lines. */
  readonly patch: readonly string[];
  readonly time: number;
}
export interface FileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly edits: readonly FileEdit[];
  readonly owners: readonly string[];
  /** The time of the newest edit (0 when unknown). */
  readonly time: number;
}
/** Read only what the operation committed, even if a subsequent command failed. */
function editOf(message: Message, file: FileFact, args?: string): FileEdit {
  const created = file.kind === 'create';
  const patch: string[] = [];
  if (created && args) {
    try {
      const {content} = JSON.parse(args);
      if (typeof content === 'string' && content) {
        const head = content.slice(0, 12000).replace(/\r?\n$/, '').split(/\r?\n/, 96);
        patch.push(...head.map(line => '+' + line));
        if (content.length > 12000 || head.length < (file.stats?.added ?? 0)) patch.push('…');
      }
    } catch {patch.push('(preview unavailable)');}
  }
  for (const part of file.hunks ?? []) {
    patch.push(`@@ -${part.oldStart},${part.oldLines} +${part.newStart},${part.newLines} @@`, ...part.lines);
  }
  if (file.truncated) patch.push('…');
  if (!patch.length && (!file.stats || file.stats.added || file.stats.removed)) patch.push('(preview unavailable)');
  return {messageId: message.id, ownerId: message.ownerId, time: message.time ?? 0, created, patch,
    kind: file.kind === 'edit' ? 'edit' : 'write', unknown: !file.stats, added: file.stats?.added ?? 0, removed: file.stats?.removed ?? 0};
}

/** The changed files of `sessionId`, newest edit first. */
export function fileChanges(messages: readonly Message[], sessionId: string): FileChange[] {
  const byPath = new Map<string, FileEdit[]>();
  for (const message of messages) {
    if (message.sessionId !== sessionId || message.kind !== 'tool' || !message.step) continue;
    for (const step of [message.step, ...message.step.script ?? []]) {
      const file = step.facts?.file;
      if (!file) continue;
      const edits = byPath.get(file.path) ?? [];
      edits.push(editOf(message, file, step.call?.arguments));
      byPath.set(file.path, edits);
    }
  }
  return [...byPath].map(([path, edits]) => summarizeEdits(path, edits)).sort(newestFirst);
}
function newestFirst(a: FileChange, b: FileChange) {
  return b.time - a.time || a.path.localeCompare(b.path);
}
function summarizeEdits(path: string, edits: readonly FileEdit[]): FileChange {
  return {path, edits, added: edits.reduce((sum, edit) => sum + edit.added, 0), removed: edits.reduce((sum, edit) => sum + edit.removed, 0),
    owners: [...new Set(edits.map(edit => edit.ownerId))], time: Math.max(...edits.map(edit => edit.time))};
}
/** Only file-bearing steps enter the projection. Replacing a Script may
 * remove earlier child edits, so keep their source positions, not just totals. */
export class FileChangeStream {
  private frame?: MessageFrame;
  private sources = new Map<number, string[]>();
  private byPath = new Map<string, Map<number, readonly FileEdit[]>>();
  private totals = new Map<string, FileChange>();
  private result: FileChange[] = [];
  constructor(private readonly sessionId: string) {}
  get(frame: MessageFrame) {
    const changed = this.frame && changedIndices(this.frame, frame);
    this.frame = frame;
    if (!changed) {
      this.sources.clear();
      this.byPath.clear();
      this.totals.clear();
    }
    const dirty = new Set<string>();
    for (let n = 0; n < (changed?.length ?? frame.length); n++) {
      const i = changed?.[n] ?? n;
      const message = frame.at(i)!;
      if (message.sessionId !== this.sessionId || message.kind !== 'tool') continue;
      for (const path of this.sources.get(i) ?? []) {
        this.byPath.get(path)?.delete(i);
        dirty.add(path);
      }
      this.sources.delete(i);
      const current = fileChanges([message], this.sessionId);
      if (current.length) this.sources.set(i, current.map(change => change.path));
      for (const {path, edits} of current) {
        const records = this.byPath.get(path) ?? new Map<number, readonly FileEdit[]>();
        records.set(i, edits);
        this.byPath.set(path, records);
        dirty.add(path);
      }
    }
    for (const path of dirty) {
      const records = this.byPath.get(path)!;
      if (!records.size) {
        this.totals.delete(path);
        this.byPath.delete(path);
      } else {
        const edits = [...records].sort(([a], [b]) => a - b).flatMap(([, items]) => items);
        this.totals.set(path, summarizeEdits(path, edits));
      }
    }
    if (!changed || dirty.size) this.result = [...this.totals.values()].sort(newestFirst);
    return this.result;
  }
}

/** The detail page of one file as Markdown: one heading and one `diff` fence per call. */
export function changeDetail(change: FileChange, nameOf: (ownerId: string) => string): string {
  const parts = [`${change.edits.length} ${change.edits.length === 1 ? 'edit' : 'edits'} · ${change.edits.some(edit => edit.unknown) ? 'counts unavailable' : `+${change.added} −${change.removed}`}`];
  change.edits.forEach((edit, index) => {
    const what = edit.kind === 'edit' ? 'Edit' : edit.created ? 'Write (new file)' : 'Write';
    parts.push(`### ${index + 1}. ${what} by ${nameOf(edit.ownerId)} · ${edit.unknown ? 'counts unavailable' : `+${edit.added} −${edit.removed}`}`, '```diff\n' + (edit.patch.join('\n') || '(no textual change)') + '\n```');
  });
  return parts.join('\n\n');
}
