import test from 'node:test';
import assert from 'node:assert/strict';
import {renderToString} from 'ink';
import {ProductionQuestionPanel} from '../src/tui/interactions/production-question.js';
import {TerminalPlane, type PlaneFrame} from '../src/tui/terminal/terminal-plane.js';
import type {PanelQuestion} from '../src/tui/interactions/question-panel.js';

const plain = (value: string) => value.replace(/\x1b\[[\d;]*m/g, '');
const question: PanelQuestion = {header: 'Scope', question: 'Which scope?', options: [{label: 'Only tui', description: 'small'}, {label: 'Everything', description: 'big'}]};
const render = (draft: {selected: number; checked?: readonly number[]; text: string; error: string}, multi = false) => plain(renderToString(
  <ProductionQuestionPanel question={{...question, ...(multi ? {multiSelect: true} : {})}} position={1} total={1} width={60} height={20} y={0}
    draft={draft} cursor={0} focused={false} onSelect={() => {}} onMove={() => {}} onFocusInput={() => {}}/>, {columns: 60}));

test('single-choice markers follow the selection, so they agree with the "Selected:" hint', () => {
  const second = render({selected: 1, text: '', error: ''});
  assert.match(second, /❯ \[■\] Everything/);
  assert.match(second, /\[ \] Only tui/);
  const first = render({selected: 0, text: '', error: ''});
  assert.match(first, /❯ \[■\] Only tui/);
  // A multi-choice question keeps its own check list.
  const multi = render({selected: 1, checked: [0], text: '', error: ''}, true);
  assert.match(multi, /\[■\] Only tui/);
  assert.match(multi, /❯ \[ \] Everything/);
});

test('the docked question panel ends without its own rule so only the composer hairline shows', () => {
  const lines = render({selected: 0, text: '', error: ''}).split('\n').map(line => line.trimEnd()).filter(Boolean);
  assert.ok(!/^─+$/.test(lines.at(-1)!), 'last row is the hint, not a second hairline');
});

test('the first content after an empty history paints at once instead of waiting for frame pacing', () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => {writes.push(text);});
  plane.afterInkWrite('\x1b[?1049h');
  const frame = (rows: PlaneFrame['rows']): PlaneFrame => ({rows, start: 0, width: 20, height: 4, selection: null});
  plane.present(frame([]));
  const before = writes.length;
  const row = {segments: [{text: 'approval'}], gutterCols: 0, bg: undefined} as unknown as PlaneFrame['rows'][number];
  plane.present(frame([row]));
  assert.ok(writes.length > before, 'painted synchronously on first content');
  assert.ok(writes.join('').includes('approval'));
  plane.dispose();
});

test('a short docked question or permission card takes only its rows, so no blank band sits above the composer', async () => {
  const {screenHeights} = await import('../src/tui/input/screen-heights.js');
  const {productionQuestionView} = await import('../src/tui/interactions/production-question.js');
  const base = {loginState: null, loginFolded: false, surface: null, screenRows: 40, inputHeight: 1, pendingHeight: 0, hairlineHeight: 1, footerHeight: 2, menuHeight: 0,
    demoScene: false, stage: false, activity: undefined, activityContentHeight: 0, expanded: false, inlineRequest: undefined};
  const interaction = {kind: 'question'} as never;
  const rows = (height: number) => productionQuestionView({question, position: 1, total: 1, width: 60, height, y: 0, draft: {selected: 0, text: '', error: ''}, cursor: 0}).shown.length;
  const docked = screenHeights({...base, questionPanel: interaction, request: interaction, questionRows: rows});
  assert.ok(rows(22) < 22, 'fixture is shorter than the cap');
  assert.equal(docked.questionHeight, rows(22));
  assert.equal(docked.timelineHeight, 40 - 4 - rows(22));
  // A tall question still stops at the cap.
  assert.equal(screenHeights({...base, questionPanel: interaction, request: interaction, questionRows: () => 99}).questionHeight, 22);
  // The permission card shrinks to its measured body; before the first measure it takes the ratio.
  assert.equal(screenHeights({...base, questionPanel: undefined, request: interaction, requestContentHeight: 7}).questionHeight, 7);
  assert.equal(screenHeights({...base, questionPanel: undefined, request: interaction}).questionHeight, Math.floor(36 * 0.6));
});

test('the sign-in wizard takes only its rows and leaves the rest to the page above it', async () => {
  const {screenHeights} = await import('../src/tui/input/screen-heights.js');
  const {loginWizardRows} = await import('../src/tui/login/login-wizard.js');
  const state = {phase: 'wizard', wizard: {key: 'name', index: 0, answered: 0, questions: [{id: 'name', title: 'Welcome', question: 'What should Logox call you?'}]}} as never;
  const base = {loginState: state, loginFolded: false, surface: null, screenRows: 40, inputHeight: 1, pendingHeight: 0, hairlineHeight: 1, footerHeight: 2, menuHeight: 0,
    demoScene: false, stage: false, activity: undefined, activityContentHeight: 0, expanded: false, inlineRequest: undefined, questionPanel: undefined, request: undefined};
  const drawn = loginWizardRows(state, 80, 24);
  assert.ok(drawn < 12);
  const measured = screenHeights({...base, loginRows: height => loginWizardRows(state, 80, height)});
  assert.equal(measured.loginHeight, drawn); assert.equal(measured.timelineHeight, 40 - drawn);
  assert.equal(screenHeights({...base, loginRows: () => 99}).loginHeight, 24);
});
