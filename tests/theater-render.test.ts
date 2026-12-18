import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import {Chalk} from 'chalk';
import {contrastRatio, TEXT_CONTRAST} from '../src/config/theme-legibility.js';
import {mixHex} from '../src/tui/appearance/colors.js';
import {palette} from '../src/tui/appearance/theme.js';
import {loadArt, spriteFrame} from '../src/tui/theater/art.js';
import {loadCritter, loadCritterSymbols} from '../src/tui/theater/critter-art.js';
import {critterShadows} from '../src/tui/theater/critter-ground.js';
import {composePlate} from '../src/tui/theater/critter-plate.js';
import {composeCritter} from '../src/tui/theater/critter.js';
import {symbolBitmap, symbolFrames} from '../src/tui/theater/critter-symbols.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {critterFootprint, footInset, PERCH_DEPTH, spriteFootprint, spriteTop, stageEdge, type ActorView, type StageFrame, type StageGeometry} from '../src/tui/theater/layout.js';
import {renderHalfBlock, renderPerch, renderStage, stagePalette, type SpritePixels} from '../src/tui/theater/render-halfblock.js';
import {critterSixels, prewarmSprites, renderSixel, sixelSprites} from '../src/tui/theater/render-sixel.js';
import {imageGraphics} from '../src/tui/terminal/image-graphics.js';
import {setTerminalFocus, terminalFocus} from '../src/tui/terminal/focus.js';
import {TerminalPlane, type PlaneBand, type SideSegment} from '../src/tui/terminal/terminal-plane.js';
import {decodeSixel} from './sixel-decode.js';
import {waitFor} from './wait-for.js';
import {TerminalScreen} from './terminal-screen.js';

const colors = {stage: '#202020', floor: '#303030', light: '#454545', bubble: '#cccccc', text: '#aaaaaa'};
after(() => imageGraphics.dispose());
const geometry: StageGeometry = {cols: 20, rows: 4, size: 'full', cell: {width: 4, height: 8}, spriteCells: () => ({cols: 2, rows: 1})};
const actor: ActorView = {id: 'techne', art: 'techne', color: '#ff0000', pose: 'idle', frame: 0, x: 4, facing: 1};
const pixels: SpritePixels = (_art, _pose, frame) => ({width: 2, height: 2, pixels: [frame % 2 ? '#0000ff' : '#ff0000', null, '#00ff00', '#ffffff']});
const stage = (view = actor): StageFrame => ({actors: [view], props: [], hidden: 0});
const sixel = (view = actor) => renderSixel(stage(view), geometry, {x: 0, y: 6}, colors.stage, pixels);
const textOf = (row: readonly SideSegment[]) => row.map(segment => segment.text).join('');
const cellAt = (row: readonly SideSegment[], x: number) => row.flatMap(segment => [...segment.text].map(text => ({...segment, text})))[x];

test('half blocks draw a sprite, mirror its facing and clip it at the wing', () => {
  const draw = (view: ActorView) => renderHalfBlock(stage(view), geometry, colors, pixels)[2]!;
  assert.deepEqual(cellAt(draw(actor), 4), {text: '▀', color: '#ff0000', bg: '#00ff00'});
  assert.deepEqual(cellAt(draw(actor), 5), {text: '▀', color: colors.stage, bg: '#ffffff'});
  assert.deepEqual(cellAt(draw({...actor, facing: -1, x: -1}), 0), cellAt(draw(actor), 4));
  assert.equal(textOf(draw({...actor, x: 19})).length, 20);
});

test('the bubble sits on row 0 and the spotlight narrows towards the top', () => {
  const frame = {...stage({...actor, bubble: 'Well played.'}), spotlight: {actor: actor.id, x: 1, width: 10}};
  const lines = renderHalfBlock(frame, geometry, colors, pixels);
  assert.equal(lines.length, geometry.rows);
  assert.match(textOf(lines[0]!), /Well played\./);
  assert.equal(cellAt(lines[1]!, 1)?.bg, colors.stage);
  assert.equal(cellAt(lines[1]!, 5)?.bg, colors.light);
});

test('full-height actors leave their cards, speech and status marks visible in both backends', () => {
  const compact = {...geometry, cols: 34, rows: 4, spriteCells: () => ({cols: 4, rows: 2})};
  const frame: StageFrame = {actors: [{...actor, x: 10, bubble: 'Your part.'}, {...actor, id: 'guest', x: 24, mark: '!'}],
    props: [{kind: 'card', x: 12, y: 1, color: actor.color}], hidden: 0};
  for (const lines of [renderHalfBlock(frame, compact, colors, pixels), renderSixel(frame, compact, {x: 0, y: 0}, colors.stage, pixels).lines]) {
    const top = textOf(lines[0]!);
    assert.ok(top.includes('Your part.') && top.includes('▤') && top.includes('!'), top);
    assert.equal(top.length, compact.cols);
  }
});

test('sixel lines leave sprite cells blank and placements use absolute cells and real pixels', () => {
  const {lines, sprites} = sixel();
  assert.equal(textOf(lines[2]!).slice(4, 6), '  ');
  assert.equal(sprites.length, 1);
  const {spec, ...spot} = sprites[0]!;
  assert.deepEqual(spot, {id: 'theater:techne:idle:0', x: 4, y: 8, cols: 2, rows: 1});
  assert.deepEqual([spec.outWidth, spec.outHeight], [8, 8]);
  assert.equal(imageGraphics.keyOf(sixel({...actor, frame: 100}).sprites[0]!.spec), imageGraphics.keyOf(spec));
  const clipped = sixel({...actor, facing: -1, x: -1}).sprites[0]!;
  assert.deepEqual([clipped.x, clipped.cols, clipped.spec.crop.x, clipped.spec.crop.width], [0, 1, 1, 1]);
});

test('full theater keeps feet directly above an unbroken stage edge in both backends', () => {
  const art = loadArt('techne');
  const stageColors = stagePalette(colors.stage);
  for (const [size, rows, height, width] of [['mini', 8, 6, 8], ['full', 28, 18, 18]] as const) {
    const stageGeometry: StageGeometry = {cols: 80, rows, size: 'full', cell: {width: 10, height: 20},
      spriteCells: () => ({cols: width, rows: height})};
    const sprite = spriteFrame(art, size, 'idle', 0);
    assert.equal(sprite.height, 137);
    assert.ok(sprite.pixels.slice(-sprite.width).some(Boolean));
    const artPixels = () => sprite;
    const frame = {...stage(), spotlight: {actor: actor.id, x: actor.x - 1, width: width + 2}};
    const edge = stageEdge(stageGeometry);
    const {lines, sprites: [spot]} = renderSixel(frame, stageGeometry, {x: 0, y: 0}, colors.stage, artPixels);
    assert.ok(spot);
    assert.equal(spot.y + spot.rows - 1, edge - 1);
    assert.equal(spot.spec.crop.y + spot.spec.crop.height - 1, 136);
    assert.equal(spot.spec.bg, stageColors.light);
    for (let y = spot.y; y < edge; y++) for (let x: number = spot.x; x < spot.x + spot.cols; x++) {
      assert.equal(cellAt(lines[y]!, x)?.bg, spot.spec.bg);
    }
    const halfBlock = {...stageGeometry, cell: {width: 1, height: 2}, spriteCells: () => ({cols: 24, rows: height})};
    const halfPixels = size === 'mini' ? () => spriteFrame(art, 'tiny', 'idle', 0) : artPixels;
    const blocks = renderHalfBlock(frame, halfBlock, stageColors, halfPixels);
    const last = blocks[edge - 1]!;
    assert.ok(last.some(cell => cell.text.includes('▀') && cell.bg !== stageColors.light), 'feet reach the last half-cell');
    for (const edgeLine of [lines[edge], blocks[edge]]) assert.deepEqual(edgeLine, [{text: ' '.repeat(stageGeometry.cols), bg: stageColors.floor}]);
  }
});

test('the colored nameplate sits above the actor in perch and full mode', () => {
  const frame = {...stage({...actor, x: 20}), nameplate: {actor: actor.id, text: 'Techne · idle'}};
  const bounds = {...geometry, cols: 44, rows: 20};
  const expectedRow = spriteTop(bounds, actor.art) - 1;
  for (const lines of [renderHalfBlock(frame, bounds, colors, pixels), renderSixel(frame, bounds, {x: 0, y: 0}, colors.stage, pixels).lines]) {
    assert.equal(lines[expectedRow]?.find(part => part.color === actor.color)?.text, 'Techne · idle');
  }
  const above = renderPerch(frame, {...bounds, size: 'perch'}, 5, () => undefined).filter(cell => cell.y === expectedRow + 5);
  assert.equal(above.map(cell => cell.text).join(''), 'Techne · idle');
  assert.ok(above.every(cell => cell.color === actor.color));
});

test('perch half-block rendering skips transparent cells and uses the background below each remaining half', () => {
  const perch = {...geometry, size: 'perch' as const, spriteCells: () => ({cols: 4, rows: 1})};
  const sparse: SpritePixels = () => ({width: 4, height: 2, pixels: ['#ff0000', null, null, '#ffffff', null, '#0000ff', null, '#00ff00']});
  const spriteY = 5 + spriteTop(perch, actor.art);
  assert.deepEqual(renderPerch(stage(), perch, 5, x => x === 4 ? colors.stage : colors.light, sparse), [
    {x: 4, y: spriteY, text: '▀', color: '#ff0000', bg: colors.stage},
    {x: 5, y: spriteY, text: '▄', color: '#0000ff', bg: colors.light},
    {x: 7, y: spriteY, text: '▀', color: '#ffffff', bg: '#00ff00'},
  ]);
});

const symbol = {glyph: '!', palette: {r: '#dd5522', g: '#55aa44'}, rows: ['r....', '.....', '..g.r', '..g..', '....r']};

test('perch symbols stay above the actor and inside the stage, and leave transparent cells alone', () => {
  const perch = {...geometry, size: 'perch' as const, rows: 11};
  const view = {...actor, x: 19, symbol};
  const top = spriteTop(perch, view.art);
  const cells = renderPerch(stage(view), perch, 2, () => colors.light, pixels).filter(cell => cell.y < top + 2);
  assert.deepEqual(cells, [
    {x: 15, y: top - 1, text: '▄', color: symbol.palette.r, bg: colors.light},
    {x: 17, y: top, text: '▄', color: symbol.palette.g, bg: colors.light},
    {x: 19, y: top, text: '▄', color: symbol.palette.r, bg: colors.light},
    {x: 17, y: top + 1, text: '▀', color: symbol.palette.g, bg: colors.light},
    {x: 19, y: top + 1, text: '▄', color: symbol.palette.r, bg: colors.light},
  ]);
});

test('pixel symbols leave room for the nameplate and speech, and fall back in cramped or text-only views', () => {
  const perch = {...geometry, size: 'perch' as const, rows: 11, cols: 32};
  const view = {...actor, x: 12, bubble: 'Your part.', symbol};
  const frame = {...stage(view), nameplate: {actor: actor.id, text: 'Techne · idle'}};
  const top = spriteTop(perch, view.art);
  const cells = renderPerch(frame, perch, 0, () => undefined, pixels);
  const labels = cells.filter(cell => cell.y === top - 1).map(cell => cell.text).join('');
  assert.match(labels, /Techne · idle/);
  assert.match(labels, /Your part\./);
  assert.ok(cells.some(cell => cell.y === top - 2 && cell.color === symbol.palette.r));
  assert.ok(!cells.some(cell => cell.y === top - 1 && cell.color === symbol.palette.r));

  const short = renderHalfBlock(stage({...actor, symbol}), geometry, colors, pixels);
  assert.match(textOf(short[1]!), /!/);
  const textOnly = renderStage(stage({...actor, symbol}), {...geometry, rows: 12}, colors);
  assert.match(textOf(textOnly[9]!), /!/);
  const full = renderHalfBlock(stage({...actor, symbol}), {...geometry, rows: 12}, colors, pixels);
  assert.equal(cellAt(full[7]!, actor.x - 3)?.color, symbol.palette.r);
});

test('name plates fit inside the viewport and leave room for symbols in both renderers', () => {
  const red = '#ff0000';
  const sprite = {width: 3, height: 3, pixels: [red, null, null, null, red, null, null, null, red]};
  const text = 'Techne · Editing a long path';
  for (const pixelScale of [undefined, 3]) {
    const bounds = {...geometry, size: 'perch' as const, cell: {width: 10, height: 20}, rows: 11,
      ...(pixelScale !== undefined && {pixelScale})};
    const box = spriteFootprint(sprite, bounds);
    const perched = {...bounds, spriteCells: () => box};
    const view = {...actor, x: bounds.cols - box.cols, sprite, symbol, plateColor: red};
    const frame = {...stage(view), nameplate: {actor: actor.id, text}};
    const top = spriteTop(perched, actor.art);
    const graphics = pixelScale ? critterSixels(frame, perched, {}, colors.stage) : undefined;
    const cells = renderPerch(frame, perched, 0, () => colors.stage, undefined, graphics?.placeIcon);
    if (graphics) {
      const plate = graphics.sprites.find(item => item.id === 'critter-icon:plate:techne')!;
      const icon = graphics.sprites.find(item => item.id === 'critter-icon:techne')!;
      assert.ok(plate && icon);
      assert.equal(plate.x + plate.cols, bounds.cols, 'plate fits right edge');
      assert.ok(icon.y * bounds.cell.height + (icon.spec.topPadding ?? 0) + icon.spec.outHeight <=
        plate.y * bounds.cell.height + (plate.spec.topPadding ?? 0), 'symbol leaves room above the plate');
      assert.equal(cells.length, 0, 'nameplate is a Sixel image');
      continue;
    }
    const plate = cells.filter(cell => cell.y === top - 1);
    const corners = [plate[0]!, plate.at(-1)!];
    assert.deepEqual(corners.map(cell => [cell.x, cell.text, cell.bg]), [[0, '▄', colors.stage], [bounds.cols - 1, '▄', colors.stage]]);
    assert.match(plate.slice(1, -1).map(cell => cell.text).join(''), /^Techne · Editing/);
    assert.equal(plate[1]!.bg, corners[0]!.color);
    assert.ok(contrastRatio(plate[1]!.bg!, plate[1]!.color!) >= TEXT_CONTRAST);
    assert.ok(cells.some(cell => cell.y < top - 1 && cell.color === symbol.palette.r));
  }
});

test('animated symbols leave the name plate and a neighbor untouched in both renderers', () => {
  const sprite = {width: 6, height: 6, pixels: Array<string>(36).fill(colors.text)};
  const icon = loadCritterSymbols('mini').heart;
  for (const pixelScale of [undefined, 3]) {
    const geometry = {size: 'perch' as const, cols: 45, rows: 27,
      cell: pixelScale ? {width: 10, height: 20} : {width: 1, height: 2}, ...(pixelScale && {pixelScale})};
    const box = spriteFootprint(sprite, geometry), bounds = {...geometry, spriteCells: () => box};
    const view = {...actor, x: 32, y: 20, sprite, plateColor: actor.color};
    const neighbor = {...view, id: 'kalon', x: 31, y: 15};
    const frame = {...stage(view), actors: [view, neighbor], nameplate: {actor: view.id, text: 'Techne · Waiting for input'}};
    const catalogue = {};
    const baselineGraphics = pixelScale ? critterSixels(frame, bounds, catalogue, colors.stage) : undefined;
    const baseline = renderPerch(frame, bounds, 0, () => colors.stage, undefined, baselineGraphics?.placeIcon);
    const plate = baselineGraphics?.sprites.find(spot => spot.id === 'critter-icon:plate:techne');
    let painted = 0;
    for (let tick = 0; tick < 10; tick++) {
      const animated = {...frame, actors: [{...view, symbol: icon, symbolFrames: symbolFrames('heart', tick, true)}, neighbor]};
      const graphics = pixelScale ? critterSixels(animated, bounds, catalogue, colors.stage) : undefined;
      const cells = renderPerch(animated, bounds, 0, () => colors.stage, undefined, graphics?.placeIcon);
      for (const cell of baseline) assert.deepEqual(cells.find(item => item.x === cell.x && item.y === cell.y), cell);
      if (!graphics) {if (cells.length > baseline.length) painted++; continue;}
      const heart = graphics.sprites.find(spot => spot.id === 'critter-icon:techne');
      if (!heart) continue;
      painted++;
      const {width, height} = bounds.cell;
      const y = heart.y * height + (heart.spec.topPadding ?? 0), x = heart.x * width + (heart.spec.leftPadding ?? 0);
      assert.ok(plate && y + heart.spec.outHeight <= plate.y * height + (plate.spec.topPadding ?? 0), 'leave the raster plate clear');
      assert.equal(graphics.sprites.find(item => item.id === plate.id)?.spec.image, plate.spec.image, 'cache the name and status across animation ticks');
      assert.ok(x >= (neighbor.x + box.cols) * width || x + heart.spec.outWidth <= neighbor.x * width ||
        y >= (neighbor.y + box.rows) * height || y + heart.spec.outHeight <= neighbor.y * height);
    }
    assert.ok(painted >= 7, 'the animation is visible through most of its path');
  }
});

test('plate composes the authored cap, emblem and two fonts with a gap around the separator', () => {
  const color = '#7da1de';
  const idle = composePlate('logox', 'Logox', 'idle', color, 230)!;
  const work = composePlate('logox', 'Logox', 'Reviewing src/tui/theater.ts', color, 230)!;
  assert.equal(idle.height, 11);
  assert.equal(idle.pixels.length, idle.width * idle.height);
  assert.deepEqual(idle.pixels.slice(0, 3), [null, null, null]);
  assert.equal(idle.pixels[3 * idle.width + 2], '#e5bb78', 'Logox emblem stencil starts at (2, 3)');
  const columns = (tone: string) => idle.pixels.flatMap((pixel, i) => pixel === tone ? [i % idle.width] : []);
  const text = columns(mixHex(color, '#fcf2f7', 0.08));
  const status = columns(mixHex(color, '#d1c5e4', 0.27));
  assert.ok(text.length && status.length);
  assert.equal(Math.min(...status) - Math.max(...text) - 1, 9, 'four blank pixels on each side of the centred dot');
  assert.equal(idle.pixels[5 * idle.width + Math.max(...text) + 5], mixHex(color, '#8585ae', 0.63));
  assert.ok(work.width > idle.width);
  assert.equal(composePlate('logox', 'Logox', 'idle', color, 230), idle);
  const narrow = composePlate('logox', 'Logox', 'Reviewing src/tui/theater.ts', color, idle.width)!;
  assert.ok(narrow.width <= idle.width && narrow.height === idle.height);
  assert.notDeepEqual(narrow.pixels, idle.pixels);
  assert.notDeepEqual(composePlate('logox', 'Logox', 'idle', '#e5c07b', 230)?.pixels, idle.pixels);
  assert.equal(composePlate('logox', 'Logox', 'idle', color, 10), undefined);
});

test('three drifting z particles fit at once with a clear perch', () => {
  const effects = symbolFrames('z', 35, true);
  const sprite = {width: 12, height: 12, pixels: Array<string>(144).fill(colors.light)};
  for (const pixelScale of [undefined, 3]) {
    const icon = loadCritterSymbols(pixelScale ? 'full' : 'mini').z;
    assert.ok('rows' in icon);
    const geometry = {size: 'perch' as const, cols: 60, rows: 32,
      cell: pixelScale ? {width: 10, height: 20} : {width: 1, height: 2}, ...(pixelScale && {pixelScale})};
    const bounds = {...geometry, spriteCells: () => spriteFootprint(sprite, geometry)};
    const frame = stage({...actor, x: 40, y: 25, sprite, symbol: icon, symbolFrames: effects});
    const graphics = pixelScale ? critterSixels(frame, bounds, {}, colors.stage) : undefined;
    const cells = renderPerch(frame, bounds, 0, () => colors.stage, undefined, graphics?.placeIcon);
    if (graphics) assert.equal(graphics.sprites.filter(spot => spot.id.startsWith('critter-icon:')).length, 3);
    else for (const {opacity} of effects) {
      const colorsForIcon = symbolBitmap(icon, stagePalette().stage, opacity).pixels.filter(Boolean);
      assert.ok(cells.some(cell => colorsForIcon.includes(cell.color ?? null) || colorsForIcon.includes(cell.bg ?? null)));
    }
  }
});

test('a moved Sixel symbol keeps its source raster and encodes only transparent sub-cell padding', async () => {
  const bounds = {...geometry, size: 'perch' as const, rows: 12, cell: {width: 10, height: 20}, pixelScale: 3};
  const bitmap = {width: 1, height: 1, pixels: ['#ff0000']};
  const graphics = critterSixels(stage(), bounds, {}, colors.stage);
  graphics.placeIcon('first', 14, 27, bitmap);
  graphics.placeIcon('second', 24, 47, bitmap);
  const [first, second] = graphics.sprites;
  assert.ok(first && second);
  assert.deepEqual([first.x, first.y, first.spec.leftPadding, first.spec.topPadding], [1, 1, 4, 7]);
  assert.equal(imageGraphics.keyOf(first.spec), imageGraphics.keyOf(second.spec));
  const data = await waitFor(() => imageGraphics.encoded(first.spec), Boolean, {label: 'sub-cell symbol'});
  assert.equal(imageGraphics.cached(second.spec), data);
  const decoded = decodeSixel(data!);
  assert.deepEqual([decoded.width, decoded.height], [7, 10]);
  assert.ok(decoded.pixels.slice(0, 7 * 7).every(pixel => pixel === null));
  assert.deepEqual(decoded.pixels.slice(-7), [null, null, null, null, [255, 0, 0], [255, 0, 0], [255, 0, 0]]);
});

test('scaled critter pixels are sharp, bottom aligned and transparent', async () => {
  const sprite = {width: 2, height: 2, pixels: ['#ff0000', null, null, '#00ff00']};
  const bounds = {...geometry, size: 'perch' as const, cell: {width: 5, height: 8}, pixelScale: 3};
  const box = spriteFootprint(sprite, bounds);
  const [spot] = critterSixels(stage({...actor, sprite}), {...bounds, spriteCells: () => box}, {}, colors.stage).sprites;
  assert.ok(spot);
  assert.deepEqual([spot.y, spot.cols, spot.rows, spot.spec.outWidth, spot.spec.outHeight, spot.spec.topPadding], [2, 2, 1, 6, 6, 2]);
  const data = await waitFor(() => imageGraphics.encoded(spot.spec), value => value !== undefined, {label: 'scaled critter'});
  assert.match(data!, /^\x1bP0;1;0q/);
  const {width, height, pixels: decoded} = decodeSixel(data!);
  assert.deepEqual([width, height], [6, 8]);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const expected = y < 2 ? null : y < 5 && x < 3 ? [255, 0, 0] : y >= 5 && x >= 3 ? [0, 255, 0] : null;
    assert.deepEqual(decoded[y * width + x], expected);
  }
});

test('perched feet end below the hairline in Sixel and in the border row in half blocks', async () => {
  const red = '#ff0000';
  const sprite = {width: 2, height: 4, pixels: Array<string>(8).fill(red)};
  const options = {size: 'perch' as const, composerLedge: true as const};
  const view = {...actor, sprite};
  const raster = {...options, cell: {width: 10, height: 20}, pixelScale: 3};
  const bounds = {...geometry, ...raster, rows: 10, spriteCells: () => critterFootprint(sprite, raster)};
  const [spot] = critterSixels(stage(view), bounds, {}, colors.stage).sprites;
  assert.ok(spot);
  const border = stageEdge(bounds) - 1;
  assert.equal(spot.y + spot.rows - 1, border);
  const sixel = await waitFor(() => imageGraphics.encoded(spot.spec), Boolean, {label: 'grounded body'});
  const decoded = decodeSixel(sixel!);
  assert.equal(spot.y * raster.cell.height + decoded.height, border * raster.cell.height + raster.cell.height / 2 + PERCH_DEPTH * raster.pixelScale);
  assert.ok(decoded.pixels.at(-1));
  const halves = {...bounds, ...options, cell: {width: 1, height: 2}};
  const {pixelScale: _, ...halfGeometry} = halves;
  const frame = {...halfGeometry, spriteCells: () => critterFootprint(sprite, halfGeometry)};
  assert.equal(footInset(frame), 0);
  const occupied = renderPerch(stage(view), frame, 0, () => colors.stage);
  assert.equal(Math.max(...occupied.map(cell => cell.y)), border);
  assert.deepEqual(occupied.find(cell => cell.y === border && cell.x === view.x), {text: '▀', color: red, bg: red, x: view.x, y: border});
});

test('a pile has one ground shadow and a small head shadow, and a carried shadow stays at the projected drop', () => {
  const sprite = {width: 14, height: 12, pixels: Array<string>(14 * 12).fill(colors.text)};
  const raster = {size: 'perch' as const, cell: {width: 10, height: 20}, pixelScale: 3, composerLedge: true as const};
  const box = critterFootprint(sprite, raster);
  const bounds = {...geometry, ...raster, cols: 60, rows: 22, spriteCells: () => box};
  const edge = stageEdge(bounds);
  const a = {...actor, sprite, x: 27, y: edge - box.rows};
  const b = {...a, id: 'kalon', y: a.y - box.rows};
  const destinations = new Map([a, b].map(view => [view.id, {id: view.id, x: view.x, y: view.y, ...box}]));
  const shadows = critterShadows([a, b], destinations, bounds, 'light');
  assert.deepEqual(shadows.map(spot => [spot.id, spot.onActor]), [[a.id, undefined], [b.id, a.id]]);
  assert.equal(shadows[0]!.y, edge - 1);
  assert.ok(shadows[1]!.sprite.width < shadows[0]!.sprite.width);
  const hop = critterShadows([{...a, sprite: {...sprite, lift: 2}}], destinations, bounds, 'light')[0]!;
  assert.ok(hop.sprite.width < shadows[0]!.sprite.width);
  const dragged = critterShadows([a, {...b, x: 5, y: 2}], destinations, bounds, 'light', {id: b.id, x: 17}).find(spot => spot.id === b.id)!;
  assert.equal(dragged.onActor, undefined);
  assert.equal(dragged.y, edge - 1);
  assert.ok(dragged.x >= 17 && dragged.x < 17 + box.cols);
  assert.ok(dragged.sprite.width < shadows[0]!.sprite.width);
});

test('shadow strength controls ordered coverage and leaves the backdrop visible through the holes', () => {
  const sprite = {width: 16, height: 12, pixels: Array<string>(16 * 12).fill(colors.text)};
  const size = {size: 'perch' as const, pixelScale: 3, cell: {width: 10, height: 20}};
  const bounds = {...geometry, ...size, rows: 12, spriteCells: () => spriteFootprint(sprite, size)};
  const cast = [{...actor, sprite}];
  const [light] = critterShadows(cast, new Map(), bounds, 'light');
  const [medium] = critterShadows(cast, new Map(), bounds, 'medium');
  const pixels = light!.sprite.pixels, stronger = medium!.sprite.pixels;
  const width = light!.sprite.width, offset = 2 * width + (width - (sprite.width - 2) * size.pixelScale) + 20;
  assert.deepEqual(pixels.slice(offset, offset + 8).map(Boolean), [true, false, true, false, true, false, true, false]);
  assert.deepEqual(new Set(pixels), new Set([null, mixHex(palette.muted, palette.bg, 0.55)]));
  assert.ok(pixels.filter(Boolean).length * 2 < pixels.length);
  assert.ok(pixels.every((pixel, i) => pixel === null || stronger[i] === pixel));
  assert.ok(stronger.filter(Boolean).length > pixels.filter(Boolean).length);
  assert.deepEqual(critterShadows(cast, new Map(), bounds, 'off'), []);
  assert.deepEqual(critterShadows(cast, new Map(), geometry, 'medium'), []);
});

test('a stacked critter stands on the head below it instead of floating at the cell boundary', () => {
  // Two transparent rows above the head, as in the real art.
  const sprite = {width: 8, height: 8, pixels: Array.from({length: 64}, (_, i) => i < 16 ? null : '#ff0000')};
  const raster = {size: 'perch' as const, cell: {width: 10, height: 20}, pixelScale: 3, composerLedge: true as const};
  const bounds = {...geometry, ...raster, cols: 40, rows: 12, spriteCells: () => critterFootprint(sprite, raster)};
  const rows = bounds.spriteCells().rows, floor = stageEdge(bounds) - rows;
  const lower = {...actor, id: 'kalon', x: 10, y: floor, sprite}, upper = {...actor, id: 'logox', x: 10, y: floor - rows, sprite};
  const placed = critterSixels({actors: [lower, upper], props: [], hidden: 0}, bounds, {}, colors.stage).sprites;
  const top = (id: string) => {
    const entry = placed.find(item => item.id === 'critter:' + id)!;
    return entry.y * raster.cell.height + entry.spec.topPadding!;
  };
  const head = top('kalon') + 2 * raster.pixelScale, feet = top('logox') + sprite.height * raster.pixelScale;
  assert.equal(feet, head + raster.pixelScale * PERCH_DEPTH);
});

test('moving or hiding a perch over the composer restores its hairline before drawing sprites', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  const sprite = {width: 2, height: 4, pixels: Array<string>(8).fill('#ff0000')};
  const raster = {size: 'perch' as const, cell: {width: 10, height: 20}, pixelScale: 3, composerLedge: true as const};
  const bounds = {...geometry, ...raster, rows: 8, spriteCells: () => critterFootprint(sprite, raster)};
  const border = stageEdge(bounds) - 1, catalogue = {};
  const rule = {y: border, color: () => colors.light};
  const show = (x?: number) => {
    const perch = x === undefined ? undefined : {rule, animate: () => ({cells: [], busy: false,
      sprites: critterSixels(stage({...actor, x, sprite}), bounds, catalogue, colors.stage).sprites})};
    plane.present({...base, height: border, perch});
    plane.flush();
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    show(2);
    await waitFor(() => writes.some(chunk => chunk.includes('\x1bP')), Boolean, {label: 'perch over the rule'});
    writes.length = 0;
    show(7);
    assert.equal(writes.length, 1);
    const moved = plain(writes[0]!);
    const ruleText = `\x1b[${border + 1};1H${'─'.repeat(bounds.cols)}`;
    assert.ok(moved.includes(ruleText) && moved.indexOf(ruleText) < moved.indexOf('\x1bP'));
    assert.ok(!moved.includes(`\x1b[${border + 2};`), 'composer input is untouched');
    writes.length = 0;
    show();
    assert.ok(plain(writes.join('')).includes(ruleText));
    assert.doesNotMatch(writes.join(''), /\x1bP/);
    const peak = mixHex(palette.strong, palette.accent, 0.45);
    const label = ' ↓ 3 ', inset = ('──' + label).padEnd(bounds.cols, '─');
    const glowing = new Chalk({level: 3}).hex(peak)(label);
    plane.afterInkWrite(`\x1b[${border + 1};1H` + inset.replace(label, glowing));
    show(2);
    writes.length = 0;
    plane.hide();
    assert.ok(plain(writes.join('')).includes(inset), 'erasing the perch restores the jump label from Ink');
    const screen = new TerminalScreen();
    screen.write(writes.join(''));
    assert.deepEqual(screen.foregroundColors[border]!.slice(2, 2 + label.length), Array(label.length).fill(peak));
    assert.deepEqual(screen.backgroundColors[border]!.slice(1, 8), Array(7).fill(undefined));
    screen.destroy();
  } finally {plane.dispose();}
});

test('unchanged composed pose ticks reuse their Sixel image and do not encode again', async () => {
  const art = loadCritter('techne');
  const bounds = {...geometry, rows: 20, size: 'perch' as const, cell: {width: 10, height: 20}, pixelScale: 3};
  const stageGeometry = {...bounds, spriteCells: () => spriteFootprint(art, bounds)};
  const catalogue = new Map([['techne', art]]);
  const rasterAt = (frame: number) => critterSixels(stage({...actor, frame, sprite: composeCritter(art, 'idle', frame, {motion: false})}),
    stageGeometry, catalogue, colors.stage).sprites[0]!;
  let encodes = 0;
  const stop = imageGraphics.subscribe(() => {encodes++;});
  try {
    const first = rasterAt(0);
    assert.ok(await waitFor(() => imageGraphics.encoded(first.spec), value => value !== undefined, {label: 'first idle critter'}));
    for (const tick of [1, 7, 14, 200]) {
      const next = rasterAt(tick);
      assert.equal(next.spec.image, first.spec.image);
      assert.equal(imageGraphics.keyOf(next.spec), imageGraphics.keyOf(first.spec));
      assert.ok(imageGraphics.encoded(next.spec));
    }
    assert.equal(encodes, 1);
  } finally {stop();}
});

test('native odd-height critters align to the hairline and full theater doubles each pixel exactly', () => {
  const sprite = {width: 1, height: 3, pixels: ['#ff0000', null, '#0000ff']};
  const frame = stage({...actor, sprite});
  const perch = {...geometry, size: 'perch' as const, rows: 6, spriteCells: () => ({cols: 1, rows: 2})};
  assert.deepEqual(renderPerch(frame, perch, 10, () => undefined), [
    {x: actor.x, y: 13, text: '▄', color: '#ff0000'},
    {x: actor.x, y: 14, text: '▄', color: '#0000ff'},
  ]);
  const full = {...geometry, rows: 6, spriteCells: () => ({cols: 2, rows: 3})};
  const lines = renderHalfBlock(frame, full, colors);
  assert.deepEqual(cellAt(lines[2]!, actor.x), {text: '▀', color: '#ff0000', bg: '#ff0000'});
  assert.deepEqual(cellAt(lines[2]!, actor.x + 1), cellAt(lines[2]!, actor.x));
  assert.deepEqual(cellAt(lines[3]!, actor.x), {text: ' ', bg: colors.stage});
  assert.deepEqual(cellAt(lines[4]!, actor.x), {text: '▀', color: '#0000ff', bg: '#0000ff'});
  assert.deepEqual(cellAt(lines[5]!, actor.x), {text: ' ', bg: colors.floor});
});

const base = {rows: [], width: 20, height: 6, start: 0, selection: null};
async function withBand(run: (plane: TerminalPlane, writes: string[], show: (x: number) => void) => Promise<void>) {
  const writes: string[] = [];
  const plane = new TerminalPlane(chunk => writes.push(chunk));
  const show = (x: number) => {
    const band: PlaneBand = {y: 6, width: 20, height: 4, animate: () => ({...sixel({...actor, x}), busy: false})};
    plane.present({...base, band});
    plane.flush();
  };
  imageGraphics.configure({protocol: 'sixel', cell: geometry.cell});
  try {
    plane.afterInkWrite('\x1b[?1049h');
    show(4);
    await waitFor(() => writes.join('').includes('\x1bP'), Boolean, {label: 'first sprite'});
    writes.length = 0;
    await run(plane, writes, show);
  } finally {
    plane.dispose();
    imageGraphics.configure({protocol: 'halfblock'});
  }
}
const plain = (write: string) => write.replace(/\x1b\[[\d;]*m/g, '');

test('band sprites move without trails in a single synchronized write', async () => {
  await withBand(async (_plane, writes, show) => {
    show(5);
    assert.equal(writes.length, 1);
    const output = plain(writes[0]!);
    assert.ok(output.startsWith('\x1b[?2026h') && output.endsWith('\x1b[?2026l'));
    assert.match(output, /\x1b\[9;5H \x1b/);
    assert.match(output, /\x1b\[9;6H\x1bP/);
    assert.ok(!output.includes('\x1b[9;1H'), 'the rest of the row stays on screen');
  });
});

test('band covered: hiding or dropping the band clears pixels and presenting redraws from cache', async () => {
  await withBand(async (plane, writes, show) => {
    for (const hide of [() => plane.hide(), () => {plane.present(base); plane.flush();}]) {
      hide();
      assert.match(plain(writes.join('')), /\x1b\[9;1H {20}|\x1b\[9;5H {2}/);
      writes.length = 0;
      show(4);
      assert.match(plain(writes.join('')), /\x1b\[9;5H\x1bP/);
      writes.length = 0;
    }
  });
});

test('a cold frame holds the old pixels until the synchronized replacement is ready', async () => {
  await withBand(async (plane, writes) => {
    const band: PlaneBand = {y: 6, width: 20, height: 4, animate: () => ({...sixel({...actor, frame: 1, x: 5}), busy: false})};
    plane.present({...base, band});
    plane.flush();
    assert.ok(writes.every(chunk => !plain(chunk).includes('\x1b[9;5H')), 'the outgoing column stays until the replacement arrives');
    await waitFor(() => writes.find(chunk => chunk.includes('\x1bP')), Boolean, {label: 'replacement sprite'});
    assert.match(plain(writes.at(-1)!), /\x1b\[9;5H[^\x1b]\x1b\[9;6H\x1bP/);
  });
});

test('the band restores its pixels after Ink erases from a screen row', async () => {
  await withBand(async (plane, writes) => {
    plane.beginOutput();
    plane.afterInkWrite('\x1b[7;1H\x1b[J');
    plane.endOutput();
    assert.match(plain(writes.join('')), /\x1b\[9;5H\x1bP/);
  });
});

test('plane coalesces updates and stops animation until drain, including a pre-existing backlog', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const terminal = new TerminalScreen(), writes: string[] = [];
  let ticks = 0, blocked = false;
  Object.defineProperty(terminal, 'writableNeedDrain', {get: () => blocked});
  const plane = new TerminalPlane(text => {writes.push(text); return false;}, undefined, undefined, undefined, terminal);
  const show = (text: string) => {
    plane.present({...base, band: {y: 6, height: 1, width: 8, animate: () => {
      ticks++;
      return {lines: [[{text}]], sprites: [], busy: true};
    }}});
    plane.flush();
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    blocked = true;
    show('initial');
    assert.equal(ticks, 0);
    blocked = false;
    terminal.emit('drain');
    assert.equal(writes.length, 1);
    show('middle');
    show('latest');
    t.mock.timers.tick(500);
    assert.equal(ticks, 1);
    assert.equal(terminal.listenerCount('drain'), 1);
    terminal.emit('drain');
    assert.equal(ticks, 2);
    assert.equal(writes.length, 2);
    assert.match(writes[1]!, /latest/);
    assert.doesNotMatch(writes[1]!, /middle/);
  } finally {plane.dispose(); terminal.destroy();}
  assert.equal(terminal.listenerCount('drain'), 0);
});

test('a plane without a terminal stream never wedges when output returns false', () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => {writes.push(text); return false;});
  const show = (text: string) => {
    plane.present({...base, band: {y: 6, height: 1, width: 8, animate: () => ({lines: [[{text}]], sprites: [], busy: false})}});
    plane.flush();
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    show('first');
    show('second');
    assert.equal(writes.length, 2);
    assert.match(writes[1]!, /second/);
  } finally {plane.dispose();}
});

test('only explicit blur suspends the animation clock and focus immediately resumes it', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const before = terminalFocus();
  setTerminalFocus(undefined);
  const plane = new TerminalPlane(() => {});
  let ticks = 0;
  try {
    plane.afterInkWrite('\x1b[?1049h');
    plane.present({...base, band: {y: 6, height: 1, width: 5, animate: () => {
      ticks++;
      return {lines: [[{text: String(ticks)}]], sprites: [], busy: true};
    }}});
    plane.flush();
    t.mock.timers.tick(100);
    assert.equal(ticks, 2);
    setTerminalFocus(false);
    t.mock.timers.tick(500);
    assert.equal(ticks, 2);
    plane.flush();
    assert.equal(ticks, 3, 'a content repaint still runs');
    t.mock.timers.tick(500);
    assert.equal(ticks, 3);
    setTerminalFocus(true);
    assert.equal(ticks, 4);
    t.mock.timers.tick(100);
    assert.equal(ticks, 5);
  } finally {plane.dispose(); setTerminalFocus(before);}
});

test('band animation wakes without timeline activity and stops when the strip is still', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  let ticks = 0;
  try {
    plane.afterInkWrite('\x1b[?1049h');
    plane.present({...base, band: {y: 6, height: 1, width: 2, animate: (_now, motion) => {
      assert.equal(motion, true);
      ticks++;
      return {lines: [[{text: String(ticks)}]], sprites: [], busy: ticks < 2};
    }}});
    plane.flush();
    await waitFor(() => ticks, count => count === 2, {label: 'band clock'});
    assert.equal(writes.length, 2);
  } finally {plane.dispose();}
});

test('prewarm encodes each frame once and rendering reuses both directions', async () => {
  imageGraphics.clear();
  let encodes = 0;
  const stop = imageGraphics.subscribe(() => {encodes++;});
  try {
    const warm = () => prewarmSprites(['techne'], 'full', geometry.cell, colors.stage, pixels, geometry.spriteCells, () => ({idle: 2}));
    warm();
    warm();
    for (const lit of [false, true]) for (const frame of [0, 1]) for (const facing of [1, -1] as const) {
      const view = stage({...actor, frame, facing});
      const litView = {...view, spotlight: {actor: actor.id, x: actor.x - 1, width: 4}};
      const {spec} = renderSixel(lit ? litView : view, geometry, {x: 0, y: 6}, colors.stage, pixels).sprites[0]!;
      const data = await waitFor(() => imageGraphics.cached(spec), value => value !== undefined, {label: 'prewarmed frame'});
      const decoded = decodeSixel(data!);
      assert.deepEqual(decoded.pixels[facing === 1 ? 0 : 7], frame ? [0, 0, 255] : [255, 0, 0]);
    }
    warm();
    assert.equal(encodes, 8, 'two frames in each direction and background, reused across prewarm and render');
  } finally {stop();}
});

test('perch Sixel leaves transparent pixels unset, even in a fully transparent Sixel band', async () => {
  const perch = {...geometry, size: 'perch' as const, cell: {width: 4, height: 16}};
  const alpha: SpritePixels = () => ({width: 2, height: 2, pixels: [null, null, '#00ff00', null]});
  const [spot] = sixelSprites(stage(), perch, {x: 0, y: 0}, colors.stage, alpha);
  assert.ok(spot?.spec.transparent);
  const encoded = await waitFor(() => imageGraphics.encoded(spot.spec), value => value !== undefined, {label: 'transparent perch'});
  assert.match(encoded!, /^\x1bP0;1;0q/);
  const {width, pixels: decoded} = decodeSixel(encoded!);
  assert.equal(decoded[0], null);
  assert.deepEqual(decoded[width * 8], [0, 255, 0]);
  assert.equal(decoded[width * 8 + 4], null);
});

test('a timeline update, scroll and Ink write repaint the transparent perch in the same synchronized output', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(chunk => writes.push(chunk));
  const perchGeometry = {...geometry, size: 'perch' as const};
  const perch = {animate: () => ({
    cells: [{x: 13, y: 4, text: 'P', color: colors.text}],
    sprites: sixelSprites(stage(), perchGeometry, {x: 0, y: 2}, colors.stage, pixels), busy: false,
  })};
  const row = (text: string): SceneRow => ({text, messageId: text, line: 0, railColor: '', gutterCols: 0, noSelect: true, softWrap: false, tone: 'body'});
  const rows = ['one', 'two', 'three', 'four', 'five', 'six'].map(row);
  const updated = [...rows.slice(0, 4), row('Updated history'), rows[5]!];
  const present = (rows: SceneRow[], start = 0) => {plane.present({...base, rows, start, perch}); plane.flush();};
  const assertLayered = (expected: string) => {
    assert.equal(writes.length, 1);
    const chunk = plain(writes.pop()!);
    assert.ok(chunk.startsWith('\x1b[?2026h') && chunk.endsWith('\x1b[?2026l'));
    assert.ok(chunk.indexOf(expected) >= 0 && chunk.indexOf(expected) < chunk.indexOf('\x1bP0;1;0q'));
    assert.match(chunk, /\x1b\[5;14HP/);
    assert.match(chunk, /\x1b\[5;5H\x1bP0;1;0q/);
  };
  imageGraphics.configure({protocol: 'sixel', cell: geometry.cell});
  try {
    plane.afterInkWrite('\x1b[?1049h');
    present(rows);
    await waitFor(() => writes.join('').includes('\x1bP'), Boolean, {label: 'encoded perch frame'});
    writes.length = 0;
    present(updated);
    assertLayered('Updated history');
    present([...updated.slice(1), row('seven')], 1);
    assertLayered('\x1b[1S');
    plane.beginOutput();
    plane.afterInkWrite('\x1b[5;1HInk touched this row');
    assert.equal(writes.length, 0);
    plane.endOutput();
    assertLayered('six');
    const afterScroll = [...updated.slice(1), row('seven')];
    plane.present({...base, rows: afterScroll, start: 1});
    plane.flush();
    assert.match(plain(writes.join('')), /\x1b\[5;1H\x1b\[2Ksix/);
    assert.doesNotMatch(writes.join(''), /\x1bP/);
  } finally {
    plane.dispose();
    imageGraphics.configure({protocol: 'halfblock'});
  }
});

const inkMenu = '\x1b[1;1H\x1b[J\x1b[7;1H\x1b[48;2;10;20;30m MENU ITEM ONE \x1b[0m\x1b[8;1H> menu item two\x1b[9;1H> menu item three\x1b[10;1H\x1b[38;2;1;2;3m────────────────\x1b[0m';

test('a half-block critter over docked Ink rows restores the cells it leaves', () => {
  const screen = new TerminalScreen();
  screen.columns = 40; screen.rows = 12;
  const plane = new TerminalPlane(text => {screen.write(text);});
  const rule = {y: 9, color: () => '#010203'};
  const cell = (x: number, y: number) => ({x, y, text: '▀', color: '#ff0000', bg: '#00ff00'});
  const menu = 6;
  const show = (cells: ReturnType<typeof cell>[]) => {
    plane.present({...base, width: 40, height: 6, perch: {rule, animate: () => ({cells, sprites: [], busy: false})}});
    plane.flush();
  };
  try {
    const ink = (text: string) => {plane.afterInkWrite(text); screen.write(text);};
    ink('\x1b[?1049h');
    ink(inkMenu);
    show([cell(3, menu), cell(4, menu), cell(4, menu + 1)]);
    assert.equal(screen.lines[menu]![3], '▀', 'the critter stands over the menu row');
    show([cell(20, menu), cell(21, menu + 1)]);
    assert.equal(screen.lines[menu], ' MENU ITEM ONE      ▀', 'the vacated menu cells come back as Ink drew them');
    assert.equal(screen.lines[menu + 1]!.slice(0, 15), '> menu item two');
    assert.equal(screen.lines[menu + 1]![21], '▀');
    assert.equal(screen.backgroundColors[menu]![3], '#0a141e', 'with the background Ink painted');
    show([]);
    assert.equal(screen.lines[menu], ' MENU ITEM ONE');
    assert.equal(screen.lines[menu + 1], '> menu item two');
    assert.equal(screen.lines[9]?.[0], '─', 'the hairline stays');
    // Ink rewrites a row (the menu shrinks): the next restore uses the new content.
    ink('\x1b[8;1H\x1b[2K\x1b[9;1H\x1b[2Kshort');
    show([cell(2, menu + 1)]);
    show([]);
    assert.equal(screen.lines[menu + 1], '');
    assert.equal(screen.lines[menu + 2], 'short');
  } finally {plane.dispose();}
});

test('the perch restores the same Ink border across a wide composer, including uncoloured output', () => {
  const screen = new TerminalScreen();
  screen.columns = 210;
  const plane = new TerminalPlane(text => {screen.write(text);});
  const width = 209, y = 9;
  const rule = {y, color: () => colors.light};
  const show = (occupied: boolean) => {
    const cells = occupied ? [{x: 184, y, text: '▀', color: colors.light}] : [];
    plane.present({...base, width: width - 2, height: y, perch: {rule, animate: () => ({cells, sprites: [], busy: false})}});
    plane.flush();
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    show(false);
    for (const style of ['', '\x1b[38;2;22;33;44m\x1b[48;2;55;66;77m']) {
      const line = style + '─'.repeat(width) + '\x1b[0m';
      const ink = '\x1b[10;1H' + line + '\x1b[11;1H❯ input\x1b[12;1H' + line;
      screen.write(ink);
      plane.afterInkWrite(ink);
      show(true);
      assert.equal(screen.lines[y]![184], '▀');
      // Ink invalidates just the cell behind the actor. The rest of the line
      // still carries the exact colour (or lack of it) to restore.
      plane.afterInkWrite('\x1b[10;185H\x1b[X');
      show(false);
      assert.equal(screen.lines[y], screen.lines[y + 2]);
      assert.equal(screen.lines[y + 1], '❯ input');
      assert.deepEqual(screen.foregroundColors[y], screen.foregroundColors[y + 2]);
      assert.deepEqual(screen.backgroundColors[y], screen.backgroundColors[y + 2]);
    }
  } finally {plane.dispose();}
});

test('a widened composer borrows the surviving Ink rule without overwriting the sidebar', () => {
  const screen = new TerminalScreen();
  const plane = new TerminalPlane(text => {screen.write(text);});
  const rule = {y: 6, color: () => colors.light};
  const show = (cols: number, occupied: boolean) => {
    const cells = occupied ? [24, 25].map(x => ({x, y: rule.y, text: '▀', color: colors.light})) : [];
    plane.present({...base, width: cols, side: {x: 25, width: 3, lines: []},
      perch: {rule, animate: () => ({cells, sprites: [], busy: false})}});
    plane.flush();
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    show(20, false);
    const ink = '\x1b[7;1H\x1b[38;2;22;33;44m' + '─'.repeat(20) + '\x1b[0m';
    screen.write(ink);
    plane.afterInkWrite(ink);
    show(26, true);
    screen.write('\x1b[7;26H│');
    show(26, false);
    assert.equal(screen.lines[6]!.slice(24), '─│');
    assert.equal(screen.foregroundColors[6]![24], screen.foregroundColors[6]![0]);
  } finally {plane.dispose();}
});

test('typing below the dock does not repaint or recompose an idle perch, even with relative cursor moves', () => {
  const writes: string[] = [], plane = new TerminalPlane(text => writes.push(text));
  let frames = 0;
  const perch = {frameMs: 60_000, rule: {y: 9, color: () => colors.light}, animate: () => {
    frames++;
    return {cells: [{x: 4, y: 7, text: '▀', color: colors.light}], sprites: [], busy: false};
  }};
  try {
    plane.afterInkWrite('\x1b[?1049h' + inkMenu);
    plane.present({...base, width: 40, height: 6, perch});
    plane.flush();
    writes.length = 0;
    for (let i = 0; i < 200; i++) plane.afterInkWrite('\x1b[11;4H\x1b[K/mo\x1b[3A\x1b[1G>');
    assert.equal(writes.length, 0);
    assert.equal(frames, 1);
    plane.afterInkWrite('\x1b[3C\x1b[K');
    assert.equal(writes.length, 1);
    assert.equal(plain(writes[0]!).includes('\x1b[8;5H▀'), true);
    assert.ok(writes[0]!.length < 120, 'only the affected cell is redrawn');
  } finally {plane.dispose();}
});

test('a Sixel critter leaving docked Ink rows rewrites them before it is drawn again', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  const sprite = {width: 2, height: 10, pixels: Array<string>(20).fill('#ff0000')};
  const raster = {size: 'perch' as const, cell: {width: 10, height: 20}, pixelScale: 3, composerLedge: true as const};
  const border = 9, catalogue = {};
  const bounds = {...geometry, ...raster, rows: border + 2, spriteCells: () => critterFootprint(sprite, raster)};
  const show = (x: number) => {
    plane.present({...base, width: 40, height: 6, perch: {rule: {y: border, color: () => colors.light}, animate: () => ({cells: [], busy: false,
      sprites: critterSixels(stage({...actor, x, sprite}), bounds, catalogue, colors.stage).sprites})}});
    plane.flush();
  };
  imageGraphics.configure({protocol: 'sixel', cell: raster.cell});
  try {
    plane.afterInkWrite('\x1b[?1049h');
    plane.afterInkWrite(inkMenu);
    show(2);
    await waitFor(() => writes.some(chunk => chunk.includes('\x1bP')), Boolean, {label: 'perch over the menu'});
    writes.length = 0;
    plane.afterInkWrite('\x1b[11;1H\x1b[J/mo\x1b[2A\x1b[1G>');
    assert.equal(writes.length, 0, 'unrelated composer and dock writes leave the sprite untouched');
    plane.afterInkWrite('\x1b[3Gx');
    assert.match(writes.join(''), /\x1bP/, 'an Ink write through the sprite redraws it');
    writes.length = 0;
    show(12);
    const moved = plain(writes.join(''));
    const row = '\x1b[9;3Hx';
    assert.ok(moved.includes(row), 'the vacated cell shows the latest Ink text');
    assert.ok(!moved.includes('item three'), 'the rest of the docked line is left intact');
    assert.ok(moved.indexOf(row) < moved.indexOf('\x1bP'));
  } finally {
    plane.dispose();
    imageGraphics.configure({protocol: 'halfblock'});
  }
});
