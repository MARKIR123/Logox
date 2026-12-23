import assert from 'node:assert/strict';
import test from 'node:test';
import {TerminalPlane, type PlaneFrame, type SideSegment} from '../src/tui/terminal/terminal-plane.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {waitFor} from './wait-for.js';
import {TerminalScreen} from './terminal-screen.js';
import {retroStart} from '../src/tui/retro/start.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {InkShadow} from '../src/tui/terminal/ink-shadow.js';

test('raster ticks agree with segment redraws, including snapshots read after a later paint', () => {
  const name = activeTheme(), family = activeThemeFamily();
  const model = {info: ['Logox'], recent: [{title: '海面', sessionId: 'demo', when: '', status: ''}]};
  const width = 97, height = 30;
  try {
    for (const theme of ['moonlight', 'morning']) {
      applyThemePreset(theme, 'retro-modern');
      const screen = new InkShadow(), plane = new TerminalPlane(data => screen.write(data));
      const paint = (now: number) => retroStart(model, {width, height, pointer: null, motion: true, now})!.lines;
      let lines = paint(0);
      const first = lines.raster!.pixels.slice(), next = paint(33);
      assert.deepEqual(lines.raster!.pixels, first);
      assert.notDeepEqual(next.raster!.pixels, first);
      const frame = {width, height, bleed: 2, rows: [], start: 0, selection: null};
      try {
        plane.afterInkWrite('\x1b[?1049h');
        plane.present({...frame, startSurface: {lines, sessions: [], hitAt: () => undefined, animate: () => ({lines, busy: false})}});
        for (const snapshot of [lines, next, paint(66), paint(201), paint(3200)]) {
          lines = snapshot; plane.flush();
          const expected = new InkShadow(), full = new TerminalPlane(data => expected.write(data));
          const plain = Array.from(lines);
          try {
            full.afterInkWrite('\x1b[?1049h');
            full.present({...frame, startSurface: {lines: plain, sessions: [], hitAt: () => undefined, animate: () => ({lines: plain, busy: false})}});
            full.flush();
            for (let y = 0; y < height; y++) for (let x = 0; x < width + 2; x++) {
              assert.deepEqual(screen.cellAt(x, y), expected.cellAt(x, y), `${theme} ${x},${y}`);
            }
          } finally {full.dispose();}
        }
      } finally {plane.dispose();}
    }
  } finally {setActiveTheme(name, family); applyTheme();}
});

test('start cells sharing only one colour channel retain both colours after batching', () => {
  const screen = new TerminalScreen(), line: SideSegment[] = [{text: '12345'}];
  const plane = new TerminalPlane(text => screen.write(text));
  try {
    plane.afterInkWrite('\x1b[?1049h'); plane.present(surface(line, 5)); plane.flush();
    const fg = ['#222233', '#113344', '#113344', '#557799', '#222233'];
    const bg = ['#8899aa', '#8899aa', '#aaccee', '#aaccee', '#8899aa'];
    line.splice(0, 1, ...fg.map((color, i) => ({text: String(i), color, bg: bg[i]!})));
    const before = screen.text.length;
    plane.flush();
    assert.equal(screen.lines[0], '01234');
    assert.deepEqual(screen.foregroundColors[0]?.slice(0, 5), fg);
    assert.deepEqual(screen.backgroundColors[0]?.slice(0, 5), bg);
    assert.ok((screen.text.slice(before).match(/\x1b\[(38|48);/g) ?? []).length < 8);
  } finally {plane.dispose(); screen.destroy();}
});

function surface(line: SideSegment[], width: number): PlaneFrame {
  const lines = [line];
  return {width, height: 1, rows: [], start: 0, selection: null,
    startSurface: {lines, sessions: [], hitAt: () => undefined, animate: () => ({lines, busy: false})}};
}

test('start patches agree with full redraws across wide labels, clipping and half-block removal', () => {
  const screen = new TerminalScreen(), line: SideSegment[] = [];
  const plane = new TerminalPlane(chunk => screen.write(chunk));
  const frame = surface(line, 8);
  let pet = false;
  const perch = {animate: () => ({cells: pet ? [{x: 2, y: 0, text: '▄', color: '#dd6677'}] : [], sprites: [], busy: false})};
  try {
    plane.afterInkWrite('\x1b[?1049h'); plane.present({...frame, perch});
    for (const [i, text] of ['A月BCDXY', 'A月BCDXY', 'AxBCDXY!', 'A月BCDXY', 'A月BCDXY', 'A月BCDXY', '1234567界Z', '1234567Z'].entries()) {
      pet = i === 4;
      line.splice(0, line.length, {text, color: i % 2 && i < 4 ? '#ff7700' : '#554433', bg: '#112233'});
      plane.flush();
      if (pet) continue;
      const fresh = new TerminalScreen();
      const full = new TerminalPlane(chunk => fresh.write(chunk));
      try {
        full.afterInkWrite('\x1b[?1049h'); full.present(frame); full.flush();
        assert.deepEqual(screen.lines, fresh.lines, `frame ${i}`);
        assert.deepEqual(screen.foregroundColors[0]?.slice(0, screen.lines[0]!.length), fresh.foregroundColors[0]?.slice(0, fresh.lines[0]!.length));
        assert.deepEqual(screen.backgroundColors[0]?.slice(0, screen.lines[0]!.length), fresh.backgroundColors[0]?.slice(0, fresh.lines[0]!.length));
      } finally {full.dispose(); fresh.destroy();}
    }
  } finally {plane.dispose(); screen.destroy();}
});

test('start water on either side of a stationary sprite does not resend it or the row', async () => {
  const raster = {width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255])};
  const image = {width: 1, height: 1, format: 'png' as const, raster, mip: raster};
  const spec = {image, crop: {x: 0, y: 0, width: 1, height: 1}, bg: '#000000', transparent: true,
    topPadding: 8, leftPadding: 4, outWidth: 4, outHeight: 8};
  const line = Array.from({length: 213}, (_, x) => ({text: '▄', color: x % 2 ? '#445566' : '#556677', bg: '#112233'}));
  let x = 100, output = '';
  const plane = new TerminalPlane(chunk => {output += chunk;});
  try {
    const data = await waitFor(() => imageGraphics.encoded(spec), Boolean, {label: 'transparent sprite'});
    const pose = {...spec, leftPadding: 1};
    const second = await waitFor(() => imageGraphics.encoded(pose), Boolean, {label: 'second pose'});
    let current = spec;
    plane.afterInkWrite('\x1b[?1049h');
    let busy = true;
    const lines = [line];
    plane.present({...surface(line, line.length), startSurface: {lines, sessions: [], hitAt: () => undefined, animate: () => ({lines, busy})}, perch: {animate: () => ({cells: [], busy: false,
      sprites: x < 0 ? [] : [{id: 'pet', x, y: 0, cols: 1, rows: 1, spec: current}]})}});
    plane.flush(); assert.ok(output.includes(data!));
    const tick = () => {output = ''; plane.flush(); return output;};
    line[0]!.color = line[212]!.color = '#ff8822';
    const delta = tick();
    assert.ok(Buffer.byteLength(delta) < 100, `two cells sent ${Buffer.byteLength(delta)} bytes`);
    assert.ok(!delta.includes(data!));
    line[100]!.color = '#000011';
    assert.equal(tick(), ''); // still pose: do not send the water or the sprite
    busy = false;
    const stopped = tick();
    assert.ok(stopped.includes(data!) && stopped.includes('38;2;0;0;17m'));
    busy = true;
    line[99]!.text = '月'; line[100]!.text = '';
    const wide = tick();
    assert.ok(wide.includes('月') && wide.includes(data!));
    line[99]!.text = '▄'; line[100]!.text = 'A';
    assert.ok(tick().includes('A'));
    line[100]!.text = '▄';
    assert.ok(tick().includes(data!));
    line[100]!.color = '#bb0000';
    assert.equal(tick(), '');
    x = 101;
    const move = tick();
    assert.match(move, /\x1b\[1;101H[^▄]*▄/);
    assert.ok(move.includes('38;2;187;0;0m'));
    assert.ok(move.includes(data!) && move.split('▄').length === 2);
    current = pose;
    const changed = tick();
    assert.ok(changed.includes(second!) && changed.split('▄').length === 2);
    assert.ok(changed.indexOf('▄') < changed.indexOf(second!));
    x = -1;
    const gone = tick();
    assert.match(gone, /\x1b\[1;102H[^▄]*▄/);
    assert.equal(gone.split('▄').length, 2);
    assert.equal(tick(), '');
  } finally {plane.dispose(); imageGraphics.dispose();}
});

test('the start surface carries its last colours to the edge of the screen, on a full paint and on a patch', () => {
  const screen = new TerminalScreen(); screen.resize(6, 1);
  const line: SideSegment[] = [{text: '▄▄▄▄', color: '#102030', bg: '#405060'}], plane = new TerminalPlane(text => screen.write(text));
  try {
    plane.afterInkWrite('\x1b[?1049h'); plane.present({...surface(line, 4), bleed: 2}); plane.flush();
    assert.equal(screen.lines[0], '▄'.repeat(6)); assert.deepEqual(screen.backgroundColors[0]?.slice(3), ['#405060', '#405060', '#405060']);
    line.splice(0, 1, {text: '▄▄▄', color: '#102030', bg: '#405060'}, {text: '▄', color: '#708090', bg: '#a0b0c0'}); plane.flush();
    assert.deepEqual(screen.foregroundColors[0]?.slice(2), ['#102030', '#708090', '#708090', '#708090']);
    line.splice(1, 1, {text: 'x', color: '#708090', bg: '#a0b0c0'}); plane.present({...surface(line, 4), bleed: 2}); plane.flush();
    assert.equal(screen.lines[0]?.indexOf('x'), screen.lines[0]?.lastIndexOf('x'), 'a letter is never repeated');
  } finally {plane.dispose(); screen.destroy();}
});

test('a pane that reaches past the history and its side column leaves nothing behind when it closes', () => {
  const screen = new TerminalScreen(), plane = new TerminalPlane(chunk => screen.write(chunk));
  const base: PlaneFrame = {width: 6, height: 2, rows: [], start: 0, selection: null, side: {x: 6, width: 2, lines: [[{text: '..'}], [{text: '..'}]]}};
  const pane = {x: 0, y: 1, width: 9, height: 1, hit: () => undefined, paint: () => [[{text: 'MENUMENUM', bg: '#445566'}]]};
  try {
    plane.afterInkWrite('\x1b[?1049h'); plane.present(base); plane.flush();
    plane.present({...base, pane}); plane.flush();
    assert.equal(screen.lines[1], 'MENUMENUM');
    plane.present({...base}); plane.flush();
    assert.equal(screen.lines[1]!.trimEnd(), '      ..');
  } finally {plane.dispose(); screen.destroy();}
});

test('the tray keeps its place beside another pane, shows what goes on beneath it, and gives every row back', () => {
  const screen = new TerminalScreen(), plane = new TerminalPlane(chunk => screen.write(chunk)); screen.resize(9, 4);
  const row = (text: string) => ({messageId: text, line: 0, text, railColor: '', gutterCols: 0, softWrap: false, tone: 'body'}) as never;
  const base: PlaneFrame = {width: 6, height: 2, rows: [row('one'), row('two')], start: 0, selection: null, side: {x: 6, width: 2, lines: [[{text: '..'}], [{text: '..'}]]}, below: count => [row('three'), row('four')].slice(0, count)};
  let seen: string[] = [];
  const tray = (y: number, on = false) => ({x: 0, y, width: 9, height: 4 - y, light: {id: 'tray', on, ms: 100}, paint: (behind: (x: number, y: number) => {ink?: string | undefined} | undefined) => {
    seen = Array.from({length: 4}, (_, at) => behind(0, at)?.ink ? 'words' : 'empty');
    return Array.from({length: 4 - y}, () => [{text: 'TRAYTRAYT', bg: '#223344'}]);
  }});
  const pane = {x: 0, y: 0, width: 4, height: 1, paint: () => [[{text: 'PANE', bg: '#445566'}]]};
  try {
    plane.afterInkWrite('\x1b[?1049h'); plane.present(base); plane.flush(); const empty = [...screen.lines];
    plane.present({...base, tray: tray(2)}); plane.flush();
    assert.deepEqual([screen.lines[1]!.trimEnd(), screen.lines[2], screen.lines[3]], ['two   ..', 'TRAYTRAYT', 'TRAYTRAYT']);
    assert.deepEqual(seen, ['words', 'words', 'words', 'words']);
    plane.present({...base, tray: tray(1), pane}); plane.flush();
    assert.deepEqual([screen.lines[0]!.slice(0, 4), screen.lines[1]], ['PANE', 'TRAYTRAYT']);
    // The window changed its layout in between: the model of the screen is gone, what the sheets covered is not.
    plane.invalidate();
    plane.present({...base, tray: tray(3)}); plane.flush();
    assert.deepEqual(screen.lines.slice(0, 3).map(line => line.trimEnd()), empty.slice(0, 3).map(line => line.trimEnd()));
    plane.present(base); plane.flush();
    assert.deepEqual(screen.lines.map(line => line.trimEnd()), empty.map(line => line.trimEnd()));
  } finally {plane.dispose(); screen.destroy();}
});

test('the sea under a pane is not drawn, its light follows at an easier pace, and it is whole again once the pane has gone', async () => {
  const name = activeTheme(), family = activeThemeFamily(), width = 60, height = 20;
  const model = {info: ['Logox'], recent: [{title: '海面', sessionId: 'demo', when: '', status: ''}]};
  applyThemePreset('moonlight', 'retro-modern');
  const screen = new InkShadow(); let sent = '', now = 0, looked = 0;
  const plane = new TerminalPlane(data => {sent += data; screen.write(data);});
  const paint = () => retroStart(model, {width, height, pointer: null, motion: true, now})!.lines;
  const startSurface = {lines: paint(), sessions: [], hitAt: () => undefined, animate: () => ({lines: paint(), busy: true})};
  const pane = {x: 0, y: 12, width, height: 6, paint: (behind: (x: number, row: number) => unknown) => {
    looked++; for (let y = 12; y < 18; y++) for (let x = 0; x < width; x++) behind(x, y);
    return Array.from({length: 6}, () => [{text: 'x'.repeat(width), color: '#ffffff', bg: '#102030'}]);
  }};
  const frame = {width, height, bleed: 0, rows: [], start: 0, selection: null, motion: true, startSurface};
  try {
    plane.afterInkWrite('\x1b[?1049h'); plane.present(frame); plane.flush();
    plane.present({...frame, pane}); plane.flush();
    looked = 0; sent = '';
    for (let i = 0; i < 6; i++) {now += 400; plane.flush();}
    const rows = [...sent.matchAll(/\x1b\[(\d+);\d+H/g)].map(match => Number(match[1]) - 1);
    assert.ok(rows.some(y => y < 12), 'the open water goes on');
    assert.ok(looked <= 2, `six frames in a row blur the glass ${looked} times`);
    for (let y = 12; y < 18; y++) assert.equal(screen.cellAt(5, y)?.text, 'x');
    assert.deepEqual(rows.filter(y => y >= 12 && y < 18), [], 'nothing is drawn beneath the pane');
    await waitFor(() => {plane.flush(); return looked;}, count => count > 0, {label: 'the light follows'});
    plane.present(frame); plane.flush();
    const fresh = new InkShadow(), full = new TerminalPlane(data => fresh.write(data));
    try {
      full.afterInkWrite('\x1b[?1049h'); full.present(frame); full.flush();
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) assert.deepEqual(screen.cellAt(x, y), fresh.cellAt(x, y), `${x},${y}`);
    } finally {full.dispose();}
  } finally {plane.dispose(); setActiveTheme(name, family); applyTheme();}
});
