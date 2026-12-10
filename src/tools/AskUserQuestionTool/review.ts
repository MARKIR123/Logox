import type {Answer, Interaction} from '../../runtime/contracts.js';
import type {QuestionDraft} from '../../tui/interactions/choice-style.js';

type QuestionRequest = Extract<Interaction, {kind: 'question'}>;
/** One line of the review page: the question and what was answered (`undefined` while unanswered). */
export interface ReviewItem {readonly header: string; readonly question: string; readonly answer: string | undefined}

/** The readable answer to one question: option labels, or the typed text (masked for a secret question). */
export function answerLabel(question: QuestionRequest['questions'][number], answer: Answer | undefined): string | undefined {
  const options = question.options ?? [], label = (id: string) => options.find(option => option.id === id)?.label ?? id;
  if (answer?.type === 'option') return label(answer.optionId);
  if (answer?.type === 'options') return answer.optionIds.map(label).join(', ') || undefined;
  if (answer?.type === 'text') return answer.text.trim() ? question.secret ? '•'.repeat(Math.min(8, [...answer.text].length)) : answer.text.replace(/\s+/g, ' ').trim() : undefined;
  return undefined;
}
export const reviewItems = (request: QuestionRequest, answers: Readonly<Record<string, Answer>>): ReviewItem[] =>
  request.questions.map(question => ({header: question.header, question: question.question, answer: answerLabel(question, answers[question.id])}));

/** The draft of question `index` restored from its stored answer (a fresh draft when it has none). */
export function restoredDraft(request: QuestionRequest, index: number, answers: Readonly<Record<string, Answer>>, returnToReview: boolean): QuestionDraft {
  const question = request.questions[index]!, answer = answers[question.id], options = question.options ?? [];
  const base: QuestionDraft = {questionIndex: index, selected: 0, text: '', error: '', ...returnToReview ? {returnToReview: true} : {}};
  if (answer?.type === 'option') return {...base, selected: Math.max(0, options.findIndex(option => option.id === answer.optionId))};
  if (answer?.type === 'options') {
    const checked = options.flatMap((option, at) => answer.optionIds.includes(option.id) ? [at] : []);
    return {...base, selected: checked[0] ?? 0, checked};
  }
  if (answer?.type === 'text') return {...base, selected: options.length, text: answer.text};
  return {...base, ...question.multiSelect ? {checked: []} : {}};
}
