import test from 'node:test';
import assert from 'node:assert/strict';
import {act} from 'react';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {AuthStorage} from '../src/providers/auth.js';
import {ApplicationStage} from '../src/tui/application.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

test('account widget, keyboard, mouse, editing and back share focus without sending a draft', {timeout: 20000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-account-panel-'));
  const auth = new AuthStorage(join(root, 'auth.json')), signal = new AbortController().signal;
  const a = await auth.addOAuthProfile({access_token: 'oauth-fake-a'}, signal, 'Personal');
  const b = await auth.addOAuthProfile({access_token: 'oauth-fake-b'}, signal, 'Work');
  const config = await loadConfig(root, {provider: {name: 'openai-auth', model: 'gpt-5.5'}}, {}, root, root);
  let calls = 0;
  const app = await createApplication({cwd: root, config, env: {}, resourceOptions: {home: root, boundary: root}, authPath: auth.path,
    fetcher: async () => {calls++; throw new Error('Unexpected network');}});
  const input = new Input(), output = new TerminalScreen(); output.columns = 122; output.rows = 28;
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdin: input, stdout: output, stderr: output,
    interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const screen = () => output.lines.join('\n');
  const until = async (re: RegExp) => waitFor(async () => {await flush(); return screen();}, s => re.test(s), {label: String(re), timeoutMs: 2200});
  const key = async (text: string) => {await act(async () => {input.write(text); await delay(text === '\x1b' ? 48 : 15);}); await flush();};
  const mouse = async (text: string, button = 0, footer = false) => {
    const at = output.lines.findIndex(l => l.includes(text) && (!footer || l.includes('rarely asks'))); assert.ok(at >= 0, text + '\n' + screen());
    const line = output.lines[at]!, x = displayWidth(line.slice(0, line.indexOf(text))) + 1;
    const move = '\x1b[<' + button + ';' + x + ';' + (at + 1);
    await key(move + 'M'); if (!button) await key(move + 'm');
  };
  try {
    await flush(); await key('unsent draft'); await mouse('Personal'); await until(/Enter Use Personal/);
    await mouse('Work', 35); await key(' '); await key('d'); await key('a');
    assert.match(screen(), /❯ Personal/); await mouse('Work'); await until(/Enter Use Work/);
    assert.equal(app.authentication.getSnapshot()?.accounts?.selected, a);
    await mouse('Personal', 35); await mouse('Use Work'); await until(/unsent draft/);
    assert.equal(app.status('logox').account?.label, 'Work');
    // Scope the click to the account widget, not the Workspace heading above it.
    await mouse('Work', 0, true); await until(/Enter Use Work/);
    await key('s'); await key('s'); await key('\r'); await until(/Set default for new sessions/);
    await key('d'); await key('s'); await key('\r'); await until(/New name/);
    await key('wasd work'); await key('\r'); await until(/❯ Rename/);
    assert.equal((await auth.oauthProfiles()).find(i => i.id === b)?.label, 'wasd work');
    await key('\x1b'); await key('\x1b'); await until(/Enter Use wasd work/);
    await act(async () => {output.resize(38, 14);}); await flush();
    await key('w'); await until(/Enter Use Personal/); await key('\x1b'); await until(/unsent draft/);
    assert.equal(app.status('logox').account?.label, 'wasd work');
    let opened!: Promise<unknown>;
    await act(async () => {opened = app.submit('/login openai-auth'); await delay(30);}); await until(/Enter Use wasd work/);
    await mouse('Manage accounts'); await mouse('Enter Manage'); await until(/Enter Actions/);
    await key('d'); assert.doesNotMatch(screen(), /Set default for new sessions/);
    await key('\r'); await until(/Set default for new sessions/); await mouse('Sign out'); await mouse('Enter Review');
    await until(/every linked session/); await mouse('Esc Back'); await key('\x1b'); await key('\x1b'); await key('\x1b'); await opened;
    assert.equal((await auth.oauthProfiles()).length, 2);
    assert.equal(calls, 0); assert.equal(app.store.getSnapshot().activities.length, 0);
  } finally {
    await act(async () => {instance.unmount(); await app.close();}); await instance.waitUntilExit();
    input.destroy(); output.destroy(); await rm(root, {recursive: true, force: true});
  }
});
