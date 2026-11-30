import {readFileSync} from 'node:fs';
import {z} from 'zod';

/** Back to front. Limbs and faces are anchored independently of the silhouette. */
export const partSlots = ['legs', 'body', 'hat', 'eyes', 'mouth', 'armL', 'armR', 'prop'] as const;
export type PartSlot = typeof partSlots[number];
export const defaultPart: Readonly<Record<PartSlot, string>> = {
  body: 'base', eyes: 'open', mouth: 'neutral', legs: 'stand', armL: 'rest', armR: 'rest', hat: 'base', prop: 'none',
};
const color = z.string().regex(/^#[\da-f]{6}$/i);
const pixelPalette = z.record(z.string().refine(glyph => [...glyph].length === 1 && !/[.\s\p{C}]/u.test(glyph)), color);
const pixelRows = z.array(z.string().min(1)).min(1);
const part = z.strictObject({x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), rows: pixelRows});
const validRows = (rows: readonly string[], palette: Readonly<Record<string, string>>, columns: number) =>
  rows.every(row => [...row].length === columns && [...row].every(glyph => glyph === '.' || Object.hasOwn(palette, glyph)));
export const critterSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/), width: z.number().int().positive(), height: z.number().int().positive(),
  palette: pixelPalette,
  parts: z.partialRecord(z.enum(partSlots), z.record(z.string(), part)),
}).superRefine(({width, height, palette, parts}, ctx) => {
  if (!parts.body?.base) ctx.addIssue({code: 'custom', path: ['parts', 'body', 'base'], message: 'A critter needs a base body'});
  for (const slot of partSlots) for (const [variant, {x, y, rows}] of Object.entries(parts[slot] ?? {})) {
    const columns = [...rows[0]!].length;
    if (x + columns > width || y + rows.length > height || !validRows(rows, palette, columns)) {
      ctx.addIssue({code: 'custom', path: ['parts', slot, variant], message: 'Part must fit the canvas and use rectangular palette rows'});
    }
  }
});

export type CritterArt = z.infer<typeof critterSchema>;
export type CritterArtSize = 'full' | 'mini';

const symbols = z.enum(['note', 'sweat', 'z', 'heart', 'spark', 'question', 'exclaim', 'check', 'cross']);
export type CritterSymbol = z.infer<typeof symbols>;
const symbolGlyph = z.string().refine(glyph => [...glyph].length === 1 && !/[\s\p{C}]/u.test(glyph));
export const critterSymbolSchema = z.union([
  symbolGlyph.transform(glyph => ({glyph})),
  z.strictObject({glyph: symbolGlyph, palette: pixelPalette, rows: pixelRows}).refine(
    ({rows, palette}) => validRows(rows, palette, [...rows[0]!].length), 'Symbol must use rectangular palette rows'),
]);
export type CritterSymbolArt = z.infer<typeof critterSymbolSchema>;
const symbolSet = z.record(symbols, critterSymbolSchema);

export function createCritterCatalogue(assets: URL) {
  const actors = new Map<string, CritterArt>();
  const icons = new Map<CritterArtSize, Readonly<Record<CritterSymbol, CritterSymbolArt>>>();
  function read(name: string, size: CritterArtSize): string | undefined {
    try {return readFileSync(new URL((size === 'mini' ? 'mini/' : '') + name + '.json', assets), 'utf8');}
    catch (error) {
      if (size !== 'mini' || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }

  function loadCritter(id: string, tint?: string, size: CritterArtSize = 'full'): CritterArt {
    if (!/^[a-z][a-z0-9-]*$/.test(id) || id === 'symbols') throw new Error('Invalid critter art id');
    const normalized = tint === undefined ? undefined : color.parse(tint).toLowerCase();
    const key = `${size}:${id}:${normalized ?? ''}`;
    const cached = actors.get(key);
    if (cached) return cached;
    const source = normalized ? undefined : read(id, size);
    const base = normalized ? loadCritter(id, undefined, size)
      : source === undefined ? loadCritter(id) : critterSchema.parse(JSON.parse(source));
    if (base.id !== id) throw new Error('Invalid critter art id: ' + id);
    const art = normalized && Object.hasOwn(base.palette, 'c') ? {...base, palette: {...base.palette, c: normalized}} : base;
    actors.set(key, art);
    return art;
  }

  function loadCritterSymbols(size: CritterArtSize = 'full'): Readonly<Record<CritterSymbol, CritterSymbolArt>> {
    const cached = icons.get(size);
    if (cached) return cached;
    const source = read('symbols', size);
    const art = source === undefined ? loadCritterSymbols() : symbolSet.parse(JSON.parse(source));
    icons.set(size, art);
    return art;
  }
  return {loadCritter, loadCritterSymbols};
}

export const {loadCritter, loadCritterSymbols} = createCritterCatalogue(new URL('./critters/', import.meta.url));
