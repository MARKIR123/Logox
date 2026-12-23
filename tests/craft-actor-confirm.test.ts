import test from 'node:test';
import assert from 'node:assert/strict';
import {builtinActors} from '../src/actors/builtins.js';
import {craftConfirmPage, craftDecision} from '../src/tools/orchestration/CraftActorTool/confirm.js';
import type {InteractionOutcome} from '../src/runtime/contracts.js';

const actor = {...builtinActors[1]!, id: 'mneme', name: 'Mneme', title: 'Archivist'};
const answered = (answer: unknown): InteractionOutcome => ({status: 'answered', response: {sessionId: 's', activityId: 'a', ownerId: 'logox', requestId: 'r', kind: 'question', answers: {confirm: answer}}} as InteractionOutcome);

test('confirm page shows identity, scope, path, role, memory and persona with Create first', () => {
  const page = craftConfirmPage({actor, scope: 'user', path: '/home/u/.logox/actors/mneme.md', content: '', previous: undefined});
  const question = page.questions[0]!;
  assert.equal(question.question, 'Add Mneme · Archivist to the team?');
  assert.deepEqual(question.options?.map(option => option.id), ['create', 'cancel']);
  assert.ok(!question.hideCustomInput);
  for (const part of [`${actor.symbol} Mneme · Archivist`, 'every project', '/home/u/.logox/actors/mneme.md', 'Role: ', 'Memory: ', 'Persona: ']) assert.ok(question.detail?.includes(part), part);
  const replace = craftConfirmPage({actor, scope: 'project', path: 'p', content: '', previous: 'old'});
  assert.match(replace.questions[0]!.question, /^Replace the profile/);
  assert.match(replace.questions[0]!.detail ?? '', /this project/);
});

test('only Create writes; typed text revises; Cancel or a closed card writes nothing', () => {
  assert.deepEqual(craftDecision(answered({type: 'option', optionId: 'create'})), {kind: 'create'});
  assert.deepEqual(craftDecision(answered({type: 'option', optionId: 'cancel'})), {kind: 'cancel'});
  assert.deepEqual(craftDecision(answered({type: 'text', text: ' rename to Grammateus '})), {kind: 'revise', note: 'rename to Grammateus'});
  assert.deepEqual(craftDecision({status: 'cancelled', reason: 'esc'}), {kind: 'cancel'});
});
