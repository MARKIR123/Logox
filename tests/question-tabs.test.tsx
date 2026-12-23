import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {useState} from 'react';
import {act} from 'react';
import {render} from 'ink';
import {setTimeout as delay} from 'node:timers/promises';
import stringWidth from 'string-width';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {App} from '../src/tui/app.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {QuestionPanel, buildQuestionRows, type PanelQuestion, type QuestionSelection, type QuestionTab} from '../src/tui/interactions/question-panel.js';
import {questionTabNavigation, tabBarRow} from '../src/tui/interactions/tab-bar.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

test('the question bar claims only unmodified arrows and Enter, and only while it is drawn', () => {
  assert.equal(questionTabNavigation({upArrow: true}, false, true), 'tabs', '↑ on the top row reaches the bar');
  assert.equal(questionTabNavigation({upArrow: true}, false, false), undefined, '↑ inside the content still moves the selection');
  assert.equal(questionTabNavigation({downArrow: true}, false, true), undefined);
  assert.equal(questionTabNavigation({leftArrow: true}, false, true), undefined, '← never changes question from the content');
  assert.equal(questionTabNavigation({rightArrow: true}, false, true), undefined);
  assert.equal(questionTabNavigation({downArrow: true}, true, false), 'body', '↓ returns to the content');
  assert.equal(questionTabNavigation({return: true}, true, false), 'body', 'Enter returns to the content');
  assert.equal(questionTabNavigation({leftArrow: true}, true, false), 'prev');
  assert.equal(questionTabNavigation({rightArrow: true}, true, false), 'next');
  assert.equal(questionTabNavigation({upArrow: true}, true, true), 'stay', '↑ inside the bar never leaves it');
  for (const modified of [{ctrl: true}, {meta: true}, {shift: true}]) {
    assert.equal(questionTabNavigation({leftArrow: true, ...modified}, true, true), undefined, 'modified keys stay with the content');
    assert.equal(questionTabNavigation({upArrow: true, ...modified}, false, true), undefined);
  }
});

test('the focused question bar draws its cursor before the active tab without moving hits or overflowing', () => {
  const tabs: QuestionTab[] = [{header: 'Role', answered: true}, {header: 'Boundary', answered: false}, {header: 'Voice', answered: false}];
  const plain = tabBarRow(tabs, 1, 90), focused = tabBarRow(tabs, 1, 90, undefined, undefined, true);
  const text = (result: typeof plain) => result.segments.map(segment => segment.text).join('');
  assert.equal(text(plain), ' ← ☒ Role   ☐ Boundary   ☐ Voice   ✔ Submit →', 'an unfocused bar is unchanged');
  assert.equal(text(focused), ' ← ☒ Role   ❯ ☐ Boundary   ☐ Voice   ✔ Submit →');
  const boundary = plain.targets.find(item => item.index === 1)!, marked = focused.targets.find(item => item.index === 1)!;
  assert.equal(marked.end - marked.start, boundary.end - boundary.start + 2, 'the cursor belongs to the active tab');
  assert.equal(text(focused).slice(marked.start, marked.end), '❯ ☐ Boundary');
  assert.equal(focused.targets.find(item => item.index === 2)!.start, plain.targets.find(item => item.index === 2)!.start + 2,
    'the tabs after it shift by the cursor, hits included');
  for (const width of [30, 34, 40, 60, 90]) {
    for (const current of [0, 1, 2, 3]) {
      const row = tabBarRow(tabs, current, width, undefined, undefined, true);
      assert.ok(stringWidth(text(row)) <= width, `focused bar stays inside ${width} columns: ${text(row)}`);
      assert.ok(text(row).includes('❯ '), 'the cursor is always visible');
    }
  }
});

test('a single-question page and a bar too short to draw never take a fake focus', () => {
  const question: PanelQuestion = {header: 'Only', question: 'Just one', options: [{label: 'Yes'}, {label: 'No'}]};
  const single = buildQuestionRows({question, position: 1, total: 1, width: 70, height: 20, y: 0, focus: 0, checked: [0],
    text: '', cursor: 0, tabFocused: true});
  assert.ok(!single.rows.some(row => row.targets?.length), 'one question has no tab bar');
  assert.ok(!single.rows.map(row => row.segments.map(part => part.text).join('')).some(line => line.includes('❯ ☐')), 'no bar cursor');
  const tabs: QuestionTab[] = [{header: 'One', answered: false}, {header: 'Two', answered: false}];
  const hidden = buildQuestionRows({question, position: 1, total: 2, width: 70, height: 4, y: 0, focus: 0, checked: [0],
    text: '', cursor: 0, tabs, tabFocused: true});
  assert.ok(!hidden.rows.some(row => row.targets?.length), 'a four-row panel has no room for the bar');
  const lines = hidden.rows.map(row => row.segments.map(part => part.text).join(''));
  assert.ok(!lines.some(line => line.includes('❯ ☐ One')), 'the hidden bar shows no cursor');
  const shown = buildQuestionRows({question, position: 1, total: 2, width: 70, height: 8, y: 0, focus: 0, checked: [0],
    text: '', cursor: 0, tabs, tabFocused: true});
  assert.ok(shown.rows.map(row => row.segments.map(part => part.text).join('')).some(line => line.includes('❯ ☐ One')),
    'the drawn bar shows the cursor on its active tab');
});

/** A multi-question host that keeps one panel mounted, like the docked form: drafts survive a page change. */
function Host({questions, log, height = 20, width = 79}: {
  readonly questions: readonly PanelQuestion[]; readonly log: {jumped: number[]; answered: QuestionSelection[]; cancelled: number};
  readonly height?: number; readonly width?: number;
}) {
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, QuestionSelection>>({});
  const tabs: QuestionTab[] = questions.map(item => ({header: item.header ?? 'Question', answered: false}));
  const move = (to: number, draft: QuestionSelection) => {setDrafts(current => ({...current, [index]: draft})); setIndex(to);};
  return <QuestionPanel question={questions[index]!} position={index + 1} total={questions.length} answered={0}
    width={width} height={height} {...(drafts[index] ? {initialDraft: drafts[index]} : {})}
    tabs={questions.length > 1 ? tabs : undefined}
    onJump={at => {log.jumped.push(at); if (at < questions.length) setIndex(at);}}
    onBack={index > 0 ? draft => move(index - 1, draft) : undefined}
    onForward={index + 1 < questions.length ? draft => move(index + 1, draft) : undefined}
    onAnswer={value => {log.answered.push(value);}} onCancel={() => {log.cancelled++;}} onToggleFold={() => {}}/>;
}

async function page(node: React.ReactElement) {
  const input = new Input(), output = new TerminalScreen();
  let instance!: ReturnType<typeof render>;
  await act(async () => {instance = render(node, {stdin: input, stdout: output, stderr: output, interactive: true,
    alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
  const key = async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 12);}); await instance.waitUntilRenderFlush();};
  await instance.waitUntilRenderFlush();
  return {key, screen: () => output.lines.join('\n'),
    async close() {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}

const one: PanelQuestion = {header: 'One', question: 'Which first?', options: [{label: 'Alpha', description: 'first'}, {label: 'Beta', description: 'second'}]};
const two: PanelQuestion = {header: 'Two', question: 'Which second?', options: [{label: 'Gamma', description: 'third'}, {label: 'Delta', description: 'fourth'}]};

test('the drawn question bar is entered with ↑, owns ← / →, and gives the keyboard back with ↓', async () => {
  const log = {jumped: [] as number[], answered: [] as QuestionSelection[], cancelled: 0};
  const view = await page(<Host questions={[one, two]} log={log}/>);
  try {
    assert.match(view.screen(), / ← ☐ One {3}☐ Two {3}✔ Submit →/, 'no cursor while the content owns the keyboard');
    await view.key('\x1b[A');
    assert.match(view.screen(), / ← ❯ ☐ One {3}☐ Two {3}✔ Submit →/, 'the first option row reaches the visible bar');
    assert.match(view.screen(), /\[■\] Alpha/, 'the answer survives the focus change');
    assert.doesNotMatch(view.screen(), /❯ \[■\] Alpha/, 'the bar alone owns the keyboard');
    await view.key('\x1b[C');
    assert.match(view.screen(), /Which second\?/, '→ in the bar changes question');
    assert.match(view.screen(), / ← ☐ One {3}❯ ☐ Two {3}✔ Submit →/, 'the bar keeps the keyboard on its next tab');
    await view.key('\x1b[D');
    assert.match(view.screen(), /Which first\?/, '← steps back');
    assert.doesNotMatch(view.screen(), /Which second\?/);
    await view.key('\x1b[B');
    assert.match(view.screen(), / ← ☐ One {3}☐ Two {3}✔ Submit →/, '↓ gives the keyboard back to the content');
    await view.key('\x1b[C');
    assert.match(view.screen(), /Which first\?/, '→ in the content no longer changes question');
    await view.key('\x1b[A');
    assert.match(view.screen(), / ← ❯ ☐ One/, 'the bar is entered again from the top row');
    await view.key('\x1b[A');
    assert.match(view.screen(), / ← ❯ ☐ One/, '↑ inside the bar stays there');
    await view.key('\x1b[B');
    await view.key('\x1b[B');
    assert.match(view.screen(), /❯ \[■\] Beta/, '↓ back in the content moves the option selection again');
  } finally {await view.close();}
});

test('editing an answer never changes question, and Tab, Enter, Esc and the draft are kept', async () => {
  const log = {jumped: [] as number[], answered: [] as QuestionSelection[], cancelled: 0};
  const view = await page(<Host questions={[one, two]} log={log}/>);
  try {
    await view.key('\t'); await view.key('typed');
    assert.match(view.screen(), /My view: typed/, 'Tab still reaches the input and typing still edits it');
    await view.key('\x1b[H'); await view.key('\x1b[D');
    assert.match(view.screen(), /Which first\?/, '← at the start of the text stays on the question');
    assert.match(view.screen(), /My view: typed/, 'the draft is intact');
    await view.key('\x1b[F'); await view.key('\x1b[C');
    assert.match(view.screen(), /Which first\?/, '→ at the end of the text stays on the question');
    await view.key('\x1b[H'); await view.key('\x1b[C'); await view.key('!');
    assert.match(view.screen(), /My view: t!yped/, 'the caret really moves inside the draft');
    await view.key('\x1b[A'); // input row → second option
    await view.key('\x1b[A'); // second option → first option row
    await view.key('\x1b[A'); // first option row → the bar
    assert.match(view.screen(), / ← ❯ ☐ One/, 'the bar owns ← / → now');
    await view.key('\x1b[C');
    assert.match(view.screen(), /Which second\?/);
    await view.key('x');
    assert.match(view.screen(), /Which second\?/, 'typing in the bar never jumps away');
    assert.match(view.screen(), /My view \(Gamma\): x/, 'typing returns to the content and is never swallowed');
    assert.doesNotMatch(view.screen(), /❯ ☐ Two/, 'the bar gave the keyboard back to the content');
    await view.key('\x1b');
    assert.equal(log.cancelled, 1, 'Esc still cancels the page');
    assert.equal(log.answered.length, 0);
  } finally {await view.close();}
});

test('the bar submits nothing: Enter in it returns to the content and the next Enter answers', async () => {
  const log = {jumped: [] as number[], answered: [] as QuestionSelection[], cancelled: 0};
  const view = await page(<Host questions={[one, two]} log={log}/>);
  try {
    await view.key('\x1b[A'); await view.key('\x1b[A'); await view.key('\x1b[B');
    assert.equal(log.answered.length, 0, '↑ then ↓ never answers');
    await view.key('\x1b[A'); await view.key('\r');
    assert.match(view.screen(), /Question 1\/2|Which first\?/, 'Enter in the bar only leaves it');
    await view.key('\r');
    assert.deepEqual(log.answered[0], {selected: ['Alpha']}, 'Enter in the content still submits');
  } finally {await view.close();}
});

test('a page without a drawn bar has no focus stop and keeps the host shortcut', async () => {
  const log = {jumped: [] as number[], answered: [] as QuestionSelection[], cancelled: 0};
  const single = await page(<Host questions={[one]} log={log}/>);
  try {
    await single.key('\x1b[A'); await single.key('\x1b[A');
    assert.doesNotMatch(single.screen(), /❯ ☐ One/, 'one question draws no bar and no cursor');
    assert.match(single.screen(), /❯ \[■\] Alpha/, '↑ on the first row changes nothing');
    await single.key('\x1b[D');
    assert.match(single.screen(), /Which first\?/, '← has no page to change');
  } finally {await single.close();}
  const short = await page(<Host questions={[one, two]} log={log} height={4}/>);
  try {
    assert.doesNotMatch(short.screen(), /☐ One/, 'a four-row page cannot draw its bar');
    await short.key('\x1b[A'); await short.key('\x1b[A'); await short.key('\x1b[D');
    assert.match(short.screen(), /One · Question 1\/2/, 'a hidden bar never becomes a focus stop');
    assert.doesNotMatch(short.screen(), /Two · Question 2\/2/);
    assert.doesNotMatch(short.screen(), /❯ ☐ One/);
  } finally {await short.close();}
});

test('the docked form navigates through its bar, and editing text at the boundary never changes question', async () => {
  const store = new RuntimeStore();
  const sessionId = 'tabs-dock';
  const ticket = store.interactions.open({sessionId, activityId: 'act', ownerId: 'logox', kind: 'question', title: 'Plan', questions: [
    {id: 'q0', header: 'Scope', question: 'Which files may change?', options: [{id: 'o0', label: 'Only src', description: 'a'}, {id: 'o1', label: 'Everything', description: 'b'}]},
    {id: 'q1', header: 'Mode', question: 'Which mode?', options: [{id: 'o0', label: 'Fast', description: 'c'}, {id: 'o1', label: 'Careful', description: 'd'}]},
  ]});
  const input = new Input(), output = new TerminalScreen();
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<App projectRoot={process.cwd()} stage sessionId={sessionId} store={store}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {store.interactions.close();}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const send = async (value: string) => {await act(async () => {input.write(value); await delay(15);}); await instance.waitUntilRenderFlush();};
  const screen = () => output.lines.join('\n');
  try {
    await instance.waitUntilRenderFlush();
    await send('\t');
    assert.match(screen(), /Which files may change\?/, 'Tab still focuses the docked question');
    await send('\x1b[D'); await send('\x1b[C');
    assert.match(screen(), /Which files may change\?/, '← / → in the content never change question');
    await send('\x1b[A');
    assert.match(screen(), /Which files may change\?/, '↑ on the first row enters the bar instead of wrapping');
    await send('\x1b[C');
    assert.match(screen(), /Which mode\?/, '→ in the bar moves to the next question');
    assert.match(screen(), /❯ ☐ Mode/);
    assert.doesNotMatch(screen(), /❯ \[■\] Fast/);
    await send('\x1b[D');
    assert.match(screen(), /Which files may change\?/, '← in the bar steps back');
    await send('\x1b[B');
    await send('\x1b[B');
    assert.match(screen(), /❯ \[■\] Everything/, '↓ returns to the content and keeps moving the selection');
    await send('\r');
    assert.match(screen(), /Which mode\?/, 'Enter still answers and advances');
    await send('note'); await send('\x1b[H'); await send('\x1b[D');
    assert.match(screen(), /Which mode\?/, '← at the start of a typed answer stays on the question');
    assert.match(screen(), /My view: note/, 'the typed answer is kept');
    await send('\r');
    assert.match(screen(), / ← ☒ Scope {3}☒ Mode {3}✔ Submit →/, 'the last answer still opens the review page');
    await send('\r');
    const outcome = await ticket.result;
    assert.equal(outcome.status, 'answered');
    if (outcome.status === 'answered' && outcome.response.kind === 'question') {
      assert.deepEqual(outcome.response.answers, {q0: {type: 'option', optionId: 'o1'}, q1: {type: 'text', text: 'note'}});
    }
  } finally {
    await act(async () => {instance.unmount();});
    await instance.waitUntilExit(); input.destroy(); output.destroy(); store.interactions.close();
  }
});
