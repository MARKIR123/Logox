import type {ActorCraftReview, CraftDecision} from '../../../actors/management.js';
import type {InteractionInput, InteractionOutcome} from '../../../runtime/contracts.js';
import {CRAFT_CANCEL_DESCRIPTION, CRAFT_CANCEL_LABEL, CRAFT_CONFIRM_HEADER, CRAFT_CONFIRM_REVISE_HINT, CRAFT_CONFIRM_TITLE,
  CRAFT_CREATE_LABEL, craftConfirmQuestion, craftCreateDescription} from './prompt.js';

type ConfirmInput = Omit<Extract<InteractionInput, {kind: 'question'}>, 'sessionId' | 'activityId' | 'ownerId'>;
const PERSONA_PREVIEW = 360;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number): string => text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;

/** The last page of the recruiting flow: raised by CraftActor itself, so no profile is written without the user seeing it. */
export function craftConfirmPage(review: ActorCraftReview): ConfirmInput {
  const {actor, scope, path} = review;
  const detail = [
    `${actor.symbol} ${actor.name} · ${actor.title}  ${actor.color}`,
    `Scope: ${scope === 'user' ? 'every project' : 'this project'} (${path})`,
    `Role: ${oneLine(actor.description)}`,
    `Memory: ${oneLine(actor.compression)}`,
    `Persona: ${clip(oneLine(actor.prompt.replace(/^#+\s*/gm, '')), PERSONA_PREVIEW)}`,
    CRAFT_CONFIRM_REVISE_HINT,
  ].join('\n');
  return {kind: 'question', title: CRAFT_CONFIRM_TITLE, questions: [{
    id: 'confirm', header: CRAFT_CONFIRM_HEADER, question: craftConfirmQuestion(actor.name, actor.title, review.previous !== undefined), detail,
    options: [
      {id: 'create', label: CRAFT_CREATE_LABEL, description: craftCreateDescription(actor.name)},
      {id: 'cancel', label: CRAFT_CANCEL_LABEL, description: CRAFT_CANCEL_DESCRIPTION},
    ],
  }]};
}

/** Create only on the Create option; typed text sends the profile back; anything else (Cancel, Esc, a closed card) writes nothing. */
export function craftDecision(outcome: InteractionOutcome): CraftDecision {
  if (outcome.status !== 'answered' || outcome.response.kind !== 'question') return {kind: 'cancel'};
  const answer = outcome.response.answers['confirm'];
  if (answer?.type === 'text') return {kind: 'revise', note: answer.text.trim()};
  if (answer?.type === 'option' && answer.optionId === 'create') return {kind: 'create'};
  return {kind: 'cancel'};
}
