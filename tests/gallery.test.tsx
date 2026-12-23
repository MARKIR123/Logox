import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {act} from 'react';
import {waitFor} from './wait-for.js';
import {renderToString} from 'ink';
import {galleryAddress, galleryAddresses, galleryPath, galleryPosition} from '../src/commands/gallery.js';
import {CommandSurfaces} from '../src/commands/surfaces.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme, themeColorKeys} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {Colors, colorPages, MotionSample} from '../src/tui/gallery/foundations.js';
import {specimens} from '../src/tui/gallery/specimens.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {CaseApp, CaseInput} from './ui-cases-app.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

test('every shared primitive has a live sample or an explicit home in a host interaction', () => {
  const dir = 'src/tui/components';
  const files = readdirSync(dir).filter(f => /\.tsx?$/.test(f));
  const hosted = {
    'hover-tooltip': 'panels/session-picker.tsx', // Dwell, overlay and clearing require the host pointer.
    'list-frame': 'commands/command-suggestions.tsx', // Floating under the composer, not a full-page menu.
    card: 'timeline/activity-card.tsx', // Legacy surface, not the live timeline renderer.
  };
  const shown = new Set<string>();
  function scan(path: string) {
    const source = readFileSync(path, 'utf8');
    for (const [, name] of source.matchAll(/import (?!type )[^;]+? from ['"](?:\.\.\/components\/|\.\/)([a-z-]+)\.js['"]/g)) {
      const file = files.find(f => f.split('.')[0] === name);
      if (!file || shown.has(name!)) continue;
      shown.add(name!);
      scan(join(dir, file));
    }
  }
  for (const name of ['gallery', 'specimens', 'foundations']) scan(`src/tui/gallery/${name}.tsx`);
  for (const {modules} of specimens) for (const name of modules) assert.ok(shown.has(name), name);
  for (const [name, path] of Object.entries(hosted)) {
    assert.ok(readFileSync(join('src/tui', path), 'utf8').includes(`components/${name}.js`));
    assert.ok(!shown.has(name), `Remove obsolete Gallery exception: ${name}`);
  }
  assert.deepEqual([...shown, ...Object.keys(hosted)].sort(), files.map(f => f.split('.')[0]).sort());
});

test('the palette pages expose every runtime key and value, including at 38 columns', () => {
  for (const width of [33, 75, 136]) {
    const {size} = colorPages(width, 9);
    const pages: string[] = [];
    for (let offset = 0; offset < themeColorKeys.length; offset += size) {
      pages.push(renderToString(<Colors width={width} height={9} offset={offset}/>, {columns: width}));
    }
    for (const key of themeColorKeys) assert.match(pages.join('\n'), new RegExp(`\\b${key} +${palette[key]}`));
  }
});

test('gallery destinations are unique, round-trip and reject stale links', () => {
  const addresses = galleryAddresses();
  assert.equal(new Set(addresses).size, addresses.length);
  for (const address of addresses) {
    const pos = galleryPosition(address.toUpperCase());
    assert.ok(pos, address);
    assert.equal(galleryPath(pos.section, pos.index, pos.variant), address);
    assert.ok(address.length <= 31, 'Fits compact title: ' + address);
  }
  assert.equal(galleryAddress('components/context'), 'components/context/roomy');
  assert.equal(galleryAddress('colors/composerborder'), 'colors/composerBorder');
  assert.equal(galleryAddress('motion/spinners'), 'motion/spinners/braille');
  assert.equal(galleryAddress('motion/spinners/braille'), 'motion/spinners/braille');
  assert.equal(galleryAddress('motion/spinners/matrix'), 'motion/spinners/matrix');
  assert.equal(galleryAddress('motion/spinners/idle'), 'motion/spinners/idle');
  for (const bad of ['settings', 'components/context/unknown', 'motion//idle', 'colors/missing', 'timeline/row-0', 'components/settings/editing/extra']) {
    assert.throws(() => galleryAddress(bad), /Unknown gallery address/);
  }
});

test('Spinners motion sample renders Braille, Matrix and Idle states within bounds', () => {
  const props = {width: 44, height: 4, accent: palette.accent, motion: false, roles: {}, x: 0, y: 0, onPick() {}};
  const braille = renderToString(<MotionSample {...props} name="Spinners" state={0}/>, {columns: 44});
  assert.equal(braille.split('\n').length, 4);
  assert.match(braille, /Logox orbit/);
  assert.match(braille, /Pi braille/);
  assert.match(braille, /Antigravity/);
  assert.match(braille, /Mechanical/);

  const matrix = renderToString(<MotionSample {...props} name="Spinners" state={1}/>, {columns: 44});
  assert.equal(matrix.split('\n').length, 4);
  assert.match(matrix, /DNA helix/);
  assert.match(matrix, /Braille wave/);
  assert.match(matrix, /Cascade/);
  assert.match(matrix, /KITT rail/);

  const idle = renderToString(<MotionSample {...props} name="Spinners" state={2}/>, {columns: 44});
  assert.equal(idle.split('\n').length, 4);
  assert.match(idle, /·\s+Antigravity\s+Idle/);

  const clipped = renderToString(<MotionSample {...props} width={18} height={2} name="Spinners" state={1}/>, {columns: 18});
  assert.equal(clipped.split('\n').length, 2);
});

test('comparison restores the precise original theme on close, ignores stale callbacks', () => {
  const host = new CommandSurfaces(() => assert.fail());
  const original = {...palette}, name = activeTheme();
  host.openGallery();
  const id = host.getSnapshot()!.id;
  host.compareTheme(id);
  assert.notEqual(palette.bg, original.bg);
  host.compareTheme(id);
  assert.deepEqual(palette, original);
  host.compareTheme(id);
  host.close();
  host.openGallery();
  host.compareTheme(id);
  assert.deepEqual(palette, original);
  assert.equal(activeTheme(), name);
  host.close();
});

test('Gallery style and brightness comparisons are reversible from either style, including a custom Classic namesake', t => {
  const host = new CommandSurfaces(() => assert.fail());
  const saved = {...palette}, before = activeTheme(), family = activeThemeFamily();
  t.after(() => {host.close(); setActiveTheme(before, family); applyTheme(saved);});
  applyThemePreset('logox-dark');
  setActiveTheme('moonlight', 'classic');
  applyTheme({...palette, fg: '#FAECDC'});
  const original = {...palette};
  host.openGallery();
  const id = host.getSnapshot()!.id;
  const look = () => [activeThemeFamily(), activeTheme()];
  host.compareTheme(id, 'family');
  assert.deepEqual(look(), ['retro-modern', 'moonlight']);
  host.compareTheme(id);
  assert.deepEqual(look(), ['retro-modern', 'morning']);
  host.compareTheme(id, 'family');
  assert.deepEqual(look(), ['classic', 'antigravity-light']);
  applyTheme({...palette, bg: '#000000'}); // User override: nominally light, actually dark.
  host.compareTheme(id);
  assert.deepEqual(look(), ['classic', 'moonlight']);
  assert.deepEqual(palette, original);
  host.close();
  applyThemePreset('morning', 'retro-modern');
  const morning = {...palette};
  host.openGallery();
  const next = host.getSnapshot()!.id;
  host.compareTheme(next, 'family');
  host.compareTheme(next);
  host.cancel();
  host.compareTheme(next, 'family');
  assert.deepEqual(look(), ['retro-modern', 'morning']);
  assert.deepEqual(palette, morning);
});

test('Gallery owns the terminal plane, mouse and keys until Esc, even across resize', async t => {
  const input = new CaseInput(), out = new TerminalScreen();
  out.resize(144, 34);
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<CaseApp initial="gallery" picture="sample.png"/>, {stdin: input, stdout: out, stderr: out,
      alternateScreen: true, exitOnCtrlC: false, incrementalRendering: true, interactive: true, patchConsole: false});
  });
  t.after(async () => {await act(async () => instance.unmount()); input.destroy(); out.destroy();});
  const flush = async () => act(async () => {await instance.waitUntilRenderFlush();});
  const key = async (text: string) => {await act(async () => {input.write(text);}); await flush();};
  const click = async (label: string, last = false) => {
    const row = out.lines.findIndex(l => l.includes(label));
    assert.ok(row >= 0, screen());
    const col = last ? out.lines[row]!.lastIndexOf(label) : out.lines[row]!.indexOf(label);
    await key(`\x1b[<0;${col + 1};${row + 1}M`);
    await key(`\x1b[<0;${col + 1};${row + 1}m`);
  };
  const screen = () => out.lines.join('\n');
  const original = {...palette};
  await flush();
  assert.match(screen(), /Design System/);
  assert.doesNotMatch(screen(), /Chart labels/);
  await key('\r'); assert.match(screen(), /On  ›/);
  await click('Editing', true); assert.match(screen(), /Editing  ›/);
  assert.match(out.lines[0]!, /components\/settings\/editing/);
  await key('c');
  assert.ok(out.text.includes(Buffer.from('/gallery components/settings/editing').toString('base64')));
  await click('Cards');
  const band = out.lines.findIndex(l => l.includes('Read') && l.includes('Edit') && l.includes('Shell'));
  assert.ok(band >= 0, screen());
  const gap = out.lines[band]!.indexOf('╮') + 1;
  await key(`\x1b[<0;${gap + 1};${band + 1}M`);
  await key(`\x1b[<0;${gap + 1};${band + 1}m`);
  assert.ok(out.lines[0]!.includes('components/cards/read'));
  await click('Run a command');
  assert.ok(out.lines[0]!.includes('components/cards/shell'), screen());
  await click('components/cards/shell');
  assert.ok(out.text.includes(Buffer.from('/gallery components/cards/shell').toString('base64')));
  await click('Activity'); assert.match(screen(), /Weekdays  ›/);
  await click('Colors'); assert.match(screen(), /composerBorder/);
  assert.match(out.lines[1]!, /❯ Colors/);
  await key('s'); await key(' ');
  assert.ok(out.lines[0]!.includes('colors/surface'));
  await key('d'); assert.match(out.lines[0]!, /colors\//);
  assert.doesNotMatch(out.lines[0]!, /colors\/surface/);
  await key('a'); assert.match(out.lines[0]!, /colors\/surface/);
  await click('composerBorder');
  assert.ok(out.lines[0]!.includes('colors/composerBorder'));
  assert.match(screen(), /❯composerBorder/);
  await click('f Style');
  assert.match(out.lines[0]!, /colors\/composerBorder.*Retro Modern \/ moonlight/);
  assert.match(screen(), /❯composerBorder/);
  await key('t'); assert.match(out.lines[0]!, /Retro Modern \/ morning/);
  await key('f'); assert.match(out.lines[0]!, /Classic \/ antigravity-light/);
  await key('t'); assert.deepEqual(palette, original);
  await click('t Theme'); assert.notEqual(palette.bg, original.bg);
  await key('\t'); assert.match(out.lines[0]!, /marks\/tools\/queued/); assert.match(screen(), /Asked for and in line/);
  await click('Failed'); assert.match(out.lines[0]!, /marks\/tools\/failed/); assert.match(screen(), /tui\/appearance\/call-mark\.ts/);
  await key('w'); assert.match(out.lines[0]!, /marks\/tools\/done/);
  await key('\t'); assert.match(screen(), /Compare the two drafts/);
  await key('s'); await key('s'); await click('Assets'); assert.match(screen(), /Assets  ›/);
  await key('d'); assert.match(out.lines[0]!, /motion\/tab-light\/evals/);
  await key('w'); await key('s'); await key('s'); assert.match(screen(), /Techne.*Working/);
  await key('m'); assert.match(screen(), /Static/);
  await key(' '); assert.match(screen(), /Techne.*Idle/);
  await act(async () => out.resize(38, 16)); await flush();
  await key('f'); assert.match(out.lines[1]!, /R\/morning/);
  await key('t'); assert.match(out.lines[1]!, /R\/moonlight/);
  await key('\t'); assert.match(screen(), /Sample session/);
  await key('s'); await key('\x1b[B'); assert.match(screen(), /2\/\d+ +›/);
  await key('d'); assert.match(screen(), /Sample session/);
  await key('w'); await key('w');
  await key('d'); assert.match(screen(), /patterns\/settings\/focus/);
  await key('d'); assert.match(screen(), /composition\/theme\/fit/);
  await key('d'); assert.match(screen(), /composition\/theme\/fit/);
  await key('\t'); assert.match(screen(), /components\/activity\/weekdays/);
  await key('s'); await key('w');
  await click('Off'); assert.match(screen(), /On  ›/);
  await key(' '); await key(' ');
  assert.ok(out.lines[0]!.includes('components/settings/editing'));
  assert.match(screen(), /Settings ─+ ❯ Editing/);
  assert.match(screen(), /components\/option-row.ts/);
  await key('w'); assert.match(out.lines[1]!, /Components ↓/);
  await key('s');
  // Bare Esc is buffered until the terminal can distinguish it from a sequence.
  await act(async () => {
    input.write('\x1b');
    await waitFor(() => palette.bg, value => value === original.bg, {label: 'Esc restores the preview'});
  });
  await flush();
  assert.doesNotMatch(screen(), /Design System|components\/settings\/editing/);
  assert.deepEqual(palette, original);
});
