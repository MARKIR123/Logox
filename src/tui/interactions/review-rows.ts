// The final review page of a multi-question AskUserQuestion request: one row per question with its answer, then Submit.
// Pure layout over `ReviewItem`s; the actions are the question index (reopen it) and `'submit'`.
import stringWidth from 'string-width';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {ruleRow} from '../components/rule-row.js';
import {selectionLook} from '../appearance/selection.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {ReviewItem} from '../../tools/AskUserQuestionTool/review.js';
import type {QuestionRow} from './question-panel.js';
import {tabHeaderRows, type QuestionTab} from './tab-bar.js';

export const REVIEW_HINT = 'Enter Submit · ↑↓ Select · Click a line to edit';

export function buildReviewRows({items, selected, width, height, error, tabs, tabFocused, windowColor, hoveredTabX}: {
  readonly items: readonly ReviewItem[]; readonly selected: number; readonly width: number; readonly height: number; readonly error?: string;
  /** With tabs the page opens with the tab bar (Submit current) instead of its title line. */
  readonly tabFocused?: boolean | undefined;
  readonly tabs?: readonly QuestionTab[] | undefined;
  /** The actor colour of the window showing the page: the selected row takes it (default: the theme accent). */
  readonly windowColor?: string | undefined;
  /** Pointer column over the tab bar row, for secondary specular hover highlight. */
  readonly hoveredTabX?: number | undefined;
}): {rows: QuestionRow[]; shown: number} {
  width = Math.max(1, Math.floor(width)); height = Math.max(1, Math.floor(height));
  const title = ` Review · ${items.length} questions `;
  const rows: QuestionRow[] = tabs && tabs.length > 1 && height >= 6 ? tabHeaderRows(tabs, tabs.length, width, windowColor, hoveredTabX, tabFocused) : [{segments: ruleRow({width, color: accentFor(windowColor), title: title.trim()}).segments}];
  const room = Math.max(1, height - rows.length - 1 - (height >= 4 ? 1 : 0) - 1);
  const start = items.length <= room ? 0 : Math.max(0, Math.min(items.length - room, Math.min(selected, items.length - 1) - Math.floor(room / 2)));
  const visible = items.slice(start, start + room);
  for (const [at, item] of visible.entries()) {
    const index = start + at, active = !tabFocused && selected === index;
    const select = selectionLook({selected: active, windowColor, rest: {color: palette.muted}});
    const marker = select.lead + (index + 1) + '. ';
    const left = safeText(item.header + (item.question ? ' · ' + item.question.replace(/\s+/g, ' ') : ''));
    const leftWidth = Math.max(6, Math.floor((width - stringWidth(marker)) * 0.55));
    const label = clipLine(left, leftWidth), pad = ' '.repeat(Math.max(1, leftWidth - stringWidth(label) + 1));
    const answerRoom = Math.max(1, width - stringWidth(marker) - stringWidth(label) - pad.length - 2);
    rows.push({segments: [
      {text: select.lead, color: select.leadColor ?? palette.muted, lead: true, ...active ? {bold: true} : {}},
      {text: (index + 1) + '. ' + label + pad, color: select.color ?? palette.muted, ...select.bold ? {bold: true} : {}},
      {text: '→ ', color: palette.muted},
      {text: clipLine(safeText(item.answer ?? 'unanswered'), answerRoom), color: item.answer ? palette.fg : palette.warning, bold: true},
    ], action: index});
  }
  const active = !tabFocused && selected >= items.length;
  const submit = selectionLook({selected: active, windowColor, rest: {color: palette.fg, bold: true}});
  rows.push({segments: [{text: submit.lead, color: submit.leadColor ?? palette.fg, lead: true, bold: true}, {text: 'Submit', color: submit.color ?? palette.fg, bold: true}], action: 'submit'});
  if (height >= 4) rows.push({segments: [{text: clipLine(error || (tabFocused ? '←→ Question · ↓ Review' : REVIEW_HINT), width), color: error ? palette.error : palette.muted}]});
  rows.push({segments: [{text: '─'.repeat(width), color: palette.line}]});
  return {rows: rows.slice(0, height), shown: visible.length};
}
