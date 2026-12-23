import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import chalk from 'chalk';
import {act} from 'react';
import stringWidth from 'string-width';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {applyUiSettings, uiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {App} from '../src/tui/app.js';
import {retroEditor} from '../src/tui/retro/editor.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {CoveredScreen} from '../src/tui/terminal/plane-backdrop.js';
import {TerminalScreen} from './terminal-screen.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref() {}
  unref() {}
}
/** Keeps the emptiest screen anybody could have seen. */
class Watched extends TerminalScreen {
  worst = 0;
  override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
    const parts = chunk.toString().split(/(?<=\x1b\[\?2026l)/);
    for (const part of parts) {
      super._write(Buffer.from(part), encoding, () => {});
      this.worst = Math.max(this.worst, this.backgroundColors.slice(0, this.rows - 8).filter((row, y) => !this.lines[y] && new Set(row).size < 2).length);
    }
    done();
  }
}
const level = chalk.level;
const before = {name: activeTheme(), family: activeThemeFamily(), ui: uiSettings()};
beforeEach(() => {chalk.level = 3; applyThemePreset('moonlight', 'retro-modern'); setActiveTheme('moonlight', 'retro-modern'); applyUiSettings({theater: 'off'});});
afterEach(() => {chalk.level = level; applyUiSettings(before.ui); setActiveTheme(before.name, before.family); applyTheme();});

test('every size keeps the words, the keys and the header apart, and a line never wider than is easy to read', () => {
  for (let width = 1; width <= 240; width += width < 90 ? 1 : 13) for (let height = 1; height <= 60; height += height < 24 ? 1 : 9) {
    const g = retroEditor.layout(width, height), at = `${width}x${height}`;
    assert.ok(g.columns >= 1 && g.columns <= 100 && g.bodyHeight >= 1, at);
    assert.ok(g.padding + g.columns <= Math.max(1, width), at);
    assert.ok(g.bodyY + g.bodyHeight <= height, at);
    for (const hit of [g.sendHit, g.collapseHit]) if (hit) {
      assert.ok(hit.y >= g.bodyY + g.bodyHeight && hit.y < height, at);
      assert.ok(hit.x >= 0 && hit.x + hit.width <= width, at);
    }
    if (height >= 5 && width >= 30) assert.ok(g.sendHit && g.collapseHit, at);
  }
});

test('the composer opens over the whole screen as glass: no empty frame, the conversation behind it, words and controls where they are clicked', async () => {
  const input = new Input(), output = new Watched(), store = new RuntimeStore(), sent: string[] = [];
  output.columns = 120; output.rows = 34;
  for (let i = 0; i < 12; i++) store.message('s', 'logox', i % 2 ? 'assistant' : 'user', `Line ${i} of a conversation that fills the screen.\n\nIt has \`code\` too.`, i % 2 ? {} : {inputKind: 'human'});
  let app!: ReturnType<typeof renderTerminal>;
  const settle = () => act(async () => {await app.waitUntilRenderFlush();});
  const send = async (value: string) => {await act(async () => {input.write(value); if (value === '\x1b') await new Promise(done => setTimeout(done, 40));}); await settle();};
  const click = (x: number, y: number) => send(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);
  const find = (words: string) => {const y = output.lines.findIndex(line => line.includes(words)); assert.ok(y >= 0, words); const line = output.lines[y]!; return {x: stringWidth(line.slice(0, line.indexOf(words))), y};};
  try {
    await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId="s" onSubmit={async text => {sent.push(text);}} onCancel={() => {}} onClose={async () => {}}/>,
      {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
    await settle();
    assert.match(output.lines.join('\n'), /Line 11/);
    output.worst = 0;
    const at = find('⛶'); await click(at.x, at.y);
    assert.equal(output.worst, 0, 'the page takes over from the conversation without an empty screen in between');
    const screen = output.lines.join('\n');
    assert.match(screen, /To.*Logox/); assert.match(screen, /Ctrl\+Enter.Send/); assert.doesNotMatch(screen, /Line 11|Collapse|───/);
    const geometry = retroEditor.layout(119, 34), body = output.backgroundColors.slice(0, 34).flat();
    assert.ok(new Set(body).size > 40, 'colour comes through: ' + new Set(body).size);
    assert.ok(!body.includes(palette.bg.toLowerCase()));
    await send('hello');
    assert.deepEqual(find('hello'), {x: geometry.padding, y: geometry.bodyY});
    assert.equal(find('❯').x, geometry.padding - 2);
    const right = () => output.backgroundColors.slice(1, 28).map(row => row.slice(112, 118).join());
    const still = right(); await send('\x1b[200~\n\n\n\x1b[201~'); assert.deepEqual(right(), still, 'a longer draft does not move what lies behind it');
    await send('\x7f\x7f\x7f');
    // In a window of another size the page looks as if it had been opened there.
    const grounds = () => output.backgroundColors.slice(0, output.rows).map(row => row.join());
    const rest = async () => {await act(async () => {await new Promise(done => setTimeout(done, 400));}); await settle();};
    const resize = async (columns: number, rows: number) => {await act(async () => {output.resize(columns, rows);}); await settle();};
    for (const [columns, rows] of [[150, 40], [84, 26]] as const) {
      await send('\x1b[200~\n\n\n\x1b[201~'); await resize(columns, rows); await send('\x7f\x7f\x7f'); await rest(); const kept = grounds();
      await send('\x1b'); assert.match(output.lines.join('\n'), /Line 11/); assert.match(output.lines.join('\n'), /hello/);
      const open = find('⛶'); await click(open.x, open.y); await rest();
      assert.deepEqual(kept, grounds(), `${columns}x${rows}`);
    }
    await resize(120, 34);
    const {sendHit, collapseHit} = geometry;
    assert.deepEqual(find('Ctrl+Enter'), {x: sendHit!.x, y: sendHit!.y}); assert.equal(output.lines[collapseHit!.y]!.indexOf('Esc'), collapseHit!.x);
    await click(collapseHit!.x + 1, collapseHit!.y);
    assert.match(output.lines.join('\n'), /Line 11/); assert.match(output.lines.join('\n'), /hello/);
    const again = find('⛶'); await click(again.x, again.y); await click(sendHit!.x + sendHit!.width - 1, sendHit!.y);
    assert.deepEqual(sent, ['hello']);
  } finally {
    await act(async () => {app.unmount(); await app.waitUntilExit();});
    store.interactions.close(); input.destroy(); output.destroy();
  }
});

test('behind the page lies the conversation with the critters in front of it, mirrored past the sides', () => {
  const talk = (x: number, y: number) => x < 0 || x >= 10 ? undefined : {top: '#10' + '0' + x + '0' + y, bottom: '#000000'};
  const covered = new CoveredScreen(4, 10, new Map([['2:3', {text: '█', style: '\x1b[38;2;143;102;247m'}]]), [], '#000000', 8), screen = covered.over(talk);
  assert.deepEqual(screen(3, 2), {top: '#8f66f7', bottom: '#8f66f7'});
  assert.deepEqual(screen(4, 2), talk(4, 2));
  assert.deepEqual([screen(-6, 1), screen(15, 1)], [talk(5, 1), talk(4, 1)]);
  assert.equal(covered.over(talk), screen, 'the same conversation is the same screen');
  assert.equal(covered.resized(10, 8, '#000000'), covered);
  const wide = covered.resized(20, 11, '#000000'), far = (x: number) => ({top: '#1000' + String(x).padStart(2, '0'), bottom: undefined});
  assert.equal(wide.height, 7);
  assert.deepEqual([wide.over(far)(13, 5), wide.over(far)(3, 2), wide.over(far)(18, 1)], [{top: '#8f66f7', bottom: '#8f66f7'}, far(3), far(18)]);
});
