import {Box, Text} from 'ink';
import {buildQuestionRows, AnswerCaret, type PanelQuestion, type QuestionTab} from './question-panel.js';
import {TabDividerRule} from '../components/panel-frame.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {palette} from '../appearance/theme.js';
import {pointerOnRow} from '../appearance/selection.js';
import {safeText} from '../terminal/text.js';
import type {ReviewItem} from '../../tools/AskUserQuestionTool/review.js';
import {buildReviewRows} from './review-rows.js';

export interface ProductionQuestionDraft {
  readonly selected: number;
  readonly checked?: readonly number[] | undefined;
  readonly text: string;
  readonly error: string;
}

type ViewInput = {readonly question: PanelQuestion; readonly position: number; readonly total: number; readonly width: number; readonly height: number;
  readonly y: number; readonly draft: ProductionQuestionDraft; readonly cursor: number; readonly review?: readonly ReviewItem[] | undefined;
  readonly tabs?: readonly QuestionTab[] | undefined;
  /** The actor colour of the window showing the panel (selection takes it); omitted when only the row count matters. */
  readonly windowColor?: string | undefined;
  /** Pointer column over the tab bar row, for secondary specular hover highlight. */
  readonly hoveredTabX?: number | undefined};

/** The rows the docked panel draws at `height`; the dock sizes itself to their count so a short question leaves no blank rows. */
export function productionQuestionView({question, position, total, width, height, y, draft, cursor, review, tabs, windowColor, hoveredTabX}: ViewInput) {
  // The planner's closing rule is dropped below, so it plans one row taller: every offered row stays drawable.
  const plan = height + 1;
  const multi = question.multiSelect === true;
  const options = question.options ?? [];
  const hint = position > 1 ? (multi ? '↑↓ Move · Space Toggle · Enter Submit · ← Back · Tab Input' : options.length ? '↑↓ Select · Enter Submit · ← Back · Tab Input' : 'Enter Submit · ← Back · Esc Back') : multi ? '↑↓ Move · Space Toggle · Enter Submit · Tab Input · Esc Back'
    : options.length ? '↑↓ Select · Enter Submit · Tab Input · Esc Back' : 'Enter Submit · Esc Back';
  const view = review ? {...buildReviewRows({items: review, selected: draft.selected, width, height: plan, tabs, windowColor, hoveredTabX, ...draft.error ? {error: draft.error} : {}}), caret: undefined}
    : buildQuestionRows({question: {...question, inputLabel: question.secret ? 'Input' : 'My view'},
    position, total, width, height: plan, y, tabs, windowColor, hoveredTabX, focus: draft.selected,
    // A single choice has no check list: its marker follows the selection, so it always agrees with the "Selected:" hint.
    checked: multi ? draft.checked ?? [] : draft.selected < options.length ? [draft.selected] : [],
    text: safeText(draft.text), cursor, error: draft.error, hint, foldAction: false});
  // This panel is docked directly above the composer, whose own top hairline closes it: drop the planner's bottom rule so one line shows.
  const shown = view.rows.length > 1 ? view.rows.slice(0, -1) : view.rows;
  return {view, shown};
}

/** Production view over the existing runtime draft; App remains the keyboard owner. */
export function ProductionQuestionPanel({question, position, total, width, height, y, draft, cursor, focused,
  review, tabs, motion = true, onSelect, onMove, onFocusInput, onSubmit, onJump}: {
  readonly question: PanelQuestion;
  readonly position: number;
  readonly total: number;
  readonly width: number;
  readonly height: number;
  readonly y: number;
  readonly draft: ProductionQuestionDraft;
  readonly cursor: number;
  readonly focused: boolean;
  /** The final review page of a multi-question request replaces the question: its rows, and the selected row (the last is Submit). */
  readonly review?: readonly ReviewItem[] | undefined;
  readonly onSelect: (index: number) => void;
  readonly onMove: (delta: number) => void;
  readonly onFocusInput: () => void;
  readonly onSubmit?: (() => void) | undefined;
  /** Tabs of a multi-question request; a click on one jumps there (the question count is the review page). */
  readonly tabs?: readonly QuestionTab[] | undefined;
  readonly motion?: boolean;
  readonly onJump?: ((index: number) => void) | undefined;
}) {
  const pointer = usePointer(), hoverColor = useAccent();
  const hoveredTabX = pointer && pointer.y === y + 1 ? pointer.x : undefined;
  const {view, shown} = productionQuestionView({question, position, total, width, height, y, draft, cursor, review, tabs, windowColor: hoverColor, hoveredTabX});
  useMouse(event => {
    if (event.x < 0 || event.x >= width || event.y < y || event.y >= y + Math.min(height, shown.length)) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {onMove(event.action === 'wheel_down' ? 1 : -1); return;}
    if (event.action !== 'press' || event.button !== 0) return;
    const target = shown[event.y - y]?.targets?.find(item => event.x >= item.start && event.x < item.end);
    if (target) {onJump?.(target.index); return;}
    const action = shown[event.y - y]?.action;
    if (action === 'input') onFocusInput();
    else if (action === 'submit' && review) onSubmit?.();
    else if (typeof action === 'number') onSelect(action);
  });
  return <Box width={width} height={Math.min(height, shown.length)} flexDirection="column" flexShrink={0} overflow="hidden">
    {focused && view.caret && <AnswerCaret position={view.caret}/>}
    {shown.slice(0, height).map((row, index) => {
      if (row.tabLights) return <TabDividerRule key={index} columns={Math.max(1, width)} color={hoverColor} lights={row.tabLights} motion={motion}/>;
      const hovered = row.action !== undefined && pointerOnRow(pointer, y + index, width);
      return <Box key={index} width={width} height={1} flexShrink={0}>
        <Text wrap="truncate">{row.segments.map((segment, at) =>
          <Text key={at} color={hovered && !segment.lead ? hoverColor : segment.color} bold={Boolean(segment.bold) || hovered && !segment.lead}>{segment.text}</Text>)}</Text>
      </Box>;
    })}
  </Box>;
}
