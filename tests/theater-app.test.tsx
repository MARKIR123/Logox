import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act, useLayoutEffect} from 'react';
import {cast} from '../src/actors/ensemble.js';
import {applyUiSettings, uiPreferencesSchema, uiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {App} from '../src/tui/app.js';
import {palette} from '../src/tui/appearance/theme.js';
import {stageFacts} from '../src/tui/theater/facts.js';
import type {StageFacts} from '../src/tui/theater/director.js';
import {critterFootprint, critterScale, footInset, slots, theaterVisible, type StageGeometry} from '../src/tui/theater/layout.js';
import {TOGGLE_GUTTER} from '../src/tui/panels/sidebar-tabs.js';
import {theaterUsesSixel} from '../src/tui/theater/render-sixel.js';
import {loadCritter, loadCritterSymbols} from '../src/tui/theater/critter-art.js';
import {CritterClicks} from '../src/tui/theater/critter-click.js';
import {composePlate} from '../src/tui/theater/critter-plate.js';
import {useTheater} from '../src/tui/theater/use-theater.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {TerminalScreen} from './terminal-screen.js';
import {decodeSixel} from './sixel-decode.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref(): this {return this;}
  unref(): this {return this;}
}
class SixelScreen extends TerminalScreen {
  readonly sixels: string[] = [];
  override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
    const text = chunk.toString().replace(/\x1bP[^\x1b]*\x1b\\/g, data => {this.sixels.push(data); return '';});
    super._write(Buffer.from(text), encoding, done);
  }
}

test('the perch visibility setting supports active, idle and disabled states', () => {
  assert.equal(theaterVisible('always', false, undefined, 10_000), true);
  assert.equal(theaterVisible('auto', true, undefined, 10_000), true);
  assert.equal(theaterVisible('auto', false, undefined, 10_000), false);
  assert.equal(theaterVisible('auto', false, 2001, 10_000), true);
  assert.equal(theaterVisible('auto', false, 2000, 10_000), false);
  assert.equal(theaterVisible('off', true, undefined, 10_000), false);
});

test('a press flinches for one frame and a single release pokes after 300 ms', () => {
  const clicks = new CritterClicks('test');
  clicks.start('kalon', 100);
  assert.equal(clicks.flinching('kalon', 100), true);
  assert.equal(clicks.release('kalon', 120), false);
  clicks.advance(419);
  assert.equal(clicks.flinching('kalon', 200), false);
  assert.equal(clicks.poke('kalon'), undefined);
  clicks.advance(420);
  assert.match(clicks.poke('kalon')!.symbol, /^(heart|note|spark)$/);
  clicks.advance(1220);
  assert.equal(clicks.poke('kalon'), undefined);
  assert.equal(clicks.busy, false);
});

test('the second press holds the pending poke until release or drag', () => {
  for (const dragging of [false, true]) {
    const clicks = new CritterClicks('test');
    clicks.start('techne', 0);
    assert.equal(clicks.release('techne', 15), false);
    clicks.start('techne', 310);
    clicks.advance(345);
    assert.equal(clicks.flinching('techne', 345), true);
    assert.equal(clicks.poke('techne'), undefined);
    if (dragging) clicks.cancel();
    else assert.equal(clicks.release('techne', 350), true);
    clicks.advance(650);
    assert.equal(clicks.poke('techne'), undefined);
    assert.equal(clicks.busy, false);
  }
});

test('Classic and floating fronts hide entire request marks without stealing clicks or losing the head', async () => {
  const input = new Input(), output = new TerminalScreen();
  let view!: ReturnType<typeof useTheater>;
  function Stage({asking, graphics, front, inkFront}: {asking: 'approval' | 'question'; graphics: 'sixel' | 'halfblock'; front?: number; inkFront?: number}) {
    const theater = useTheater({sessionId: 'request', facts: {roster: [{...cast.logox, id: 'logox', art: 'logox'}], events: [],
      actors: {logox: {status: 'running', asking}}}, hovered: null, enabled: true, covered: false, cols: 120, screenRows: 36,
      timelineHeight: 30, composerBorder: 30, front, inkFront, setting: 'always', graphics, size: 'small', shadow: 'off', ruleColor: () => palette.muted});
    useLayoutEffect(() => {view = theater;});
    return null;
  }
  const wall = Date.now();
  let app: ReturnType<typeof renderTerminal> | undefined;
  try {
    for (const graphics of ['halfblock', 'sixel'] as const) for (const asking of ['approval', 'question'] as const) {
      const show = async (front?: number, inkFront = front) => {
        const stage = <Stage {...{graphics, asking, ...(front !== undefined && {front}), ...(inkFront !== undefined && {inkFront})}}/>;
        await act(async () => {
          if (app) app.rerender(stage);
          else app = renderTerminal(stage, {stdout: output, stdin: input, stderr: output, interactive: true, patchConsole: false, exitOnCtrlC: false});
        });
        return view.perch!.animate(wall, false, () => palette.bg);
      };
      const open = await show();
      const mark = open.sprites.find(spot => spot.id.startsWith('critter-icon:'));
      const top = mark?.y ?? Math.min(...open.cells.map(c => c.y));
      for (const ink of [28, 30]) {
        const short = await show(28, ink);
        assert.deepEqual(short.sprites.map(s => s.id), open.sprites.map(s => s.id));
        assert.equal(Math.min(...short.cells.map(c => c.y)), Math.min(...open.cells.map(c => c.y)), 'full mark above a short front');
        for (let x = 0; x < 120; x++) assert.equal(view.hit(x, 28), undefined);
        const covered = await show(top + 1, ink === 28 ? top + 1 : ink);
        if (mark) {
          assert.ok(!covered.sprites.some(spot => spot.id.startsWith('critter-icon:')));
        } else {
          assert.ok(covered.cells.every(cell => cell.y > top), 'no floating top pixel');
        }
      }
      const closed = await show();
      assert.deepEqual(closed.cells, open.cells);
      assert.deepEqual(closed.sprites.map(s => s.id), open.sprites.map(s => s.id));
    }
  } finally {
    await act(async () => {app?.unmount(); await app?.waitUntilExit();}); input.destroy(); output.destroy();
  }
});

test('hover preserves idle timing and a poke briefly replaces the working pose', async t => {
  const roster = (['logox', 'techne'] as const).map(id => ({...cast[id], id, art: id}));
  const idle: StageFacts = {roster, actors: {}, events: []};
  const work: StageFacts = {...idle, actors: {techne: {status: 'running', tool: 'run', label: 'Build'}}};
  const input = new Input(), output = new TerminalScreen();
  let wall = Date.now();
  const time = t.mock.method(Date, 'now', () => wall);
  const views = new Map<string, ReturnType<typeof useTheater>>();
  function Playback({id, facts, hovered}: {id: string; facts: StageFacts; hovered: boolean}) {
    const theater = useTheater({sessionId: 'same-seed', facts, hovered: hovered ? {id: 'techne'} : null,
      enabled: true, covered: false, cols: 120, screenRows: 36, timelineHeight: 30, composerBorder: 30,
      setting: 'always', graphics: 'halfblock', size: 'small', shadow: 'off', ruleColor: () => palette.muted});
    useLayoutEffect(() => {views.set(id, theater);}, [id, theater]);
    return null;
  }
  let app: ReturnType<typeof renderTerminal> | undefined;
  const frame = (id: string) => views.get(id)!.perch!.animate(wall, true, () => palette.bg);
  const sprite = (id: string) => frame(id).cells.filter(cell => cell.y >= 25);
  try {
    await act(async () => {app = renderTerminal(<>
      <Playback id="idle" facts={idle} hovered={false}/><Playback id="hover" facts={idle} hovered/>
      <Playback id="work" facts={work} hovered={false}/><Playback id="poke" facts={work} hovered={false}/>
    </>, {stdout: output, stdin: input, stderr: output, interactive: true, patchConsole: false, exitOnCtrlC: false});});
    const poses = new Set<string>();
    for (let tick = 0; tick < 100; tick++, wall += 100) {
      const expected = sprite('idle');
      assert.ok(expected.length);
      assert.deepEqual(sprite('hover'), expected, 'hover leaves the eyes, pose and timing alone');
      poses.add(JSON.stringify(expected));
    }
    assert.ok(poses.size > 3, 'idle playback includes more than breathing and one blink');
    assert.deepEqual(sprite('poke'), sprite('work'));
    const theater = views.get('poke')!;
    const x = frame('poke').cells.find(cell => {
      const hit = theater.hit(cell.x, cell.y);
      return cell.y === 30 && hit?.kind === 'actor' && hit.id === 'techne';
    })!.x;
    const point = {x, y: 30};
    theater.pressCritter('techne', point);
    assert.notDeepEqual(sprite('poke'), sprite('work'), 'press flinches immediately');
    assert.equal(theater.releaseCritter(point), undefined);
    wall += 100;
    assert.deepEqual(sprite('poke'), sprite('work'), 'the flinch is over while the click is pending');
    wall += 200;
    sprite('poke');
    wall += 200;
    assert.notDeepEqual(sprite('poke'), sprite('work'), 'the poke interrupts ongoing work');
    wall += 600;
    assert.deepEqual(sprite('poke'), sprite('work'), 'the working pose resumes at its running phase');
  } finally {
    time.mock.restore();
    if (app) await act(async () => {app!.unmount(); await app!.waitUntilExit();});
    input.destroy(); output.destroy();
  }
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

test('the live Sixel perch uses measured cells for both drawing and the hover target', async () => {
  const previous = uiSettings();
  const cell = {width: 10, height: 20};
  const protocol = imageGraphics.protocol;
  const previousCell = imageGraphics.cell;
  imageGraphics.configure({protocol: 'sixel', cell});
  applyUiSettings({theater: 'always', theaterGraphics: 'auto', theaterSize: 'small', startPage: false});
  const input = new Input(), output = new SixelScreen();
  output.columns = 100; output.rows = 34;
  const store = new RuntimeStore(), sessionId = 'sixel-theater';
  store.message(sessionId, 'logox', 'user', 'Timeline stays visible');
  const roster = Object.entries(cast).map(([id, actor]) => ({id, name: actor.name, color: actor.color, art: id}));
  const raster = {size: 'perch' as const, cell, pixelScale: critterScale(cell.height, 'small', 'perch'), composerLedge: true as const};
  const geometry = {...raster, cols: output.columns - 1 - TOGGLE_GUTTER, rows: output.rows,
    spriteCells: (id: string) => critterFootprint(loadCritter(id), raster)};
  let app: ReturnType<typeof renderTerminal> | undefined;
  const screen = () => output.lines.join('\n');
  const move = async (x: number, y: number) => {
    await act(async () => {input.write(`\x1b[<35;${x + 1};${y + 1}M`); await app!.waitUntilRenderFlush();});
    return screen();
  };
  try {
    await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId={sessionId}
      getStatus={ownerId => ({ownerId, name: ownerId, state: 'idle'})}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    const box = geometry.spriteCells('logox');
    const spriteHeight = box.rows * cell.height - footInset(geometry);
    const first = await waitFor(() => output.sixels.find(data => data.startsWith(`\x1bP0;1;0q"1;1;54;${spriteHeight}#`)), Boolean, {label: 'scaled Logox sprite'});
    const decoded = decodeSixel(first!);
    assert.ok(decoded.pixels.slice(0, decoded.width * (spriteHeight - 54)).every(pixel => pixel === null), 'upper padding leaves the timeline untouched');
    assert.ok(decoded.pixels.slice(-decoded.width).some(Boolean), 'the feet paint onto the composer hairline');
    assert.match(screen(), /Timeline stays visible/);
    const edge = output.lines.findIndex(line => /^─+/.test(line));
    assert.ok(edge >= 3);
    const x = slots(roster, geometry).placed.logox! + geometry.spriteCells('logox').cols - 1;
    const plate = composePlate('logox', 'Logox', 'idle', loadCritter('logox').palette.c!, Math.floor(geometry.cols * cell.width / raster.pixelScale))!;
    const firstHover = output.sixels.length;
    await move(x, edge + 1 - box.rows);
    await waitFor(() => output.sixels.slice(firstHover).some(data => {
      const dimensions = /^\x1bP0;1;0q"1;1;(\d+);(\d+)#/.exec(data);
      const width = Number(dimensions?.[1]), height = Number(dimensions?.[2]);
      return width >= plate.width * raster.pixelScale && width < plate.width * raster.pixelScale + cell.width && height >= plate.height * raster.pixelScale;
    }), Boolean, {label: 'Sixel name plate on the scaled sprite'});
    await waitFor(screen, text => text.includes('double-click to open'), {label: 'hover on the scaled sprite'});
    await move(x, edge - box.rows);
    await waitFor(screen, text => !text.includes('double-click to open'), {label: 'no hover above the footprint'});
  } finally {
    if (app) await act(async () => {app!.unmount(); await app!.waitUntilExit();});
    input.end();
    applyUiSettings(previous);
    imageGraphics.configure({protocol, cell: previousCell});
    imageGraphics.dispose();
  }
});

test('the live perch overlays the timeline, follows the composer, and handles mouse input', async () => {
  const previous = uiSettings();
  const {theater} = uiPreferencesSchema.parse({});
  assert.equal(theater, 'always');
  applyUiSettings({theater, theaterGraphics: 'halfblock', startPage: false});
  const store = new RuntimeStore(), sessionId = 'theater-app';
  store.system({id: 'welcome', sessionId, ownerId: 'logox', text: 'Welcome to Logox', time: Date.now(), presentation: 'welcome'});
  const input = new Input(), output = new TerminalScreen();
  output.columns = 126; output.rows = 36;
  const roster = Object.entries(cast).map(([id, actor]) => ({id, name: actor.name, color: actor.color, art: id}));
  const geometry = (size: StageGeometry['size'], rows: number): StageGeometry => ({
    size, rows, cols: output.columns - 1 - TOGGLE_GUTTER, cell: {width: 1, height: 2}, spriteCells(id) {
      const {width, height} = loadCritter(id, undefined, 'mini');
      return {cols: size === 'full' ? width * 2 : width, rows: size === 'full' ? height : Math.ceil(height / 2)};
    },
  });
  const cancelled: string[] = [];
  const submitted: string[] = [];
  let app: ReturnType<typeof renderTerminal> | undefined;
  const screen = () => output.lines.join('\n');
  const inWindow = (id: 'logox' | 'techne' | 'aletheia') => output.lines.at(-2)?.includes({logox: '◈', techne: '⬡', aletheia: '◬'}[id] + ' ' + id) ?? false;
  const spriteRows = () => output.lines.flatMap((line, row) => /[▀▄]/.test(line) ? [row] : []);
  const send = async (value: string) => {
    await act(async () => {input.write(value); await app!.waitUntilRenderFlush();});
    await app!.waitUntilRenderFlush();
  };
  const move = (x: number, y: number) => send(`\x1b[<35;${x + 1};${y + 1}M`);
  const press = (x: number, y: number) => send(`\x1b[<0;${x + 1};${y + 1}M`);
  const drag = (x: number, y: number) => send(`\x1b[<32;${x + 1};${y + 1}M`);
  const release = (x: number, y: number) => send(`\x1b[<0;${x + 1};${y + 1}m`);
  const clickCodes = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`;
  const click = (x: number, y: number) => send(clickCodes(x, y));
  const doubleClick = (x: number, y: number) => send(clickCodes(x, y).repeat(2));
  try {
    await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId={sessionId}
      getStatus={ownerId => ({ownerId, name: ownerId, state: 'idle'})}
      onSubmit={async text => {submitted.push(text);}} onCancel={id => cancelled.push(id)} onClose={async () => {}}/>,
      {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    await app!.waitUntilRenderFlush();
    await waitFor(screen, text => text.includes('Welcome to Logox') && spriteRows().length > 0, {label: 'the welcome page and idle band'});
    const perch = geometry('perch', 30);
    const techneLeft = slots(roster, perch).placed.techne!;
    const techneX = techneLeft + Math.floor(perch.spriteCells('techne').cols / 2);
    await move(techneX, spriteRows().at(-1)!);
    await waitFor(screen, text => text.includes('Techne · idle') && text.includes('double-click to open'), {label: 'the nameplate and footer hover'});
    await move(0, spriteRows().at(-1)!);
    await waitFor(screen, text => !text.includes('Techne · idle') && !text.includes('double-click to open'), {label: 'the cleared hover'});
    await act(async () => {
      for (let i = 0; i < 42; i++) store.message(sessionId, 'logox', 'user', `Line ${i.toString().padStart(2, '0')}`);
      store.message(sessionId, 'techne', 'assistant', 'Techne window');
      store.message(sessionId, 'aletheia', 'assistant', 'Aletheia window');
      await app!.waitUntilRenderFlush();
    });
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the timeline'});
    const withPerch = output.lines.findIndex(line => line.includes('Line 41'));
    const feet = spriteRows().at(-1)!;
    assert.match(output.lines[feet]!, /^─+[▀▄]/);
    await send('test\x0a second line');
    await waitFor(spriteRows, rows => rows.at(-1) === feet - 1, {label: 'the perch rises with a second composer line'});
    await send('\x7f'.repeat(20));
    await waitFor(spriteRows, rows => rows.at(-1) === feet, {label: 'the perch follows the composer back down'});
    await send('abc');
    await send('\x1b[D');
    await press(techneX, feet);
    await drag(7, 5);
    await waitFor(screen, text => text.split('\n').slice(0, 5).some(row => row.includes('Techne · idle')) &&
      spriteRows().some(row => row < 8), {label: 'a carried critter and its label follow the pointer above the perch'});
    await drag(1, feet + 2);
    assert.equal(output.backgroundColors.flat().includes(palette.selectionBg), false, 'critter dragging never selects timeline text');
    await send(`\x1b\x1b[<0;2;${feet + 3}m`);
    await waitFor(async () => {await move(techneX, feet); return screen();},
      text => text.includes('Techne · idle') && inWindow('logox'), {label: 'Esc restores the original position and keeps this window'});
    await send('X');
    await send('\r');
    assert.deepEqual(submitted, ['abXc'], 'dragging through the composer leaves its caret alone');
    await press(techneX, feet);
    await drag(techneX + 1, feet);
    await release(techneX + 1, feet);
    const clicks = new CritterClicks(sessionId);
    clicks.start('techne', 0);
    clicks.release('techne', 0);
    clicks.advance(300);
    const reaction = loadCritterSymbols('mini')[clicks.poke('techne')!.symbol];
    assert.ok('palette' in reaction);
    const reactionColors = Object.values(reaction.palette);
    const showsReaction = () => output.backgroundColors.some(row => row.some(color => color !== undefined && reactionColors.includes(color)));
    await waitFor(showsReaction, painted => painted && inWindow('logox'), {label: 'the poke reaction leaves the window open'});
    await waitFor(showsReaction, painted => !painted, {label: 'the poke reaction returns to idle'});
    await doubleClick(techneX, feet);
    await waitFor(screen, () => inWindow('techne'), {label: 'double-click opens the actor window'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the Logox window'});
    await click(techneLeft - 1, spriteRows().at(-1)! - 1);
    await waitFor(screen, text => text.includes('Logox · idle') && !text.includes('Line 41'), {label: 'full theater opens on empty space'});
    const full = geometry('full', feet);
    const aletheiaX = slots(roster, full).placed.aletheia! + Math.floor(full.spriteCells('aletheia').cols / 2);
    const fullFeet = spriteRows().at(-1)!;
    await press(aletheiaX, fullFeet);
    await drag(7, 5);
    await waitFor(screen, text => text.split('\n').slice(0, 5).some(row => row.includes('Aletheia · idle')), {label: 'full theater carries its critters'});
    await send('\x1b');
    await release(7, 5);
    await waitFor(screen, text => text.includes('Logox · idle') && !text.includes('Line 41'), {label: 'first Esc cancels the drag without closing full theater'});
    await waitFor(async () => {await move(aletheiaX, fullFeet); return screen();},
      text => text.includes('Aletheia · idle'), {label: 'the full theater critter returned to its perch'});
    await doubleClick(aletheiaX, fullFeet);
    await waitFor(screen, () => inWindow('aletheia'), {label: 'the full theater opens the actor window'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'back to the Logox window'});
    await send('\x19');
    await waitFor(screen, text => !text.includes('Line 41') && spriteRows().length > 0, {label: 'the full theater'});
    await send('\x1b');
    await waitFor(screen, text => text.includes('Line 41'), {label: 'the theater closes on Esc'});
    await press(techneX, spriteRows().at(-1)!);
    const leftDrop = Math.floor(perch.spriteCells('techne').cols / 2) + 3;
    await drag(leftDrop, feet + 1);
    await release(leftDrop, feet + 1);
    await waitFor(async () => {await move(leftDrop, feet); return screen();},
      text => text.includes('Techne · idle') && inWindow('logox'), {label: 'the dropped position stays on the perch without opening a window'});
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

test('a docked command menu lies over the perch, keeps every click, and gives the critters back when it closes', async () => {
  const previous = uiSettings();
  applyUiSettings({theater: 'always', theaterGraphics: 'halfblock', startPage: false});
  const store = new RuntimeStore(), sessionId = 'theater-menu';
  store.system({id: 'welcome', sessionId, ownerId: 'logox', text: 'Welcome to Logox', time: Date.now(), presentation: 'welcome'});
  const input = new Input(), output = new TerminalScreen();
  output.columns = 126; output.rows = 36;
  let app: ReturnType<typeof renderTerminal> | undefined;
  const screen = () => output.lines.join('\n');
  const spriteRows = () => output.lines.flatMap((line, row) => /[▀▄]/.test(line) ? [row] : []);
  const hairline = () => output.lines.findIndex(line => /^─{20}/.test(line));
  const send = async (value: string) => {
    await act(async () => {input.write(value); await app!.waitUntilRenderFlush();});
    await app!.waitUntilRenderFlush();
  };
  try {
    await act(async () => {app = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId={sessionId}
      getStatus={ownerId => ({ownerId, name: ownerId, state: 'idle'})}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
      {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    await app!.waitUntilRenderFlush();
    await waitFor(screen, text => text.includes('Welcome to Logox') && spriteRows().length > 0, {label: 'the idle perch'});
    const border = hairline(), closed = [...output.lines];
    assert.ok(border > 0 && spriteRows().at(-1) === border, 'critters stand on the hairline');
    await send('/');
    await waitFor(screen, text => text.includes('Commands · ') && text.includes('/help'), {label: 'the command menu docks above the composer'});
    const menuRow = output.lines.findIndex(line => line.includes('Commands · '));
    await waitFor(spriteRows, rows => rows.every(row => row < menuRow), {label: 'no critter shows over the menu or below it'});
    assert.match(output.lines[border]!, /^─{20}/, 'the hairline is whole again');
    assert.ok(output.lines[menuRow + 1]!.includes('/help'), 'the menu keeps its own rows');
    await send('m');
    await waitFor(screen, text => text.includes('/model') && !text.includes('/help'), {label: 'one matching command'});
    const before = output.text.length;
    await send('o');
    assert.doesNotMatch(output.text.slice(before), /Commands · /, 'typing with the same dock leaves its rows in place');
    await waitFor(screen, text => !text.includes('/help') && text.includes('/model'), {label: 'the menu shrinks while typing'});
    const shrunk = output.lines.findIndex(line => line.includes('Commands · '));
    await waitFor(spriteRows, rows => rows.length > 0 && rows.every(row => row < shrunk), {label: 'the heads show above a short menu'});
    await send('\x7f\x7f\x7f');
    await waitFor(screen, text => !text.includes('Commands · '), {label: 'the menu closes'});
    await waitFor(spriteRows, rows => rows.at(-1) === border, {label: 'the perch on the hairline again'});
    const bare = (line: string | undefined) => (line ?? '').replace(/[▀▄█]/g, ' ').trimEnd();
    output.lines.forEach((line, row) => assert.equal(bare(line), bare(closed[row]), `row ${row} shows no menu residue`));

    await send('/');
    const item = output.lines.findIndex(line => line.includes('/model'));
    await send(`\x1b[<0;112;${item + 1}M\x1b[<0;112;${item + 1}m`);
    await waitFor(screen, text => text.includes('❯ /model'), {label: 'an item answers where a critter stands behind it'});
  } finally {
    if (app) await act(async () => app!.unmount());
    input.destroy(); output.destroy(); applyUiSettings(previous);
  }
});
