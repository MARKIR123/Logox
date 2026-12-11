import {interactionOptionId} from '../../tui/timeline/fold-id.js';
import {createElement} from 'react';
import type {Answer, Interaction, Step} from '../../runtime/contracts.js';
import {restoredDraft, reviewItems} from './review.js';
import {QuestionCard} from './QuestionCard.js';
import type {ToolInteractionAdapter, ToolInteractionContext, ToolInteractionTransition, ToolUI} from '../ui-types.js';
import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {failureView, labelledLines, renderToolCard, summaryPiece, type ToolLine, type ToolView} from '../../tui/timeline/tool-card.js';
import {callArgs} from '../ui-format.js';
import {insetFrame, type SceneAction} from '../../tui/timeline/scene.js';
import {choiceStyle, type QuestionDraft} from '../../tui/interactions/choice-style.js';
import {palette} from '../../tui/appearance/theme.js';

function renderQuestion(context: ToolInteractionContext): void {
  const {builder, request, draft, accent, frame: parent} = context;
  if (request.kind !== 'question') return;
  builder.pushOrdinaryCard({id: request.requestId, kind: 'Question', title: request.title, status: 'Pending',
    bodyLines: [], open: context.open, railColor: accent, ...(parent ? {parentFrame: parent} : {})});
  if (!context.open) return;
  const frame = insetFrame(parent ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth}, parent?.bg);
  const question = request.questions[draft.questionIndex];
  const multi = question?.multiSelect === true;
  builder.pushBlank(accent, frame);
  if (draft.review) {
    builder.pushProse(request.requestId + '-review', 'Review · ' + request.questions.length + ' questions', accent, 'body', frame);
    const items = reviewItems(request, context.answers);
    for (const [index, item] of items.entries()) {
      const action: SceneAction = {kind: 'select_answer', requestId: request.requestId, value: String(index)};
      const hovered = builder.hoveredFoldId === request.requestId + '-review-' + index;
      builder.pushBlank(accent, frame, action);
      builder.pushFramedLine(request.requestId + '-review-' + index, accent, [
        {text: (index === draft.selected ? '❯ ' : '  ') + (index + 1) + '. ' + item.header + ' · ', color: index === draft.selected || hovered ? accent : palette.muted, selectionOffset: 0},
        {text: item.answer ?? 'unanswered', color: item.answer ? palette.fg : palette.warning, bold: true, selectionOffset: 0},
      ], frame, action);
    }
    builder.pushBlank(accent, frame);
    builder.pushProse(request.requestId + '-submit', (draft.selected === items.length ? '❯ ' : '  ') + 'Submit answers', accent, 'body', frame,
      {kind: 'confirm_answer', requestId: request.requestId}, accent);
    if (draft.error) builder.pushProse(request.requestId + '-error', draft.error, accent, 'body', frame, undefined, palette.error);
    builder.pushBlank(accent, frame);
    return;
  }
  builder.pushProse(request.requestId + '-question', (draft.questionIndex + 1) + '/' + request.questions.length + ' · ' + (question?.question ?? ''), accent, 'body', frame);
  const options = [...question?.options ?? []];
  const optionCount = options.length;
  const customRow = !question?.hideCustomInput || optionCount === 0;
  if (customRow) options.push({id: 'custom', label: 'Custom input', description: draft.text || 'Enter your answer in the input area.'});
  for (const [index, option] of options.entries()) {
    const checked = multi && index < optionCount ? draft.checked?.includes(index) === true : index === draft.selected;
    const style = choiceStyle(index === draft.selected, accent, palette.fg, palette.muted, multi ? checked : undefined);
    const action: SceneAction = {kind: 'select_answer', requestId: request.requestId, value: String(index)};
    builder.pushBlank(accent, frame, action);
    builder.pushFramedLine(interactionOptionId(request.requestId, index), accent, [
      {text: style.marker, color: style.markerColor, selectionOffset: 0},
      {text: option.label, color: style.color, selectionOffset: style.marker.length},
    ], frame, action);
    builder.pushProse(request.requestId + '-description-' + index, ' '.repeat(style.indent) + option.description, accent, 'body', frame, action, style.descriptionColor);
  }
  builder.pushBlank(accent, frame);
  if (draft.error) builder.pushProse(request.requestId + '-error', draft.error, accent, 'body', frame, undefined, palette.error);
  builder.pushProse(request.requestId + '-confirm', multi ? 'Space/Enter to toggle · Enter on Custom to confirm · Esc to defer' : 'Enter to confirm · Esc to defer · Tab to change focus', accent, 'body', frame,
    {kind: 'confirm_answer', requestId: request.requestId}, accent);
  builder.pushBlank(accent, frame);
}

/**
 * What follows an answered question: the next question (restored from its answer when it has one), or, with 2+ questions, the
 * review page after the last one (and straight back to it when the question was reopened from there). A single question completes.
 */
function advance(request: Extract<Interaction, {kind: 'question'}>, draft: QuestionDraft, answers: Record<string, Answer>): ToolInteractionTransition {
  const total = request.questions.length, last = draft.questionIndex + 1 >= total;
  if (total > 1 && (last || draft.returnToReview)) return {answers, draft: {questionIndex: total - 1, selected: total, text: '', error: '', review: true}};
  if (last) return {draft: {...draft, error: ''}, answers, complete: true};
  return {answers, draft: restoredDraft(request, draft.questionIndex + 1, answers, false)};
}

export const interaction: ToolInteractionAdapter = {
  describe({request, draft}) {
    if (request.kind !== 'question') return {editing: false, hint: ''};
    if (draft.review) return {editing: false, hint: 'Review · Enter to submit · ↑↓ Select · ← or click a line to change'};
    const question = request.questions[draft.questionIndex];
    const optionCount = question?.options?.length ?? 0;
    const customRow = !question?.hideCustomInput || optionCount === 0;
    if (question?.multiSelect === true) {
      return {editing: customRow && draft.selected === optionCount,
        hint: 'Selected: ' + (draft.checked?.length ?? 0) + ' option(s) · Enter to confirm'};
    }
    return {editing: customRow && draft.selected === optionCount,
      hint: 'Selected: ' + (question?.options?.[draft.selected]?.label ?? 'Custom input') + ' · Enter to confirm'};
  },
  render: renderQuestion,
  renderInline: context => createElement(QuestionCard, context),
  reduce({request, draft, answers}, action): ToolInteractionTransition {
    const current = {draft, answers: {...answers}};
    if (request.kind !== 'question') return current;
    const question = request.questions[draft.questionIndex];
    if (!question) return current;
    if (action.kind === 'defer') return {...current, deferred: true};
    const total = request.questions.length;
    if (action.kind === 'jump') {
      // An unanswered selection on the question being left is dropped, as with Back; answered questions restore their answer.
      const index = Math.max(0, Math.min(total, Math.floor(action.index)));
      if (index === total) return total > 1 ? {...current, draft: {questionIndex: total - 1, selected: total, text: '', error: '', review: true}} : current;
      return index === draft.questionIndex && !draft.review ? current : {...current, draft: restoredDraft(request, index, answers, draft.review === true || draft.returnToReview === true)};
    }
    if (draft.review) {
      if (action.kind === 'back') return {...current, draft: restoredDraft(request, total - 1, answers, true)};
      if (action.kind === 'select') return action.index < total ? {...current, draft: restoredDraft(request, Math.max(0, action.index), answers, true)} : {...current, draft: {...draft, selected: total, error: ''}};
      if (action.kind === 'move') return {...current, draft: {...draft, selected: ((draft.selected + action.delta) % (total + 1) + total + 1) % (total + 1), error: ''}};
      if (action.kind === 'submit') {
        const missing = reviewItems(request, answers).findIndex(item => item.answer === undefined);
        return missing >= 0 ? {...current, draft: {...draft, selected: missing, error: 'Answer "' + request.questions[missing]!.header + '" first.'}} : {...current, draft: {...draft, error: ''}, complete: true};
      }
      return current;
    }
    if (action.kind === 'back') {
      if (draft.questionIndex > 0) return {...current, draft: restoredDraft(request, draft.questionIndex - 1, answers, draft.returnToReview === true)};
      return draft.returnToReview ? {...current, draft: {questionIndex: total - 1, selected: total, text: '', error: '', review: true}} : current;
    }
    const multi = question.multiSelect === true;
    const optionCount = question.options?.length ?? 0;
    const customRow = !question.hideCustomInput || optionCount === 0;
    const count = Math.max(1, optionCount + (customRow ? 1 : 0));
    if (action.kind === 'select') {
      const index = Math.max(0, Math.min(count - 1, action.index));
      if (multi && index < optionCount) {
        const checked = new Set(draft.checked ?? []);
        if (checked.has(index)) checked.delete(index); else checked.add(index);
        return {...current, draft: {...draft, selected: index, checked: [...checked].sort((a, b) => a - b), error: ''}};
      }
      return {...current, draft: {...draft, selected: index, error: ''}};
    }
    if (action.kind === 'move') return {...current, draft: {...draft, selected: ((draft.selected + action.delta) % count + count) % count, error: ''}};
    if (action.kind === 'text') {
      if (!customRow) return current;
      return {...current, draft: {...draft, selected: count - 1, text: action.text, error: ''}};
    }
    const customSelected = customRow && draft.selected === optionCount;
    if (customSelected && draft.text.trim()) {
      return advance(request, draft, {...answers, [question.id]: {type: 'text' as const, text: draft.text}});
    }
    if (multi) {
      const optionIds = (draft.checked ?? []).map(index => question.options?.[index]?.id).filter((id): id is string => !!id);
      if (!optionIds.length) return {...current, draft: {...draft, error: 'Select at least one option.'}};
      return advance(request, draft, {...answers, [question.id]: {type: 'options' as const, optionIds}});
    }
    const option = question.options?.[draft.selected];
    const answer = option ? {type: 'option' as const, optionId: option.id} : draft.text.trim() ? {type: 'text' as const, text: draft.text} : undefined;
    if (!answer) return {...current, draft: {...draft, error: 'Enter an answer.'}};
    return advance(request, draft, {...answers, [question.id]: answer});
  },
};
interface AskedQuestion {readonly question: string; readonly options: readonly string[]}
function askedQuestions(args: Record<string, unknown>): AskedQuestion[] {
  const list = Array.isArray(args.questions) ? args.questions : [];
  return list.map((item): AskedQuestion => {
    const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const options = Array.isArray(record.options) ? record.options.map(option => option && typeof option === 'object' ? String((option as Record<string, unknown>).label ?? '') : '') : [];
    return {question: typeof record.question === 'string' ? record.question : '', options};
  });
}

/** What the user chose, as readable text: option labels (ids are `o<index>` as sent by the tool), or the typed answer. */
function chosen(answer: unknown, question: AskedQuestion): {text: string; note?: string} {
  const record = answer && typeof answer === 'object' ? answer as Record<string, unknown> : {};
  const label = (id: unknown) => {
    const index = /^o(\d+)$/.exec(String(id))?.[1];
    return (index !== undefined ? question.options[Number(index)] : undefined) || String(id);
  };
  const note = typeof record.note === 'string' && record.note.trim() ? record.note.trim() : typeof record.notes === 'string' && record.notes.trim() ? record.notes.trim() : undefined;
  const text = record.type === 'text' ? String(record.text ?? '') : record.type === 'options' && Array.isArray(record.optionIds) ? record.optionIds.map(label).join(', ') : label(record.optionId);
  return {text, ...(note ? {note} : {})};
}

/** A record of the exchange once the picker is done: `Q` per question, the chosen answer bold in the user color; `answered` or `cancelled`. */
export function questionView(args: Record<string, unknown>, result: string, step?: Step): ToolView {
  let outcome: Record<string, unknown> = {};
  try {const parsed: unknown = JSON.parse(result); if (parsed && typeof parsed === 'object') outcome = parsed as Record<string, unknown>;} catch {}
  const response = outcome.response && typeof outcome.response === 'object' ? outcome.response as Record<string, unknown> : {};
  const answers = response.answers && typeof response.answers === 'object' ? response.answers as Record<string, unknown> : {};
  if (outcome.status === undefined && result.trim()) return failureView(result, {state: step?.state, disposition: step?.disposition});
  const answered = outcome.status === 'answered';
  const questions = askedQuestions(args);
  const lines = (width: number): readonly ToolLine[] => questions.flatMap((question, index): ToolLine[] => {
    const rows = labelledLines('Q', question.question, width);
    const answer = answered ? chosen(answers['q' + index], question) : undefined;
    if (!answer?.text) return rows;
    return [...rows, ...labelledLines('A', answer.text, width, {color: palette.user, bold: true}),
      ...(answer.note ? labelledLines(' ', answer.note, width, {color: palette.muted}) : [])];
  });
  return {
    ...(answered ? {summary: [summaryPiece('answered')]} : {fault: {label: 'Cancelled', tone: 'muted' as const, lines: []}, markColor: palette.muted}),
    quietFault: true,
    body: {lines, empty: 'No questions'},
  };
}

const base = createToolUI();
export const UI: ToolUI = {...base, interaction,
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    renderToolCard(context, {title: UI.title(call), handlesFailure: true, view: result => questionView(callArgs(call), result, context.message.step)});
  },
  title(call) {
  try {
    const args: unknown = JSON.parse(call.arguments);
    const questions = args && typeof args === 'object' ? (args as Record<string, unknown>).questions : undefined;
    const header = Array.isArray(questions) && questions[0] && typeof questions[0] === 'object'
      ? (questions[0] as Record<string, unknown>).header : undefined;
    if (typeof header === 'string' && header.trim()) return 'AskUserQuestion · ' + header.trim();
  } catch {}
  return base.title(call);
}};
