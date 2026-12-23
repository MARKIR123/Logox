import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {act} from 'react';
import {CommandSurfaces} from '../src/commands/surfaces.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {ThemeFamily} from '../src/config/theme-palette.js';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {App} from '../src/tui/app.js';
import {APPROVAL_SETTLE_MS} from '../src/tui/interactions/approval-view.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
const TAB = '\t', DOWN = '\x1b[B', ESC = '\x1b';

/** The app with one request waiting; `row()` is the line the caret stands on, undefined while there is none. */
async function stand(theme: string, family: ThemeFamily, open: (store: RuntimeStore) => void, run: (it: {
  key(value: string): Promise<void>; row(): string | undefined; refresh(): Promise<void>; surfaces: CommandSurfaces; shows(text: string): Promise<void>;
}) => Promise<void>): Promise<void> {
  const old = uiSettings(), name = activeTheme(), was = activeThemeFamily(), colours = {...palette};
  const input = new Input(), output = new TerminalScreen(), store = new RuntimeStore(), surfaces = new CommandSurfaces(() => {});
  output.columns = 100; output.rows = 34;
  let app: ReturnType<typeof renderTerminal> | undefined, ticks = 0;
  try {
    applyUiSettings({theater: 'off'}); applyThemePreset(theme, family);
    await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId="s" surfaces={surfaces}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
      {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
    const settle = async () => {await app!.waitUntilRenderFlush();};
    const screen = () => output.lines.join('\n').replaceAll('▄', ' ');
    await settle();
    await act(async () => {open(store);}); await settle();
    await run({surfaces,
      key: async value => {await act(async () => {input.write(value);}); await settle();},
      row: () => output.text.lastIndexOf('\x1b[?25h') > output.text.lastIndexOf('\x1b[?25l') ? (output.lines[output.cursorPosition.y] ?? '').replaceAll('▄', ' ') : undefined,
      // Anything that draws the app again, as a running round does all the time.
      refresh: async () => {await act(async () => {store.system({id: 'tick' + ++ticks, sessionId: 's', ownerId: 'logox', text: 'tick ' + ticks, time: Date.now()});}); await settle();},
      shows: async text => {await waitFor(async () => {await act(async () => {}); await settle(); return screen();}, value => value.includes(text), {label: text});},
    });
  } finally {
    if (app) await act(async () => {app!.unmount(); await app!.waitUntilExit();});
    input.destroy(); output.destroy(); store.interactions.close(); applyUiSettings(old); setActiveTheme(name, was); applyTheme(colours);
  }
}

const ask = (store: RuntimeStore) => {store.interactions.open({sessionId: 's', activityId: 'ask', ownerId: 'logox', kind: 'question', title: 'Light',
  questions: [{id: 'light', header: 'Light', question: 'Which light?', options: [{id: 'a', label: 'Moonlight', description: 'night'}, {id: 'b', label: 'Morning', description: 'dawn'}]}]});};
const permit = (store: RuntimeStore) => {store.interactions.open({kind: 'permission', sessionId: 's', activityId: 'a', ownerId: 'logox', title: 'Allow shell?', tool: 'shell',
  arguments: {command: 'npm test'}, reason: 'not yet authorized', mode: 'default'});};

for (const [theme, family] of [['moonlight', 'retro-modern'], ['logox-dark', 'classic']] as const) {
  test(`${family}: a question shows the caret only on the line being typed in, and a page opened over it shows none`, {timeout: 30000}, () =>
    stand(theme, family, ask, async ({key, row, refresh, surfaces, shows}) => {
      await shows('Which light?');
      assert.match(row() ?? '', /^❯/, 'the composer has the keys');
      await key(TAB); await refresh();
      assert.equal(row(), undefined, 'a choice is not a place to type');
      await key(DOWN); await refresh();
      assert.equal(row(), undefined, 'nor is the next one');
      await act(async () => {surfaces.openResult('Report', 'All is well.');}); await shows('All is well.'); await refresh();
      assert.equal(row(), undefined, 'a page opened over the question');
      await act(async () => {surfaces.cancel();}); await shows('Which light?'); await refresh();
      assert.equal(row(), undefined);
      await key(DOWN); await key('dusk'); await refresh();
      assert.match(row() ?? '', /dusk/, 'the answer being typed keeps the caret while the app redraws');
      await key(TAB); await refresh();
      assert.match(row() ?? '', /^❯/, 'back in the composer');
      await act(async () => {surfaces.openResult('Report', 'All is well.');}); await shows('All is well.'); await refresh();
      assert.equal(row(), undefined, 'a page opened from the composer');
    }));
  test(`${family}: a permission request shows the caret only while its note is typed`, {timeout: 30000}, () =>
    stand(theme, family, permit, async ({key, row, refresh, shows}) => {
      await shows('Allow once'); await refresh();
      assert.equal(row(), undefined, 'the request took the keys');
      await key(TAB); await key(DOWN); await refresh();
      assert.equal(row(), undefined);
      // A letter that decides is only heard once the request has been on screen for a moment.
      await delay(APPROVAL_SETTLE_MS + 10);
      await key('n'); await key('too slow'); await refresh();
      if (family === 'retro-modern') assert.match(row() ?? '', /too slow/, 'the note');
      await key(ESC); await waitFor(async () => {await refresh(); return row();}, value => value === undefined, {label: 'no caret back on the choices'});
    }));
}

test('retro: a question nobody has gone over to marks no choice', {timeout: 30000}, () =>
  stand('morning', 'retro-modern', ask, async ({key, shows}) => {
    await shows('Tab answer here');
    await key(TAB); await shows('❯ Moonlight');
  }));
