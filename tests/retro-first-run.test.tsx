import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {activeTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {uiSettings} from '../src/config/ui-settings.js';
import {App} from '../src/tui/app.js';
import {questionFacts} from '../src/tui/interactions/question-shell.js';
import {retroQuestion} from '../src/tui/retro/question.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-retro-first-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}}, {}, cwd, cwd);
  const app = await createApplication({cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    fetcher: async (_input, init) => new Headers(init?.headers).get('authorization') === 'Bearer sk-good'
      ? new Response(JSON.stringify({data: [{id: 'deepseek-flash'}, {id: 'deepseek-v4-pro'}]})) : new Response('{}', {status: 401})});
  applyThemePreset('moonlight', 'retro-modern');
  await app.statusbar.saveMotion(false);
  const input = new Input(), output = new TerminalScreen(); output.columns = 100; output.rows = 30;
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App projectRoot={cwd} stage store={app.store} sessionId={app.sessionId} authentication={app.authentication} statusbar={app.statusbar}
      onSubmit={async text => {await app.submit(text);}} onCancel={app.cancel} onClose={app.close}/>,
    {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const screen = () => output.lines.join('\n').replace(/▄/g, ' ');
  const send = async (...chunks: string[]) => {await act(async () => {for (const chunk of chunks) {input.write(chunk); await delay(0);} await delay(20);}); await flush();};
  const until = async (words: RegExp) => {
    for (let i = 0; i < 100; i++) {if (words.test(screen())) return; await act(async () => {await delay(20);}); await flush();}
    assert.match(screen(), words);
  };
  const click = async (words: RegExp) => {
    const y = output.lines.findIndex(line => words.test(line.replace(/▄/g, ' '))), x = output.lines[y]!.replace(/▄/g, ' ').search(words);
    assert.ok(y >= 0, String(words) + '\n' + screen());
    await send(`\x1b[<0;${x + 1};${y + 1}M`, `\x1b[<0;${x + 1};${y + 1}m`);
  };
  await act(async () => {await app.submit('/setup');}); await flush();
  return {app, cwd, output, screen, send, until, click,
    close: async () => {await act(async () => {await app.close(); instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy(); await rm(cwd, {recursive: true, force: true});}};
}

test('the first setup lies on glass over the start page, and a hand can do all of it', {timeout: 30_000}, async () => {
  const f = await fixture();
  try {
    await f.until(/What should Logox call you\?/);
    assert.match(f.screen(), /1 of 4/); assert.match(f.screen(), /Write a message/, 'the composer keeps its place below');
    assert.doesNotMatch(f.screen(), /to start/, 'the page behind does not invite to type');
    await f.click(/Enter continue/); await f.until(/Where do your models come from\?/);
    // The first choice is marked already: one click goes on with it.
    await f.click(/DeepSeek/); await f.until(/Paste your DeepSeek API key/);
    await f.send('sk-bad', '\r'); await f.until(/does not accept this key/);
    assert.ok(!f.output.text.includes('sk-bad'));
    await f.send('sk-good', '\r'); await f.until(/Which model should Logox start with\?/);
    assert.match(f.screen(), /❯ deepseek-v4-pro/); assert.match(f.screen(), /1\.05M context/);
    // Words of one's own take the place of the marked choice.
    await f.send('deepseek-flash'); assert.doesNotMatch(f.screen(), /❯ deepseek-v4-pro/); await f.send('\r');
    await f.until(/Night or day\?/);
    await f.click(/Morning/); assert.equal(activeTheme(), 'morning', 'the page shows the choice before it is made');
    await f.click(/Esc back/); await f.until(/Which model/); assert.equal(activeTheme(), 'moonlight');
    await f.send('\r'); await f.until(/Night or day\?/); await f.send('\x1b[B'); await f.send('\r');
    await f.until(/Keep the critters\?/); await f.send('\x1b[B'); assert.equal(uiSettings().theater, 'off'); await f.click(/Enter finish/);
    await f.until(/Good (morning|afternoon|evening)\./);
    assert.match(f.screen(), /Type to start/); assert.equal(activeTheme(), 'morning');
    assert.equal(JSON.parse(await readFile(join(f.cwd, '.logox', 'model-preferences.json'), 'utf8')).model, 'deepseek-flash');
  } finally {await f.close();}
});

test('put aside, the setup is one row of glass that a click opens again', {timeout: 30_000}, async () => {
  const f = await fixture();
  try {
    await f.until(/What should Logox call you\?/); await f.send('Ada');
    await f.send('\x0b'); await f.until(/Welcome +Ctrl\+K open/);
    assert.doesNotMatch(f.screen(), /What should/); assert.match(f.screen(), /\/setup +Connect a model/, 'the page says how to come back');
    await f.click(/Ctrl\+K open/); await f.until(/What should Logox call you\?/); assert.match(f.screen(), /Ada/, 'what was typed is still there');
    await f.send('\x1b'); await f.until(/Setup closed|No model|\/setup +Connect/);
  } finally {await f.close();}
});

test('the state of a choice stands beside its words where there is room', () => {
  const facts = questionFacts({question: {question: 'Which?', hideCustomInput: true, options: [{label: 'deepseek', description: 'DeepSeek official API, pay per use', badge: [{text: 'built-in', tone: 'dim'}, {text: ' · ', tone: 'dim'}, {text: '✓ signed in', tone: 'success'}]}]},
    position: 1, total: 1, cursor: 0, draft: {selected: 0, text: '', error: ''}});
  const said = (width: number) => retroQuestion(facts, {width, height: 12}).paint!(() => undefined).map(row => row.map(part => part.text).join('').replace(/▄/g, ' ')).join('\n');
  assert.match(said(90), /pay per use +built-in · ✓ signed in/);
  assert.match(said(66), /pay per use +✓ signed in/);
});
