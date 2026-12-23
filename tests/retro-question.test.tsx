import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {questionActionAt, questionFacts, type QuestionInput} from '../src/tui/interactions/question-shell.js';
import {retroQuestion} from '../src/tui/retro/question.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const question = {header: 'Theme', question: 'When a terminal does not say whether it is light or dark, 应该怎么办？', detail: 'Two of five terminals never answer over SSH.',
  options: [{label: 'Qa1', description: 'Give up after one second and keep Moonlight.'}, {label: 'Qb2', description: '按时间决定：白天用晨色，夜里用月色。'}, {label: 'Qc3', description: 'Ask once.'}]};
const tabs = [{header: 'Fallback', answered: true}, {header: 'Name of the setting', answered: false}, {header: 'Release', answered: false}];
const base: QuestionInput = {question, position: 1, total: 1, cursor: 0, draft: {selected: 1, text: '', error: ''}};
const MODELS: Record<string, QuestionInput> = {
  single: base,
  multi: {...base, question: {...question, multiSelect: true}, position: 2, total: 3, tabs, cursor: 40, draft: {selected: 3, checked: [0, 2], text: 'a long answer of my own 中文内容 '.repeat(3), error: ''}},
  secret: {...base, question: {question: 'Key?', secret: true}, cursor: 7, draft: {selected: 0, text: 'sk-hunter2-ZZ', error: 'Required'}},
  review: {...base, position: 3, total: 3, tabs, draft: {selected: 1, text: '', error: ''},
    review: [{header: 'Rv1', question: 'x', answer: 'Stay dark'}, {header: 'Rv2', question: 'x', answer: undefined}, {header: 'Rv3', question: 'x', answer: 'Friday'}]},
};
const WIDTHS = [12, 16, 24, 40, 63, 64, 100, 140], HEIGHTS = Array.from({length: 24}, (_, i) => i + 1);
function* build() {
  for (const [name, input] of Object.entries(MODELS)) for (const width of WIDTHS) for (const height of HEIGHTS) {
    const layout = retroQuestion(questionFacts(input), {width, height});
    const rows = layout.paint!(() => undefined).map(row => row.map(part => part.text).join(''));
    yield {name, input, width, height, layout, rows, at: `${name} ${width}x${height}`};
  }
}

let built: ReturnType<typeof build> extends Generator<infer T> ? T[] : never;
const layouts = () => built ??= [...build()];

test('the sheet fits the offer: rows, hits and caret stay inside and hits never overlap', () => {
  for (const {layout, rows, width, height, at} of layouts()) {
    assert.ok(layout.height <= height, at);
    assert.equal(rows.length, layout.height, at);
    for (const row of rows) assert.equal(displayWidth(row), width, `${at}: "${row}"`);
    const taken = new Set<string>();
    for (const hit of layout.hits) for (let x = hit.x; x < hit.x + hit.width; x++) {
      assert.ok(x >= 0 && x < width && hit.y >= 0 && hit.y < layout.height && hit.height === 1, `${at}: ${JSON.stringify(hit)}`);
      assert.ok(!taken.has(x + ',' + hit.y), `${at}: overlap at ${x},${hit.y}`);
      taken.add(x + ',' + hit.y);
    }
    if (layout.caret) assert.ok(layout.caret.x >= 0 && layout.caret.x < width && layout.caret.y >= 0 && layout.caret.y < layout.height, `${at}: caret`);
  }
});

test('every choice and review line that is drawn can be clicked', () => {
  const seen = new Set<string>();
  for (const {name, input, layout, rows, at} of layouts()) {
    const targets: [string, number | 'submit'][] = input.review ? [...input.review.map((item, i): [string, number] => [item.header, i]), ['Send', 'submit']]
      : (input.question.options ?? []).map((option, i): [string, number] => [option.label, i]);
    for (const [word, action] of targets) rows.forEach((row, y) => {
      const x = row.indexOf(word);
      if (x < 0) return;
      assert.equal(questionActionAt(layout, x, y), action, `${at}: "${row}"`);
      seen.add(name + action);
    });
    if (input.review) for (const hit of layout.hits) assert.ok(typeof hit.action === 'number' || hit.action === 'submit' || typeof hit.action === 'object', at);
  }
  for (const key of ['single0', 'single2', 'multi0', 'multi2', 'review0', 'review2', 'reviewsubmit']) assert.ok(seen.has(key), key);
});

test('a secret answer is never painted', () => {
  for (const {name, rows, at} of layouts()) if (name === 'secret') assert.ok(!/hunter|sk-|ZZ/.test(rows.join('\n')), at);
});

test('without the keyboard the sheet says how to come over and drops the colour of the person, with the same rows and hits', () => {
  for (const [name, input] of Object.entries(MODELS)) {
    const draw = (focused: boolean) => {
      const layout = retroQuestion(questionFacts({...input, draft: {...input.draft, error: ''}, focused}), {width: 100, height: 20});
      return {layout, cells: layout.paint!(() => undefined)};
    };
    const here = draw(true), away = draw(false), said = away.cells.map(row => row.map(part => part.text).join('')).join('\n');
    assert.match(said, /Tab answer here/, name); assert.doesNotMatch(said, /Enter/, name);
    assert.deepEqual(away.layout.hits, here.layout.hits, name);
    const own = (cells: typeof away.cells) => cells.flat().filter(part => part.text.trim() && part.color?.toLowerCase() === palette.user.toLowerCase()).length;
    assert.ok(own(here.cells) > 0, name); assert.equal(own(away.cells), 0, name);
  }
});
