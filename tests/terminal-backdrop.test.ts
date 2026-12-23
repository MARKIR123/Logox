import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {TerminalPlane, type PlaneFrame, type PlanePane} from '../src/tui/terminal/terminal-plane.js';
import {glassPane, type BackdropCell} from '../src/tui/retro/glass.js';
import {TerminalScreen} from './terminal-screen.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {waitFor} from './wait-for.js';

after(() => imageGraphics.dispose());

test('a ready Sixel critter contributes half-cell averages with transparent padding; moving exposes the unchanged timeline', async () => {
  const raster = {width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255])};
  const image = {width: 1, height: 1, format: 'png' as const, raster, mip: raster};
  const spec = {image, crop: {x: 0, y: 0, width: 1, height: 1}, bg: '#000000', transparent: true,
    topPadding: 8, leftPadding: 4, outWidth: 4, outHeight: 8};
  const samples: (BackdropCell | undefined)[] = [], writes: string[] = [];
  const plane = new TerminalPlane(chunk => writes.push(chunk));
  let x = 2;
  try {
    const data = await waitFor(() => imageGraphics.encoded(spec), Boolean, {label: 'padded transparent sprite'});
    assert.match(data!, /^\x1bP0;1;0q/);
    plane.afterInkWrite('\x1b[?1049h');
    plane.present({...frame(), pane: {x: 2, y: 2, width: 1, height: 1, paint(behind) {
      samples.push(behind(2, 2)); return [[{text: '!'}]];
    }}, perch: {animate: () => ({cells: [], sprites: [{id: 'critter:a', x, y: 2, cols: 1, rows: 1, spec}], busy: false})}});
    plane.flush();
    assert.deepEqual(samples, [{top: '#012345', bottom: '#801223'}]);
    assert.ok(writes.at(-1)!.indexOf(data!) >= 0 && writes.at(-1)!.indexOf(data!) < writes.at(-1)!.lastIndexOf('!'));
    x = 3; plane.flush();
    assert.deepEqual(samples[1], {top: '#012345', bottom: '#012345', ink: '#f0c080'});
  } finally {plane.dispose();}
});

for (const pet of [false, true]) test(`glass covers rail and live Ink inbox; shrink and close restore the latest cells (pet=${pet})`, () => {
  const screen = new TerminalScreen(); screen.resize(55, 9);
  const plane = new TerminalPlane(text => screen.write(text));
  const ink = (text: string) => {screen.write(text); plane.afterInkWrite(text);};
  let rail = '#bbbbbb';
  const base: PlaneFrame = {...frame(), side: {x: 50, width: 4, lines: Array.from({length: 5}, () => [{text: 'SIDE'}])},
    scroller: {x: 48, width: 2, hovered: false, paint: () => ({lines: Array.from({length: 5}, () => [{text: '||', color: rail}])})},
    perch: pet ? {animate: () => ({cells: [{x: 12, y: 5, text: '▄', color: '#ffaa00', bg: '#000011'}], sprites: [], busy: false})} : undefined};
  const samples: (BackdropCell | undefined)[] = [];
  const pane: PlanePane = {x: 0, y: 4, width: 50, height: 3, paint: behind => {
    samples.push(behind(0, 5), behind(49, 4), behind(12, 5));
    assert.equal(behind(0, 7), undefined);
    return Array.from({length: 3}, () => [{text: '='.repeat(50)}]);
  }};
  try {
    ink('\x1b[?1049h'); plane.present(base); plane.flush();
    ink('\x1b[6;1H\x1b[38;2;17;34;51m\x1b[48;2;68;85;102mInbox\x1b[0m\x1b[7;1HQueued\x1b[8;1HInput');
    plane.present({...base, pane}); plane.flush();
    assert.deepEqual(samples[0], {top: '#445566', bottom: '#445566', ink: '#112233'});
    assert.equal(samples[1]?.ink, rail);
    if (pet) assert.equal(samples[2]?.bottom, '#ffaa00');
    rail = '#ffffff'; plane.flush();
    assert.equal(samples[4]?.ink, rail);
    assert.equal(screen.lines[4], '='.repeat(50) + 'SIDE');
    ink('\x1b[6;1H\x1b[38;2;1;2;3mFresh\x1b[0m');
    assert.equal(samples[6]?.ink, '#010203');
    assert.equal(screen.lines[5], '='.repeat(50));
    plane.present({...base, pane: {...pane, width: 10, height: 2}}); plane.flush();
    assert.equal(screen.lines[6], 'Queued');
    assert.equal(screen.lines[4]!.slice(48), '||SIDE');
    plane.present(base); plane.flush();
    assert.equal(screen.lines[5], pet ? 'Fresh       ▄' : 'Fresh');
    assert.equal(screen.lines[7], 'Input');
    plane.present({...base, pane}); plane.flush(); plane.hide();
    assert.equal(screen.lines[5], 'Fresh');
    assert.equal(screen.lines[6], 'Queued');
  } finally {plane.dispose(); screen.destroy();}
});

function frame(start = 0): PlaneFrame {
  const rows = Array.from({length: 5}, (_, y) => {
    const text = `row ${start + y} 色`;
    return {messageId: String(start + y), line: 0, text, railColor: '#888888', gutterCols: 0,
      softWrap: false, noSelect: false, tone: 'body' as const,
      segments: [{text, color: '#f0c080', bg: '#012345'}]};
  });
  return {width: 48, height: rows.length, rows, selection: null, start, motion: false};
}

test('glass samples the current timeline and moving half blocks, never its own output or the composer', () => {
  const screen = new TerminalScreen(); screen.resize(48, 8);
  const plane = new TerminalPlane(chunk => screen.write(chunk));
  const samples: (BackdropCell | undefined)[] = [];
  let x = 2;
  const pane: PlanePane = {x: 1, y: 2, width: 7, height: 1, paint(behind) {
    samples.push(behind(2, 2));
    assert.equal(behind(7, 2)?.ink, '#f0c080'); // second column of 色
    assert.equal(behind(1, 5), undefined);
    const light = glassPane(behind, {x: 1, y: 4, width: 7, height: 2},
      {material: 'frosted', strength: 'clear', page: '#111111', shine: '#eeeeee', frost: '#888888', crest: '#aaaaaa'});
    return [[{text: ' MENU  ', bg: light[0]![0]!}]];
  }};
  const base = frame();
  try {
    plane.afterInkWrite('\x1b[?1049h');
    plane.present({...base, pane, perch: {animate: () => ({busy: false, sprites: [],
      cells: [{x, y: 2, text: '▄', color: '#abcdef', bg: '#fedcba'}]})}});
    plane.afterInkWrite('\x1b[6;1H\x1b[38;2;255;0;0mINPUT');
    assert.deepEqual(samples, [{top: '#fedcba', bottom: '#abcdef'}]);
    plane.flush();
    assert.equal(samples.length, 1);
    assert.match(screen.lines[2]!, / MENU/);
    x = 12; plane.flush();
    assert.deepEqual(samples[1], {top: '#012345', bottom: '#012345', ink: '#f0c080'});
    x = 40; plane.flush(); // leaves the blur margin
    assert.equal(samples.length, 3);
    x = 41; plane.flush();
    assert.equal(samples.length, 3);
    plane.afterInkWrite('\x1b[3;2HXXXXXXX');
    assert.equal(samples.length, 3);
    assert.match(screen.lines[2]!, / MENU/);
    plane.present({...frame(1), pane}); plane.flush();
    assert.match(screen.lines[2]!, / MENU/);
    assert.match(screen.lines[1]!, /row 2/);
    plane.present(frame(1)); plane.flush();
    assert.match(screen.lines[2]!, /row 3 色/);
    assert.equal(samples.length, 3);
  } finally {plane.dispose(); screen.destroy();}
});

test('rows in front of the perch are written over a Sixel critter, half blocks are left out, and both return', async () => {
  const raster = {width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255])};
  const image = {width: 1, height: 1, format: 'png' as const, raster, mip: raster};
  const spec = {image, crop: {x: 0, y: 0, width: 1, height: 1}, bg: '#000000', transparent: true, topPadding: 0, leftPadding: 0, outWidth: 8, outHeight: 40};
  const writes: string[] = [], plane = new TerminalPlane(chunk => writes.push(chunk));
  const perch = {animate: () => ({cells: [{x: 20, y: 4, text: '▀', color: '#ffaa00'}, {x: 20, y: 6, text: '▄', color: '#ffaa00'}],
    sprites: [{id: 'critter:a', x: 2, y: 4, cols: 1, rows: 3, spec}], busy: false})};
  const row = '\x1b[7;3H';
  try {
    const data = (await waitFor(() => imageGraphics.encoded(spec), Boolean, {label: 'a tall sprite'}))!;
    plane.afterInkWrite('\x1b[?1049h\x1b[7;1HInbox');
    plane.present({...frame(), perch}); plane.flush();
    assert.ok(writes.at(-1)!.includes(data) && writes.at(-1)!.includes('▄'));
    plane.present({...frame(), perch: {...perch, front: {y: 6, height: 1}}}); plane.flush();
    const covered = writes.at(-1)!;
    assert.ok(covered.lastIndexOf(row) > covered.lastIndexOf(data) && covered.lastIndexOf(data) >= 0, 'the Ink row is written after the picture');
    assert.ok(covered.slice(covered.lastIndexOf(row)).includes('b'), 'and carries the text Ink drew there');
    assert.ok(!covered.includes('▄'), 'the half block in the covered row is not drawn');
    plane.present({...frame(), perch}); plane.flush();
    const back = writes.at(-1)!;
    assert.ok(back.includes(data) && back.lastIndexOf(row) < back.lastIndexOf(data) && back.includes('▄'), 'an uncovered critter is whole again');
  } finally {plane.dispose();}
});
