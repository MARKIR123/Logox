import {createHash} from 'node:crypto';
import {lstat, open} from 'node:fs/promises';
import {basename, resolve} from 'node:path';
import {memoryRecordSchema, parseMemoryFile} from '../anamnesis/memory.js';

export interface BoardHandoff {id: string; version: string; text: string; paths: string[]}
interface Topic {id: string; title: string; aliases: string[]; decisions: string[]; questions: string[]}

// Only fixed components and a validated slug reach here. Do not follow a linked board, directory or record.
async function localFile(root: string, parts: string[], limit: number): Promise<string | undefined> {
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = resolve(path, part);
    if (!(await lstat(path)).isDirectory()) return;
  }
  path = resolve(path, parts.at(-1)!);
  const before = await lstat(path, {bigint: true});
  if (!before.isFile() || before.nlink !== 1n || before.size > limit) return;
  const file = await open(path, 'r');
  try {
    const current = await file.stat({bigint: true});
    if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size) return;
    const bytes = Buffer.alloc(Number(current.size));
    if ((await file.read(bytes)).bytesRead !== bytes.length) return;
    const after = await file.stat({bigint: true});
    if (after.size !== current.size || after.mtimeNs !== current.mtimeNs) return;
    return new TextDecoder('utf8', {fatal: true}).decode(bytes);
  } finally {await file.close();}
}

function topics(board: string): Topic[] {
  const result: Topic[] = [];
  let active: Topic | undefined, fence = '', comment = false;
  for (const line of board.split(/\r?\n/)) {
    if (fence) {if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0]!, '')) fence = ''; continue;}
    if (comment || line.includes('<!--')) {comment = !line.includes('-->'); continue;}
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    if (fence) continue;
    if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
      const m = /^## \[handoff:([a-z0-9][a-z0-9_-]{0,63})\] (.{1,96})$/.exec(line.trimEnd());
      active = m ? {id: m[1]!, title: m[2]!.trim(), aliases: [], decisions: [], questions: []} : undefined;
      if (active) result.push(active);
    } else if (active) {
      const field = /^- (Aliases|Decision|Open):\s*(.*)$/.exec(line);
      if (!field) continue;
      const value = field[2]!.trim();
      if (field[1] === 'Aliases') active.aliases.push(...value.split(/[,，]/).map(x => x.trim()));
      else (field[1] === 'Decision' ? active.decisions : active.questions).push(value);
    }
  }
  return result;
}

function mentions(query: string, label: string): boolean {
  if (label.length < 2 || label.length > 96) return false;
  const term = label.toLowerCase();
  const word = (c: string) => /[a-z0-9_]/.test(c);
  for (let i = query.indexOf(term); i >= 0; i = query.indexOf(term, i + 1)) {
    if (word(term[0]!) && word(query[i - 1] ?? '') || word(term.at(-1)!) && word(query[i + term.length] ?? '')) continue;
    if (!/(?:不|别|勿|跳过|排除|忽略|\b(?:not|never|skip|ignore|don't)\b)[^。！？,，;；\n]{0,16}$/.test(query.slice(Math.max(0, i - 24), i))) return true;
  }
  return false;
}

function handoff(id: string, text = `Board [[${id}]]: source unavailable. Do not rely on earlier decisions.`, paths: string[] = []): BoardHandoff {
  return {id, text, paths, version: createHash('sha256').update(text).digest('hex')};
}

const FACT_BYTES = 1200;
function decisionLink({decisions, questions}: Topic) {
  const link = /^\[([^\[\]]{1,48})\]\(memory\/([a-z0-9][a-z0-9_-]{0,63})\.md\)$/.exec(decisions[0] ?? '');
  if (link && decisions.length === 1 && questions.length <= 1 && (questions[0]?.length ?? 0) <= 160) return link;
  return undefined;
}

function decisionFact(name: string, raw: string): string {
  const record = memoryRecordSchema.safeParse({name, ...parseMemoryFile(raw, {name})});
  if (!record.success) return '';
  return record.data.content.split(/^\*\*(?:Why|How to apply):\*\*/m)[0]!.replace(/\s+/g, ' ').trim();
}

/** Advisory only. Inspect the tool's committed bytes, not a later writer's version. */
export async function boardWriteNote(cwd: string, path: string, bytes: Buffer): Promise<string> {
  if (bytes.length <= FACT_BYTES || bytes.length > 32 * 1024) return '';
  const name = basename(path, '.md');
  if (path !== resolve(cwd, '.logox', 'memory', name + '.md')) return '';
  const fact = decisionFact(name, new TextDecoder('utf8', {fatal: true}).decode(bytes));
  const size = Buffer.byteLength(fact);
  if (size <= FACT_BYTES) return '';
  const all = topics(await localFile(cwd, ['.logox', 'bulletin.md'], 128 * 1024) ?? '');
  const counts = new Map<string, number>();
  for (const {id} of all) counts.set(id, (counts.get(id) ?? 0) + 1);
  if (!all.some(topic => counts.get(topic.id) === 1 && decisionLink(topic)?.[2] === name)) return '';
  return '\nBoard handoff unavailable: decision ' + size + '/' + FACT_BYTES + ' UTF-8 bytes. Shorten it or move supporting details below a **Why:** line.';
}

async function decision(cwd: string, topic: Topic): Promise<BoardHandoff> {
  const {id, title, questions} = topic;
  const link = decisionLink(topic);
  if (!link) return handoff(id);
  const name = link[2]!, path = '.logox/memory/' + name + '.md';
  const raw = await localFile(cwd, ['.logox', 'memory', name + '.md'], 32 * 1024);
  const fact = raw && decisionFact(name, raw);
  if (!fact || Buffer.byteLength(fact) > FACT_BYTES) return handoff(id);
  const text = [`Board [[${id}]] ${title} (.logox/bulletin.md)`, `Decided · ${link[1]}: ${fact} (${path})`,
    ...(questions[0] ? ['Open: ' + questions[0]] : [])].join('\n');
  return handoff(id, text, [resolve(cwd, path)]);
}

/** Local, request-time projection. No fallback to a previously published decision. */
export async function boardHandoff(cwd: string, query: string): Promise<BoardHandoff | undefined> {
  if (!query.trim() || query.length > 32768) return;
  const lower = query.toLowerCase();
  const refs = new Set([...lower.matchAll(/\[\[([a-z0-9][a-z0-9_-]{0,63})\]\]/g)].map(m => m[1]!));
  if (refs.size > 1) return;
  const [id] = refs;
  if (id && !mentions(lower, `[[${id}]]`)) return;
  const board = await localFile(cwd, ['.logox', 'bulletin.md'], 128 * 1024).catch(() => undefined);
  const all = topics(board ?? '');
  // Do not turn a board full of short aliases into an unbounded series of scans of a long human prompt.
  if (!id && all.reduce((n, topic) => n + 1 + topic.aliases.length, 0) > 512) return;
  const hits = all.filter(t => id ? t.id === id : [t.title, ...t.aliases].some(label => mentions(lower, label)));
  const hit = hits[0];
  if (!hit || hits.length !== 1 || all.filter(t => t.id === hit.id).length !== 1) return id ? handoff(id) : undefined;
  return decision(cwd, hit).catch(() => handoff(hit.id));
}
