import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {App} from '../src/tui/app.js';
import {RuntimeStore} from '../src/runtime/store.js';
import type {Interaction} from '../src/runtime/contracts.js';
import {interaction} from '../src/tools/AskUserQuestionTool/UI.js';
import {reviewItems} from '../src/tools/AskUserQuestionTool/review.js';
import {buildReviewRows} from '../src/tui/interactions/review-rows.js';
import {initialResponse, reduceResponse, type ResponseDraft} from '../src/tui/interactions/response-draft.js';
import {choiceSummaryText} from '../src/tui/interactions/choice-summary.js';
import {getInteractionUI} from '../src/tools/ui-registry.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}

const questions = [
  {id: 'q0', header: 'Scope', question: 'Which files may change?', options: [{id: 'o0', label: 'Only src', description: ''}, {id: 'o1', label: 'Everything', description: ''}]},
  {id: 'q1', header: 'Checks', question: 'Which checks to run?', multiSelect: true, options: [{id: 'o0', label: 'Unit', description: ''}, {id: 'o1', label: 'Lint', description: ''}, {id: 'o2', label: 'Build', description: ''}]},
  {id: 'q2', header: 'Note', question: 'Anything else?'},
];
const request = (list = questions) => ({requestId: 'r', sessionId: 's', activityId: 'a', ownerId: 'logox', kind: 'question', title: 'Plan', questions: list, status: 'pending'}) as unknown as Interaction;
const step = (req: Interaction, response: ResponseDraft, action: Parameters<typeof reduceResponse>[2]) => reduceResponse(req, response, action);

test('the reducer inserts a review page after the last of 2+ questions; one question submits directly', () => {
  const req = request();
  let draft = initialResponse(req);
  draft = step(req, draft, {kind: 'submit'});
  assert.equal(draft.questionIndex, 1); assert.deepEqual(draft.answers.q0, {type: 'option', optionId: 'o0'});
  draft = step(req, draft, {kind: 'select', index: 0}); draft = step(req, draft, {kind: 'select', index: 2}); draft = step(req, draft, {kind: 'submit'});
  assert.deepEqual(draft.answers.q1, {type: 'options', optionIds: ['o0', 'o2']});
  draft = step(req, draft, {kind: 'text', text: 'ship it'}); draft = step(req, draft, {kind: 'submit'});
  assert.equal(draft.review, true, 'review follows the last answer');
  assert.deepEqual(reviewItems(req as Extract<Interaction, {kind: 'question'}>, draft.answers).map(item => item.answer), ['Only src', 'Unit, Build', 'ship it']);
  assert.equal(interaction.describe({request: req, draft, answers: draft.answers}).hint.startsWith('Review'), true);
  // Back from the review reopens the last question with its typed answer restored; Enter returns to the review.
  const back = step(req, draft, {kind: 'back'});
  assert.equal(back.review, false); assert.equal(back.questionIndex, 2); assert.equal(back.editor.text, 'ship it');
  assert.equal(step(req, back, {kind: 'submit'}).review, true);
  // Clicking a line changes that answer, then returns to the review.
  const reopened = step(req, draft, {kind: 'select', index: 0});
  assert.equal(reopened.questionIndex, 0); assert.equal(reopened.selected, 0); assert.equal(reopened.returnToReview, true);
  const changed = step(req, step(req, reopened, {kind: 'select', index: 1}), {kind: 'submit'});
  assert.equal(changed.review, true); assert.deepEqual(changed.answers.q0, {type: 'option', optionId: 'o1'});
  // Submit completes; an unanswered question blocks it.
  assert.equal(getInteractionUI(req)?.reduce({request: req, draft: changed, answers: changed.answers}, {kind: 'submit'}).complete, true);
  const missing = getInteractionUI(req)?.reduce({request: req, draft: changed, answers: {q0: changed.answers.q0!}}, {kind: 'submit'});
  assert.equal(missing?.complete, undefined); assert.match(missing!.draft.error, /Answer "Checks" first/);
  // Left from the first question is a no-op; a single question completes at once.
  assert.equal(step(req, initialResponse(req), {kind: 'back'}).questionIndex, 0);
  const single = request([questions[0]!]);
  assert.equal(getInteractionUI(single)?.reduce({request: single, draft: initialResponse(single), answers: {}}, {kind: 'submit'}).complete, true);
});

test('review rows list every question with its answer, "unanswered" and a Submit row; every row carries an action', () => {
  const items = [{header: 'Scope', question: 'Which files may change?', answer: 'Only src'}, {header: 'Checks', question: 'Which?', answer: undefined}];
  const {rows} = buildReviewRows({items, selected: 2, width: 70, height: 10});
  const text = rows.map(row => row.segments.map(part => part.text).join(''));
  assert.match(text[1]!, /1\. Scope · Which files may change\?\s+→ Only src/); assert.match(text[2]!, /→ unanswered/);
  assert.match(text[3]!, /❯ Submit/); assert.deepEqual(rows.slice(1, 4).map(row => row.action), [0, 1, 'submit']);
  assert.match(text.join('\n'), /Enter Submit/);
  const tiny = buildReviewRows({items, selected: 0, width: 40, height: 4}).rows;
  assert.ok(tiny.length <= 4 && tiny.some(row => row.action === 'submit'), 'Submit stays visible in a short viewport');
  const draft = {...initialResponse(request()), review: true, selected: 3};
  const hint = choiceSummaryText({demoScene: false, inlineRequest: undefined, request: request(), response: draft, scene: {} as never});
  assert.match(hint, /Review · Enter to submit/);
});

test('live: review page after the last question; click a line to change, Enter or the Submit row sends', async () => {
  const store = new RuntimeStore();
  const sessionId = 'review-probe';
  const input = new TerminalInput(), output = new TerminalScreen();
  const ticket = store.interactions.open({sessionId, activityId: 'act', ownerId: 'logox', kind: 'question', title: 'Plan', questions: [
    {id: 'q0', header: 'Scope', question: 'Which files may change?', options: [{id: 'o0', label: 'Only src', description: 'a'}, {id: 'o1', label: 'Everything', description: 'b'}]},
    {id: 'q1', header: 'Mode', question: 'Which mode?', hideCustomInput: true, options: [{id: 'o0', label: 'Fast', description: 'c'}, {id: 'o1', label: 'Careful', description: 'd'}]},
  ]});
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App projectRoot={process.cwd()} stage sessionId={sessionId} store={store} onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {store.interactions.close();}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const send = async (value: string) => {await act(async () => {input.write(value); await delay(15);}); await instance.waitUntilRenderFlush();};
  const screen = () => output.lines.join('\n');
  const click = async (needle: string) => {
    const y = output.lines.findIndex(line => line.includes(needle)); assert.ok(y >= 0, needle + ' on screen:\n' + screen());
    const x = output.lines[y]!.indexOf(needle);
    await send(`\x1b[<35;${x + 2};${y + 1}M`); await send(`\x1b[<0;${x + 2};${y + 1}M`); await send(`\x1b[<0;${x + 2};${y + 1}m`);
  };
  try {
    await instance.waitUntilRenderFlush();
    await send('\t'); await send('\r');
    assert.match(screen(), /Which mode\?/);
    await send('\r');
    assert.match(screen(), / ← ☒ .*✔ Submit →/); assert.match(screen(), /→ Only src/); assert.match(screen(), /→ Fast/); assert.match(screen(), /Submit/);
    assert.equal(store.interactions.list().length, 1, 'nothing was sent yet');
    await click('2. Mode'); // reopen the second question; Enter returns to the review
    assert.match(screen(), /Which mode\?/);
    await send('\x1b[B'); await send('\r');
    assert.match(screen(), /→ Careful/);
    // ← changes question only while the question bar has the keyboard: ↑ climbs to its first row and one more reaches it.
    await send('\x1b[A'); await send('\x1b[A'); await send('\x1b[A');
    await send('\x1b[D');
    assert.match(screen(), /Which mode\?/);
    assert.doesNotMatch(screen(), /❯ Submit/, '← in the bar reopened the question instead of staying on the review');
    await send('\r'); // Enter leaves the bar for the content instead of answering
    assert.match(screen(), /Which mode\?/);
    assert.doesNotMatch(screen(), /❯ Submit/);
    await send('\r');
    assert.match(screen(), / ← ☒ .*✔ Submit →/);
    await click('☒ Scope'); // a tab jumps straight to its question
    assert.match(screen(), /Which files may change\?/);
    await click('✔ Submit'); // and the Submit tab back to the review
    assert.match(screen(), /→ Careful/);
    await click('❯ Submit');
    const outcome = await ticket.result;
    assert.equal(outcome.status, 'answered');
    if (outcome.status === 'answered' && outcome.response.kind === 'question') {
      assert.deepEqual(outcome.response.answers, {q0: {type: 'option', optionId: 'o0'}, q1: {type: 'option', optionId: 'o1'}});
    }
  } finally {
    await act(async () => {instance.unmount();});
    await instance.waitUntilExit(); input.destroy(); output.destroy(); store.interactions.close();
  }
});
