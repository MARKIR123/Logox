import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import chalk from 'chalk';
import {act} from 'react';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdir, mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {loadUiPreferences} from '../src/commands/pages.js';
import {activeTheme, activeThemeFamily, palette, applyTheme} from '../src/config/theme-palette.js';
import {applyUiSettings, defaultUiSettings, themeBackgroundEnabled} from '../src/config/ui-settings.js';
import {userLabel, setUserLabel} from '../src/config/user-profile.js';
import {waitFor} from './wait-for.js';
import {ApplicationStage} from '../src/tui/application.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {settingsEntries} from '../src/tui/panels/settings-layout.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
afterEach(() => {applyUiSettings(defaultUiSettings);});

async function fixture(columns = 100, rows = 30, preferences?: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), 'logox-settings-app-'));
  if (preferences) {await mkdir(join(root, '.logox'), {recursive: true}); await writeFile(join(root, '.logox', 'ui-preferences.json'), JSON.stringify({version: 1, ...preferences}));}
  const oldTheme = {...palette};
  const config = await loadConfig(root, {permissions: {mode: 'default'}, provider: {model: 'test-model', context_window: 8192}}, {}, root, root);
  let calls = 0;
  const app = await createApplication({cwd: root, config, env: {}, resourceOptions: {home: root, boundary: root}, authPath: join(root, 'auth.json'),
    fetcher: async () => {throw new Error('No network request is allowed for settings');},
    provider: {respond: async () => {calls++; throw new Error('No model call is allowed for settings');}}});
  const input = new Input(), output = new TerminalScreen(); output.columns = columns; output.rows = rows;
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdin: input, stdout: output, stderr: output,
    interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const settle = async () => {
    for (let round = 0; round < 200; round++) {
      const surface = app.surfaces.getSnapshot();
      if (surface?.kind !== 'settings' || !surface.saving) return;
      await delay(10);
    }
    throw new Error('Settings save did not settle');
  };
  const key = async (text: string) => {await act(async () => {input.write(text); await delay(text === '\x1b' ? 40 : 5); await settle();}); await flush();};
  await flush();
  return {app, root, key, flush, text: () => output.lines.join('\n'), lines: () => output.lines, output, uiPath: join(root, '.logox', 'ui-preferences.json'),
    get calls() {return calls;},
    open: async (command = '/settings') => {await act(async () => {await app.submit(command);}); await flush();},
    click: async (x: number, y: number) => {await key(`\x1b[<0;${x + 1};${y + 1}M`); await key(`\x1b[<0;${x + 1};${y + 1}m`);},
    close: async () => {
      try {await act(async () => {instance.unmount(); await app.close();}); await instance.waitUntilExit();}
      finally {input.destroy(); output.destroy(); applyTheme(oldTheme); setUserLabel(undefined); await rm(root, {recursive: true, force: true});}
    },
  };
}
test('a fresh home opens Moonlight without a write; explicit Classic survives settings changes and restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-style-'));
  const path = join(root, '.logox', 'ui-preferences.json');
  try {
    const ui = await loadUiPreferences(root, undefined, false);
    assert.deepEqual([ui.get().themeFamily, activeThemeFamily(), activeTheme()], ['retro-modern', 'retro-modern', 'moonlight']);
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    await ui.save({themeFamily: 'classic', theme: 'tokyo-night'});
    const saved = await readFile(path, 'utf8');
    const reopened = await loadUiPreferences(root, undefined, false);
    assert.deepEqual([activeThemeFamily(), activeTheme()], ['classic', 'tokyo-night']);
    assert.equal(await readFile(path, 'utf8'), saved);
    await reopened.save({cursor: 'Bar |'});
    assert.equal((await loadUiPreferences(root, undefined, false)).get().themeFamily, 'classic');
    await writeFile(path, JSON.stringify({cursor: 'Bar |'}));
    await loadUiPreferences(root, undefined, false);
    assert.deepEqual([activeThemeFamily(), activeTheme()], ['retro-modern', 'moonlight']);
  } finally {await rm(root, {recursive: true, force: true});}
});

test('a Classic moonlight user file never shadows Retro Modern, including background and restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-themes-'));
  try {
    const dir = join(root, '.logox', 'themes'); await mkdir(dir, {recursive: true});
    await writeFile(join(dir, 'moonlight.json'), JSON.stringify({base: 'tokyo-night'}));
    await writeFile(join(root, '.logox', 'ui-preferences.json'), JSON.stringify({theme: 'moonlight', themeBackgrounds: {moonlight: false}}));
    const ui = await loadUiPreferences(root, undefined, false);
    const classic = {...palette}; assert.equal(activeThemeFamily(), 'classic');
    await ui.save({themeFamily: 'retro-modern'});
    await loadUiPreferences(root, undefined, false);
    assert.equal(activeThemeFamily(), 'retro-modern'); assert.notDeepEqual({...palette}, classic);
    assert.equal(themeBackgroundEnabled('moonlight', palette.bg), true);
    await ui.save({themeBackgrounds: {moonlight: true, 'retro-modern/moonlight': false}});
    assert.equal(themeBackgroundEnabled('moonlight', palette.bg), false);
    await ui.save({themeFamily: 'classic'});
    await loadUiPreferences(root, undefined, false);
    assert.equal(themeBackgroundEnabled('moonlight', palette.bg), true); assert.deepEqual({...palette}, classic);
  } finally {await rm(root, {recursive: true, force: true});}
});

const down = (count: number) => '\x1b[B'.repeat(count);

test('Appearance keeps independent palettes and restores nested previews before discarding the family', async () => {
  const f = await fixture(100, 30, {theme: 'tokyo-night'});
  try {
    const classic = {...palette};
    await f.open();
    assert.match(f.text(), /Style +.*Classic/);
    await f.key(down(1)); await f.key('\x1b[C');
    assert.match(f.text(), /Retro Modern/); assert.match(f.text(), /Theme +moonlight/);
    const moon = {...palette}; assert.notDeepEqual(moon, classic);
    await f.key('\x1b[A'); await f.key('\r');
    const nested = f.app.surfaces.getSnapshot();
    assert.ok(nested?.kind === 'settings' && nested.theme);
    assert.deepEqual(nested.theme.themes.map(t => t.name), ['moonlight', 'morning']);
    await f.key(down(1)); const morning = {...palette}; assert.notDeepEqual(morning, moon);
    await f.key('\x1b'); assert.deepEqual({...palette}, moon);
    await f.key('\x1b'); await f.key('y'); assert.deepEqual({...palette}, classic);
    assert.equal(JSON.parse(await readFile(f.uiPath, 'utf8')).themeFamily, undefined);
    await f.open(); await f.key(down(1)); await f.key('\x1b[C'); await f.key('\x13');
    assert.deepEqual({...palette}, moon);
    await f.open('/theme'); await f.key(down(1)); await f.key('\r');
    await waitFor(() => f.app.surfaces.getSnapshot(), value => value === null, {timeoutMs: 5000, label: 'saving morning'});
    for (const expected of [classic, morning]) {
      await f.open(); await f.key(down(1)); await f.key('\r'); await f.key('\x13');
      assert.deepEqual({...palette}, expected);
    }
    const saved = JSON.parse(await readFile(f.uiPath, 'utf8'));
    assert.equal(saved.theme, 'tokyo-night'); assert.equal(saved.themeFamily, 'retro-modern');
  } finally {await f.close();}
});

test('/settings and its legacy alias open the data-driven page, the old two-tab page is gone', async () => {
  const f = await fixture();
  try {
    for (const command of ['/settings', '/animations']) {
      await f.open(command);
      const surface = f.app.surfaces.getSnapshot(); assert.equal(surface?.kind, 'settings');
      assert.ok(surface?.kind === 'settings' && surface.items.length === 26 && surface.pages.map(page => page.id).join() === 'theme,providers,statusbar,permissions,models,shortcuts');
      assert.deepEqual(surface.items.filter(item => item.key.startsWith('theater'))
        .map(({key, group, value, options}) => [key, group, value, options]), [
        ['theater', 'appearance', 'always', ['auto', 'always', 'off']], ['theaterGraphics', 'appearance', 'auto', ['auto', 'sixel', 'halfblock']],
        ['theaterSize', 'appearance', 'small', ['small', 'medium', 'large']],
        ['theaterShadow', 'appearance', 'light', ['off', 'light', 'medium']],
      ]);
      assert.match(f.text(), /Settings/); assert.match(f.text(), /Theme +moonlight ›(?! •)/); assert.match(f.text(), /Style +.*Retro Modern/); assert.doesNotMatch(f.text(), /Theme preset:|Cursor style:|UI animations/);
      await f.key('\x1b'); assert.equal(f.app.surfaces.getSnapshot(), null);
    }
    assert.equal(f.calls, 0);
  } finally {await f.close();}
});

test('Permission mode and Your name save through the same stores as /permissions and /name, with a success receipt', async () => {
  const f = await fixture();
  try {
    await f.open();
    const surface = f.app.surfaces.getSnapshot();
    assert.ok(surface?.kind === 'settings');
    const entries = settingsEntries(surface.items, surface.pages, '');
    const modeRow = entries.findIndex(entry => entry.label === 'Permission mode');
    const nameRow = entries.findIndex(entry => entry.label === 'Your name');
    assert.ok(modeRow > nameRow && nameRow >= 0);
    await f.key(down(modeRow)); assert.match(f.text(), /❯ Permission mode/);
    await f.key('\x1b[C'); assert.match(f.text(), /‹ auto: rarely asks ›/); assert.equal(f.app.permissions.mode, 'default', 'a draft changes nothing until saved');
    await f.key('\x1b[A'.repeat(modeRow - nameRow)); assert.match(f.text(), /❯ Your name/);
    await f.key('\r'); await f.key('Ada'); await f.key('\r'); assert.match(f.text(), /Settings · 2 unsaved/);
    await f.key('\x13');
    assert.equal(f.app.surfaces.getSnapshot(), null, 'saving closes the page');
    assert.equal(f.app.permissions.mode, 'auto');
    assert.equal(userLabel(), 'Ada', 'the live timeline label follows');
    assert.equal(JSON.parse(await readFile(join(f.root, '.logox', 'user-profile.json'), 'utf8')).name, 'Ada');
    const receipts = f.app.store.getSnapshot().messages.filter(message => message.systemPresentation === 'status' && message.text === 'Settings saved');
    assert.equal(receipts.length, 1);
    await f.open(); await f.key(down(modeRow)); assert.match(f.text(), /❯ Permission mode +‹ auto: rarely asks › •/, 'reopening reads the saved mode');
    assert.equal(f.calls, 0);
  } finally {await f.close();}
});

test('/theme opens its own page in the application: previewing changes the palette, Esc restores it, Enter saves', async () => {
  const f = await fixture();
  try {
    const original = {...palette};
    await f.open('/theme');
    const surface = f.app.surfaces.getSnapshot(); assert.ok(surface?.kind === 'theme' && surface.current === 'moonlight' && surface.themes.length === 2);
    await f.key('\x1b[B'); assert.notDeepEqual({...palette}, original);
    await f.key('\x1b'); assert.equal(f.app.surfaces.getSnapshot(), null); assert.deepEqual({...palette}, original);
    await assert.rejects(readFile(f.uiPath, 'utf8'), {code: 'ENOENT'});
    await f.open('/theme'); await f.key('\x1b[B'); const previewed = {...palette};
    await f.key('\r');
    await waitFor(() => f.app.surfaces.getSnapshot(), value => value === null, {timeoutMs: 5000, label: 'the page closes after saving'});
    assert.deepEqual({...palette}, previewed); assert.equal(JSON.parse(await readFile(f.uiPath, 'utf8')).retroTheme, 'morning');
    assert.ok(f.app.store.getSnapshot().messages.some(message => /^Theme set to /.test(message.text)), 'a status receipt follows');
  } finally {await f.close();}
});

test('the Theme row opens /theme over the settings: it previews live, Esc restores and returns, Enter saves and returns', async () => {
  const f = await fixture();
  try {
    const original = {...palette};
    await f.open();
    await f.key('\r');
    const open = f.app.surfaces.getSnapshot();
    assert.ok(open?.kind === 'settings' && open.theme, 'the theme page sits over the settings'); assert.match(f.text(), /Theme · current/);
    await f.key('\x1b[B');
    assert.notDeepEqual({...palette}, original, 'moving the highlight previewed the theme on the whole palette'); assert.match(f.text(), /Theme · previewing /);
    await assert.rejects(readFile(f.uiPath, 'utf8'), {code: 'ENOENT'}, 'previewing writes nothing');
    await f.key('\x1b');
    const back = f.app.surfaces.getSnapshot(); assert.ok(back?.kind === 'settings' && !back.theme, 'Esc returns to the settings'); assert.match(f.text(), /Settings/);
    assert.deepEqual({...palette}, original, 'Esc put every token back');
    await f.key('\r'); await f.key('\x1b[B'); const previewed = {...palette};
    await f.key('\r');
    const saved = await waitFor(() => f.app.surfaces.getSnapshot(), surface => surface?.kind === 'settings' && !surface.theme, {timeoutMs: 5000, label: 'choosing returns to the settings'});
    await f.flush();
    assert.equal(saved?.kind, 'settings');
    assert.deepEqual({...palette}, previewed);
    const name = JSON.parse(await readFile(f.uiPath, 'utf8')).retroTheme as string;
    assert.equal(name, 'morning'); assert.match(f.text(), new RegExp('Theme +' + name + ' › •'), 'the Theme row shows the new theme');
    await f.key('\x1b'); assert.equal(f.app.surfaces.getSnapshot(), null); assert.deepEqual({...palette}, previewed, 'discarding the settings keeps a saved theme');
  } finally {await f.close();}
});

test('Theme Back restores the preview and leaves parent drafts intact', async () => {
  const f = await fixture();
  try {
    const original = {...palette};
    await f.open();
    await f.key(down(3)); await f.key(' '); await f.key('\x1b[H'); await f.key('\r');
    await f.key(down(1));
    await f.key('\x1b[D');
    assert.match(f.text(), /Theme · previewing /);
    assert.notDeepEqual({...palette}, original);
    const header = f.lines().findIndex(line => line.includes('◀ Settings'));
    assert.ok(header >= 0);
    await f.click(f.lines()[header]!.indexOf('Settings'), header);
    assert.deepEqual({...palette}, original);
    assert.match(f.text(), /Settings · 1 unsaved/);
    assert.match(f.text(), /Animations +\[ \] Off \*/);
    await f.key('\r'); await f.key(down(1));
    assert.notDeepEqual({...palette}, original);
    await f.click(f.lines()[header]!.indexOf('×'), header);
    assert.deepEqual({...palette}, original);
    assert.match(f.text(), /Discard 1 unsaved change/);
    await f.key('y');
    assert.equal(f.app.surfaces.getSnapshot(), null);
  } finally {await f.close();}
});

/** Selects the n-th Pages row (End goes to the last one) and opens it with Enter. */
const openPage = async (f: Awaited<ReturnType<typeof fixture>>, index: number) => {
  await f.key('\x1b[F'); if (index < 3) await f.key('\x1b[A'.repeat(3 - index)); await f.key('\r');
};

test('every Pages row opens its sub-page and Esc returns to the settings', async () => {
  const f = await fixture();
  try {
    await f.open();
    const expectations: [string, RegExp][] = [
      ['Status bar', /Style:/], ['Permissions', /Mode +❯ default +auto +creative/], ['Models & pricing', /No providers configured|anthropic|\(\d+\)|Source/], ['Shortcuts', /Composer/],
    ];
    for (const [index, [label, pattern]] of expectations.entries()) {
      await openPage(f, index);
      const surface = f.app.surfaces.getSnapshot(); assert.ok(surface?.kind === 'settings' && surface.sub, label + ' opened a sub-page');
      assert.match(f.text(), /◀ Settings.*×/);
      assert.match(f.text(), pattern, label); assert.doesNotMatch(f.text(), /Appearance · /);
      await f.key('\x1b');
      const back = f.app.surfaces.getSnapshot(); assert.ok(back?.kind === 'settings' && !back.sub, label + ' returned');
      assert.match(f.text(), /Settings/); assert.match(f.text(), new RegExp('❯ ' + label.replace('&', "&") + ''));
    }
    await openPage(f, 3);
    assert.match(f.text(), /Ctrl\+T/); assert.match(f.text(), /rebinding/i);
    const header = f.lines().findIndex(line => line.includes('◀ Settings'));
    await f.click(f.lines()[header]!.indexOf('◀ Settings'), header);
    assert.match(f.text(), /❯ Shortcuts/);
    await openPage(f, 3);
    await f.click(f.lines()[header]!.indexOf('×'), header);
    assert.equal(f.app.surfaces.getSnapshot(), null, '× closes the clean settings page too');
  } finally {await f.close();}
});

test('the permissions sub-page edits the same mode as /permissions and returns afterwards', async () => {
  const f = await fixture();
  try {
    await f.open();
    await openPage(f, 1);
    assert.match(f.text(), /Mode +❯ default +auto +creative/);
    await f.key('\x1b[C'); assert.match(f.text(), /unsaved/); await f.key('\r');
    await waitFor(async () => f.app.permissions.mode, mode => mode === 'auto', {label: 'mode saved'}); await f.flush();
    const surface = f.app.surfaces.getSnapshot(); assert.ok(surface?.kind === 'settings' && !surface.sub, 'saving a sub-page mode returns to the settings');
  } finally {await f.close();}
});

test('a failed save keeps the page, the drafts and shows the error; fixing the cause lets Ctrl+S retry', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'blocker'), 'x');
    await f.open();
    await f.key(down(2) + '\x1b[C');
    await act(async () => {await import('node:fs/promises').then(fs => fs.mkdir(join(f.root, '.logox'), {recursive: true}));});
    await writeFile(f.uiPath, '{broken');
    await f.key('\x13');
    const failed = f.app.surfaces.getSnapshot(); assert.ok(failed?.kind === 'settings' && failed.error, 'the surface carries the error');
    assert.match(f.text(), /Cursor was not saved/); assert.match(f.text(), /1 unsaved/);
    assert.ok(f.app.store.getSnapshot().messages.some(message => message.systemEventKind === 'command_error' && /Cursor was not saved/.test(message.text)), 'the notification line gets the error');
    assert.equal(await readFile(f.uiPath, 'utf8'), '{broken', 'the original file is preserved');
    await writeFile(f.uiPath, JSON.stringify({version: 1, theme: 'logox-dark', cursor: 'Block █'}));
    await f.key('\x13');
    assert.equal(f.app.surfaces.getSnapshot(), null);
    assert.equal(JSON.parse(await readFile(f.uiPath, 'utf8')).cursor, 'Underline _');
  } finally {await f.close();}
});

test('Start page: the welcome splash shows by default and plain text replaces it when turned off', async () => {
  const on = await fixture(100, 30, {themeFamily: 'classic'});
  try {assert.match(on.text(), /A persistent workspace for LLMs/); assert.match(on.text(), /Session /);} finally {await on.close();}
  const off = await fixture(100, 30, {startPage: false});
  try {
    const welcome = off.lines().slice(0, 15).join('\n');
    assert.doesNotMatch(welcome, /A persistent workspace for LLMs/);
    assert.doesNotMatch(welcome, /[█▀▄]{4}/);
    assert.match(off.text(), /Session /, 'the welcome text is still there');
  } finally {await off.close();}
});

test('Tagline rotation and Emblem size reach the splash', async () => {
  const day = await fixture(100, 30, {themeFamily: 'classic', tagline: 'rotate'});
  try {
    const today = new Date(), index = Math.floor(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) / 86_400_000);
    const {TAGLINES} = await import('../src/tui/appearance/emblem.js');
    assert.ok(day.text().includes(TAGLINES[index % TAGLINES.length]!), 'the splash shows today\'s tagline');
  } finally {await day.close();}
});

test('Enter key: newline mode keeps Enter in the composer and Ctrl+S sends the whole draft', async () => {
  const f = await fixture(100, 30, {enterKey: 'newline'});
  try {
    const sent = () => f.app.store.getSnapshot().messages.filter(message => message.role === 'user').map(message => message.text);
    await f.key('hi'); await f.key('\r'); await f.key('yo');
    assert.deepEqual(sent(), [], 'Enter only added a line');
    assert.match(f.text(), /Enter newline · Ctrl\+S send/);
    await f.key('\x13');
    await act(async () => {await waitFor(sent, entries => entries.length > 0, {label: 'submitted draft reaches the conversation'});});
    await f.flush();
    assert.deepEqual(sent(), ['hi\nyo'], 'Ctrl+S sent the two-line draft');
  } finally {await f.close();}
});

test('Enter key: the default still sends with Enter and breaks a line with Ctrl+J', async () => {
  const f = await fixture();
  try {
    const sent = () => f.app.store.getSnapshot().messages.filter(message => message.role === 'user').map(message => message.text);
    await f.key('a'); await f.key('\n'); await f.key('b'); await f.key('\r');
    await act(async () => {await waitFor(sent, entries => entries.length > 0, {label: 'submitted draft reaches the conversation'});});
    await f.flush();
    assert.deepEqual(sent(), ['a\nb']);
  } finally {await f.close();}
});

test('Theme background: live toggle in /theme paints the canvas, Esc restores transparency, Enter saves per-theme', async () => {
  const previousLevel = chalk.level;
  chalk.level = 3;
  const f = await fixture(100, 30, {themeFamily: 'classic'});
  const original = await readFile(f.uiPath, 'utf8');
  try {
    assert.equal(f.output.backgroundColors[0]?.[0], undefined, 'dark theme starts transparent');
    await f.open('/theme');
    assert.match(f.text(), /b background: off/);
    await f.key('b');
    assert.match(f.text(), /b background: on/);
    assert.equal(f.output.backgroundColors[0]?.[0], palette.bg.toLowerCase(), 'toggling b on dark theme paints the canvas live');
    await f.key('\x1b');
    assert.equal(f.app.surfaces.getSnapshot(), null);
    assert.equal(f.output.backgroundColors[0]?.[0], undefined, 'Esc restores the canvas back to transparent');
    assert.equal(await readFile(f.uiPath, 'utf8'), original, 'Esc writes nothing');

    await f.open('/theme');
    assert.match(f.text(), /b background: off/, 'reopening reflects restored state');
    await f.key('b');
    assert.equal(f.output.backgroundColors[0]?.[0], palette.bg.toLowerCase());
    await f.key('\r');
    await waitFor(() => f.app.surfaces.getSnapshot(), value => value === null, {timeoutMs: 5000, label: 'the page closes after saving'});
    assert.equal(f.output.backgroundColors[0]?.[0], palette.bg.toLowerCase(), 'saved background fill stays painted');
    assert.deepEqual(JSON.parse(await readFile(f.uiPath, 'utf8')).themeBackgrounds, {'logox-dark': true});
  } finally {
    await f.close();
    chalk.level = previousLevel;
  }
});
