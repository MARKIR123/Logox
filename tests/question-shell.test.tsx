import assert from 'node:assert/strict';
import test from 'node:test';
import {renderToString} from 'ink';
import {questionFacts, questionActionAt, type QuestionLayout} from '../src/tui/interactions/question-shell.js';
import {questionPane} from '../src/tui/interactions/question-dock.js';
import {classicQuestion} from '../src/tui/interactions/question-classic.js';

const area = {width: 64, height: 16, motion: false};
const input = {question: {question: 'Password', secret: true}, position: 1, total: 1,
  draft: {selected: 0, text: 'secret👩‍💻end', error: ''}, cursor: 7};

test('the shell receives masked display text and a matching display cursor, never the runtime draft', () => {
  const facts = questionFacts(input);
  assert.equal(facts.text, '•'.repeat(12));
  assert.equal(facts.cursor, 9);
  assert.doesNotMatch(JSON.stringify(facts), /secret👩|draft/);
  const view = classicQuestion(facts, area);
  assert.equal(view.caret?.x, '? Input: '.length + 9);
  assert.equal(questionActionAt(view, 5, view.caret!.y), 'input');
  const text = renderToString(<>{view.content}</>, {columns: area.width});
  assert.ok(text.includes('•'.repeat(12)) && !text.includes(input.draft.text));
});

test('a question can keep its selection without owning the keyboard or the tab strip', () => {
  const active = questionFacts({...input, focused: true, tabFocused: true});
  const waiting = questionFacts({...input, focused: false, tabFocused: true});
  assert.equal(active.focused, true);
  assert.equal(active.tabFocused, true);
  assert.equal(waiting.focused, false);
  assert.equal(waiting.tabFocused, false);
  assert.equal(waiting.selected, active.selected);
  assert.equal(questionFacts(input).focused, true, 'standalone specimen');
});

test('a floating shell samples its own coordinate system, including negative blur margins', () => {
  const pane = questionPane({height: 2, hits: [], content: null, paint: behind => [[{text: behind(-1, 1)?.top ?? ''}]]}, 12, 5, 8)!;
  assert.deepEqual(pane.paint((x, y) => ({top: `${x}:${y}`})), [[{text: '7:6'}]]);
  assert.equal(questionPane(classicQuestion(questionFacts(input), area), 12, 5), undefined);
});

test('review hits track the visible tabs, edit and commit controls; a split layout can change their locations', () => {
  const tabs = ['A', 'B'].map(header => ({header, answered: true}));
  const review = tabs.map(({header}) => ({header, question: 'Ready?', answer: 'Yes'}));
  const facts = questionFacts({...input, tabs, total: 2, review});
  const view = classicQuestion(facts, area);
  assert.ok(view.hits.some(hit => typeof hit.action === 'object'));
  assert.ok(view.hits.some(hit => hit.action === 'submit'));
  assert.equal(classicQuestion(facts, {...area, height: 4}).hits.some(hit => typeof hit.action === 'object'), false);
  const split: QuestionLayout = {height: 3, content: null, hits: [
    {x: 0, y: 1, width: 9, height: 2, action: 0}, {x: 9, y: 1, width: 7, height: 2, action: 'submit'},
  ]};
  assert.equal(questionActionAt(split, 8, 2), 0);
  assert.equal(questionActionAt(split, 9, 1), 'submit');
  assert.equal(questionActionAt(split, 16, 1), undefined);
});
