import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import chalk from 'chalk';
import {ownerColor} from '../src/tui/appearance/actor-style.js';
import {TOGGLE_GUTTER} from '../src/tui/panels/sidebar-tabs.js';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {App} from '../src/tui/app.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {readable} from '../src/tui/retro/block.js';
import {waitFor} from './wait-for.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
class TerminalOutput extends TerminalScreen {}

for (const theme of ['moonlight', 'morning']) test('Retro glass question (' + theme + '): the rightmost cell selects and only Enter commits', async () => {
  const name = activeTheme(), family = activeThemeFamily(), previous = {...palette};
  const input = new TerminalInput(), output = new TerminalOutput(), store = new RuntimeStore();
  output.columns = 120; output.rows = 38;
  const sessionId = 'floating-probe', level = chalk.level;
  const ticket = store.interactions.open({sessionId, activityId: 'ask', ownerId: 'techne', kind: 'question', title: 'Choice',
    questions: [{id: 'mode', header: 'Mode', question: 'Where to start?', hideCustomInput: true,
      options: [{id: 'a', label: 'First path', description: 'one'}, {id: 'b', label: 'Other path', description: 'two'}]}]});
  let instance: ReturnType<typeof render> | undefined;
  try {
    chalk.level = 3;
    applyThemePreset(theme, 'retro-modern');
    await act(async () => {instance = render(<App projectRoot={process.cwd()} stage sessionId={sessionId} store={store}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>, {stdout: output, stdin: input, stderr: output,
        interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
    await instance!.waitUntilRenderFlush();
    const row = await waitFor(() => output.lines.findIndex(line => line.includes('Other path')), n => n >= 0, {label: 'visible glass option'});
    const header = output.lines.findIndex(line => line.includes('Mode'));
    assert.ok(header >= 0);
    const titleX = output.lines[header]!.indexOf('Mode'), ground = output.backgroundColors[header]?.[titleX];
    assert.ok(ground);
    assert.equal(output.foregroundColors[header]?.[titleX], readable(ownerColor('techne'), ground).toLowerCase(),
      'the question belongs to Techne even in the Director window');
    // Mouse columns are one-based. Only the terminal margin and sidebar toggle sit outside the pane.
    const col = output.columns - 1 - TOGGLE_GUTTER;
    // Beside the sheet lies the page with its light, which looks nothing like glass.
    const grounds = output.backgroundColors[row]!, apart = (a: number, b: number) => [1, 3, 5].reduce((sum, at) => sum + Math.abs(Number.parseInt(grounds[a]!.slice(at, at + 2), 16) - Number.parseInt(grounds[b]!.slice(at, at + 2), 16)), 0);
    assert.ok(apart(col - 1, col) > 3 * apart(col, col + 1) + 6, 'glass extends through the scroll rail to the main pane edge');
    let answered = false;
    void ticket.result.then(() => {answered = true;});
    const key = async (value: string) => {await act(async () => {input.write(value);}); await instance!.waitUntilRenderFlush();};
    const screen = () => output.lines.join('\n').replaceAll('▄', ' ');
    assert.match(screen(), /Tab answer here/);
    assert.doesNotMatch(screen(), /Enter answer/);
    await key('\r');
    assert.equal(answered, false, 'Enter in an empty composer does not accept the default choice');
    await key('Keep my draft');
    await key('\t');
    assert.match(screen(), /Enter answer/);
    await key('\t');
    assert.match(screen(), /Tab answer here/);
    assert.match(screen(), /Keep my draft/);
    await act(async () => {input.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);});
    await instance!.waitUntilRenderFlush();
    assert.equal(answered, false);
    await act(async () => {input.write('\r');});
    await waitFor(() => answered, Boolean, {label: 'answer from the selected option'});
    const outcome = await ticket.result;
    assert.equal(outcome.status, 'answered');
    assert.equal(outcome.response.kind, 'question');
    assert.deepEqual(outcome.response.answers.mode, {type: 'option', optionId: 'b'});
  } finally {
    if (instance) await act(async () => {instance!.unmount(); await instance!.waitUntilExit();});
    input.destroy(); output.destroy(); store.interactions.close(); setActiveTheme(name, family); applyTheme(previous); chalk.level = level;
  }
});

test('没有活动锚点的提问渲染在底部停靠区，而不是时间线里', async () => {
  const store = new RuntimeStore();
  const sessionId = 'dock-probe';
  const ticket = store.interactions.open({
    sessionId, activityId: 'login-probe', ownerId: 'logox', kind: 'question', title: 'Login',
    questions: [{
      id: 'provider', header: 'Provider', question: 'Which provider?', hideCustomInput: true,
      options: [{id: 'a', label: 'Account login', description: 'browser'}, {id: 'b', label: 'Custom URL', description: 'endpoint'}],
    }],
  });
  const input = new TerminalInput(), output = new TerminalOutput();
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App projectRoot={process.cwd()} stage sessionId={sessionId} store={store}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {store.interactions.close();}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  try {
    await instance.waitUntilRenderFlush();
    const screen = output.lines.join('\n');
    assert.equal(store.getSnapshot().activities.length, 0, '没有任何活动，提问仍然可见');
    assert.ok(screen.includes('Which provider?'), '问题正文出现在底部停靠区');
    assert.ok(screen.includes('Account login'), '选项可见');
    assert.ok(screen.includes('Login'), '标题带出来源');
    assert.equal(screen.split('Which provider?').length - 1, 1, '同一提问只渲染一次，不重复内联');
    // Tab 能把焦点切到停靠的提问，说明它和普通提问共用同一套焦点与回答路径。
    await act(async () => {input.write('\t');}); await instance.waitUntilRenderFlush();
    assert.ok(output.lines.join('\n').includes('Which provider?'));
    await act(async () => {input.write('\r');});
    const outcome = await ticket.result;
    assert.equal(outcome.status, 'answered');
  } finally {
    await act(async () => {instance.unmount();});
    await instance.waitUntilExit(); input.destroy(); output.destroy(); store.interactions.close();
  }
});
