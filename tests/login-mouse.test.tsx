import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {act} from 'react';
import chalk from 'chalk';
import {setTimeout as delay} from 'node:timers/promises';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {App} from '../src/tui/app.js';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {palette} from '../src/tui/appearance/theme.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {LoginDialog} from '../src/tui/login/login.js';
import type {LoginFlow, LoginState} from '../src/providers/login.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
chalk.level = 3;
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
// Retro glass paints the two background colours of a blank cell with a half block.
const label = (line: string) => line.replaceAll('▄', ' ');
async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-login-mouse-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'deepseek', model: 'fixture'}}, {}, cwd, cwd);
  const app = await createApplication({cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    fetcher: async () => new Response(JSON.stringify({data: [{id: 'fixture-model'}]})),
    provider: {respond: async () => {throw new Error('No model call is allowed');}}});
  // The rows of Classic; the sheet of Retro Modern has its own tests in `retro-first-run.test.tsx`.
  applyThemePreset('logox-dark', 'classic');
  const input = new Input(), output = new TerminalScreen(); output.columns = 80; output.rows = 28;
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App projectRoot={process.cwd()} stage store={app.store} sessionId={app.sessionId} authentication={app.authentication}
      onSubmit={async () => {}} onCancel={app.cancel} onClose={app.close}/>,
      {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const send = async (...chunks: string[]) => {
    await act(async () => {for (const chunk of chunks) {input.write(chunk); await delay(0);} await delay(25);}); await flush();
  };
  let submitted: Promise<unknown> | undefined;
  return {app, output, send, screen: () => output.lines.map(label).join('\n'),
    begin: async () => {await act(async () => {submitted = app.submit('/login');
      for (let tries = 0; !app.authentication.getSnapshot() && tries < 200; tries++) await delay(10); await delay(25);}); await flush();},
    close: async () => {await act(async () => {await app.close(); await submitted; instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy(); await rm(cwd, {recursive: true, force: true});}};
}
const accentSgr = (hex: string) => `38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}`;

test('real /login: the wizard takes the mouse (hover lights a row, the wheel steps the options, a click selects, the hint row advances)', {timeout: 15000}, async () => {
  const f = await fixture();
  try {
    await f.begin();
    assert.match(f.screen(), /Choose a sign-in method/);
    const lines = () => f.output.lines.map(label);
    const rowIndex = (text: RegExp) => {const at = lines().findIndex(line => text.test(line)); assert.ok(at >= 0, String(text) + '\n' + f.screen()); return at;};
    const optionRows = lines().map((line, at) => ({line, at})).filter(item => /(?:\[[■ ]\]|❯ +✓) +\S/.test(item.line));
    const first = optionRows[0]!.at;
    assert.ok(optionRows.length >= 2, 'at least two options:\n' + f.screen());
    const second = optionRows[1]!.at;
    assert.match(lines()[first]!, /^\s*❯/, 'the first option starts selected');
    const sgr = accentSgr(palette.accent), count = () => f.output.text.split(sgr).length;
    const before = count();
    await f.send(`\x1b[<35;6;${second + 1}M`);
    assert.ok(count() > before, 'hovering an option repaints it in the accent colour');
    assert.doesNotMatch(lines()[second]!, /^\s*❯/, 'hover never moves the selection');
    await f.send(`\x1b[<65;6;${second + 1}M`);
    assert.match(lines()[second]!, /^\s*❯/, 'the wheel over the options steps the selection down');
    await f.send(`\x1b[<64;6;${second + 1}M`);
    assert.match(lines()[first]!, /^\s*❯/, 'and back up');
    await f.send(`\x1b[<0;6;${second + 1}M`, `\x1b[<0;6;${second + 1}m`);
    assert.match(lines()[second]!, /^\s*❯/, 'a click selects the option');
    assert.match(f.screen(), /Choose a sign-in method/, 'selecting alone does not advance');
    const hint = rowIndex(/Enter Submit/);
    await f.send(`\x1b[<0;6;${hint + 1}M`, `\x1b[<0;6;${hint + 1}m`);
    assert.doesNotMatch(f.screen(), /Choose a sign-in method/, 'a click on the submit row advances');
  } finally {await f.close();}
});

test('browser sign-in: the cancel row lights under the pointer and a click cancels', async () => {
  applyThemePreset('logox-dark', 'classic');
  const input = new Input(), output = new TerminalScreen(); output.columns = 60; output.rows = 10;
  const listeners = new Set<(event: SgrMouseEvent) => void>();
  let cancels = 0, instance!: ReturnType<typeof render>;
  const flow = {cancel: () => {cancels++;}} as unknown as LoginFlow;
  const state: LoginState = {phase: 'oauth', provider: 'openai', oauthUrl: 'https://example.test/authorize', error: ''};
  await act(async () => {
    instance = render(<MouseHost subscribe={handler => {listeners.add(handler); return () => {listeners.delete(handler);};}} color={palette.accent}>
      <LoginDialog flow={flow} state={state} width={60} height={8} y={0} onClose={() => {}}/></MouseHost>,
    {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const emit = async (x: number, y: number, action: SgrMouseEvent['action']) => {
    await act(async () => {for (const listener of listeners) listener({button: 0, x, y, action}); await delay(5);}); await act(async () => {await instance.waitUntilRenderFlush();});
  };
  try {
    await act(async () => {await instance.waitUntilRenderFlush();});
    const row = output.lines.findIndex(line => label(line).includes('Esc Cancel'));
    assert.ok(row >= 0);
    const sgr = accentSgr(palette.accent), count = () => output.text.split(sgr).length, before = count();
    await emit(4, row, 'move');
    assert.ok(count() > before, 'hovering the cancel row lights it');
    await emit(30, row, 'press'); assert.equal(cancels, 0, 'beside the label is not the control');
    await emit(4, row, 'press'); assert.equal(cancels, 1, 'a click on the label cancels');
  } finally {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}
});
