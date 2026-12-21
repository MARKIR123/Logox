import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {AuthStorage} from '../src/providers/auth.js';
import {ApplicationStage} from '../src/tui/application.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

async function fixture(t: TestContext, command: '/providers' | '/settings') {
  const root = await mkdtemp(join(tmpdir(), 'logox-provider-login-'));
  const auth = new AuthStorage(join(root, 'auth.json'));
  const providers = Object.fromEntries(['red', 'blue'].map(name => [name, {base_url: `https://${name}.invalid/v1`,
    kind: 'openai_compat', default_model: 'fixture'}]));
  for (const name of Object.keys(providers)) await auth.save(name, `original-${name}`, new AbortController().signal);
  const config = await loadConfig(root, {provider: {name: 'red', model: 'fixture'}, providers}, {}, root, root);
  const app = await createApplication({cwd: root, config, env: {}, resourceOptions: {home: root, boundary: root}, authPath: auth.path,
    fetcher: async () => {throw new Error('No network');}, provider: {respond: async () => {throw new Error('No model');}}});
  const input = new Input(), output = new TerminalScreen(); output.columns = 120; output.rows = 32;
  let terminal!: ReturnType<typeof renderTerminal>;
  await act(async () => {terminal = renderTerminal(<ApplicationStage application={app}/>, {stdin: input, stdout: output, stderr: output,
    interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  t.after(async () => {
    try {await act(async () => {terminal.unmount(); await app.close();}); await terminal.waitUntilExit();}
    finally {input.destroy(); output.destroy(); await rm(root, {recursive: true, force: true});}
  });
  const flush = async () => act(async () => {await terminal.waitUntilRenderFlush();});
  const screen = () => output.lines.join('\n');
  const key = async (value: string) => {await act(async () => {input.write(value);}); await flush();};
  const wizard = () => app.authentication.getSnapshot()?.wizard;
  const until = async (label: string, ready: () => boolean) => {
    await act(async () => {await waitFor(ready, Boolean, {label});}); await flush();
  };
  await act(async () => {await app.submit(command);}); await flush();
  const surface = app.surfaces.getSnapshot();
  if (command === '/settings') {
    assert.ok(surface?.kind === 'settings' && surface.pages.some(p => p.id === 'providers'));
    await act(async () => {app.surfaces.openSettingsPage(surface.id, 'providers');}); await flush();
  }
  const state = app.surfaces.getSnapshot();
  const page = state?.kind === 'settings' ? state.sub : state;
  assert.ok(page && 'tabs' in page);
  const rows = page.tabs.find(tab => tab.id === 'providers')?.rows?.filter(row => row.kind === 'provider') ?? [];
  const index = rows.findIndex(row => row.name === 'blue');
  assert.ok(index >= 0 && index < 9);
  await key(String(index + 1));
  assert.match(screen(), /blue\.invalid/);
  const returned = async () => {
    await until('login dismissed', () => !app.authentication.getSnapshot());
    await waitFor(async () => {await flush(); return screen();}, text => text.includes('blue.invalid'), {label: 'back to blue'});
    assert.doesNotMatch(screen(), /original-blue|discard-this|replacement-value/);
    assert.equal(app.store.getSnapshot().activities.length, 0);
  };
  return {app, auth, key, until, wizard, screen, returned, id: surface?.id};
}

test('/providers: cancelling the login method picker returns to the browsed provider, not the active one', async t => {
  const f = await fixture(t, '/providers');
  await f.key('c'); await f.until('login method picker', () => !!f.wizard());
  assert.deepEqual(f.wizard()?.questions[0]?.options?.map(o => o.id), ['key', 'account']);
  await f.key('\x1b'); await f.returned();
  assert.equal(await f.auth.key('blue'), 'original-blue');
  await f.key('\x1b'); await f.until('providers closed', () => !f.app.surfaces.getSnapshot());
});

test('/providers: a confirmed connection focuses its new tab without switching the active model', async t => {
  const f = await fixture(t, '/providers');
  const selection = f.app.status('logox').model;
  await f.key('c'); await f.until('sign-in method', () => !!f.wizard());
  const answer = async (value: string, custom = false) => {
    const key = f.wizard()!.key;
    await act(async () => {
      f.app.authentication.answerWizard(custom ? {selected: [], custom: value} : {selected: [value]});
      await waitFor(() => f.wizard(), next => !!next && next.key !== key, {label: 'next login step'});
    });
  };
  await answer('key');
  assert.ok(f.wizard()?.questions[0]?.options?.some(item => item.id === 'deepseek'));
  await answer('deepseek'); await answer('default'); await answer('fixture-secret', true); await answer('fixture-model', true);
  assert.ok(f.wizard()?.questions[0]?.options?.some(item => item.id === 'write'));
  await act(async () => {
    f.app.authentication.answerWizard({selected: ['write']});
    await waitFor(() => f.app.store.getSnapshot().messages.some(m => m.text === 'Providers updated.'), Boolean, {label: 'add receipt'});
  });
  await f.until('new provider tab', () => f.screen().includes('api.deepseek.com'));
  assert.equal(await f.auth.key('deepseek'), 'fixture-secret');
  assert.deepEqual(f.app.status('logox').model, selection);
  assert.doesNotMatch(f.screen(), /fixture-secret/);
});

test('/settings → Providers: secret entry cancels or saves only the selected key, then Esc returns to Settings', async t => {
  const f = await fixture(t, '/settings');
  const selection = f.app.status('logox').model;
  assert.equal(selection?.provider, 'red');
  for (const value of ['discard-this', 'replacement-value']) {
    await f.key('k'); await f.until('secret question', () => !!f.wizard());
    assert.equal(f.wizard()?.questions[0]?.secret, true);
    await f.key(value);
    assert.doesNotMatch(f.screen(), /original-blue|discard-this|replacement-value/);
    assert.equal(await f.auth.key('blue'), 'original-blue');
    if (value === 'discard-this') await f.key('\x1b');
    else await act(async () => {
      // The wizard closes before the async save. Wait for the completion receipt before reading disk.
      await f.key('\r');
      await waitFor(() => f.app.store.getSnapshot().messages.some(message => message.text === 'Providers updated.'), Boolean,
        {label: 'replacement receipt'});
    });
    await f.returned();
    assert.equal(await f.auth.key('blue'), value === 'discard-this' ? 'original-blue' : value);
    assert.equal(await f.auth.key('red'), 'original-red');
    assert.deepEqual(f.app.status('logox').model, selection);
  }
  await f.key('\x1b'); await f.until('back to original settings', () => {
    const state = f.app.surfaces.getSnapshot();
    return state?.kind === 'settings' && state.id === f.id && !state.sub;
  });
});
