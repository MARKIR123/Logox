import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, writeFile, unlink, readdir, realpath} from 'node:fs/promises';
import {atomicWrite} from './atomic-write.js';
import {dirname, join, relative, resolve} from 'node:path';
import {z} from 'zod';
import {programName} from '../store/program-usage.js';
import {FileViews, type LineRange} from './file-views.js';

const snapshotSchema = z.object({
  id: z.string(), activityId: z.string(), path: z.string(), time: z.number(),
  /** The session whose writer produced this record; standalone tool hosts can omit it. */
  sessionId: z.string().optional(),
  before: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/).nullable(), afterHash: z.string().regex(/^[a-f0-9]{64}$/),
});
type Snapshot = z.infer<typeof snapshotSchema>;
export interface RestoreResult {success: boolean; restored: string[]; failed: string[]; error?: string}
function hash(bytes: Uint8Array): string {return createHash('sha256').update(bytes).digest('hex');}
/** Observer and writer identity is `(sessionId, ownerId)`; standalone tool hosts can omit the session. */
function identity(sessionId: string | undefined, ownerId: string): string {return (sessionId ?? '') + '\0' + ownerId;}
export async function bytesOrMissing(path: string): Promise<Buffer | null> {
  try {return await readFile(path);}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error;}
}
export function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  return a === null ? b === null : b !== null && a.equals(b);
}
export {atomicWrite};
export class Snapshots {
  private lastTime = 0;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly observations = new Map<string, Map<string, string>>();
  private readonly writers = new Map<string, {sessionId?: string; ownerId: string; activityId: string; afterHash: string; time: number}>();
  private readonly writeListeners = new Map<string, (file: {path: string; before: Buffer | null; after: Buffer}) => void>();
  /** What each actor has seen of each file: the base of change notes and of the Edit guard. */
  readonly views = new FileViews();
  constructor(private readonly directory: string, private readonly projectRoot?: string) {}
  private belongs(recordSessionId: string | undefined, sessionId: string | undefined): boolean {
    return sessionId === undefined || recordSessionId === sessionId;
  }
  /** Reports each write made under `(sessionId, ownerId)`, measured here at the write itself rather than taken from the writer's account. */
  trackWrites(ownerId: string, listener: (file: {path: string; before: Buffer | null; after: Buffer}) => void, sessionId?: string): () => void {
    const key = identity(sessionId, ownerId);
    this.writeListeners.set(key, listener);
    return () => {if (this.writeListeners.get(key) === listener) this.writeListeners.delete(key);};
  }
  async withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(path) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const tail = prior.then(() => gate, () => gate);
    this.locks.set(path, tail);
    await prior.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(path) === tail) this.locks.delete(path);
    }
  }
  /** The actor read the file; `range` is the part of it the result showed, null for a file that is not text. */
  observe(path: string, bytes: Uint8Array | null, ownerId?: string, sessionId?: string, range?: LineRange | null, activityId?: string): void {
    if (!ownerId || !bytes) return;
    const observed = range === null ? hash(bytes) : this.views.read(path, bytes, ownerId, sessionId, range, activityId);
    this.observeHash(path, observed, ownerId, sessionId);
  }
  private observeHash(path: string, observed: string, ownerId: string, sessionId?: string): void {
    let byOwner = this.observations.get(path);
    if (!byOwner) {byOwner = new Map(); this.observations.set(path, byOwner);}
    byOwner.set(identity(sessionId, ownerId), observed);
  }
  stalePeerWriter(path: string, currentBytes: Uint8Array | null, ownerId?: string, sessionId?: string): string | undefined {
    if (!ownerId || !currentBytes) return undefined;
    const writer = this.writers.get(path);
    if (!writer || writer.ownerId === ownerId && writer.sessionId === sessionId) return undefined;
    if (writer.sessionId !== sessionId) return undefined;
    const currentHash = hash(currentBytes);
    if (writer.afterHash !== currentHash) return undefined;
    const observedHash = this.observations.get(path)?.get(identity(sessionId, ownerId));
    return observedHash === currentHash ? undefined : writer.ownerId;
  }
  async apply(path: string, before: Buffer | null, after: Buffer, activityId: string, signal: AbortSignal, ownerId?: string, sessionId?: string): Promise<void> {
    signal.throwIfAborted();
    if (!sameBytes(before, await bytesOrMissing(path))) throw new Error('The file was modified by another operation; re-read it before editing');
    this.lastTime = Math.max(Date.now(), this.lastTime + 1);
    const afterHash = hash(after);
    const snapshot: Snapshot = {id: randomUUID(), activityId, path, time: this.lastTime, ...(sessionId ? {sessionId} : {}),
      before: before?.toString('base64') ?? null, afterHash};
    await mkdir(this.directory, {recursive: true});
    const file = join(this.directory, snapshot.id + '.json');
    await writeFile(file, JSON.stringify(snapshot), {flag: 'wx'});
    try {
      signal.throwIfAborted();
      if (!sameBytes(before, await bytesOrMissing(path))) throw new Error('The file changed during backup; modification not performed');
      await atomicWrite(path, after, {durable: true});
      if (ownerId) {
        this.writers.set(path, {ownerId, activityId, afterHash, time: this.lastTime, ...(sessionId ? {sessionId} : {})});
        this.observeHash(path, afterHash, ownerId, sessionId);
        this.views.wrote(path, before, after, ownerId, sessionId);
        this.writeListeners.get(identity(sessionId, ownerId))?.({path, before, after});
      }
    } catch (error) {await unlink(file).catch(() => {}); throw error;}
  }
  private async records() {
    let files: string[];
    try {files = (await readdir(this.directory)).filter(file => file.endsWith('.json'));}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error;}
    const snapshots = await Promise.all(files.map(async file => ({
      file: join(this.directory, file), entry: snapshotSchema.parse(JSON.parse(await readFile(join(this.directory, file), 'utf8'))),
    })));
    snapshots.sort((a, b) => b.entry.time - a.entry.time);
    return snapshots;
  }
  /** Absolute paths that Write or Edit changed under the given activities (Automa workers write under their dispatcher's activity); deleted-on-undo snapshots are gone. */
  async changedPaths(activities: readonly string[], sessionId?: string): Promise<string[]> {
    const wanted = new Set(activities);
    return [...new Set((await this.records()).filter(item => wanted.has(item.entry.activityId) && this.belongs(item.entry.sessionId, sessionId)).map(item => item.entry.path))].sort();
  }
  /** Undoes the latest activity of this session (or of the legacy default when no session is named), never another session's writes. */
  async undo(activities?: readonly string[], sessionId?: string): Promise<string[]> {
    const snapshots = (await this.records()).filter(item => (!activities || activities.includes(item.entry.activityId)) &&
      this.belongs(item.entry.sessionId, sessionId));
    const latest = snapshots[0]?.entry.activityId;
    if (!latest) return [];
    const batch = snapshots.filter(item => item.entry.activityId === latest);
    const result = await this.restore([latest], sessionId);
    if (!result.success) throw new Error('Undo incomplete; restored: ' + (result.restored.join(', ') || 'none') + '; failed: ' + result.failed.join(', ') + '; ' + result.error);
    for (const {file} of batch) await unlink(file);
    return result.restored;
  }
  private async prepareRestore(activities: readonly string[], sessionId?: string) {
    const batch = (await this.records()).filter(item => activities.includes(item.entry.activityId) &&
      this.belongs(item.entry.sessionId, sessionId));
    const planned = new Map<string, Buffer | null>();
    const originals = new Map<string, Buffer | null>();
    const expected = new Map<string, string>();
    // Verify the snapshot chain in reverse; the final target is the earliest before-state in the range; files change only after all paths pass pre-checks.
    try {
      for (const {entry} of batch) {
        if (!expected.has(entry.path)) expected.set(entry.path, entry.afterHash);
        else {
          const next = planned.get(entry.path);
          if (!next || hash(next) !== entry.afterHash) throw new Error('File snapshot chain is not contiguous: ' + entry.path);
        }
        planned.set(entry.path, entry.before === null ? null : Buffer.from(entry.before, 'base64'));
      }
      for (const [path, target] of planned) {
        await this.validatePath(path);
        const current = await bytesOrMissing(path);
        originals.set(path, current);
        if (!sameBytes(current, target) && (current === null || hash(current) !== expected.get(path))) throw new Error('File has later modifications: ' + path);
      }
    } catch (error) {return {success: false as const, restored: [], failed: [...planned.keys()], error: error instanceof Error ? error.message : String(error)};}
    // Only interactive previews need a revision; include files already restored by an earlier attempt.
    const revision = () => {
      const digest = createHash('sha256');
      for (const {entry} of batch) digest.update(JSON.stringify(entry));
      for (const bytes of originals.values()) digest.update(bytes === null ? '-' : hash(bytes));
      return digest.digest('hex');
    };
    return {success: true as const, revision, planned, originals};
  }
  async previewRestore(activities: readonly string[], sessionId: string) {
    const plan = await this.prepareRestore(activities, sessionId);
    if (!plan.success) throw new Error(plan.error);
    return {files: [...plan.planned.keys()].sort(), revision: plan.revision()};
  }
  async restore(activities: readonly string[], sessionId?: string, confirm?: (revision: string) => Promise<void>): Promise<RestoreResult> {
    const plan = await this.prepareRestore(activities, sessionId);
    if (!plan.success) {
      if (confirm) throw new Error(plan.error);
      return plan;
    }
    if (confirm) await confirm(plan.revision());
    const {planned, originals} = plan;
    const restored: string[] = [], failed: string[] = [];
    let error: string | undefined;
    for (const [path, bytes] of planned) {
      try {
        await this.validatePath(path);
        const current = await bytesOrMissing(path);
        if (!sameBytes(current, originals.get(path)!)) throw new Error('File changed during rewind: ' + path);
        if (!sameBytes(current, bytes)) await this.writeRestored(path, bytes);
        restored.push(path);
      } catch (failure) {failed.push(path); error = failure instanceof Error ? failure.message : String(failure);}
    }
    return {success: failed.length === 0, restored, failed, ...(error ? {error} : {})};
  }
  protected async writeRestored(path: string, bytes: Buffer | null): Promise<void> {
    if (bytes === null) await unlink(path); else await atomicWrite(path, bytes, {durable: true});
  }
  private async validatePath(path: string): Promise<void> {
    const segments = path.split(/[\\/]/).map(part => part.toLowerCase());
    const invalid = () => new Error('Invalid rewind path: ' + path);
    if (resolve(path) !== path || segments.includes('.git') || segments.includes('legacy')) throw invalid();
    if (segments.includes('.logox')) {
      // Only named JS bodies in this project's program directory may be restored.
      // User settings, other projects, credentials and internal state stay excluded.
      if (!this.projectRoot) throw invalid();
      const directory = join(await realpath(this.projectRoot), '.logox', 'programs');
      const file = relative(directory, path).replaceAll('\\', '/');
      if (!file.endsWith('.js') || file.length > 163 || !programName.test(file.slice(0, -3))) throw invalid();
    }
    let candidate = path;
    for (;;) {
      try {
        const actual = await realpath(candidate);
        if (process.platform === 'win32' ? actual.toLowerCase() !== candidate.toLowerCase() : actual !== candidate) throw new Error('Rewind path was rewritten by a link: ' + path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const parent = dirname(candidate);
        if (parent === candidate) throw error;
        candidate = parent;
      }
    }
  }
}
