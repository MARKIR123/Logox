import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {App} from '../src/tui/app.js';
import {palette} from '../src/tui/appearance/theme.js';
import {stageFacts} from '../src/tui/theater/facts.js';
import {theaterRows} from '../src/tui/theater/layout.js';
import {theaterUsesSixel} from '../src/tui/theater/use-theater.js';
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

test('the strip folds for narrow, short, idle-auto and disabled configurations', () => {
  const base = {setting: 'auto', screenRows: 34, cols: 90, rosterCols: 45, now: 10_000, active: true, full: false} as const;
  assert.equal(theaterRows(base), 8);
  assert.equal(theaterRows({...base, setting: 'off', full: true}), 0);
  assert.equal(theaterRows({...base, screenRows: 29}), 0);
  assert.equal(theaterRows({...base, cols: 44}), 0);
  assert.equal(theaterRows({...base, active: false, idleSince: 2001}), 8);
  assert.equal(theaterRows({...base, active: false, idleSince: 2000}), 0);
  assert.equal(theaterRows({...base, setting: 'always', active: false}), 8);
  assert.equal(theaterRows({...base, screenRows: 25, cols: 30, active: false, full: true}), 25);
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

test('the live app reserves eight rows, routes actor hits, toggles full theater and can turn the band off', async () => {
  const previous = uiSettings();
  applyUiSettings({theater: 'auto', theaterGraphics: 'halfblock', startPage: false});
  const store = new RuntimeStore(), sessionId = 'theater-app';
  const techne = {sessionId, ownerId: 'techne', activityId: 'techne-run'};
  for (let i = 0; i < 42; i++) store.message(sessionId, 'logox', 'user', `Line ${i.toString().padStart(2, '0')}`);
  store.activities.create({...techne, kind: 'actor', inputKind: 'director', title: 'Build', status: 'running', stage: '', detail: ''});
  store.message(sessionId, 'techne', 'assistant', 'Techne window');
  const input = new Input(), output = new TerminalScreen();
  output.columns = 100; output.rows = 36;
  const cancelled: string[] = [];
  let app: ReturnType<typeof renderTerminal> | undefined;
  const screen = () => output.lines.join('\n');
  const spriteRows = () => output.lines.flatMap((line, row) => line.includes('▀') ? [row] : []);
  const send = async (value: string) => {
    await act(async () => {input.write(value); await app!.waitUntilRenderFlush();});
    await app!.waitUntilRenderFlush();
  };
  try {
    await act(async () => {app = renderTerminal(<App stage store={store} sessionId={sessionId} onSubmit={async () => {}} onCancel={id => cancelled.push(id)} onClose={async () => {}}/>,
      {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    await app!.waitUntilRenderFlush();
    await waitFor(spriteRows, rows => rows.length > 0, {label: 'the half-block band'});
    const withStrip = output.lines.findIndex(line => line.includes('Line 41'));
    assert.ok(withStrip >= 0);
    const actorY = spriteRows().at(-1)!;
    const actorX = output.lines[actorY]!.lastIndexOf('▀'); // Techne is the rightmost visible actor.
    await send(`\x1b[<0;${actorX + 1};${actorY + 1}M\x1b[<0;${actorX + 1};${actorY + 1}m`);
    await waitFor(screen, text => text.includes('Techne window'), {label: 'the actor window'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the Logox window'});
    await send('\x19');
    await waitFor(screen, text => !text.includes('Line 41') && spriteRows().length > 0, {label: 'the full theater'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the theater closes on Esc'});
    assert.deepEqual(cancelled, []);
    await act(async () => {applyUiSettings({theater: 'off'}); await app!.waitUntilRenderFlush();});
    await waitFor(spriteRows, rows => rows.length === 0, {label: 'the band disappears when turned off'});
    assert.equal(output.lines.findIndex(line => line.includes('Line 41')) - withStrip, 8);
    assert.equal(output.backgroundColors.flat().includes(palette.surface), false);
  } finally {
    if (app) await act(async () => app!.unmount());
    input.destroy(); output.destroy(); applyUiSettings(previous);
  }
});
