import type {ReactNode} from 'react';
import type {ReviewItem} from '../../tools/AskUserQuestionTool/review.js';
import {graphemes} from '../input/editor.js';
import {safeText} from '../terminal/text.js';
import type {PlanePane} from '../terminal/terminal-plane.js';
import type {PanelQuestion, QuestionTab} from './question-panel.js';

export interface ProductionQuestionDraft {
  readonly selected: number; readonly checked?: readonly number[] | undefined;
  readonly text: string; readonly error: string;
}
export interface QuestionInput {
  readonly question: PanelQuestion; readonly position: number; readonly total: number;
  readonly draft: ProductionQuestionDraft; readonly cursor: number;
  readonly review?: readonly ReviewItem[] | undefined; readonly tabs?: readonly QuestionTab[] | undefined;
  /** Runtime hosts pass keyboard ownership; standalone previews show an active question. */
  readonly focused?: boolean | undefined;
  readonly tabFocused?: boolean | undefined;
}

/** Only display data may enter a shell. In particular, never spread the editor or the other answers here. */
export function questionFacts({question, position, total, draft, cursor, review, tabs, focused = true, tabFocused}: QuestionInput) {
  const count = question.options?.length ?? 0, selected = draft.selected;
  const checked = question.multiSelect ? draft.checked ?? [] : selected < count ? [selected] : [];
  const parts = graphemes(safeText(draft.text));
  const display = question.secret ? parts.map(part => '•'.repeat(Array.from(part).length)) : parts;
  const at = Math.max(0, Math.min(cursor, display.length));
  return {question, position, total, selected, checked, review, tabs, focused, tabFocused: focused && !!tabFocused,
    text: display.join(''), display: display.map(part => part.replace(/\n/g, ' ')), editIndex: at,
    cursor: question.secret ? display.slice(0, at).join('').length : at, error: draft.error};
}
export type QuestionFacts = ReturnType<typeof questionFacts>;
type Point = {readonly x: number; readonly y: number};
export interface QuestionArea {
  readonly width: number; readonly height: number;
  readonly pointer?: Point | undefined; readonly windowColor?: string | undefined; readonly motion?: boolean | undefined;
}
export type QuestionAction = number | 'input' | 'submit' | 'cancel' | {readonly jump: number};
export interface QuestionHit extends Point {readonly width: number; readonly height: number; readonly action: QuestionAction}
/** All coordinates, including samples in paint, are relative to the panel. Ink content is the non-plane fallback. */
export interface QuestionLayout {
  readonly height: number; readonly caret?: Point | undefined; readonly hits: readonly QuestionHit[];
  readonly content: ReactNode; readonly paint?: PlanePane['paint'] | undefined;
}
export type QuestionShell = (facts: QuestionFacts, area: QuestionArea) => QuestionLayout;

export function questionActionAt(layout: QuestionLayout, x: number, y: number) {
  return layout.hits.find(hit => x >= hit.x && x < hit.x + hit.width && y >= hit.y && y < hit.y + hit.height)?.action;
}
