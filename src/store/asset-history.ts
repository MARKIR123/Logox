import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {gzip, gunzip} from 'node:zlib';
import {promisify} from 'node:util';
import {createPatch} from 'diff';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import {programAssetId, skillAssetId} from '../runtime/workbench-contracts.js';
import type {SkillResource} from '../resources/manager.js';
import type {SkillPackage} from '../resources/skill-package.js';
import {replaceFile} from './replace-file.js';
import {looksSecret} from '../anamnesis/operations.js';

async function publishBlob(path: string, bytes: Buffer) {
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, bytes, {flag: 'wx', mode: 0o600});
    await replaceFile(temp, path);
  } finally {await rm(temp, {force: true});}
}

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const compress = promisify(gzip), decompress = promisify(gunzip);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f-\x9f]+$/);
const sourceSchema = z.strictObject({sessionId: identifier, activityId: identifier.optional(), actor: identifier,
  via: z.enum(['harvest', 'dream', 'tool'])});
export type LearningSource = z.infer<typeof sourceSchema>;
// A witnessed write is stronger than two adjacent scans. Bind the predecessor and the package's location at commit time.
const writeSchema = z.strictObject({previous: hash.nullable(), location: hash, source: sourceSchema.optional()});
const row = z.strictObject({at: z.number().int(), revision: hash, event: z.string(), actor: z.string().optional(),
  write: writeSchema.optional(),
  files: z.array(z.strictObject({path: z.string(), blob: hash})).max(256)});
const schema = z.strictObject({version: z.literal(1), asset: z.string(), observations: z.array(row)});
type Observation = z.infer<typeof row>;
export interface SourceFile {readonly path: string; readonly bytes: Buffer}
export interface Edition {
  readonly revision: string;
  readonly at: number;
  readonly event: string;
  readonly actor?: string;
  readonly files: readonly string[];
  diff(): Promise<string>;
}

/** One project, not one session. Never interpret stored names as paths. An index only references published blobs. */
export class AssetHistory {
  private readonly root: string;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failures = new Set<string>();
  private readonly lanes: Promise<void>[] = Array.from({length: 4}, () => Promise.resolve());
  private cursor = 0;
  constructor(dataDir: string) {this.root = join(dataDir, 'asset-history');}

  private index(id: string) {return new StateFile(join(this.root, digest(id) + '.json'), schema);}
  private blob(hashValue: string) {return join(this.root, 'content', hash.parse(hashValue) + '.gz');}

  /** Observation failures must not turn successful work into a reported failure. Surface them on inspection instead. */
  observe(asset: string, revision: string, files: readonly SourceFile[], event: string, actor?: string, write?: z.infer<typeof writeSchema>): Promise<void> {
    const slot = this.cursor++ % this.lanes.length;
    const task = Promise.all([this.lanes[slot], this.pending.get(asset)]).then(async () => {
      const index = this.index(asset);
      const current = await index.read();
      if (current && current.asset !== asset) throw new Error('Asset history identity mismatch');
      // A new file can reuse the bytes of a deleted one. Never inherit the old file's writer or undo link.
      if (!write && current?.observations.at(-1)?.revision === revision) return;
      const entry = row.parse({at: Date.now(), revision, event, actor, write, files: files.map(f => ({path: f.path, blob: digest(f.bytes)}))});
      const known = new Set(current?.observations.flatMap(r => r.files.map(f => f.blob)));
      for (const [i, file] of entry.files.entries()) {
        if (!known.has(file.blob)) await publishBlob(this.blob(file.blob), await compress(files[i]!.bytes));
      }
      await index.update(old => {
        if (old && old.asset !== asset) throw new Error('Asset history identity mismatch');
        if (!write && old?.observations.at(-1)?.revision === revision) return old;
        return {version: 1 as const, asset, observations: [...(old?.observations ?? []), entry]};
      });
    }).catch(() => {this.failures.add(asset);}).finally(() => {
      if (this.pending.get(asset) === task) this.pending.delete(asset);
    });
    this.lanes[slot] = task;
    this.pending.set(asset, task);
    return task;
  }

  async idle() {await Promise.all(this.lanes);}

  skill(skill: SkillResource, pkg: SkillPackage) {
    return this.observe(skillAssetId(skill.source ?? 'project', skill.name), pkg.revision, pkg.files, 'Observed');
  }

  memory(name: string, before: Buffer | null, after: Buffer | null, source?: LearningSource) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || name === 'memory' && process.platform === 'win32') return Promise.resolve();
    const id = 'memory:project:' + name, path = name + '.md';
    // Do not archive an oversized or suspicious note, even on its way out.
    if ([before, after].some(bytes => bytes && (bytes.length > 65536 || bytes.includes(0) || looksSecret(bytes.toString('utf8'))))) return Promise.resolve();
    if (after && before?.equals(after)) return Promise.resolve();
    if (before) void this.observe(id, digest(before), [{path, bytes: before}], 'Before edit');
    const event = !after ? 'Deleted' : !source ? 'Restored' : before ? 'Updated' : 'Created';
    return this.observe(id, after ? digest(after) : digest('deleted:' + id), after ? [{path, bytes: after}] : [], event,
      source?.actor, {location: digest(path), previous: before && digest(before), source});
  }

  learned(change: {scope: 'project' | 'user'; name: string; kind: string; actor: string; path: string}, before: string | undefined,
    after: string, source?: LearningSource) {
    const id = skillAssetId(change.scope, change.name), path = basename(change.path);
    const updated = change.kind === 'patched' || change.kind === 'restored' || change.kind === 'Edited';
    if (updated && before === after) return Promise.resolve();
    if (updated && before !== undefined) void this.observe(id, digest(before), [{path, bytes: Buffer.from(before)}], 'Before patch');
    const write = change.scope === 'project' && (updated || change.kind === 'created')
      ? {location: digest(change.path.split(/[\\/]/).slice(-4).join('/')), previous: before === undefined ? null : digest(before), source} : undefined;
    return this.observe(id, digest(after), [{path, bytes: Buffer.from(after)}], change.kind,
      write?.source?.actor ?? (change.kind === 'created' && change.actor !== 'public' ? change.actor : undefined), write);
  }

  /** Only a witnessed single-file write can supply a restore candidate. Neither a diff nor a stored path is authority. */
  async learning(kind: 'memory' | 'skill', name: string, path: string) {
    const id = kind + ':project:' + name;
    await this.pending.get(id);
    const current = await this.index(id).read();
    if (this.failures.has(id)) throw new Error('Incomplete version history');
    const latest = current?.observations.at(-1), prior = current?.observations.at(-2);
    const location = kind === 'memory' ? basename(path) : path.split(/[\\/]/).slice(-4).join('/');
    if (!latest || current?.asset !== id || latest.write?.location !== digest(location) || latest.files.length !== 1 ||
        latest.files[0]!.path !== basename(path) || latest.files[0]!.blob !== latest.revision) return;
    const previous = latest.write.previous;
    const token = digest(JSON.stringify([id, current.observations.length, latest]));
    const info = {at: latest.at, event: latest.event, revision: latest.revision, source: latest.write.source};
    if (!previous) return {...info, comparison: undefined};
    if (!prior || prior.revision !== previous || prior.files.length !== 1 || prior.files[0]!.blob !== previous ||
        prior.files[0]!.path !== basename(path)) throw new Error('Missing previous version');
    return {...info, comparison: {previous, token, diff: () => this.diff(prior, latest), bytes: () => this.bytes(previous, 65536)}};
  }

  program(name: string, source: string, event: string, actor?: string) {
    return this.observe(programAssetId(name), digest(source), [{path: name + '.js', bytes: Buffer.from(source)}], event, actor);
  }

  async list(asset: string): Promise<readonly Edition[]> {
    await this.pending.get(asset);
    const current = await this.index(asset).read();
    if (current && current.asset !== asset) throw new Error('Asset history identity mismatch');
    if (this.failures.has(asset)) throw new Error('Incomplete version history: a snapshot could not be saved');
    return (current?.observations ?? []).map((item, index, rows) => ({at: item.at, event: item.event,
      revision: item.revision, ...(item.actor ? {actor: item.actor} : {}), files: item.files.map(f => f.path),
      diff: () => this.diff(rows[index - 1], item)})).reverse();
  }

  /** Read a pinned observation, not a display diff. File names are untrusted labels, never destinations. */
  async skillFiles(asset: string, revision: string): Promise<readonly SourceFile[]> {
    if (!asset.startsWith('skill:')) throw new Error('Expected a skill asset');
    await this.pending.get(asset);
    const current = await this.index(asset).read();
    const item = current?.asset === asset && current.observations.find(o => o.revision === revision);
    if (!item) throw new Error('Skill revision not found');
    const files: SourceFile[] = [];
    let remaining = 8 * 1024 * 1024;
    for (const {path, blob} of item.files) {
      const bytes = await this.bytes(blob, Math.max(1, remaining));
      remaining -= bytes.length;
      if (remaining < 0) throw new Error('Skill version exceeds byte budget');
      files.push({path, bytes});
    }
    return files;
  }

  private async bytes(blob: string, maxOutputLength: number) {
    const bytes = await decompress(await readFile(this.blob(blob)), {maxOutputLength});
    if (digest(bytes) !== blob) throw new Error('Version content is damaged');
    return bytes;
  }

  private async text(blob?: string) {
    if (!blob) return '';
    const bytes = await this.bytes(blob, 8 * 1024 * 1024);
    if (bytes.length > 256 * 1024 || bytes.includes(0)) return `[Binary or large file: ${bytes.length} bytes · ${blob}]`;
    try {return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);}
    catch {return `[Non-UTF8: ${bytes.length} bytes · ${blob}]`;}
  }

  private async diff(before: Observation | undefined, after: Observation) {
    const old = new Map(before?.files.map(f => [f.path, f.blob])), next = new Map(after.files.map(f => [f.path, f.blob]));
    let output = '';
    for (const path of new Set([...old.keys(), ...next.keys()])) {
      if (old.get(path) === next.get(path)) continue;
      const a = await this.text(old.get(path)), b = await this.text(next.get(path));
      output += !before ? `--- ${path}\n${b}\n` : !a && !b ? `${next.has(path) ? '+' : '-'} ${path} [empty]\n` :
        createPatch(path, a, b, undefined, undefined, {context: 3, maxEditLength: 2048, timeout: 100}) ?? `${path}: diff exceeds preview limit\n`;
      if (output.length > 96000) {output = output.slice(0, 96000) + '\n[Preview truncated]'; break;}
    }
    return output.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  }
}
