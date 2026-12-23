import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';

export const maxProgramPins = 16;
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

export const programRunSchema = z.strictObject({
  name: entry.shape.name, revision: digest, actorId: entry.shape.owner, worker: z.boolean(),
  outcome: z.enum(['returned', 'threw', 'blocked']), durationMs: z.number().nonnegative(),
});
export type SettledProgramRun = z.infer<typeof programRunSchema>;

export const verificationSchema = z.strictObject({
  name: entry.shape.name, revision: digest, checkDigest: digest, passed: z.boolean(),
  evidenceRef: z.string().min(1).max(512), verifiedAt: z.string().datetime({offset: true}), by: entry.shape.owner,
});
export type ProgramVerificationFact = z.infer<typeof verificationSchema>;

/** A successful invocation alone never certifies a program. Only the checker writes these facts. */
export class ProgramVerifications {
  private readonly file;
  constructor(dataDir: string) {
    this.file = new StateFile(resolve(dataDir, 'state', 'program-verifications.json'), z.array(verificationSchema));
  }
  async list(): Promise<ProgramVerificationFact[]> {return await this.file.read() ?? [];}
  async record(fact: ProgramVerificationFact): Promise<void> {
    const checked = verificationSchema.parse(fact);
    await this.file.update(current => [...current ?? [], checked]);
  }
}

type Change = (items: ProgramUsage[]) => void;
interface Pending {apply: Change; saved(): void; fail(reason: unknown): void}
const queues = new Map<string, Pending[]>();

/** A burst across windows takes a single lock. Swap the batch before awaiting
 * I/O so arrivals during a save join the next one. Every caller still waits
 * for its own atomic replacement, with no timer or shutdown flush. */
async function drain(file: StateFile<ProgramUsage[]>, queue: Pending[]) {
  try {
    while (queue.length) {
      const batch = queue.splice(0, 128);
      try {
        await file.update(current => {
          const items = current ?? [];
          for (const task of batch) task.apply(items);
          return items;
        });
        for (const task of batch) task.saved();
      } catch (error) {for (const task of batch) task.fail(error);}
    }
  } finally {queues.delete(file.path);}
}

function enqueue(file: StateFile<ProgramUsage[]>, apply: Change): Promise<void> {
  return new Promise((saved, fail) => {
    let queue = queues.get(file.path);
    if (!queue) {
      const pending: Pending[] = [];
      queue = pending;
      queues.set(file.path, pending);
      queueMicrotask(() => void drain(file, pending));
    }
    queue.push({apply, saved, fail});
  });
}

/** A bounded project observation log. No code, arguments, results, errors or grants.
 * One observation per Script and revision, including nested and concurrent use(). */
export class ProgramHistory {
  private readonly file;
  constructor(dataDir: string, readonly versions?: import('./asset-history.js').AssetHistory) {
    this.file = new StateFile(resolve(dataDir, 'state', 'program-usage.json'), z.array(entry).max(limit));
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
    const lastRun = Date.now();
    await enqueue(this.file, items => {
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
      if (items.length > limit) items.length = limit;
    });
  }
}
