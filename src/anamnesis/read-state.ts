/**
 * Read state for items Anamnesis learned (memory records and learned skills). Stored per project in the project data folder
 * (`~/.logox/projects/<key>/anamnesis-read.json`, never inside the project). Every item starts unread (`NEW!`); opening it marks it read,
 * and a later harvest that creates or updates/patches it marks it unread again. User-root learned skills share this per-project file.
 */
import {mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';

const readStateSchema = z.strictObject({
  version: z.literal(1),
  /** Map from item key (`memory:<scope>/<name>` or `skill:<name>`) to epoch-ms when the user opened it. */
  read: z.record(z.string(), z.number().nonnegative()).default({}),
});
type ReadStateFile = z.infer<typeof readStateSchema>;
const empty = (): ReadStateFile => ({version: 1, read: {}});

export const memoryReadKey = (scope: 'project' | 'user', name: string): string => 'memory:' + scope + '/' + name;
export const skillReadKey = (name: string): string => 'skill:' + name.toLowerCase();

export class LearnedReadState {
  private readonly file: StateFile<ReadStateFile>;
  private pending: Promise<void> = Promise.resolve();
  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.file = new StateFile(join(dataDir, 'anamnesis-read.json'), readStateSchema);
  }
  get path(): string {return this.file.path;}
  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.pending.then(work, work);
    this.pending = next.catch(() => {});
    return next;
  }
  async idle(): Promise<void> {await this.pending;}
  async readSet(): Promise<ReadonlySet<string>> {
    await this.idle();
    const data = await this.file.read().catch(() => undefined);
    return new Set(Object.keys(data?.read ?? {}));
  }
  markRead(key: string): Promise<void> {
    const at = this.now();
    return this.enqueue(async () => {
      await mkdir(dirname(this.file.path), {recursive: true});
      await this.file.update(current => ({version: 1, read: {...(current ?? empty()).read, [key]: at}}));
    });
  }
  markUnread(keys: readonly string[]): Promise<void> {
    if (!keys.length) return Promise.resolve();
    const list = [...keys];
    return this.enqueue(async () => {
      await mkdir(dirname(this.file.path), {recursive: true});
      await this.file.update(current => {
        const next = {...(current ?? empty()).read};
        for (const key of list) delete next[key];
        return {version: 1, read: next};
      });
    });
  }
}
