import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import type {RunKind} from './service.js';
import type {Marks} from './transcript.js';

const marksSchema = z.record(z.string(), z.number().int().nonnegative());
// No proposed text: just the original boundary, remaining actions and expected file versions.
const retrySchema = z.object({through: z.number().int().nonnegative(), attempts: z.number().int().positive(),
  targets: z.record(z.string(), z.string().nullable())});
export type RetryWindow = z.infer<typeof retrySchema>;
const watermarkSchema = z.strictObject({version: z.literal(1), recap: marksSchema, dream: marksSchema, held: z.record(z.string(), retrySchema).optional()});
export type Watermarks = z.infer<typeof watermarkSchema>;

/** How much of each owner's journal a recap and a dream have covered, kept beside the journals so a restart does not review the same material again. */
export class WatermarkStore {
  private readonly file: StateFile<Watermarks>;
  constructor(readonly directory: string) {
    this.file = new StateFile(join(directory, 'anamnesis.json'), watermarkSchema);
  }
  /** Missing or unreadable state counts as nothing covered. */
  async read(): Promise<Watermarks> {
    try {return await this.file.read() ?? {version: 1, recap: {}, dream: {}};}
    catch {return {version: 1, recap: {}, dream: {}};}
  }
  async marks(kind: RunKind): Promise<Marks> {return (await this.read())[kind];}
  /** Moves only the given owners' marks of one kind (a harvest covers the Director's journal, never a companion's). */
  async merge(kind: RunKind, marks: Marks): Promise<void> {
    await this.save(kind, marks, true);
  }
  async held(owners: readonly string[]) {
    const held = (await this.file.read())?.held ?? {};
    return owners.flatMap(owner => held[owner] ? [{owner, ...held[owner]}] : []);
  }
  async hold(marks: Marks, targets: RetryWindow['targets']): Promise<number> {
    await mkdir(this.directory, {recursive: true});
    let count = 0;
    await this.file.update(current => {
      const held = {...current?.held};
      for (const [owner, through] of Object.entries(marks)) {
        const attempts = (held[owner]?.attempts ?? 0) + 1;
        held[owner] = {through, attempts, targets};
        count = Math.max(count, attempts);
      }
      return {version: 1, recap: {}, dream: {}, ...current, held};
    });
    return count;
  }
  /** Records the marks of a finished run (the other kind keeps its own); a dream mark that moves ends the holds of the owners it covers. */
  async save(kind: RunKind, marks: Marks, merge = false): Promise<void> {
    await mkdir(this.directory, {recursive: true});
    // Read, merge and release under the state-file lock. Never discard other owners' retry guards on an I/O failure.
    await this.file.update(current => {
      const {held, ...rest} = current ?? {version: 1 as const, recap: {}, dream: {}};
      const pending = {...held};
      if (kind === 'dream') for (const owner of Object.keys(marks)) delete pending[owner];
      return {...rest, [kind]: merge ? {...rest[kind], ...marks} : {...marks}, ...(Object.keys(pending).length ? {held: pending} : {})};
    });
  }
}
