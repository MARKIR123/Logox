import type {Key} from 'ink';
import {clipLine, displayWidth} from '../terminal/text.js';
import {emptyDraft, erase, graphemes, insert, move, type Draft} from './editor.js';

export function titleDraft(text: string): Draft {
  return {...insert(emptyDraft, text.replace(/\s+/g, ' ')), anchor: 0};
}

export function editTitle(draft: Draft, input: string, key?: Key): Draft {
  if (key?.ctrl && input === 'u') return emptyDraft;
  if (key?.ctrl && input === 'a') return titleDraft(draft.text);
  if (key?.leftArrow || key?.rightArrow) return move(draft, key.leftArrow ? -1 : 1);
  if (key?.home || key?.end) return move(draft, key.home ? -Infinity : Infinity);
  if (key?.delete || key?.backspace) return erase(draft, !!key.backspace);
  if (!input || key?.ctrl || key?.meta || key?.tab) return draft;
  const next = insert(draft, input.replace(/[\r\n\t]/g, ' '));
  return next.text.length <= 100 ? next : draft;
}

/** Scroll just enough to leave a cell for the caret, without splitting wide glyphs. */
export function titleLine(draft: Draft, width: number) {
  const chars = graphemes(draft.text);
  let start = draft.cursor, column = 0;
  while (start > 0) {
    const next = column + displayWidth(chars[start - 1]!);
    if (next >= width) break;
    column = next;
    start--;
  }
  return {text: clipLine(chars.slice(start).join(''), width), column, selected: draft.anchor === 0};
}
