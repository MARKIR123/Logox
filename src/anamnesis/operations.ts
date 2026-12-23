/**
 * What a dream may do to memory: parse the model's answer tolerantly, validate every operation, and apply them through `MemoryStore`.
 * The answer is data, not authority: invalid operations, secrets and deletions of records that do not exist are dropped.
 */
import {z} from 'zod';
import type {LearningSource} from '../store/asset-history.js';
import {normalizeForHash} from '../config/project-data.js';
import {MemoryConflictError, fileRevision, memoryNameSchema, memoryRecordSchema, memoryScopeSchema, memoryTypeSchema, type MemoryScope, type MemorySnapshot, type MemoryStore, type MemoryType} from './memory.js';

export const MAX_DREAM_OPERATIONS = 6;
const lenientScope = z.preprocess(value => value === 'project' || value === 'user' ? value : undefined, memoryScopeSchema.optional());
const saveSchema = z.object({
  op: z.literal('save'), scope: lenientScope, type: memoryTypeSchema,
  name: memoryNameSchema, description: memoryRecordSchema.shape.description, content: memoryRecordSchema.shape.content,
});
const deleteSchema = z.object({op: z.literal('delete'), scope: lenientScope, name: memoryNameSchema});
const operationSchema = z.discriminatedUnion('op', [saveSchema, deleteSchema]);
export type DreamOperation = z.infer<typeof operationSchema>;
export interface SavedRecord {scope: MemoryScope; name: string; type: MemoryType; description: string}
/** An operation that did not land: `failed` when the file provably still holds the reviewed version, `unconfirmed` when that could not be read back. */
export interface UnsavedRecord {scope: MemoryScope; name: string; op: 'save' | 'delete'; status: 'failed' | 'unconfirmed'; reason: string}
/** An operation refused because the record changed after the review read it (a person or the actor edited it): the newer version stays. */
export interface ConflictRecord {scope: MemoryScope; name: string; op: 'save' | 'delete'}
export interface DreamResult {
  saved: readonly SavedRecord[]; deleted: readonly {scope: MemoryScope; name: string}[];
  readonly conflicts?: readonly ConflictRecord[]; readonly unsaved?: readonly UnsavedRecord[];
}
const reasonOf = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : 'write error';
};

/** Strips a code fence and takes the outermost JSON object; the operations list is what the object holds, or nothing was asked. */
export function parseDreamAnswer(text: string): unknown[] | undefined {
  const unfenced = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const start = unfenced.indexOf('{'), end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(unfenced.slice(start, end + 1));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const operations = (value as {operations?: unknown}).operations;
    return Array.isArray(operations) ? operations : operations === undefined ? [] : undefined;
  } catch {
    return undefined;
  }
}

const SECRETS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bghp_[A-Za-z0-9]{16,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|password)\s*=\s*\S+/i,
  /\b(?:api[_-]?key|password)["']?\s*:\s*["'][^"'\s]{4,}["']/i,
];
/** True when the text carries an obvious credential. */
export function looksSecret(text: string): boolean {
  return SECRETS.some(pattern => pattern.test(text));
}

/** The operations that survive validation, at most six, in the order the model gave them. */
export function validOperations(raw: readonly unknown[]): DreamOperation[] {
  const result: DreamOperation[] = [];
  for (const item of raw) {
    const parsed = operationSchema.safeParse(item);
    if (!parsed.success) continue;
    const operation = parsed.data;
    if (operation.op === 'save' && looksSecret([operation.name, operation.description, operation.content].join('\n'))) continue;
    result.push(operation);
  }
  return result.slice(0, MAX_DREAM_OPERATIONS);
}

/**
 * Applies the valid operations one by one and reports what actually happened to each: written, refused because the record changed since the snapshot
 * (`conflicts`: the newer version wins), or not written (`unsaved`). A write that threw is read back before it is judged: the exact draft on disk counts
 * as saved, the snapshot's version as `failed`, another version as a conflict, an unreadable file as `unconfirmed`. A save identical to the record it
 * replaces is skipped, so a review of the same material again does not rewrite what already landed.
 * Placement is decided by the runtime: a `user` record always goes to user memory, and every other new `save` lands in project memory even when the
 * answer names `user`; updating or deleting an existing record keeps working in whichever scope it already lives.
 */
export async function applyOperations(store: MemoryStore, raw: readonly unknown[], signal: AbortSignal | undefined, meta: {
  readonly source?: LearningSource; readonly learnedBy?: string; readonly today?: string; readonly snapshot: MemorySnapshot; readonly writtenPaths?: Iterable<string>;
  readonly retry?: ReadonlyMap<string, string | null> | undefined;
}): Promise<DreamResult> {
  const guard = {source: meta.source, snapshot: meta.snapshot, written: new Set(Array.from(meta.writtenPaths ?? [], normalizeForHash))};
  const find = (name: string, scope: MemoryScope) => meta.snapshot.records.find(r => r.name === name && r.scope === scope);
  const exists = (name: string, scope: MemoryScope) => Boolean(find(name, scope));
  const operations = validOperations(raw);
  const saved: SavedRecord[] = [], deleted: {scope: MemoryScope; name: string}[] = [], conflicts: ConflictRecord[] = [], unsaved: UnsavedRecord[] = [];
  const allowed = (scope: MemoryScope, {op, name}: DreamOperation) => {
    if (!meta.retry) return true;
    const key = op + ':' + scope + '/' + name;
    if (!meta.retry.has(key)) return false;
    const current = meta.snapshot.revisions.get(find(name, scope)?.filePath ?? '') ?? null;
    if (meta.retry.get(key) === current) return true;
    conflicts.push({scope, name, op});
    return false;
  };
  for (const operation of operations) {
    signal?.throwIfAborted();
    if (operation.op === 'save') {
      let scope: MemoryScope;
      if (operation.type === 'user') {
        scope = 'user';
      } else {
        const inProject = exists(operation.name, 'project'), inUser = exists(operation.name, 'user');
        scope = inUser && (operation.scope === 'user' || (!operation.scope && !inProject)) ? 'user' : 'project';
      }
      if (!allowed(scope, operation)) continue;
      if (meta.source && [meta.source.sessionId, meta.source.activityId].some(id => id && id.length >= 8 &&
          [operation.name, operation.description, operation.content].some(value => value.includes(id)))) continue;
      const was = find(operation.name, scope);
      if (was && was.type === operation.type && was.description === operation.description.trim() && was.content === operation.content.trim()) continue;
      const draft = {name: operation.name, description: operation.description, type: operation.type, content: operation.content,
        ...(meta.today ? {learnedAt: meta.today} : {}), ...(meta.learnedBy ? {learnedBy: meta.learnedBy} : {})};
      try {await store.save(draft, scope, guard);}
      catch (error) {
        if (error instanceof MemoryConflictError) {conflicts.push({scope, name: operation.name, op: 'save'}); continue;}
        const found = await store.readBack(draft, scope, meta.snapshot).catch(() => 'unreadable' as const);
        if (found === 'changed') {conflicts.push({scope, name: operation.name, op: 'save'}); continue;}
        if (found !== 'persisted') {unsaved.push({scope, name: operation.name, op: 'save', status: found === 'unchanged' ? 'failed' : 'unconfirmed', reason: reasonOf(error)}); continue;}
      }
      saved.push({scope, name: operation.name, type: operation.type, description: operation.description});
    } else {
      const scopes: readonly MemoryScope[] = operation.scope ? [operation.scope] : ['project', 'user'];
      for (const scope of scopes) {
        const was = find(operation.name, scope);
        if (!was) continue;
        if (!allowed(scope, operation)) break;
        let removed: boolean;
        try {removed = await store.delete(operation.name, scope, guard);}
        catch (error) {
          if (!(error instanceof MemoryConflictError)) throw error;
          conflicts.push({scope, name: operation.name, op: 'delete'});
          break;
        }
        if (removed) {deleted.push({scope, name: operation.name}); break;}
        // A failed delete reports no reason: what the file holds now tells a failure from a newer edit; a file someone else removed is simply gone.
        const path = was.filePath ?? '';
        const now = await fileRevision(path);
        if (now === null) break;
        if (now !== undefined && now !== meta.snapshot.revisions.get(path)) conflicts.push({scope, name: operation.name, op: 'delete'});
        else unsaved.push({scope, name: operation.name, op: 'delete', status: now === undefined ? 'unconfirmed' : 'failed', reason: now === undefined ? 'unreadable' : 'not removed'});
        break;
      }
    }
  }
  return {saved, deleted, ...(conflicts.length ? {conflicts} : {}), ...(unsaved.length ? {unsaved} : {})};
}

const plural = (count: number) => count + ' memory record' + (count === 1 ? '' : 's');
/** The card title of a finished dream: what changed, then what was left to a newer edit and what did not land. */
export function dreamStage(result: DreamResult): string {
  const saved = result.saved.length, removed = result.deleted.length, kept = result.conflicts?.length ?? 0, lost = result.unsaved?.length ?? 0;
  const head = saved && removed ? 'Saved ' + plural(saved) + ', removed ' + removed : saved ? 'Saved ' + plural(saved) : removed ? 'Removed ' + plural(removed) : '';
  const tail = [kept ? 'kept ' + kept + ' newer edit' + (kept === 1 ? '' : 's') : '', lost ? (head || kept ? lost + ' not saved' : plural(lost) + ' not saved') : ''].filter(Boolean);
  if (!head && !tail.length) return 'Nothing new to remember';
  const text = [head, ...tail].filter(Boolean).join(', ');
  return text[0]!.toUpperCase() + text.slice(1);
}
const SCOPE_PLACE: Readonly<Record<MemoryScope, string>> = {user: 'your memory (all projects)', project: "this project's memory"};
const TYPE_WORD: Readonly<Record<string, string>> = {user: 'about you', feedback: 'preference', project: 'about the project', reference: 'pointer'};
/** The card body of a finished dream, written for the person: what was remembered and what was forgotten, grouped by where it lives, one bullet each. */
export function dreamDetail(result: DreamResult): string {
  const sections: string[] = [];
  for (const scope of ['user', 'project'] as const) {
    const saved = result.saved.filter(item => item.scope === scope), removed = result.deleted.filter(item => item.scope === scope);
    if (saved.length) sections.push([`Remembered in ${SCOPE_PLACE[scope]}`, ...saved.map(item => `• ${item.name} (${TYPE_WORD[item.type] ?? item.type}): ${item.description}`)].join('\n'));
    if (removed.length) sections.push([`Forgotten from ${SCOPE_PLACE[scope]}`, ...removed.map(item => `• ${item.name}`)].join('\n'));
  }
  const kept = result.conflicts ?? [], lost = result.unsaved ?? [];
  if (kept.length) sections.push(['Kept the newer version (changed after this review read it)', ...kept.map(item => `• ${item.scope}/${item.name}`)].join('\n'));
  if (lost.length) sections.push(['Not saved', ...lost.map(item => `• ${item.scope}/${item.name} (${item.op === 'save' ? 'save' : 'delete'}${item.status === 'unconfirmed' ? ', could not be read back' : ''}): ${item.reason}`)].join('\n'));
  return sections.join('\n\n');
}
