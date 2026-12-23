// The pending approval as a sheet over the composer (families that have one): its facts, its layout and its mouse.
// The host owns the request, the draft and every decision; an answer leaves here only as the index of the clicked choice.
import {useState} from 'react';
import type {ResponseDraft} from './response-draft.js';
import {safeText} from '../terminal/text.js';
import {MouseHost, useMouse, type MouseSubscriber} from '../terminal/mouse.js';
import {APPROVAL_SETTLE_MS, approvalModel} from './approval-view.js';
import {approvalSheet, type ApprovalFacts} from './approval-shell.js';
import {Caret} from '../terminal/caret.js';
import {questionActionAt, type QuestionArea, type QuestionLayout} from './question-shell.js';

export function approvalDockLayout(request: Parameters<typeof approvalModel>[0], response: ResponseDraft,
  state: Pick<ApprovalFacts, 'actorName' | 'focused' | 'shortcuts' | 'multi'>, area: QuestionArea): QuestionLayout | undefined {
  return approvalSheet()?.({...state, model: approvalModel(request, state.actorName, 'full'), selected: response.selected, noting: response.noting === true,
    text: safeText(response.text), cursor: response.editor.cursor, error: response.error}, area);
}

export interface ApprovalDockProps {
  readonly layout: QuestionLayout; readonly x: number; readonly y: number; readonly width: number;
  readonly focused: boolean; readonly windowColor: string; readonly subscribeMouse: MouseSubscriber;
  /** A click on a choice answers, as on the card in the conversation (Deny opens its note first). */
  readonly onChoose: (index: number) => void;
  readonly onMove: (delta: number) => void;
  /** A click beside the choices only takes the keyboard. */
  readonly onFocus: () => void;
  /** `‹` and `›`: the pending approval at this index. */
  readonly onJump: (index: number) => void;
}

function Sheet({layout, x, y, width, focused, onChoose, onMove, onFocus, onJump}: ApprovalDockProps) {
  const [opened] = useState(() => Date.now());
  useMouse(event => {
    const col = event.x - x, row = event.y - y;
    if (col < 0 || col >= width || row < 0 || row >= layout.height) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {onMove(event.action === 'wheel_down' ? 1 : -1); return;}
    if (event.action !== 'press' || event.button !== 0) return;
    const action = questionActionAt(layout, col, row);
    if (typeof action === 'number' && Date.now() - opened >= APPROVAL_SETTLE_MS) onChoose(action);
    else if (typeof action === 'object') onJump(action.jump);
    else onFocus();
  });
  return focused && layout.caret ? <Caret at={{x: x + layout.caret.x, y: y + layout.caret.y}}/> : null;
}
/** Draws nothing itself: the pane paints `layout` (`questionPane`), this places the caret and hears the mouse. The host keys it by request. */
export function ApprovalDock(props: ApprovalDockProps) {
  return <MouseHost subscribe={props.subscribeMouse} color={props.windowColor}><Sheet {...props}/></MouseHost>;
}
