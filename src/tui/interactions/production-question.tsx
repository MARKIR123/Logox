import {retroQuestion} from '../retro/question.js';
import {Box} from 'ink';
import {familyPart} from '../appearance/family.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {Caret} from '../terminal/caret.js';
import {classicQuestion, classicQuestionView} from './question-classic.js';
import {questionActionAt, questionFacts, type QuestionArea, type QuestionInput, type QuestionLayout} from './question-shell.js';
export type {ProductionQuestionDraft} from './question-shell.js';

export const questionShell = familyPart(classicQuestion, retroQuestion);

/** Classic row diagnostics; the active dock measures the selected shell via questionDockLayout. */
export function productionQuestionView(input: QuestionInput & QuestionArea & {readonly y: number}) {
  return classicQuestionView(questionFacts(input), input, input.y);
}

interface Props extends QuestionInput {
  readonly width: number; readonly height: number; readonly y: number; readonly x?: number;
  readonly focused: boolean; readonly motion?: boolean;
  readonly floating?: QuestionLayout | undefined;
  readonly blurTabs?: (() => void) | undefined;
  readonly onSelect: (index: number) => void;
  readonly onMove: (delta: number) => void;
  readonly onFocusInput: () => void;
  readonly onSubmit?: (() => void) | undefined;
  readonly onJump?: ((index: number) => void) | undefined;
}

/** Shared controller: shells never receive a draft editor, event handlers, or submission authority. */
export function ProductionQuestionPanel(props: Props) {
  const {width, height, x = 0, y, focused, floating, motion = true, blurTabs, onMove, onJump, onSelect, onSubmit, onFocusInput} = props;
  const pointer = usePointer(), windowColor = useAccent();
  const view = floating ?? questionShell()(questionFacts(props), {width, height, motion, windowColor,
    pointer: pointer ? {x: pointer.x - x, y: pointer.y - y} : undefined});
  const rows = Math.min(height, view.height);
  useMouse(event => {
    const col = event.x - x, row = event.y - y;
    if (col < 0 || col >= width || row < 0 || row >= rows) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {blurTabs?.(); onMove(event.action === 'wheel_down' ? 1 : -1); return;}
    if (event.action !== 'press' || event.button !== 0) return;
    blurTabs?.();
    const action = questionActionAt(view, col, row);
    if (typeof action === 'object') onJump?.(action.jump);
    else if (action === 'input') onFocusInput();
    else if (action === 'submit' && props.review) onSubmit?.();
    else if (typeof action === 'number') onSelect(action);
  });
  const caret = focused && view.caret && view.caret.y < rows && <Caret at={{x: x + view.caret.x, y: y + view.caret.y}}/>;
  if (floating) return <>{caret}</>;
  return <Box width={width} height={rows} flexDirection="column" flexShrink={0} overflow="hidden">{caret}{view.content}</Box>;
}
