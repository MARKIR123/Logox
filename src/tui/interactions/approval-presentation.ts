import {displayWidth, safeText} from '../terminal/text.js';
import {approvalModel, type ApprovalOption} from './approval-view.js';
import {approvalSheet, approvalShell, classicApproval, type ApprovalPaint, type ApprovalShell} from './approval-shell.js';
import type {QuestionDraft} from './choice-style.js';

export interface ApprovalSegment {readonly text: string; readonly color: string; readonly bold?: boolean; readonly italic?: boolean}
const approvalStatus = (multi?: {readonly index: number; readonly total: number}) =>
  multi && multi.total > 1 ? `Awaiting approval · ${multi.index + 1}/${multi.total}` : 'Awaiting approval';
const approvalHint = (noting: boolean, options?: readonly ApprovalOption[], multi?: {readonly index: number; readonly total: number}, shortcuts = true) =>
  noting ? 'Type why · Enter send denial · Esc back'
    : `↑↓ choose · Enter confirm${shortcuts ? ` · ${options ? options.map(option => option.key).join(' ') : 'y s a n'} shortcuts` : ''}${multi && multi.total > 1 ? ` · ←→ switch (${multi.index + 1}/${multi.total})` : ''} · Esc later`;

/** A broken decorative glyph cannot introduce another line or displace a scope or shortcut. */
function marksOf(paint: ApprovalPaint) {
  const marks = {...paint.marks};
  for (const key of Object.keys(marks) as (keyof typeof marks)[]) {
    const value = marks[key];
    if (!value.trim() || safeText(value) !== value || displayWidth(value) !== 1 || /[\r\n\t]/.test(value)) marks[key] = classicApproval(paint.accent).marks[key];
  }
  return marks;
}
const label = (option: ApprovalOption) => option.prefix + (option.emphasis ?? '') + (option.suffix ?? '');

/** Both transports consume the same ordered rows. Only denial copy can shorten; no scope or command is derived from the shell. */
export function approvalPresentation(request: Parameters<typeof approvalModel>[0], actorName: string, draft: QuestionDraft, accent: string,
  {multi, shortcuts, focused = true, innerWidth = Infinity, hovered, shell = approvalShell()}: {
    multi: {readonly index: number; readonly total: number} | undefined; shortcuts: boolean; focused?: boolean;
    innerWidth?: number; hovered?: (index: number) => boolean; shell?: ApprovalShell;
  }) {
  const model = approvalModel(request, actorName, approvalSheet() ? 'full' : 'preview'), paint = shell(accent), marks = marksOf(paint);
  const options = model.options.map(option => option.id === 'deny' && displayWidth(label(option)) + 5 > innerWidth
    ? {...option, suffix: 'and explain…'} : option);
  const width = Math.max(...options.map(option => displayWidth(label(option))));
  const choices = options.map((option, index) => {
    const selected = index === draft.selected, over = hovered?.(index) === true, active = selected || over;
    const pad = ' '.repeat(width - displayWidth(label(option)) + 2);
    const segments: ApprovalSegment[] = [
      {text: selected ? marks.selected + ' ' : '  ', color: active ? paint.accent : paint.muted, bold: true},
      {text: option.prefix, color: over && !selected ? paint.accent : paint.text, bold: active},
      ...option.emphasis ? [{text: option.emphasis, color: paint.scope, bold: active}] : [],
      ...option.suffix ? [{text: option.suffix, color: option.id === 'deny' ? (over ? paint.accent : paint.muted) : (over && !selected ? paint.accent : paint.text), bold: false}] : [],
      {text: pad + option.key, color: active ? paint.accent : paint.muted, ...(over ? {bold: true} : {})},
    ];
    return {key: option.id, index, selected, segments};
  });
  const note: ApprovalSegment[] | undefined = draft.noting ? [{text: '    ', color: paint.muted},
    {text: 'Tell ' + actorName + ' why ' + marks.prompt + ' ', color: paint.muted}, {text: draft.text, color: paint.text}, {text: marks.caret, color: paint.caret}] : undefined;
  const purpose = [{text: model.purpose, color: paint.text, bold: true}];
  const target = [...model.target.kind === 'shell' ? [{text: marks.command + ' ', color: paint.muted}] : [], {text: model.target.text, color: paint.muted}];
  const risk = [{text: marks.risk + ' ', color: paint.warning, bold: true}, {text: model.risk, color: paint.warning},
    ...model.mode ? [{text: '  ·  mode ' + model.mode, color: paint.muted}] : []];
  const hint = focused ? approvalHint(draft.noting === true, model.options, multi, shortcuts) : 'Tab Focus answer · Main input still editable';
  const cycle = multi ? {prev: marks.prev + ' Prev', count: ' ' + (multi.index + 1) + '/' + multi.total + ' ', next: 'Next ' + marks.next} : undefined;
  return {model, paint, choices, note, purpose, target, risk, hint, cycle, status: approvalStatus(multi)};
}
