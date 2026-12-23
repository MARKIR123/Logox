import test from 'node:test';
import assert from 'node:assert/strict';
import {act} from 'react';
import {PassThrough} from 'node:stream';
import {activeTheme, activeThemeFamily, setActiveTheme} from '../src/config/theme-palette.js';
import {uiSettings, applyUiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref() {}
  unref() {}
}

test('the visible start session accepts a click, not a click through a draft or menu', async () => {
  const input = new Input(), output = new TerminalScreen(), store = new RuntimeStore();
  output.columns = 120; output.rows = 34;
  const old = uiSettings(), family = activeThemeFamily(), name = activeTheme();
  const opened: string[] = [];
  const recent = ['First project', 'Second project', 'Third project'].map((title, index) => ({title, sessionId: `ss${index}`, status: '', when: 'Yesterday'}));
  store.system({id: 'welcome', sessionId: 's', ownerId: 'logox', text: 'Welcome', time: Date.now(), presentation: 'welcome'});
  let app: ReturnType<typeof renderTerminal> | undefined;
  const send = async (value: string) => {
    await act(async () => {input.write(value);}); await app!.waitUntilRenderFlush();
  };
  try {
    applyUiSettings({startPage: true, theater: 'off'});
    setActiveTheme('moonlight', 'retro-modern');
    await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId="s"
      startRecent={recent} openRecent={async id => {opened.push(id);}} onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
      {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
    await app!.waitUntilRenderFlush();
    const y = await waitFor(() => output.lines.findIndex(row => row.includes('Second project')), y => y >= 0, {label: 'visible recent sessions'});
    const visible = () => output.text.lastIndexOf('\x1b[?25h') > output.text.lastIndexOf('\x1b[?25l');
    const anchor = output.cursorPosition;
    const under = () => output.lines[anchor.y]?.[anchor.x];
    assert.equal(visible(), false, 'no native cursor flashes across the sea');
    assert.equal(under(), '█');
    const before = output.text.length;
    await waitFor(() => output.text.length, size => size > before, {label: 'next animation tick'});
    assert.deepEqual(output.cursorPosition, anchor);
    assert.doesNotMatch(output.text.slice(before), /\x1b\[\?25[hl]/);
    await send('中文');
    assert.equal(under(), '中');
    assert.deepEqual(output.cursorPosition, {...anchor, x: anchor.x + 4}, 'the input method opens where the letters go');
    // The sea goes on behind a draft, and still no native cursor flashes across it.
    const sea = () => output.backgroundColors.slice(0, anchor.y - 1).map(row => row.join()).join();
    const then = sea(), writing = output.text.length;
    await waitFor(sea, now => now !== then, {label: 'the sea moves while a draft is written'});
    assert.doesNotMatch(output.text.slice(writing), /\x1b\[\?25[hl]/);
    assert.equal(visible(), false); assert.ok(output.lines[anchor.y]?.includes('中文█'));
    // Inside the text the caret stands on a letter, so there the real cursor shows it.
    await send('\x1b[D'); assert.equal(visible(), true); await send('\x1b[C');
    await send('\x15');
    assert.equal(under(), '█');
    assert.equal(visible(), false);
    await send('\x1b[O');
    assert.equal(under(), ' ');
    assert.equal(visible(), true);
    await act(async () => {applyUiSettings({cursor: 'Bar |'});});
    await send('\x1b[I');
    assert.equal(under(), '▏');
    assert.equal(visible(), false);
    const x = output.lines[y]!.indexOf('Second project') + 2;
    const click = `\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`;
    await send(click);
    assert.deepEqual(opened, ['ss1']);
    await send('/'); await send(click);
    assert.deepEqual(opened, ['ss1']);
    // Enter with nothing typed opens the marked session, arrows move the mark and stop at both ends; a draft takes the keys back.
    await send('\x15'); opened.length = 0;
    await send('\r'); await send('\x1b[B'); await send('\r'); await send('\x1b[B'); await send('\x1b[B'); await send('\r');
    assert.deepEqual(opened, ['ss0', 'ss1', 'ss2']);
    assert.match(output.lines[y + 1]!, /❯.*Third project/);
    await send('hi'); await send('\r');
    assert.equal(opened.length, 3);
    await send('\x15');
    // The hand and the arrows move one choice, and Enter opens the row that is lit.
    const move = (row: number, column = x) => send(`\x1b[<35;${column};${row + 1}M`);
    const lit = () => recent.filter(item => output.lines.some(line => line.includes('❯') && line.includes(item.title))).map(item => item.sessionId);
    const enter = async () => {opened.length = 0; await send('\r'); return opened.join();};
    await move(y); assert.deepEqual(lit(), ['ss1']); assert.equal(await enter(), 'ss1', 'hover, then Enter');
    await send('\x1b[B'); assert.deepEqual(lit(), ['ss2'], 'the arrow goes on from the hovered row'); assert.equal(await enter(), 'ss2');
    await send('\x1b[A'); await send('\x1b[A'); assert.deepEqual(lit(), ['ss0'], 'a resting hand does not hold the light'); assert.equal(await enter(), 'ss0');
    await move(y, x + 1); await move(1); assert.deepEqual(lit(), ['ss1'], 'leaving the list keeps the choice'); assert.equal(await enter(), 'ss1');
    opened.length = 0; await send('\x1b[B\r'); assert.equal(opened.join(), 'ss2', 'both keys in one read');
    // A smaller window shows fewer rows: the keys stay among those, and with none left Enter still goes back to the last session.
    const seen = new Set<number>();
    for (let rows = 30; rows >= 14; rows--) {
      await act(async () => {output.resize(120, rows);}); await app!.waitUntilRenderFlush();
      const shown = recent.filter(item => output.lines.some(line => line.includes(item.title))).map(item => item.sessionId);
      if (seen.has(shown.length)) continue;
      seen.add(shown.length);
      for (const key of ['', '\x1b[B', '\x1b[B', '\x1b[B', '\x1b[A']) {
        if (key) await send(key);
        const now = lit(); assert.equal(now.length, shown.length ? 1 : 0, `${rows} rows`);
        assert.equal(await enter(), now[0] ?? 'ss0', `${rows} rows`);
      }
    }
    assert.ok(seen.has(0) && seen.has(3) && (seen.has(1) || seen.has(2)), [...seen].join());
    await act(async () => {output.resize(120, 34);}); await app!.waitUntilRenderFlush();
    await act(async () => {output.resize(26, 32);});
    await app!.waitUntilRenderFlush();
    assert.ok(output.lines.some(line => line.includes('Welcome')), 'a narrow Retro start falls back to the welcome text');
    await act(async () => {output.resize(100, 34);});
    await app!.waitUntilRenderFlush();
    assert.equal(visible(), false);
    await act(async () => {app!.unmount(); await app!.waitUntilExit();});
    app = undefined;
    assert.equal(visible(), true, 'teardown always restores a visible cursor');
  } finally {
    if (app) await act(async () => {app!.unmount(); await app!.waitUntilExit();});
    input.destroy(); output.destroy(); applyUiSettings(old); setActiveTheme(name, family);
  }
});

test('without a sea a draft keeps the real cursor, also while the critters move', async () => {
  const old = uiSettings(), family = activeThemeFamily(), name = activeTheme();
  const pages = [{theme: 'logox-dark', family: 'classic', startPage: true}, {theme: 'moonlight', family: 'retro-modern', startPage: false}] as const;
  try {
    for (const page of pages) {
      const input = new Input(), output = new TerminalScreen(), store = new RuntimeStore();
      output.columns = 120; output.rows = 34;
      applyUiSettings({startPage: page.startPage, theater: 'always', theaterGraphics: 'halfblock'}); setActiveTheme(page.theme, page.family);
      store.system({id: 'welcome', sessionId: 's', ownerId: 'logox', text: 'Welcome', time: Date.now(), presentation: 'welcome'});
      let app!: ReturnType<typeof renderTerminal>;
      const send = async (value: string) => {await act(async () => {input.write(value);}); await app.waitUntilRenderFlush();};
      const visible = () => output.text.lastIndexOf('\x1b[?25h') > output.text.lastIndexOf('\x1b[?25l');
      const tick = async () => {const before = output.text.length; await waitFor(() => output.text.length, size => size > before, {label: 'the critters move'});};
      try {
        await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId="s" onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
          {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
        await app.waitUntilRenderFlush();
        await waitFor(visible, shown => !shown, {label: 'an empty composer draws its caret'});
        await send('hi'); await tick(); await tick();
        assert.equal(visible(), true, page.theme);
      } finally {await act(async () => {app.unmount(); await app.waitUntilExit();}); input.destroy(); output.destroy();}
    }
  } finally {applyUiSettings(old); setActiveTheme(name, family);}
});
