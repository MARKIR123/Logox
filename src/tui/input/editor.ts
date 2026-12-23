import stringWidth from 'string-width';
import {segmenter} from '../terminal/text.js';

import {pastedImageTag, validAttachments, type ImageAttachment} from '../../context/images.js';

export interface Draft {readonly text: string; readonly attachments?: readonly ImageAttachment[]; readonly cursor: number; readonly preferredColumn?: number; readonly anchor?: number}
export function draftSelection(draft: Draft): {start: number; end: number} | undefined {
  if (draft.anchor === undefined || draft.anchor === draft.cursor) return undefined;
  const length = graphemes(draft.text).length;
  return {start: Math.max(0, Math.min(length, draft.anchor, draft.cursor)), end: Math.min(length, Math.max(draft.anchor, draft.cursor))};
}
export function selectedText(draft: Draft): string {
  const range = draftSelection(draft);
  return range ? graphemes(draft.text).slice(range.start, range.end).join('') : '';
}
export function removeDraftSelection(draft: Draft): Draft {
  const range = draftSelection(draft);
  return range ? insert(draft, '') : move(draft, 0);
}
export function navigateDraft(draft: Draft, update: (draft: Draft) => Draft, selecting: boolean): Draft {
  const next = update(draft);
  return selecting ? {...next, anchor: draft.anchor ?? draft.cursor} : next;
}
export function moveWord(draft: Draft, direction: -1 | 1): Draft {
  const parts = graphemes(draft.text); let cursor = draft.cursor;
  if (direction < 0) {
    while (cursor > 0 && /\s/u.test(parts[cursor - 1]!)) cursor--;
    while (cursor > 0 && !/\s/u.test(parts[cursor - 1]!)) cursor--;
  } else {
    while (cursor < parts.length && !/\s/u.test(parts[cursor]!)) cursor++;
    while (cursor < parts.length && /\s/u.test(parts[cursor]!)) cursor++;
  }
  return placeCursor(draft, cursor);
}

export interface HistoryPosition {readonly current: number; readonly total: number}

/** A window's accepted inputs and an exact scratch draft to return to after browsing. */
export class InputHistory {
  private entries: Pick<Draft, 'text' | 'attachments'>[] = [];
  private index: number | undefined;
  private scratch: Draft = {text: '', cursor: 0};
  record(text: string, attachments?: readonly ImageAttachment[]): void {
    if (!text.trim()) return;
    const prev = this.entries.at(-1);
    if (prev?.text !== text || (prev.attachments?.length ?? 0) !== (attachments?.length ?? 0) ||
      attachments?.some((a, i) => prev.attachments?.[i]?.number !== a.number || prev.attachments[i]?.start !== a.start)) {
      this.entries.push({text, ...(attachments?.length ? {attachments} : {})});
    }
    this.index = undefined;
  }
  /** A caret move or selection keeps the recalled entry. Editing its contents makes it a draft. */
  position(draft: Draft): HistoryPosition | undefined {
    if (this.index === undefined) return;
    const entry = this.entries[this.index]!;
    if (entry.text !== draft.text || entry.attachments !== draft.attachments) return;
    return {current: this.entries.length - this.index, total: this.entries.length};
  }
  browse(current: Draft, direction: -1 | 1): Draft {
    if (!this.entries.length || this.index === undefined && direction > 0) return current;
    if (this.index === undefined) {this.scratch = current; this.index = this.entries.length;}
    this.index = Math.max(0, Math.min(this.entries.length, this.index + direction));
    if (this.index === this.entries.length) {this.index = undefined; return this.scratch;}
    const entry = this.entries[this.index]!;
    return {...entry, cursor: graphemes(entry.text).length};
  }
}
export interface InputLine {readonly text: string; readonly start: number; readonly end: number; readonly links?: readonly ImageAttachment[]}
export interface InputLayout {readonly lines: readonly InputLine[]; readonly cursorRow: number; readonly cursorColumn: number}
export function graphemes(text: string): string[] {
  return [...segmenter.segment(text)].map(part => part.segment);
}
export const emptyDraft: Draft = {text: '', cursor: 0};
/** Edits replace a known range. Never infer an attachment by comparing the old and new text. */
export function insert(draft: Draft, text: string, attachments?: readonly ImageAttachment[]): Draft {
  const range = draftSelection(draft), parts = graphemes(draft.text);
  const before = parts.slice(0, range?.start ?? draft.cursor).join('');
  const end = before.length + (range ? parts.slice(range.start, range.end).join('').length : 0);
  const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  const prefix = before + clean(text);
  const kept: ImageAttachment[] = [];
  for (const a of draft.attachments ?? []) {
    if (a.start + pastedImageTag(a.number).length <= before.length) kept.push(a);
    else if (a.start >= end) kept.push({...a, start: a.start + prefix.length - end});
  }
  for (const a of validAttachments(text, attachments)) {
    kept.push({...a, start: before.length + clean(text.slice(0, a.start)).length});
  }
  return {text: prefix + draft.text.slice(end), cursor: graphemes(prefix).length,
    ...(kept.length ? {attachments: kept.sort((a, b) => a.start - b.start)} : {})};
}
export function move(draft: Draft, amount: number): Draft {
  return placeCursor(draft, Math.max(0, Math.min(graphemes(draft.text).length, draft.cursor + amount)));
}
function placeCursor({anchor, preferredColumn, ...rest}: Draft, cursor: number): Draft {
  return {...rest, cursor};
}
export function erase(draft: Draft, backward: boolean): Draft {
  if (draftSelection(draft)) return removeDraftSelection(draft);
  const parts = graphemes(draft.text);
  const index = backward ? draft.cursor - 1 : draft.cursor;
  if (index < 0 || index >= parts.length) return draft;
  if (backward && draft.attachments) {
    const end = parts.slice(0, draft.cursor).join('').length;
    const tag = draft.attachments.find(a => a.start + pastedImageTag(a.number).length === end);
    if (tag) return removeDraftSelection({...draft, anchor: draft.cursor - pastedImageTag(tag.number).length});
  }
  return removeDraftSelection({...draft, anchor: draft.cursor + (backward ? -1 : 1)});
}

const blank = (part: string | undefined): boolean => part !== undefined && part !== '\n' && /^\s/u.test(part);
const CLOSES = /^[，。、；：？！…）】》」』”’,.;:?!)\]}]/u, OPENS = /^[（【《「『“‘(\[{]/u;
/** Whether a row may end between two graphemes: after a space, and around a wide letter unless that parts punctuation from its word. `#` stays with the word before it. */
const mayBreak = (before: string, after: string): boolean => blank(before) ? after !== '#'
  : !CLOSES.test(after) && !OPENS.test(before) && (stringWidth(before) === 2 || stringWidth(after) === 2);

// Display rows retain source grapheme indices. Soft wraps never change the draft. A row ends between words where it can; the spaces
// that no longer fit stay with it unseen, so no row begins with one.
export function layoutInput(draft: Draft, columns: number): InputLayout {
  const width = Math.max(1, columns);
  const parts = graphemes(draft.text);
  const lines: InputLine[] = [];
  let start = 0;
  let text = '';
  let used = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part === '\n') {
      lines.push({text, start, end: index});
      start = index + 1; text = ''; used = 0;
      continue;
    }
    const size = stringWidth(part);
    if (used > 0 && used + size > width) {
      let next = index;
      if (blank(part)) {
        while (blank(parts[next])) next++;
        index = next - 1;
        // At the end of the text or of its line there is nothing to carry over.
        if (next === parts.length || parts[next] === '\n') continue;
        text = ''; used = 0;
      } else {
        while (next > start && !mayBreak(parts[next - 1]!, parts[next]!)) next--;
        if (next === start) next = index;
        text = parts.slice(next, index).join(''); used = stringWidth(text);
      }
      const row = parts.slice(start, next).join('');
      lines.push({text: stringWidth(row) > width ? row.trimEnd() : row, start, end: next});
      start = next;
      if (index < next) continue;
    }
    text += part; used += size;
  }
  lines.push({text, start, end: parts.length});
  // Convert attachment starts to grapheme indices once, retaining links across soft wraps.
  if (draft.attachments?.length) {
    let offset = 0, index = 0;
    const links = validAttachments(draft.text, draft.attachments).map(a => {
      while (offset < a.start && index < parts.length) offset += parts[index++]!.length;
      return {...a, start: index};
    });
    for (const [i, line] of lines.entries()) {
      const visible = links.filter(a => a.start < line.end && a.start + pastedImageTag(a.number).length > line.start);
      if (visible.length) lines[i] = {...line, links: visible};
    }
  }
  const cursor = Math.max(0, Math.min(parts.length, draft.cursor));
  let cursorRow = 0;
  for (let row = 0; row < lines.length; row++) {
    if (cursor >= lines[row]!.start) cursorRow = row;
  }
  const line = lines[cursorRow]!;
  const cursorColumn = Math.min(width, stringWidth(parts.slice(line.start, cursor).join('')));
  return {lines, cursorRow, cursorColumn};
}

export function inputViewport(layout: InputLayout, height: number, previousStart = 0): {start: number; lines: readonly InputLine[]} {
  height = Math.max(1, height);
  let start = Math.max(0, Math.min(previousStart, layout.lines.length - height));
  if (layout.cursorRow < start) start = layout.cursorRow;
  if (layout.cursorRow >= start + height) start = layout.cursorRow - height + 1;
  return {start, lines: layout.lines.slice(start, start + height)};
}

export function cursorAt(layout: InputLayout, row: number, column: number): number {
  const line = layout.lines[Math.max(0, Math.min(layout.lines.length - 1, row))]!;
  let used = 0;
  let index = line.start;
  for (const part of graphemes(line.text)) {
    if (used + stringWidth(part) > column) break;
    used += stringWidth(part); index++;
  }
  // The end of a soft-wrapped row belongs to the next row.
  const next = layout.lines[row + 1];
  return next?.start === line.end ? Math.min(index, Math.max(line.start, line.end - 1)) : index;
}

export function moveVertical(draft: Draft, direction: -1 | 1, columns: number): Draft {
  const layout = layoutInput(draft, columns);
  const target = Math.max(0, Math.min(layout.lines.length - 1, layout.cursorRow + direction));
  if (target === layout.cursorRow) return draft;
  const preferredColumn = draft.preferredColumn ?? layout.cursorColumn;
  return {...placeCursor(draft, cursorAt(layout, target, preferredColumn)), preferredColumn};
}

export function moveToLineEdge(draft: Draft, end: boolean, columns: number): Draft {
  const layout = layoutInput(draft, columns);
  const row = layout.lines[layout.cursorRow]!;
  return placeCursor(draft, end ? cursorAt(layout, layout.cursorRow, Infinity) : row.start);
}


/** Mouse hits must be on actual cells, not the prompt or the padding after a soft wrap. */
export function imageLinkAt(layout: InputLayout, row: number, column: number): number | undefined {
  const line = layout.lines[row];
  if (!line?.links || column < 0 || column >= stringWidth(line.text)) return undefined;
  return linkNumberAt(line.links, cursorAt(layout, row, column));
}
export function imageTagAt(draft: Draft, index: number): number | undefined {
  if (!draft.attachments || index < 0) return undefined;
  return linkNumberAt(draft.attachments, graphemes(draft.text).slice(0, index).join('').length);
}
export function linkNumberAt(links: readonly ImageAttachment[] | undefined, index: number): number | undefined {
  return links?.find(a => index >= a.start && index < a.start + pastedImageTag(a.number).length)?.number;
}
