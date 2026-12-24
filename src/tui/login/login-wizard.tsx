import {pageGround} from '../appearance/page-ground.js';
import {useMemo, useRef} from 'react';
import {Box, type DOMElement} from 'ink';
import {useContentHeight} from '../terminal/metrics.js';
import {buildQuestionRows, QuestionPanel, type FloatingPage, type PanelFloat, type QuestionSelection, type PanelQuestion} from '../interactions/question-panel.js';
import type {LoginFlow, LoginState, WizardDraft} from '../../providers/login.js';
import {readQuestionClipboard} from '../terminal/clipboard.js';

type WizardQuestion = NonNullable<LoginState['wizard']>['questions'][number];
function panelQuestion(question: WizardQuestion, wait?: string): PanelQuestion {
  const options = question.options ?? [];
  return {question: question.question, header: question.title, inputLabel: 'Input', escLabel: wait ? 'Stop' : question.escLabel ?? 'Back', ownWords: true, keyHits: true, quietDetail: true,
    placeholder: question.placeholder ?? (options.length ? 'Or type your own' : 'Type here'),
    ...(question.enterLabel !== undefined ? {enterLabel: question.enterLabel} : {}), ...(wait !== undefined ? {wait} : {}),
    ...(question.detail !== undefined ? {detail: question.detail} : {}),
    ...(question.options ? {options: question.options.map(({label, description, badge}) => ({label, description, ...(badge ? {badge} : {})}))} : {}),
    ...(question.secret !== undefined ? {secret: question.secret} : {}),
    ...(question.multiSelect !== undefined ? {multiSelect: question.multiSelect} : {}),
    ...(question.hideCustomInput !== undefined ? {hideCustomInput: question.hideCustomInput} : {}),
    ...(question.allowEmpty !== undefined ? {allowEmpty: question.allowEmpty} : {}),
    ...(question.defaultSelected ? {defaultSelected: question.defaultSelected.map(id => options.find(option => option.id === id)?.label ?? id)} : {}),
  };
}

const placeOf = (wizard: NonNullable<LoginState['wizard']>, question: WizardQuestion) =>
  question.step ? {position: question.step.at, total: question.step.of} : {position: wizard.index + 1, total: wizard.questions.length};

/** The browser sign-in as a page of its own: there is nothing to type, only the address and a way out. */
export function browserPage(state: LoginState): FloatingPage | undefined {
  if (state.phase !== 'oauth') return undefined;
  const wait = state.oauthUrl ? 'Waiting for the browser' : 'Preparing the sign-in';
  return {input: {position: 1, total: 1, cursor: 0, focused: true, draft: {selected: 0, text: '', error: state.error},
    question: {header: 'ChatGPT account', question: 'Finish signing in in your browser', escLabel: state.error ? 'Close' : 'Cancel', hideCustomInput: true, keyHits: true, quietDetail: true, wait,
      ...(state.oauthUrl ? {detail: 'If it did not open by itself, open this address:', link: state.oauthUrl} : {})}}};
}

/** Rows the current step draws when offered `height`, so the start page above keeps every row the wizard does not need. */
export function loginWizardRows(state: LoginState, width: number, height: number): number {
  const wizard = state.wizard, question = wizard?.questions[wizard.index];
  if (!wizard || !question) return height;
  return buildQuestionRows({question: panelQuestion(question), ...placeOf(wizard, question), width, height, y: 0,
    focus: 0, checked: [], text: '', cursor: 0, canNavigate: wizard.questions.length > 1}).rows.length;
}

/** The accepted interactive panel, not the runtime tool-answer reducer. */
export function LoginWizardPanel({flow, state, width, height, y, embedded, float}: {
  float?: PanelFloat | undefined;
  embedded?: boolean | undefined;
  flow: LoginFlow; state: LoginState; width: number; height: number; y: number;
}) {
  const wizard = state.wizard!;
  const question = wizard.questions[wizard.index]!;
  const options = question.options ?? [];
  const fromPanel = (answer: QuestionSelection): WizardDraft => ({
    selected: answer.selected.map(label => options.find(option => option.label === label)?.id ?? label),
    ...(answer.custom !== undefined ? {custom: answer.custom} : {}),
  });
  const toPanel = (answer: WizardDraft): QuestionSelection => ({
    selected: answer.selected.map(id => options.find(option => option.id === id)?.label ?? id),
    ...(answer.custom !== undefined ? {custom: answer.custom} : {}),
  });
  const initialDraft = flow.wizardDraft();
  const panel = useMemo(() => panelQuestion(question, wizard.wait), [question, wizard.wait]);
  const panelRef = useRef<DOMElement>(null), panelHeight = useContentHeight(panelRef);
  const controller = <QuestionPanel key={`${wizard.key}:${wizard.index}`} question={panel} {...placeOf(wizard, question)} float={float} initialError={question.error}
    answered={wizard.answered} width={width} height={height} y={embedded ? y : y + Math.max(0, height - panelHeight)}
    collapsed={Boolean(state.collapsed)} onToggleFold={flow.toggleWizardFold}
    {...(initialDraft ? {initialDraft: toPanel(initialDraft)} : {})}
    onDraftChange={answer => {
      const draft = fromPanel(answer), chosen = draft.selected[0];
      flow.keepWizardDraft(draft);
      if (chosen !== undefined) question.onHighlight?.(chosen);
    }}
    onAnswer={answer => flow.answerWizard(fromPanel(answer))} onCancel={() => flow.back()}
    onBack={wizard.index > 0 ? answer => flow.navigateWizard(-1, fromPanel(answer)) : undefined}
    onForward={wizard.index + 1 < wizard.questions.length ? answer => flow.navigateWizard(1, fromPanel(answer)) : undefined}
    readClipboard={readQuestionClipboard}/>;
  if (float) return controller;
  return <Box width={width} height={height} flexDirection="column" justifyContent={embedded ? 'flex-start' : 'flex-end'} overflow="hidden" {...pageGround()()}>
    <Box ref={panelRef} flexDirection="column" flexShrink={0}>{controller}</Box></Box>;
}
