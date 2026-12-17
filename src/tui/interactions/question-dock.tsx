// The docked runtime question region above the composer: the clipped, scrollable box around `ProductionQuestionPanel`
// with its mouse host. Answer edits go back through `reduceResponse`; `App` owns the response drafts and focus.
import type {Dispatch, SetStateAction} from 'react';
import {Box} from 'ink';
import type {Interaction} from '../../runtime/contracts.js';
import {MouseHost, type MouseSubscriber} from '../terminal/mouse.js';
import {ProductionQuestionPanel, productionQuestionView} from './production-question.js';
import type {PanelQuestion, QuestionTab} from './question-panel.js';
import {reduceResponse, type ResponseDraft} from './response-draft.js';
import {reviewItems} from '../../tools/AskUserQuestionTool/review.js';

export interface QuestionDockProps {
  panel: Extract<Interaction, {kind: 'question'}>;
  response: ResponseDraft;
  height: number;
  detailStart: number;
  width: number;
  /** Row of the panel's top edge on screen. */
  y: number;
  focused: boolean;
  motion?: boolean;
  windowColor: string;
  subscribeMouse: MouseSubscriber;
  setFocus: Dispatch<SetStateAction<'input' | 'question' | 'stop' | 'plan'>>;
  changeResponse(update: (current: ResponseDraft) => ResponseDraft): void;
  /** Sends the answers (the review page's Submit). */
  commit?: (() => void) | undefined;
}

function dockQuestion(questionPanel: QuestionDockProps['panel'], response: ResponseDraft): PanelQuestion {
  const item = questionPanel.questions[response.questionIndex]!;
  return {header: questionPanel.title
    ? (item.header && item.header !== questionPanel.title ? `${questionPanel.title} · ${item.header}` : questionPanel.title)
    : item.header,
    question: item.question,
    ...(item.detail !== undefined ? {detail: item.detail} : {}),
    ...(item.link !== undefined ? {link: item.link} : {}),
    ...(item.options ? {options: item.options.map(option => ({label: option.label, ...(option.description ? {description: option.description} : {})}))} : {}),
    ...(item.multiSelect !== undefined ? {multiSelect: item.multiSelect} : {}),
    ...(item.secret !== undefined ? {secret: item.secret} : {}),
    ...(item.hideCustomInput !== undefined ? {hideCustomInput: item.hideCustomInput} : {})};
}

/** One tab per question when the request has two or more: its header, and whether it has an answer yet. */
function dockTabs(questionPanel: QuestionDockProps['panel'], response: ResponseDraft): readonly QuestionTab[] | undefined {
  if (questionPanel.questions.length < 2) return undefined;
  return questionPanel.questions.map(item => ({header: item.header, answered: response.answers[item.id] !== undefined}));
}

/** Rows the dock draws when offered `height`: the layout gives it no more, so a short question sits directly on the composer. */
export function questionDockRows(questionPanel: QuestionDockProps['panel'], response: ResponseDraft, width: number, height: number): number {
  return productionQuestionView({question: dockQuestion(questionPanel, response), position: response.questionIndex + 1, total: questionPanel.questions.length,
    width, height, y: 0, draft: response, cursor: response.editor.cursor,
    review: response.review ? reviewItems(questionPanel, response.answers) : undefined, tabs: dockTabs(questionPanel, response)}).shown.length;
}

export function QuestionDock({panel: questionPanel, response, height: questionHeight, detailStart, width, y, focused, motion = true, windowColor, subscribeMouse, setFocus, changeResponse, commit}: QuestionDockProps) {
  return <Box height={questionHeight} flexShrink={0} overflow="hidden" contentOffsetY={detailStart} flexDirection="column">
      <MouseHost subscribe={subscribeMouse} color={windowColor}>
        <ProductionQuestionPanel question={dockQuestion(questionPanel, response)}
          position={response.questionIndex + 1} total={questionPanel.questions.length}
          width={width} height={questionHeight} y={y} motion={motion}
          review={response.review ? reviewItems(questionPanel, response.answers) : undefined}
          tabs={dockTabs(questionPanel, response)}
          onJump={index => {setFocus('question'); changeResponse(current => reduceResponse(questionPanel, current, {kind: 'jump', index}));}}
          onSubmit={() => {setFocus('question'); commit?.();}}
          draft={response} cursor={response.editor.cursor} focused={focused}
          onSelect={index => {setFocus('question'); changeResponse(current => reduceResponse(questionPanel, current, {kind: 'select', index}));}}
          onMove={delta => {setFocus('question'); changeResponse(current => reduceResponse(questionPanel, current, {kind: 'move', delta}));}}
          onFocusInput={() => {setFocus('question'); changeResponse(current =>
            reduceResponse(questionPanel, current, {kind: 'select', index: questionPanel.questions[current.questionIndex]?.options?.length ?? 0}));}}/>
      </MouseHost>
    </Box>;
}
