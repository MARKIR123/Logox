import {displayWidth as stringWidth} from '../terminal/text.js';
import {interactionOptionId} from '../timeline/fold-id.js';
import {insetFrame, patchRow, type FrameWrap, type RowBuilder, type SceneAction, type SceneSegment} from '../timeline/scene.js';
import {approvalPresentation, type ApprovalSegment} from './approval-presentation.js';
import {approvalDress} from './approval-shell.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import type {QuestionDraft} from './choice-style.js';

/** A single construction of rows and hits for inline, nested, and independently framed approvals. */
export function pushApproval(target: RowBuilder, request: Parameters<typeof approvalPresentation>[0], draft: QuestionDraft,
  {actorName, accent, rail, parent, multi, shortcuts, owner, roles, away}: {
    owner: string; roles?: ActorStyles | undefined;
    /** The sheet over the composer carries the request; here it is one line that calls the sheet back. */
    away?: boolean | undefined;
    actorName: string; accent: string; rail: string; parent?: FrameWrap | undefined;
    multi?: {readonly index: number; readonly total: number} | undefined; shortcuts: boolean;
  }) {
  const focusAction: SceneAction = {kind: 'focus_interaction', requestId: request.requestId};
  const dress = parent ? undefined : approvalDress();
  // A band needs air above it; the live row before it is not part of the request.
  if (dress && (!target.rows.length || target.rows.at(-1)!.displayText?.trim())) target.pushBlank(rail);
  const startRow = target.rows.length;
  const frame = insetFrame(parent ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: target.contentWidth}, parent?.bg);
  const body = approvalPresentation(request, actorName, draft, accent, {innerWidth: frame.innerWidth, shortcuts, multi,
    hovered: index => target.hoveredFoldId === interactionOptionId(request.requestId, index)});
  const {model, paint} = body;
  target.pushOrdinaryCard({id: request.requestId, kind: 'Approval', title: actorName + ' wants to run · ' + (!away ? model.tool : model.purpose.startsWith(model.tool) ? model.purpose : model.tool + ' · ' + model.purpose), status: body.status, bodyLines: [], open: true, fixed: true, railColor: rail,
    ...(parent ? {parentFrame: parent} : {})});
  if (away) {settle(); return;}
  function settle() {
    // Every non-option row on a pending approval card focuses it and never folds the card or its parent actor card.
    for (let i = startRow; i < target.rows.length; i++) {
      const row = target.rows[i]!;
      if (!row.hits) target.rows[i] = patchRow(row, {action: focusAction, hits: [{startCol: row.gutterCols, endCol: target.width, action: focusAction}]});
    }
    dress?.(target.rows, startRow, target.contentWidth, owner, roles);
  }
  const segments = (parts: readonly ApprovalSegment[]): SceneSegment[] => parts.map(part => ({text: part.text, color: part.color, ...part.bold ? {bold: true} : {}, ...part.italic ? {italic: true} : {}}));
  target.pushBlank(rail, frame, focusAction);
  // The plain purpose leads; the raw command wraps below it, then the reason and mode on their own line.
  target.pushProse(request.requestId + '-purpose', model.purpose, rail, 'body', frame, focusAction, paint.text);
  target.pushProse(request.requestId + '-target', body.target.map(part => part.text).join(''), rail, 'body', frame, focusAction, paint.muted);
  target.pushFramedLine(request.requestId + '-risk', rail, segments(body.risk), frame, focusAction);
  for (const option of body.choices) {
    const {index} = option;
    const action: SceneAction = {kind: 'select_answer', requestId: request.requestId, value: String(index)};
    const hoverId = interactionOptionId(request.requestId, index);
    target.pushBlank(rail, frame, focusAction);
    const optStart = target.rows.length;
    target.pushFramedLine(hoverId, rail, segments(option.segments), frame, action);
    for (let i = optStart; i < target.rows.length; i++) {
      const row = target.rows[i]!;
      target.rows[i] = patchRow(row, {hover: {foldId: hoverId, startCol: row.gutterCols, endCol: target.width}, hoverColor: paint.accent,
        hits: [{startCol: row.gutterCols, endCol: target.width, action}]});
    }
    if (option.key === 'deny' && body.note) {
      target.pushFramedLine(request.requestId + '-note', rail, segments(body.note), frame, focusAction);
    }
  }
  target.pushBlank(rail, frame, focusAction);
  if (draft.error) target.pushProse(request.requestId + '-error', draft.error, rail, 'body', frame, focusAction, paint.error);
  if (body.cycle) {
    const {prev: prevText, count: countText, next: nextText} = body.cycle;
    const hintRowAt = target.rows.length;
    target.pushFramedLine(request.requestId + '-confirm', rail, [
      {text: prevText, color: paint.accent, bold: true},
      {text: countText, color: paint.muted},
      {text: nextText, color: paint.accent, bold: true},
      {text: ' · ', color: paint.hint},
      {text: body.hint, color: paint.hint},
    ], frame, focusAction);
    const row = target.rows[hintRowAt];
    if (row) {
      const prevStart = row.gutterCols, prevEnd = prevStart + stringWidth(prevText);
      const nextStart = prevEnd + stringWidth(countText), nextEnd = nextStart + stringWidth(nextText);
      target.rows[hintRowAt] = patchRow(row, {hits: [
        {startCol: prevStart, endCol: prevEnd, action: {kind: 'cycle_approval', requestId: request.requestId, value: '-1'}},
        {startCol: nextStart, endCol: nextEnd, action: {kind: 'cycle_approval', requestId: request.requestId, value: '1'}},
        {startCol: row.gutterCols, endCol: target.width, action: focusAction},
      ]});
    }
  } else {
    target.pushProse(request.requestId + '-confirm', body.hint, rail, 'body', frame, focusAction, paint.hint);
  }
  target.pushBlank(rail, frame, focusAction);
  settle();
}
