import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PassThrough} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {act} from 'react';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {finalizingProvider} from './runtime-fixture.js';
import {ApplicationStage, withBuildReload} from '../src/tui/application.js';

test('failed shutdown releases mouse tracking and the screen before the parent receives the handoff', () => {
  const built = new URL('../src/terminal-launch.js', import.meta.url);
  const launch = existsSync(built) ? built : new URL('../src/terminal-launch.ts', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {guardTerminalHandoff} from ${JSON.stringify(launch.href)};
    Object.defineProperty(process, 'platform', {value: 'win32'});
    Object.defineProperty(process.stdout, 'isTTY', {value: true});
    guardTerminalHandoff();
    process.exitCode = 3;
  `], {encoding: 'utf8'});
  assert.equal(child.status, 3, child.stderr);
  for (const id of [1000, 1002, 1003, 1006, 1049]) assert.ok(child.stdout.includes(`\x1b[?${id}l`));
});

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

test('a wheel tick during build reload must not recall the previous human message', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-reload-draft-')));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const provider = finalizingProvider({async respond() {return {stop: 'complete', message: {role: 'assistant', text: 'Done'}};}});
  const open = () => createTerminalApplication({cwd, config, provider, sessionId: 'first', resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  let wheel = '';
  for (const incoming of [false, true]) {
    const app = await open(), input = new Input(), output = new TerminalScreen();
    let ui!: ReturnType<typeof renderTerminal>, outgoing = false, version = 'first';
    const terminal = withBuildReload(app, () => version, () => {outgoing = true; ui.unmount();});
    const press = async (key: string) => {await act(async () => {input.write(key);}); if (!outgoing) await ui.waitUntilRenderFlush();};
    try {
      if (!incoming) {
        await app.submit('sent-message');
        await app.ensemble.getActiveTask('logox')?.done;
      }
      await act(async () => {
        ui = renderTerminal(<ApplicationStage application={terminal}/>, {stdout: output, stdin: input, stderr: output,
          interactive: true, alternateScreen: true, handoff: {incoming, outgoing: () => outgoing}, patchConsole: false, exitOnCtrlC: false});
      });
      await ui.waitUntilRenderFlush();
      if (!incoming) {
        version = 'second';
        await press('/reload'); await press('\r');
        assert.ok(outgoing);
        await ui.waitUntilExit();
        // Windows Terminal alternate scroll maps an untracked wheel tick to a cursor key on the alternate buffer.
        const enabled = (id: number) => output.text.lastIndexOf(`\x1b[?${id}h`) > output.text.lastIndexOf(`\x1b[?${id}l`);
        assert.ok(enabled(1049));
        wheel = [1000, 1002, 1003].some(enabled) && enabled(1006) ? '\x1b[<64;12;8M' : '\x1b[A';
      } else {
        const composer = () => output.lines.findLast(line => line.trimStart().startsWith('❯'))?.slice(0, 40).trim().replace(/^❯\s+/, '❯ ');
        assert.equal(composer(), '❯ Write a message, or / for commands');
        await press(wheel);
        assert.equal(composer(), '❯ Write a message, or / for commands');
        await press('unsent'); await press('\x1b[A');
        assert.equal(composer(), '❯ sent-message');
        await press('\x1b[B');
        assert.equal(composer(), '❯ unsent');
      }
    } finally {
      if (ui && !outgoing) {await act(async () => ui.unmount()); await ui.waitUntilExit();}
      input.destroy(); output.destroy(); await app.close();
    }
    if (incoming) for (const id of [1000, 1002, 1003, 1006, 1049]) assert.ok(output.text.includes(`\x1b[?${id}l`));
  }
});
