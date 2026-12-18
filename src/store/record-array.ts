import {readFile} from 'node:fs/promises';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import type {z} from 'zod';
import {atomicWrite} from '../tools/atomic-write.js';
import {freezeTree, RecentFiles} from './journal-cache.js';

/** Validate long sidecars in slices. The wire format stays a single JSON array. */
export async function parseRecords<T>(schema: z.ZodType<T>, values: unknown): Promise<T[]> {
  if (!Array.isArray(values)) throw new Error('Expected a JSON array of records');
  const rows: T[] = [];
  let deadline = performance.now() + 3;
  for (const value of values) {
    rows.push(schema.parse(value));
    if (performance.now() >= deadline) {await yieldTurn(); deadline = performance.now() + 3;}
  }
  return rows;
}

/** The caller serializes writers (including the cross-process lock for usage).
 * Compare exact bytes on read so replacements and same-length edits invalidate the cache.
 * Only private immutable rows may reuse a serialized fragment. */
export class RecordArray<T extends object> {
  private readonly cache = new RecentFiles<{text: string; rows: readonly T[]}>(8);
  private readonly fragments = new WeakMap<T, string>();
  constructor(private readonly schema: z.ZodType<T>) {}

  async read(file: string): Promise<readonly T[]> {
    let text: string;
    try {text = await readFile(file, 'utf8');}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error;}
    const cached = this.cache.get(file);
    if (cached?.text === text) return cached.rows;
    const rows = await parseRecords(this.schema, JSON.parse(text));
    this.cache.set(file, {text, rows: freezeTree(rows)});
    return rows;
  }

  /** Rows are private parsed values or updates constructed from them. */
  async write(file: string, rows: T[]): Promise<Buffer> {
    const pieces: string[] = [];
    let deadline = performance.now() + 3;
    for (const row of rows) {
      let piece = this.fragments.get(row);
      if (piece === undefined) {
        freezeTree(row);
        piece = JSON.stringify(row);
        this.fragments.set(row, piece);
      }
      pieces.push(piece);
      if (performance.now() >= deadline) {await yieldTurn(); deadline = performance.now() + 3;}
    }
    const text = '[' + pieces.join(',') + ']\n';
    const bytes = Buffer.from(text);
    await atomicWrite(file, bytes, {mode: 0o600});
    this.cache.set(file, {text, rows: Object.freeze(rows)});
    return bytes;
  }
}
