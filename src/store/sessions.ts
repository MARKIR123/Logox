import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {hostname} from 'node:os';
import {mkdir, open, readFile, readdir, stat, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {z} from 'zod';
import {atomicWrite} from '../tools/snapshots.js';
import {resolveWorkspaceDataDir} from '../host/workspace-registry.js';
import {canonicalPath, samePath} from '../config/project-data.js';
import {withFileLock} from './file-lock.js';
import {Journal} from './journal.js';
import {SessionTrash, type SessionRemoval} from './session-trash.js';

const metadataSchema = z.strictObject({version: z.literal(1), id: z.string().min(1), project: z.string(),
  created: z.number(), updated: z.number(), title: z.string(), titleSource: z.enum(['raw', 'auto', 'user']).optional()});
const lockSchema = z.strictObject({pid: z.number().int().positive(), host: z.string(), token: z.string()});
const indexEntrySchema = z.object({version: z.literal(1), sessionId: z.string(), ownerId: z.string(),
  role: z.enum(['user', 'assistant', 'tool']), text: z.string(), time: z.number().optional()});
type IndexedJournal = {sessionId: string; ownerId: string; created: number; updated: number; title?: string; submitted: boolean; uncertain: boolean};
export type SessionInfo = z.infer<typeof metadataSchema>;
export interface SessionLease {release(): Promise<void>}
function key(id: string): string {return createHash('sha256').update(id).digest('hex');}
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
function rawTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ');
  if (clean.length <= 100) return clean;
  const last = graphemes.segment(clean).containing(99)!;
  return clean.slice(0, last.index + last.segment.length === 100 ? 100 : last.index);
}
async function readOptional(path: string): Promise<string | undefined> {
  try {return await readFile(path, 'utf8');}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error;}
}
/** Keep file handles bounded while retaining directory order for diagnostics and joins. */
async function mapCatalog<T, R>(items: T[], visit: (item: T) => Promise<R>, signal?: AbortSignal) {
  const result = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.min(16, items.length)}, async () => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const index = next++;
      result[index] = await visit(items[index]!);
    }
  }));
  signal?.throwIfAborted();
  return result;
}

async function directoryFiles(directory: string) {
  try {return await readdir(directory);}
  catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error;}
}

const stampOf = (s: import('node:fs').Stats) => [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
const PREVIEW_BYTES = 64 * 1024;

async function previewLines(path: string, size: number) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(Math.min(size, PREVIEW_BYTES));
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const lines = buffer.toString('utf8', 0, offset).split(/\r?\n/);
    if (size > offset || lines.at(-1) === '') lines.pop();
    return lines;
  } finally {await file.close();}
}

export class SessionManager {
  private constructor(readonly directory: string, readonly project: string, private readonly readOnly = false) {}
  /** Browse a catalog even when its project has been moved or unmounted. */
  static forData(dataDir: string, project: string, options: {writable?: boolean} = {}): SessionManager {
    return new SessionManager(join(dataDir, 'state'), project, !options.writable);
  }
  private assertWritable(): void {
    if (this.readOnly) throw new Error('Session catalog is read-only');
  }
  /** `dataDir` is the project data folder (`host/workspace-registry.ts:resolveWorkspaceDataDir()` under `home`); sessions live in its `state/`. */
  static async open(cwd: string, options: {home?: string; dataDir?: string} = {}): Promise<SessionManager> {
    const project = await canonicalPath(cwd);
    return new SessionManager(join(options.dataDir ?? await resolveWorkspaceDataDir(project, options.home), 'state'), project);
  }
  private get trash(): SessionTrash {return new SessionTrash(this.directory, this.project);}
  private metadataPath(id: string): string {return join(this.directory, 'catalog', key(id) + '.json');}
  async info(id: string): Promise<SessionInfo | undefined> {
    await this.trash.assertAvailable(id);
    const raw = await readOptional(this.metadataPath(id));
    if (raw === undefined) return undefined;
    const info = metadataSchema.parse(JSON.parse(raw));
    if (info.id !== id || !samePath(info.project, this.project)) throw new Error('Session metadata project or ID mismatch');
    return info;
  }
  /** Clone cached metadata before applying ledger timestamps or titles. */
  private readonly metadata = new Map<string, {stamp: string; info: SessionInfo}>();
  /** Only a title and submission marker per ledger. Never used for restore or cleanup decisions. */
  private readonly previews = new Map<string, {stamp: string; record: IndexedJournal}>();
  browse(signal?: AbortSignal) {return this.catalog(false, signal);}
  list() {return this.catalog(!this.readOnly);}
  private async catalog(cleanup: boolean, signal?: AbortSignal): Promise<{sessions: SessionInfo[]; issues: string[]}> {
    signal?.throwIfAborted();
    const [files, markers] = await Promise.all([
      directoryFiles(join(this.directory, 'catalog')), directoryFiles(join(this.directory, 'deleted')),
    ]);
    const deleted = new Set(markers);
    const available = (id: string) => !deleted.has(key(id) + '.json');
    const names = new Set(files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)));
    for (const file of this.metadata.keys()) if (!names.has(file)) this.metadata.delete(file);
    const sessions = new Map<string, SessionInfo>(), issues: string[] = [];
    const entries = await mapCatalog([...names], async file => {
      try {
        const path = join(this.directory, 'catalog', file);
        const stamp = stampOf(await stat(path)), cached = this.metadata.get(file);
        if (cached?.stamp === stamp) return cached.info;
        const info = metadataSchema.parse(JSON.parse(await readFile(path, 'utf8')));
        if (!samePath(info.project, this.project) || file !== key(info.id) + '.json') throw new Error('Project or ID mismatch');
        this.metadata.set(file, {stamp, info});
        return info;
      } catch {issues.push('Session index corrupt: ' + file); return undefined;}
    }, signal);
    for (const info of entries) if (info && available(info.id)) sessions.set(info.id, {...info});
    const records = await this.journals(issues, !cleanup, signal);
    const bySession = new Map<string, IndexedJournal[]>();
    for (const record of records) {
      signal?.throwIfAborted();
      const group = bySession.get(record.sessionId);
      if (group) group.push(record);
      else bySession.set(record.sessionId, [record]);
      const existing = sessions.get(record.sessionId);
      if (existing) {
        existing.updated = Math.max(existing.updated, record.updated);
        if ((existing.titleSource ?? 'raw') === 'raw' && existing.title === 'New session' && record.title) existing.title = record.title;
        continue;
      }
      if ((record.submitted || record.uncertain) && available(record.sessionId)) sessions.set(record.sessionId, {version: 1, id: record.sessionId, project: this.project,
        created: record.created, updated: record.updated, title: record.title ?? 'Previous session'});
    }
    const visible: SessionInfo[] = [];
    await mapCatalog([...sessions.values()], async info => {
      signal?.throwIfAborted();
      if (await this.submitted(info.id, bySession.get(info.id) ?? [], issues)) visible.push(info);
      else if (cleanup) {
        // A process doing its first commit may have registered metadata but not yet written a checkpoint; clean up only unheld blank indexes.
        const lock = join(this.directory, 'locks', key(info.id) + '.lock');
        await withFileLock(lock + '.claim', async () => {
          if (await readOptional(lock) !== undefined) return;
          try {await unlink(this.metadataPath(info.id));}
          catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
        });
      }
    }, signal);
    visible.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
    issues.sort();
    return {sessions: visible, issues};
  }
  private async journals(issues: string[] = [], preview = false, signal?: AbortSignal): Promise<IndexedJournal[]> {
    const directory = join(this.directory, 'sessions');
    const files = await directoryFiles(directory);
    const ledgers = new Set(files.filter(file => /^[a-f0-9]{64}\.jsonl$/.test(file)));
    if (preview) for (const file of this.previews.keys()) if (!ledgers.has(file)) this.previews.delete(file);
    const records = await mapCatalog([...ledgers], async file => {
      signal?.throwIfAborted();
      const path = join(directory, file);
      let stream: ReturnType<typeof createReadStream> | undefined, lines: ReturnType<typeof createInterface> | undefined;
      let record: IndexedJournal | undefined;
      try {
        const info = await stat(path);
        const stamp = preview ? stampOf(info) : '';
        const cached = preview && this.previews.get(file);
        if (cached && cached.stamp === stamp) return cached.record;
        const prefix = preview ? await previewLines(path, info.size) : undefined;
        if (!prefix) {
          stream = createReadStream(path, {encoding: 'utf8', signal});
          lines = createInterface({input: stream, crlfDelay: Infinity});
        }
        for await (const line of prefix ?? lines!) {
          const entry = indexEntrySchema.parse(JSON.parse(line));
          if (file !== createHash('sha256').update(JSON.stringify([entry.sessionId, entry.ownerId])).digest('hex') + '.jsonl') throw new Error('Ledger identity mismatch');
          record ??= {sessionId: entry.sessionId, ownerId: entry.ownerId, created: entry.time ?? info.birthtimeMs,
            updated: info.mtimeMs, submitted: false, uncertain: false};
          if (entry.role === 'user') {
            record.submitted = true; record.title = rawTitle(entry.text); break;
          }
        }
        if (preview && info.size > PREVIEW_BYTES && !record?.submitted) {
          // A partial preview cannot prove a session is empty. Cleanup always reads the full ledger.
          if (!record) throw new Error('Ledger header exceeds preview size');
          record.uncertain = true;
        }
        if (preview && record) this.previews.set(file, {stamp, record});
      } catch {
        signal?.throwIfAborted();
        if (record) record.uncertain = true;
        issues.push('Session ledger could not be fully indexed: ' + file);
      } finally {lines?.close(); stream?.destroy();}
      return record;
    }, signal);
    return records.filter(record => record !== undefined);
  }
  private async hasCheckpoint(id: string, issues?: string[]): Promise<boolean> {
    const journal = new Journal(join(this.directory, 'sessions'));
    try {return (await journal.tasks(id)).length > 0;}
    catch {issues?.push('Session task record corrupt: ' + id); return true;}
  }
  private async submitted(id: string, records?: readonly IndexedJournal[], issues?: string[]): Promise<boolean> {
    const submitted = (record: IndexedJournal) => record.sessionId === id && (record.submitted || record.uncertain);
    // Catalog reads already have the index. Opening one session usually needs only its checkpoint.
    if (records?.some(submitted) || await this.hasCheckpoint(id, issues)) return true;
    if (!records) {
      records = await this.journals();
      if (records.some(submitted)) return true;
    }
    const journal = new Journal(join(this.directory, 'sessions'));
    // Keep the index when a corrupt record cannot be confirmed blank, so recovery can report why.
    for (const owner of ['logox', 'aletheia', 'techne', 'kalon']) {
      const file = journal.path(id, owner);
      if (!records.some(record => record.sessionId === id && record.ownerId === owner)) {
        try {if ((await stat(file)).size > 0) return true;}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
      }
    }
    return false;
  }
  async hasContent(id: string): Promise<boolean> {if (await this.trash.isDeleted(id)) return false; return this.submitted(id);}
  async recent(): Promise<string | undefined> {
    const id = (await readOptional(join(this.directory, 'last-session')))?.trim();
    if (id && !await this.trash.isDeleted(id)) {
      try {
        await this.info(id);
      } catch {
        return id;
      }
      if (await this.hasCheckpoint(id)) return id;
    }
    const {sessions} = await this.list();
    if (id && !await this.trash.isDeleted(id)) {
      if (sessions.some(info => info.id === id) || await this.hasContent(id)) return id;
    }
    return sessions[0]?.id;
  }
  async remember(id: string): Promise<void> {this.assertWritable(); await atomicWrite(join(this.directory, 'last-session'), Buffer.from(id));}
  async touch(id: string, title?: string, source?: 'user'): Promise<void> {
    this.assertWritable();
    await withFileLock(this.metadataPath(id), async () => {
      const previous = await this.info(id), now = Date.now();
      const summary = title && rawTitle(title);
      const keep = previous?.title && (previous.title !== 'New session' || (previous.titleSource ?? 'raw') !== 'raw');
      await atomicWrite(this.metadataPath(id), Buffer.from(JSON.stringify({version: 1, id, project: this.project,
        created: previous?.created ?? now, updated: now, title: keep ? previous.title : summary || 'New session',
        titleSource: previous?.titleSource ?? source})));
    });
  }
  /** Settle a raw title once. Explicit renames always win, even when a recap is finishing. */
  async rename(id: string, title: string, source: 'user' | 'auto' = 'user'): Promise<'same' | 'pending' | 'applied'> {
    this.assertWritable();
    const summary = title.replace(/\s+/g, ' ').trim();
    if (!summary) throw new Error('Session title must not be empty');
    if (summary.length > 100) throw new Error('A session title is limited to 100 characters');
    return withFileLock(this.metadataPath(id), async () => {
      const previous = await this.info(id);
      if (!previous) throw new Error('No session for this project: ' + id);
      if (source === 'auto' && (previous.titleSource ?? 'raw') !== 'raw') return previous.title === summary ? 'same' : 'pending';
      await atomicWrite(this.metadataPath(id), Buffer.from(JSON.stringify({...previous, updated: Date.now(), title: summary, titleSource: source})));
      return 'applied';
    });
  }
  /** A lease guards all backup/commit/cleanup steps; active sessions cannot be deleted. */
  async remove(id: string, ownerHints: readonly string[] = []): Promise<SessionRemoval> {
    const lease = await this.acquire(id);
    try {
      const info = await this.info(id);
      if (!info && !await this.hasContent(id)) throw new Error('No session for this project: ' + id);
      const records = await this.journals(), journal = new Journal(join(this.directory, 'sessions'));
      const tasks = await journal.tasks(id).catch(() => []);
      const owners = new Set(['logox', 'aletheia', 'techne', 'kalon', '$session', '$system', '$collaboration', ...ownerHints,
        ...records.filter(record => record.sessionId === id).map(record => record.ownerId), ...tasks.map(task => task.ownerId)]);
      const stems = [...owners].map(owner => createHash('sha256').update(JSON.stringify([id, owner])).digest('hex'));
      let journals: string[] = [];
      try {journals = await readdir(join(this.directory, 'sessions'));} catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
      const files = [join('catalog', key(id) + '.json'),
        ...journals.filter(file => stems.some(stem => file === stem + '.jsonl' || file.startsWith(stem + '.jsonl.'))).map(file => join('sessions', file)),
        ...stems.map(stem => join('usage', stem + '.json')),
        join('task-models', key(id) + '.task-models.jsonl'), join('actor-coordination', key(id) + '.json')];
      return await this.trash.remove(id, files);
    } finally {await lease.release();}
  }
  async acquire(id: string): Promise<SessionLease> {
    this.assertWritable();
    if (!id.trim()) throw new Error('Session ID must not be empty');
    const directory = join(this.directory, 'locks');
    await mkdir(directory, {recursive: true});
    const file = join(directory, key(id) + '.lock'), token = randomUUID();
    const record = {pid: process.pid, host: hostname(), token};
    const claim = file + '.claim';
    await withFileLock(claim, async () => {
      await this.trash.assertAvailable(id);
      const raw = await readOptional(file);
      if (raw !== undefined) {
        let lock: z.infer<typeof lockSchema>;
        try {lock = lockSchema.parse(JSON.parse(raw));} catch {throw new Error('Session lock corrupt; check the lock owner and recover manually: ' + file);}
        let dead = false;
        if (lock.host === hostname()) {
          try {process.kill(lock.pid, 0);} catch (failure) {dead = (failure as NodeJS.ErrnoException).code === 'ESRCH';}
        }
        if (!dead) throw new Error('Session is in use by another process: ' + id);
      }
      await atomicWrite(file, Buffer.from(JSON.stringify(record)));
    });
    let released = false;
    return {async release() {
      await withFileLock(claim, async () => {
        if (released) return;
        if (await readOptional(file) !== JSON.stringify(record)) throw new Error("Session lock owner changed; not releasing another process's lock");
        await unlink(file); released = true;
      });
    }};
  }
}
