import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import pngjs from 'pngjs';
import {loadArt, spriteFrame} from '../src/tui/theater/art.js';
import {createCritterCatalogue, critterSchema, critterSymbolSchema, loadCritter, loadCritterSymbols} from '../src/tui/theater/critter-art.js';
import {composeCritter, critterCommand, critterPose, lookAt, poseDuration, stepCritter, type CritterPose} from '../src/tui/theater/critter.js';

const ids = ['logox', 'techne', 'kalon', 'aletheia', 'automa', 'masked'];

test('each shipped art file has well-formed frames in all three sizes', () => {
  for (const id of ids) {
    const art = loadArt(id);
    assert.equal(art.id, id);
    assert.equal(loadArt(id), art);
    for (const size of Object.values(art.sizes)) {
      if (!size) continue;
      assert.ok(size.poses.idle);
      for (const pose of Object.values(size.poses)) for (const frame of pose.frames) {
        assert.equal(frame.length, size.height);
        for (const row of frame) {
          assert.equal(row.length, size.width);
          for (const character of row) assert.ok(character === '.' || Object.hasOwn(art.palette, character));
        }
      }
    }
  }
});

test('the PNG importer can generate optional area-sampled perch art using only the source palette and binary alpha', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-theater-art-'));
  try {
    const source = join(root, 'actor.png'), output = join(root, 'actor.json');
    const image = new pngjs.PNG({width: 4, height: 4});
    image.data.fill(0);
    for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) image.data.set([255, 0, 0, 255], (y! * 4 + x!) * 4);
    for (const [x, y] of [[1, 1], [2, 0], [0, 2], [1, 2]]) image.data.set([0, 0, 255, 255], (y! * 4 + x!) * 4);
    await writeFile(source, pngjs.PNG.sync.write(image));
    const importer = fileURLToPath(new URL('../../scripts/theater-art-from-png.mjs', import.meta.url));
    execFileSync(process.execPath, [importer, 'test', output, '2x2', '--perch-height=2', source]);
    const {palette, sizes} = JSON.parse(await readFile(output, 'utf8'));
    const {width, height, poses} = sizes.perch;
    assert.deepEqual([width, height], [2, 2]);
    const colorRows = (poses.idle.frames[0] as string[]).map(row => [...row].map(glyph => palette[glyph] ?? null));
    assert.deepEqual(colorRows, [['#ff0000', null], ['#0000ff', null]]);
    assert.deepEqual(spriteFrame(loadArt('techne'), 'perch', 'idle', 0), spriteFrame(loadArt('techne'), 'mini', 'idle', 0));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('missing poses use idle at the requested size', () => {
  const art = loadArt('automa');
  const idle = spriteFrame(art, 'tiny', 'idle', 0);
  assert.deepEqual(spriteFrame(art, 'tiny', 'bow', 0), idle);
  assert.equal(idle.pixels.length, idle.width * idle.height);
  assert.ok(idle.pixels.some(pixel => pixel === null));
  assert.ok(idle.pixels.some(pixel => pixel !== null));
});

test('mask tints are cached separately and replace the robe pixels', () => {
  const first = loadArt('masked', '#123456');
  const second = loadArt('masked', '#abcdef');
  assert.equal(first.palette.c, '#123456');
  assert.equal(second.palette.c, '#abcdef');
  assert.equal(loadArt('masked', '#123456'), first);
  assert.ok(spriteFrame(first, 'mini', 'idle', 0).pixels.includes('#123456'));
  assert.ok(spriteFrame(second, 'tiny', 'idle', 0).pixels.includes('#abcdef'));
});

test('critter stamps validate their palette, dimensions and default body', () => {
  for (const id of ['logox', 'techne', 'kalon', 'aletheia', 'automa']) {
    const art = loadCritter(id);
    assert.equal(loadCritter(id), art);
    assert.ok(critterSchema.safeParse(art).success);
    assert.ok(!critterSchema.safeParse({...art, width: 1}).success);
    assert.ok(!critterSchema.safeParse({...art, parts: {...art.parts, eyes: {open: {x: 0, y: 0, rows: ['%']}}}}).success);
    assert.ok(!critterSchema.safeParse({...art, parts: {eyes: art.parts.eyes}}).success);
  }
  assert.throws(() => loadCritter('../logox'), /Invalid critter art id/);
  assert.equal(loadCritter('logox', '#123456').palette.c, '#123456');
});

test('symbol art validates rectangular palette rows and keeps a glyph fallback', () => {
  const symbols = loadCritterSymbols();
  assert.equal(loadCritterSymbols(), symbols);
  assert.deepEqual(Object.keys(symbols).sort(), ['check', 'cross', 'exclaim', 'heart', 'note', 'question', 'spark', 'sweat', 'z']);
  for (const icon of Object.values(symbols)) assert.ok('rows' in icon && critterSymbolSchema.safeParse(icon).success);
  assert.deepEqual(critterSymbolSchema.parse('!'), {glyph: '!'});
  const icon = {glyph: '!', palette: {a: '#ffee44'}, rows: ['a.', 'a.']};
  assert.ok(!critterSymbolSchema.safeParse({...icon, rows: ['a.', 'a']}).success);
  assert.ok(!critterSymbolSchema.safeParse({...icon, rows: ['b.']}).success);
  assert.ok(!critterSymbolSchema.safeParse({...icon, palette: {a: 'orange'}}).success);
  assert.ok(!critterSymbolSchema.safeParse({...icon, glyph: '!!'}).success);
});

test('half-block art chooses mini per actor and falls back only for missing files', async () => {
  const ids = ['logox', 'techne', 'kalon', 'aletheia', 'automa'];
  for (const id of ids) {
    const full = loadCritter(id), mini = loadCritter(id, undefined, 'mini');
    assert.ok(mini.width < full.width && mini.height < full.height, id);
  }
  const miniSymbols = loadCritterSymbols('mini');
  assert.notDeepEqual(miniSymbols, loadCritterSymbols());

  const root = await mkdtemp(join(tmpdir(), 'logox-mini-'));
  try {
    await mkdir(join(root, 'mini'));
    await writeFile(join(root, 'mini', 'logox.json'), JSON.stringify(loadCritter('logox', undefined, 'mini')));
    for (const id of ['logox', 'techne']) await writeFile(join(root, id + '.json'), JSON.stringify(loadCritter(id)));
    const symbols = await readFile(new URL('../src/tui/theater/critters/symbols.json', import.meta.url));
    await writeFile(join(root, 'symbols.json'), symbols);
    const fixture = createCritterCatalogue(pathToFileURL(root + '/'));
    assert.deepEqual(fixture.loadCritter('logox', undefined, 'mini'), loadCritter('logox', undefined, 'mini'));
    assert.equal(fixture.loadCritter('techne', undefined, 'mini'), fixture.loadCritter('techne'));
    assert.equal(fixture.loadCritter('logox', '#123456', 'mini').palette.c, '#123456');
    assert.equal(fixture.loadCritterSymbols('mini'), fixture.loadCritterSymbols());
    await writeFile(join(root, 'mini', 'techne.json'), '{}');
    const fresh = createCritterCatalogue(pathToFileURL(root + '/'));
    assert.throws(() => fresh.loadCritter('techne', undefined, 'mini'));
  } finally {await rm(root, {recursive: true, force: true});}
});

test('critter poses compose independent parts and timed gestures with a stationary foot baseline', () => {
  const art = loadCritter('logox');
  const idle = composeCritter(art, 'idle', 0);
  const breath = composeCritter(art, 'idle', 7);
  assert.notDeepEqual(breath.pixels, idle.pixels);
  assert.deepEqual(breath.pixels.slice(-art.width), idle.pixels.slice(-art.width));
  assert.deepEqual(composeCritter(art, 'idle', 7, {motion: false}), idle);
  assert.notDeepEqual(composeCritter(art, 'write', 0).pixels, composeCritter(art, 'write', 2).pixels);
  assert.notDeepEqual(composeCritter(art, 'plan', 0).pixels, composeCritter(art, 'compact', 0).pixels);
  assert.equal(composeCritter(art, 'faint', 0).symbol, 'spark');
  // `?` and `!` are reserved for an actor that waits on the person; no pose draws them itself.
  assert.equal(composeCritter(art, 'wave', 0).symbol, undefined);
  assert.equal(composeCritter(art, 'think', 0).symbol, undefined);
  assert.deepEqual(composeCritter(art, 'poke', 0), composeCritter(art, 'flinch', 0));
  assert.equal(composeCritter(art, 'poke', 2).lift, 2);
  assert.equal(composeCritter(art, 'poke', 2, {motion: false}).lift, undefined);
  assert.deepEqual(composeCritter(art, 'poke', poseDuration('poke')), idle);
  const sparse = critterSchema.parse({...art, parts: {body: art.parts.body, eyes: {open: art.parts.eyes!.open}}});
  assert.deepEqual(composeCritter(sparse, 'wave', 0).pixels, composeCritter(sparse, 'idle', 0).pixels, 'missing variants fall back to the slot default');
});

test('looking follows the screen-relative side of the pointer and yields to a blink or sleep', () => {
  const art = loadCritter('techne');
  const lookL = lookAt(10, 10, art.width);
  const lookR = lookAt(25, 10, art.width);
  assert.equal(lookL, 'lookL');
  assert.equal(lookR, 'lookR');
  assert.equal(lookAt(undefined, 10, art.width), undefined);
  assert.notDeepEqual(composeCritter(art, 'idle', 0, {look: lookL!}).pixels, composeCritter(art, 'idle', 0, {look: lookR!}).pixels);
  assert.deepEqual(composeCritter(art, 'idle', 0, {look: lookL!, blink: 'closed'}), composeCritter(art, 'idle', 0, {blink: 'closed'}));
  assert.deepEqual(composeCritter(art, 'doze', 0, {look: lookR!}), composeCritter(art, 'doze', 0));
});

test('carrying accepts optional authored parts and otherwise uses tucked legs and wide eyes', () => {
  const base = critterSchema.parse({id: 'fixture', width: 4, height: 4, palette: {k: '#772200'}, parts: {
    body: {base: {x: 0, y: 1, rows: ['kk']}},
    eyes: {open: {x: 0, y: 0, rows: ['k']}, wide: {x: 1, y: 0, rows: ['k']}},
    legs: {stand: {x: 0, y: 3, rows: ['k']}, tuck: {x: 1, y: 3, rows: ['k']}},
  }});
  const fallback = composeCritter(base, 'carried', 0);
  assert.equal(fallback.pixels[1], base.palette.k);
  assert.equal(fallback.pixels.at(-base.width + 1), base.palette.k);
  const authored = critterSchema.parse({...base, parts: {...base.parts, legs: {
    ...base.parts.legs, carried: {x: 2, y: 3, rows: ['k']},
  }}});
  assert.equal(composeCritter(authored, 'carried', 0).pixels.at(-base.width + 2), base.palette.k);
  assert.notDeepEqual(composeCritter(base, 'carried', 2), fallback);
  assert.deepEqual(composeCritter(base, 'carried', 2, {motion: false}), fallback);
});

test('normal poses hold their signature prop and task props replace it only for the task', () => {
  const palette = {b: '#112233', w: '#cc5533', k: '#226688', o: '#336699', l: '#993355', r: '#669944', p: '#1155aa', c: '#887777'};
  const stamp = (glyph: keyof typeof palette) => ({x: 6, y: 3, rows: [glyph]});
  const art = critterSchema.parse({id: 'props', width: 8, height: 7, palette, parts: {
    body: {base: {x: 2, y: 2, rows: ['bbb']}},
    prop: {none: stamp('b'), work: stamp('w'), keyboard: stamp('k'), book: stamp('o'), letter: stamp('l'),
      report: stamp('r'), blueprint: stamp('p'), cloud: stamp('c')},
  }});
  const holding: CritterPose[] = ['idle', 'think', 'readAlong', 'write', 'worry', 'happy', 'doze', 'wave', 'carried', 'flinch', 'poke', 'walking'];
  for (const pose of holding) assert.ok(composeCritter(art, pose, 0).pixels.includes(palette.w), pose);
  assert.ok(composeCritter(art, 'idle', 0, {blink: 'closed', look: 'lookL'}).pixels.includes(palette.w));
  const taskProps = {type: 'k', read: 'o', letter: 'l', report: 'r', plan: 'p', compact: 'c'} as const;
  for (const [pose, glyph] of Object.entries(taskProps)) {
    const {pixels} = composeCritter(art, pose as keyof typeof taskProps, 0);
    assert.ok(pixels.includes(palette[glyph]), pose);
    assert.ok(!pixels.includes(palette.w), pose);
  }
  assert.ok(composeCritter(art, 'poke', poseDuration('poke')).pixels.includes(palette.w), 'returning to idle keeps the signature prop');
  const sparse = {...art, parts: {...art.parts, prop: {work: stamp('w')}}};
  assert.ok(composeCritter(sparse, 'read', 0).pixels.includes(palette.w), 'a missing book falls back to the signature prop');
});

test('the free arm waves above the head on alternating three- and two-tick beats', () => {
  const palette = {b: '#332211', a: '#00aa00', z: '#990033', w: '#992200'};
  const wave1 = {x: 0, y: 0, rows: ['a']}, wave2 = {x: 0, y: 1, rows: ['z']};
  const art = critterSchema.parse({id: 'wave', width: 7, height: 6, palette, parts: {
    body: {base: {x: 2, y: 2, rows: ['bbb']}},
    armL: {wave1, wave2, up: wave1},
    prop: {work: {x: 5, y: 3, rows: ['w']}},
  }});
  const first = composeCritter(art, 'wave', 0);
  const second = composeCritter(art, 'wave', 3);
  assert.equal(first.pixels[0], palette.a);
  assert.equal(second.pixels[7], palette.z);
  assert.equal(second.pixels[2 * 7 + 3], palette.b, 'the body sways by one pixel');
  assert.equal(first.pixels[3 * 7 + 5], palette.w);
  assert.equal(second.pixels[3 * 7 + 5], palette.w, 'the other hand keeps its prop in place');
  assert.deepEqual(composeCritter(art, 'wave', 2), first);
  assert.deepEqual(composeCritter(art, 'wave', 4), second);
  assert.deepEqual(composeCritter(art, 'wave', 5), first);
  assert.deepEqual(composeCritter(art, 'wave', 3, {motion: false}), first);
  const missingSecond = {...art, parts: {...art.parts, armL: {wave1, up: wave1}}};
  assert.equal(composeCritter(missingSecond, 'wave', 3).pixels[0], palette.a);
  const missingWaves = {...art, parts: {...art.parts, armL: {up: wave1}}};
  assert.equal(composeCritter(missingWaves, 'wave', 0).pixels[0], palette.a);
});

test('seeded blinks allow a single or double blink and start 2–6 seconds apart', () => {
  const schedules = Array.from({length: 16}, (_, seed) => stepCritter(undefined, 'idle', 0, seed));
  for (const double of [false, true]) {
    const state = schedules.find(state => state.blink?.double === double)!;
    assert.ok(state?.blink);
    const start = state.blink.start;
    assert.ok(start >= 20 && start <= 60);
    const expected = double ? ['half', 'closed', 'half', undefined, 'half', 'closed', 'half'] : ['half', 'closed', 'half'];
    const eyes = expected.map((_, offset) => stepCritter(state, 'idle', start + offset, 0).eyes);
    assert.deepEqual(eyes, expected);
    assert.equal(stepCritter(state, 'idle', start - 1, 0).eyes, undefined);
    const end = start + expected.length;
    const next = stepCritter(state, 'idle', end, 0);
    assert.ok(next.blink!.start - end >= 20 && next.blink!.start - end <= 60);
    assert.deepEqual(stepCritter(state, 'idle', end, 0), next);
  }
});

test('authored idle parts and signature props animate, with fallbacks for earlier art', () => {
  for (const size of ['full', 'mini'] as const) {
    const art = loadCritter('kalon', undefined, size);
    assert.ok(art.parts.prop?.work2 && art.parts.legs?.hop && art.parts.mouth?.yawn && art.parts.armL?.stretch);
    assert.equal(composeCritter(art, 'paintAir', 4).symbol, 'spark');
    assert.notDeepEqual(composeCritter(art, 'paintAir', 0).pixels, composeCritter(art, 'paintAir', 4).pixels);
    assert.equal(composeCritter(art, 'sleepCurl', 0).symbol, 'z');
    assert.equal(composeCritter(art, 'hop', 4).lift, 2);
    assert.equal(composeCritter(art, 'hop', 4, {motion: false}).lift, undefined);
    const olderArt = {...art, parts: {...art.parts, prop: {work: art.parts.prop!.work!}}};
    const work = olderArt.parts.prop.work;
    const color = art.palette[[...work.rows.join('')].find(glyph => glyph !== '.')!];
    assert.ok(composeCritter(olderArt, 'paintAir', 4).pixels.includes(color!));
  }
});

test('director cues and streaming facts select critter poses and slash commands select props', () => {
  assert.equal(critterPose('logox', 'idle', {kind: 'assign', actors: ['kalon']}, undefined), 'letter');
  assert.equal(critterPose('kalon', 'idle', {kind: 'letter', from: 'kalon', to: 'logox'}, undefined), 'letter');
  assert.equal(critterPose('kalon', 'hold-report', undefined, undefined), 'report');
  assert.equal(critterPose('logox', 'nod', undefined, undefined), 'happy');
  assert.equal(critterPose('logox', 'shake', undefined, undefined), 'worry');
  assert.equal(critterPose('logox', 'think', undefined, {status: 'running', streaming: true}), 'readAlong');
  assert.equal(critterPose('logox', 'think', undefined, {status: 'running', command: 'compact'}), 'compact');
  assert.equal(critterPose('techne', 'work-write', undefined, undefined), 'write');
  assert.equal(critterPose('techne', 'work-run', undefined, undefined), 'bench');
  assert.equal(critterPose('aletheia', 'work-read', undefined, undefined), 'notebook');
  assert.equal(critterPose('aletheia', 'faint', undefined, {status: 'failed'}), 'faint');
  assert.equal(critterCommand(' /plan summary'), 'plan');
  assert.equal(critterCommand('/compact'), 'compact');
  assert.equal(critterCommand('/planning'), undefined);
});
