import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';

export const programName = /^[a-z0-9_-]+(?:[/][a-z0-9_-]+)*$/;
export const programDigest = (source: string) => createHash('sha256').update(source).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const limit = 256;
const entry = z.strictObject({
  name: z.string().max(160).regex(programName), revision: digest, owner: z.string().min(1).max(160),
  returned: count, threw: count, blocked: count, workers: count, lastRun: count,
  firstReturnSession: digest.optional(), acrossSessions: z.boolean(),
});
export type ProgramUsage = z.infer<typeof entry>;
export type ProgramRun = Pick<ProgramUsage, 'name' | 'revision'> & {outcome: 'returned' | 'threw' | 'blocked'};

/** A bounded project observation log. No code, arguments, results, errors or grants.
 * One observation per Script and revision, including nested and concurrent use(). */
export class ProgramHistory {
  private readonly file;
  constructor(dataDir: string) {
    this.file = new StateFile(join(dataDir, 'state', 'program-usage.json'), z.array(entry).max(limit));
  }
  async list(): Promise<ProgramUsage[]> {return await this.file.read() ?? [];}

  async record(owner: string, session: string, worker: boolean, runs: readonly ProgramRun[]) {
    if (!runs.length) return;
    const token = programDigest(session);
    const unique = new Map<string, ProgramRun>();
    for (const run of runs) {
      const key = run.name + ':' + run.revision, previous = unique.get(key);
      if (!previous || previous.outcome === 'returned' || run.outcome === 'blocked') unique.set(key, run);
    }
    await this.file.update(current => {
      const items = current ?? [];
      const lastRun = Date.now();
      for (const {name, revision, outcome} of unique.values()) {
        const index = items.findIndex(item => item.name === name && item.owner === owner && item.revision === revision);
        const item: ProgramUsage = index < 0
          ? {name, revision, owner, lastRun, returned: 0, threw: 0, blocked: 0, workers: 0, acrossSessions: false}
          : items.splice(index, 1)[0]!;
        item.lastRun = lastRun;
        item[outcome]++;
        if (worker) item.workers++;
        if (outcome === 'returned') {
          item.firstReturnSession ??= token;
          item.acrossSessions ||= item.firstReturnSession !== token;
        }
        items.unshift(item);
      }
      return items.slice(0, limit);
    });
  }
}
