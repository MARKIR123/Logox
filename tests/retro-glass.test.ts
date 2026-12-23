import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {hexLuminance} from '../src/tui/appearance/lighting.js';
import {glassMaterials, glassPane, glassStrengths, type Backdrop, type GlassLook} from '../src/tui/retro/glass.js';

const themes = fileURLToPath(new URL('../../src/config/themes/retro-modern/', import.meta.url));
const read = (name: string): Record<string, string> => {
  const colors = JSON.parse(readFileSync(themes + name, 'utf8')).colors as Record<string, string>;
  const resolve = (value: string): string => value.startsWith('$') ? resolve(colors[value.slice(1)]!) : value;
  return Object.fromEntries(Object.entries(colors).map(([key, value]) => [key, resolve(value)]));
};
const shipped = readdirSync(themes).filter(name => name.endsWith('.json')).map(name => ({name, colors: read(name)}));
const rect = {x: 20, y: 10, width: 40, height: 16};
const lookOf = (colors: Record<string, string>, more: Partial<GlassLook> = {}): GlassLook =>
  ({material: 'frosted', strength: 'medium', page: colors.bg!, frost: colors.line!, shine: colors.fg!, crest: colors.borderMuted!, ...more});
const contrast = (a: string, b: string) => {const [x, y] = [hexLuminance(a), hexLuminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);};
const channels = (color: string) => [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16)) as [number, number, number];
const spread = (rows: readonly (readonly string[])[]) => {
  const all = rows.slice(2, -2).flat().map(channels); return Math.max(...[0, 1, 2].map(n => Math.max(...all.map(c => c[n]!)) - Math.min(...all.map(c => c[n]!))));
};

test('a pane has one colour per half cell and an empty one has none', () => {
  const rows = glassPane(() => undefined, rect, lookOf(shipped[0]!.colors));
  assert.equal(rows.length, rect.height); assert.ok(rows.every(row => row.length === rect.width && row.every(color => /^#[\da-f]{6}$/.test(color))));
  assert.deepEqual(glassPane(() => undefined, {...rect, width: 0}, lookOf(shipped[0]!.colors)), []);
});

test('colour behind the pane comes through where it lies, more with every strength step', () => {
  const {colors} = shipped.find(theme => theme.name === 'moonlight.json')!;
  const red: Backdrop = x => x < 40 ? {top: '#a03030', bottom: '#a03030'} : undefined;
  const redness = (color: string) => {const [r, , b] = channels(color); return r - b;};
  const through = glassStrengths.map(strength => {
    const row = glassPane(red, rect, lookOf(colors, {strength}))[8]!; return redness(row[2]!) - redness(row[37]!);
  });
  assert.ok(through[0]! < through[1]! && through[1]! < through[2]!, through.join(' '));
});

test('coloured words glow through and white paragraphs do not fog the glass', () => {
  const {colors} = shipped.find(theme => theme.name === 'moonlight.json')!;
  const ink = (color: string): Backdrop => (x, row) => row === 9 && x > 25 && x < 55 ? {ink: color} : undefined;
  const look = lookOf(colors, {strength: 'clear'}), empty = spread(glassPane(() => undefined, rect, look));
  assert.ok(spread(glassPane(ink(colors.user!), rect, look)) > spread(glassPane(ink(colors.fg!), rect, look)));
  assert.ok(spread(glassPane(ink(colors.user!), rect, look)) > empty + 8);
});

test('words stay readable on every material, strength and theme, whatever lies behind', () => {
  const behind: readonly Backdrop[] = [() => undefined, () => ({top: '#ffffff', bottom: '#ffffff'}), () => ({top: '#000000', bottom: '#000000'}),
    (x, row) => ({top: x % 7 < 3 ? '#f0c040' : '#3040c0', bottom: row % 2 ? '#c03060' : '#30a070', ink: '#ffffff'})];
  for (const {name, colors} of shipped) for (const material of glassMaterials) for (const strength of glassStrengths) for (const tint of [undefined, colors.warning, colors.question]) for (const cells of behind) {
    const worst = Math.min(...glassPane(cells, rect, lookOf(colors, {material, strength, tint}), 900).flat().map(color => contrast(color, colors.fg!)));
    assert.ok(worst >= 4.5, [name, material, strength, tint, worst.toFixed(2)].join(' '));
  }
});

test('only the tide moves with time', () => {
  const cells: Backdrop = x => ({top: x % 9 < 4 ? '#8e6620' : '#4a72af', bottom: '#142344'}), {colors} = shipped[0]!;
  for (const material of glassMaterials) {
    const look = lookOf(colors, {material}), same = JSON.stringify(glassPane(cells, rect, look, 0)) === JSON.stringify(glassPane(cells, rect, look, 1500));
    assert.equal(same, material !== 'tide', material);
  }
});
