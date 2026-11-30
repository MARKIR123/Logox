import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {applyUiSettings, uiPreferencesSchema, uiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {App} from '../src/tui/app.js';
import {palette} from '../src/tui/appearance/theme.js';
import {stageFacts} from '../src/tui/theater/facts.js';
import {theaterVisible} from '../src/tui/theater/layout.js';
import {theaterUsesSixel} from '../src/tui/theater/render-sixel.js';
import {loadCritterSymbols} from '../src/tui/theater/critter-art.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref(): this {return this;}
  unref(): this {return this;}
}

test('the perch visibility setting supports active, idle and disabled states', () => {
  assert.equal(theaterVisible('always', false, undefined, 10_000), true);
  assert.equal(theaterVisible('auto', true, undefined, 10_000), true);
  assert.equal(theaterVisible('auto', false, undefined, 10_000), false);
  assert.equal(theaterVisible('auto', false, 2001, 10_000), true);
  assert.equal(theaterVisible('auto', false, 2000, 10_000), false);
  assert.equal(theaterVisible('off', true, undefined, 10_000), false);
});

test('facts use the current live tool, actor tint and session', () => {
  const store = new RuntimeStore();
  const identity = {sessionId: 's', activityId: 'task', ownerId: 'custom'};
  store.activities.create({...identity, kind: 'actor', title: 'Edit', status: 'running', stage: '', detail: ''});
  const steps = new Steps(store, identity);
  steps.start(steps.tool({id: 'e', name: 'Edit', arguments: '{"file_path":"notes.ts"}'}));
  const roles = {custom: {name: 'Custom', symbol: 'C', color: '#123456', title: 'Editor'}};
  const state = stageFacts(store.getSnapshot(), 's', [], roles);
  assert.deepEqual(state.roster, [{id: 'custom', name: 'Custom', color: '#123456', art: 'masked'}]);
  assert.equal(state.actors.custom?.tool, 'write');
  assert.match(state.actors.custom?.label ?? '', /Edit/);
  assert.equal(stageFacts(store.getSnapshot(), 'elsewhere', [], roles).actors.custom?.status, 'idle');
});

test('automatic Sixel needs a measured cell and the environment can force half blocks', () => {
  const env = process.env['LOGOX_THEATER_GRAPHICS'];
  const protocol = imageGraphics.protocol;
  try {
    delete process.env['LOGOX_THEATER_GRAPHICS'];
    imageGraphics.configure({protocol: 'sixel'});
    assert.equal(theaterUsesSixel('auto'), false);
    assert.equal(theaterUsesSixel('sixel'), true);
    imageGraphics.configure({cell: imageGraphics.cell});
    assert.equal(theaterUsesSixel('auto'), true);
    assert.equal(theaterUsesSixel('halfblock'), false);
    process.env['LOGOX_THEATER_GRAPHICS'] = 'halfblock';
    assert.equal(theaterUsesSixel('sixel'), false);
  } finally {
    imageGraphics.configure({protocol});
    if (env === undefined) delete process.env['LOGOX_THEATER_GRAPHICS'];
    else process.env['LOGOX_THEATER_GRAPHICS'] = env;
  }
});

test('the live perch overlays the timeline, follows the composer, and handles mouse input', async () => {
  const previous = uiSettings();
  const {theater} = uiPreferencesSchema.parse({});
  assert.equal(theater, 'always');
  applyUiSettings({theater, theaterGraphics: 'sixel', startPage: false});
  const store = new RuntimeStore(), sessionId = 'theater-app';
  store.system({id: 'welcome', sessionId, ownerId: 'logox', text: 'Welcome to Logox', time: Date.now(), presentation: 'welcome'});
  const input = new Input(), output = new TerminalScreen();
  output.columns = 100; output.rows = 36;
  const cancelled: string[] = [];
  let app: ReturnType<typeof renderTerminal> | undefined;
  const screen = () => output.lines.join('\n');
  const spriteRows = () => output.lines.flatMap((line, row) => /[▀▄]/.test(line) ? [row] : []);
  const send = async (value: string) => {
    await act(async () => {input.write(value); await app!.waitUntilRenderFlush();});
    await app!.waitUntilRenderFlush();
  };
  const move = (x: number, y: number) => send(`\x1b[<35;${x + 1};${y + 1}M`);
  const click = (x: number, y: number) => send(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);
  try {
    await act(async () => {app = renderTerminal(<App stage store={store} sessionId={sessionId}
      getStatus={ownerId => ({ownerId, name: ownerId, state: 'idle'})}
      onSubmit={async () => {}} onCancel={id => cancelled.push(id)} onClose={async () => {}}/>,
      {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    await app!.waitUntilRenderFlush();
    await waitFor(screen, text => text.includes('Welcome to Logox') && spriteRows().length > 0, {label: 'the welcome page and idle band'});
    const techneX = 91;
    await move(techneX, spriteRows().at(-1)!);
    await waitFor(screen, text => text.includes('Techne · idle') && text.includes('click to open'), {label: 'the nameplate and footer hover'});
    await move(0, spriteRows().at(-1)!);
    await waitFor(screen, text => !text.includes('Techne · idle') && !text.includes('click to open'), {label: 'the cleared hover'});
    await act(async () => {
      for (let i = 0; i < 42; i++) store.message(sessionId, 'logox', 'user', `Line ${i.toString().padStart(2, '0')}`);
      store.message(sessionId, 'techne', 'assistant', 'Techne window');
      store.message(sessionId, 'aletheia', 'assistant', 'Aletheia window');
      await app!.waitUntilRenderFlush();
    });
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the timeline'});
    const withPerch = output.lines.findIndex(line => line.includes('Line 41'));
    const feet = spriteRows().at(-1)!;
    assert.match(output.lines[feet + 1]!, /^─+/);
    await send('test\x0a second line');
    await waitFor(spriteRows, rows => rows.at(-1) === feet - 1, {label: 'the perch rises with a second composer line'});
    await send('\x7f'.repeat(20));
    await waitFor(spriteRows, rows => rows.at(-1) === feet, {label: 'the perch follows the composer back down'});
    await click(techneX, spriteRows().at(-1)!);
    const heart = loadCritterSymbols().heart;
    await waitFor(screen, text => text.includes('Techne window') && text.includes(heart), {label: 'the actor window and pet reaction'});
    await waitFor(screen, text => !text.includes(heart), {label: 'the pet reaction returns to idle'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the Logox window'});
    await click(78, spriteRows().at(-1)!);
    await waitFor(screen, text => text.includes('Logox · idle') && !text.includes('Line 41'), {label: 'full theater opens on empty space'});
    await click(20, spriteRows().at(-1)!);
    await waitFor(screen, text => text.includes('Aletheia window'), {label: 'the full theater opens the actor window'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'back to the Logox window'});
    await send('\x19');
    await waitFor(screen, text => !text.includes('Line 41') && spriteRows().length > 0, {label: 'the full theater'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the theater closes on Esc'});
    assert.deepEqual(cancelled, []);
    await act(async () => {applyUiSettings({theater: 'off'}); await app!.waitUntilRenderFlush();});
    await waitFor(spriteRows, rows => rows.length === 0, {label: 'the band disappears when turned off'});
    assert.equal(output.lines.findIndex(line => line.includes('Line 41')), withPerch, 'the perch takes no timeline rows');
    assert.equal(output.backgroundColors.flat().includes(palette.surface), false);
  } finally {
    if (app) await act(async () => app!.unmount());
    input.destroy(); output.destroy(); applyUiSettings(previous);
  }
});
