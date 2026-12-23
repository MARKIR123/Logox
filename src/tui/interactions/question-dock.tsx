// The docked runtime question region above the composer: the clipped, scrollable box around `ProductionQuestionPanel`
// with its mouse host. Answer edits go back through `reduceResponse`; `App` owns the response drafts and focus.
import type {Dispatch, SetStateAction} from 'react';
import {Box} from 'ink';
import type {Interaction} from '../../runtime/contracts.js';
import {MouseHost, type MouseSubscriber} from '../terminal/mouse.js';
import {ProductionQuestionPanel, questionShell} from './production-question.js';
import {familyPart} from '../appearance/family.js';
import {ownerColor, type ActorStyles} from '../appearance/actor-style.js';
import {windowAccent} from '../appearance/colors.js';
import {questionFacts, type QuestionArea, type QuestionLayout} from './question-shell.js';
import type {PlanePane} from '../terminal/terminal-plane.js';
import type {PanelQuestion, QuestionTab} from './question-panel.js';
import {reduceResponse, type ResponseDraft} from './response-draft.js';
import {reviewItems} from '../../tools/AskUserQuestionTool/review.js';

const accentSource = familyPart('window', 'asker');

/** Both the floating sheet and its inline fallback belong to the same speaker. */
export function questionAccent(ownerId: string, roles: ActorStyles, windowColor: string) {
  return accentSource() === 'asker' ? windowAccent(ownerId, ownerColor(ownerId, roles)) : windowColor;
}

export interface QuestionDockProps {
  panel: Extract<Interaction, {kind: 'question'}>;
  response: ResponseDraft;
  height: number;
  detailStart: number;
  width: number;
  /** Row of the panel's top edge on screen. */
  y: number;
  x?: number;
  floating?: QuestionLayout | undefined;
  focused: boolean;
  tabFocused?: boolean;
  blurTabs?: () => void;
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

function dockInput(panel: QuestionDockProps['panel'], response: ResponseDraft) {
  return {question: dockQuestion(panel, response), position: response.questionIndex + 1, total: panel.questions.length,
    draft: response, cursor: response.editor.cursor, review: response.review ? reviewItems(panel, response.answers) : undefined,
    tabs: dockTabs(panel, response)};
}

export function questionDockLayout(panel: QuestionDockProps['panel'], response: ResponseDraft, area: QuestionArea,
  focus?: Pick<QuestionDockProps, 'focused' | 'tabFocused'>): QuestionLayout {
  return questionShell()(questionFacts({...dockInput(panel, response), focused: focus?.focused, tabFocused: focus?.tabFocused}), area);
}

export function questionPane(layout: QuestionLayout, width: number, y: number, x = 0): PlanePane | undefined {
  const {paint, height} = layout;
  return paint && {x, y, width, height, paint: behind => paint((col, row) => behind(x + col, y + row))};
}

/** Rows the dock draws when offered `height`. */
export function questionDockRows(questionPanel: QuestionDockProps['panel'], response: ResponseDraft, width: number, height: number): number {
  return questionDockLayout(questionPanel, response, {width, height}).height;
}

/**
 * Whether the docked form draws its question tab bar at `height`: only a two-or-more question request has tabs, and the
 * bar is dropped when the box is too short to hold it. A keyboard host reads this before giving the bar a focus stop.
 */
export function questionDockTabsShown(questionPanel: QuestionDockProps['panel'], response: ResponseDraft, width: number, height: number): boolean {
  return questionPanel.questions.length > 1
    && questionDockLayout(questionPanel, response, {width, height}).hits.some(hit => typeof hit.action === 'object');
}

export function QuestionDock({panel: questionPanel, response, height: questionHeight, detailStart, width, x = 0, y, floating, focused, tabFocused, blurTabs, motion = true, windowColor, subscribeMouse, setFocus, changeResponse, commit}: QuestionDockProps) {
  const controller = <MouseHost subscribe={subscribeMouse} color={windowColor}>
        <ProductionQuestionPanel {...dockInput(questionPanel, response)} width={width} height={questionHeight} x={x} y={y}
          floating={floating} motion={motion} tabFocused={tabFocused} blurTabs={blurTabs} focused={focused}
          onJump={index => {setFocus('question'); changeResponse(current => reduceResponse(questionPanel, current, {kind: 'jump', index}));}}
          onSubmit={() => {setFocus('question'); commit?.();}}
          onSelect={index => {setFocus('question'); changeResponse(current => reduceResponse(questionPanel, current, {kind: 'select', index}));}}
          onMove={delta => {setFocus('question'); changeResponse(current => reduceResponse(questionPanel, current, {kind: 'move', delta}));}}
          onFocusInput={() => {setFocus('question'); changeResponse(current =>
            reduceResponse(questionPanel, current, {kind: 'select', index: questionPanel.questions[current.questionIndex]?.options?.length ?? 0}));}}/>
      </MouseHost>;
  return floating ? controller : <Box height={questionHeight} flexShrink={0} overflow="hidden" contentOffsetY={detailStart} flexDirection="column">{controller}</Box>;
}
