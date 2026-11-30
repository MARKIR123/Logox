import {readFileSync} from 'node:fs';
import {z} from 'zod';

/** Back to front. Limbs and faces are anchored independently of the silhouette. */
export const partSlots = ['legs', 'body', 'hat', 'eyes', 'mouth', 'armL', 'armR', 'prop'] as const;
export type PartSlot = typeof partSlots[number];
export const defaultPart: Readonly<Record<PartSlot, string>> = {
  body: 'base', eyes: 'open', mouth: 'neutral', legs: 'stand', armL: 'rest', armR: 'rest', hat: 'base', prop: 'none',
};
const color = z.string().regex(/^#[\da-f]{6}$/i);
const part = z.strictObject({x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), rows: z.array(z.string().min(1)).min(1)});
export const critterSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/), width: z.number().int().positive(), height: z.number().int().positive(),
  palette: z.record(z.string().refine(glyph => [...glyph].length === 1 && !/[.\s\p{C}]/u.test(glyph)), color),
  parts: z.partialRecord(z.enum(partSlots), z.record(z.string(), part)),
}).superRefine(({width, height, palette, parts}, ctx) => {
  if (!parts.body?.base) ctx.addIssue({code: 'custom', path: ['parts', 'body', 'base'], message: 'A critter needs a base body'});
  for (const slot of partSlots) for (const [variant, {x, y, rows}] of Object.entries(parts[slot] ?? {})) {
    const columns = [...rows[0]!].length;
    if (x + columns > width || y + rows.length > height ||
        rows.some(row => [...row].length !== columns || [...row].some(glyph => glyph !== '.' && !Object.hasOwn(palette, glyph)))) {
      ctx.addIssue({code: 'custom', path: ['parts', slot, variant], message: 'Part must fit the canvas and use rectangular palette rows'});
    }
  }
});

export type CritterArt = z.infer<typeof critterSchema>;
const catalogue = new Map<string, CritterArt>();
const assets = new URL('./critters/', import.meta.url);

export function loadCritter(id: string, tint?: string): CritterArt {
  if (!/^[a-z][a-z0-9-]*$/.test(id) || id === 'symbols') throw new Error('Invalid critter art id');
  const normalized = tint === undefined ? undefined : color.parse(tint).toLowerCase();
  const key = normalized ? id + ':' + normalized : id;
  const cached = catalogue.get(key);
  if (cached) return cached;
  const base = normalized ? loadCritter(id) : critterSchema.parse(JSON.parse(readFileSync(new URL(id + '.json', assets), 'utf8')));
  if (base.id !== id) throw new Error('Invalid critter art id: ' + id);
  const art = normalized && Object.hasOwn(base.palette, 'c') ? {...base, palette: {...base.palette, c: normalized}} : base;
  catalogue.set(key, art);
  return art;
}

const symbols = z.enum(['note', 'sweat', 'z', 'heart', 'spark', 'question', 'exclaim', 'check', 'cross']);
export type CritterSymbol = z.infer<typeof symbols>;
export function loadCritterSymbols(): Readonly<Record<CritterSymbol, string>> {
  return sharedSymbols ??= z.record(symbols, z.string().refine(glyph => [...glyph].length === 1 && !/[\s\p{C}]/u.test(glyph)))
    .parse(JSON.parse(readFileSync(new URL('symbols.json', assets), 'utf8')));
}
let sharedSymbols: Readonly<Record<CritterSymbol, string>> | undefined;
