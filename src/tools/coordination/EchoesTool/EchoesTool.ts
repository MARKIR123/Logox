import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {z} from 'zod';
import {parseSynopsis} from '../../../context/synopsis.js';
import {steeredText} from '../../../prompts/runtime/interruption.js';
import {echoesMatch, searchTerms} from '../../../runtime/echoes-search.js';
import {inputKind} from '../../../runtime/provenance.js';
import {Journal, type HistoryEntry} from '../../../store/journal.js';
import type {SessionManager} from '../../../store/sessions.js';
import {defineTool} from '../../metadata.js';
import type {ToolResult} from '../../types.js';
import {parseAssignmentForDisplay} from '../../orchestration/ActorTool/brief.js';
import {ECHOES_DESCRIPTION} from './prompt.js';

const positive = z.number().int().positive();
export type LearningLookup = (kind: 'memory' | 'skill', name: string) => Promise<import('../../../store/asset-history.js').LearningSource | undefined>;
const schema = z.strictObject({learning: z.string().regex(/^(memory|skill)\/[a-z0-9][a-z0-9_-]{0,63}$/).optional(), sessionId: z.string().trim().min(1).max(256).optional(),
  queries: z.array(z.string().trim().min(1).max(128)).min(1).max(5).optional(),
  humanOnly: z.boolean().optional(), before: positive.optional(), round: positive.optional(), offset: z.number().int().nonnegative().optional()});
export const tool = defineTool({metadata: {name: 'Echoes', roles: 'all', category: 'coordination', readOnly: true,
  terminalVisibility: 'card', description: 'Search your closed rounds or read past wording by T number.'}, schema, description: ECHOES_DESCRIPTION});

type Passage = {by: 'human' | 'assignment' | 'assistant' | 'synopsis' | 'title'; text: string; line?: number};
function passage(entry: HistoryEntry, line: number): Passage | undefined {
  if (entry.notice) return;
  if (entry.role === 'user') {
    const kind = inputKind(entry);
    if (kind === 'human') return {line, by: 'human', text: entry.source === 'steered' ? steeredText(entry.text) : entry.text};
    if (kind === 'director') return {line, by: 'assignment', text: parseAssignmentForDisplay(entry.text)};
  }
  if (entry.role !== 'assistant') return;
  const message = entry.message;
  if (message?.role === 'assistant' && (message.contextExcluded || message.memoryOnly || message.textToolCall)) return;
  const text = parseSynopsis(entry.text).answer;
  if (text.trim()) return {line, by: 'assistant', text};
}

// Offsets count UTF-16 units in the concatenated original passages; the caller only echoes nextOffset.
function readPage(parts: Passage[], offset: number) {
  const page: Passage[] = [];
  let cursor = 0, remaining = 3600;
  for (const part of parts) {
    const start = Math.max(0, offset - cursor);
    if (start < part.text.length) {
      if (!remaining || page.length >= 24) return {page, nextOffset: cursor};
      let end = Math.min(part.text.length, start + remaining);
      if (end < part.text.length && /[\uD800-\uDBFF]/.test(part.text[end - 1]!)) end--;
      if (start && /[\uDC00-\uDFFF]/.test(part.text[start]!)) throw new Error('Use the returned nextOffset.');
      if (end > start) page.push({...part, text: part.text.slice(start, end)});
      if (end < part.text.length) return {page, nextOffset: cursor + end};
      remaining -= end - start;
    }
    cursor += part.text.length;
  }
  return {page};
}

const result = (value: object): ToolResult => ({text: JSON.stringify({history: true, ...value}), isError: false});
export async function executeEchoes(current: Journal, identity: {sessionId: string; ownerId: string; signal: AbortSignal},
  input: unknown, sessions?: Pick<SessionManager, 'info' | 'directory'>, lookup?: LearningLookup): Promise<ToolResult> {
  const {ownerId, signal} = identity;
  const {learning, sessionId: requested, queries, humanOnly, round, before, offset} = schema.parse(input);
  if (learning && (requested || round) || (round || learning ? queries || before || humanOnly : offset !== undefined)) {
    throw new Error('Use queries/before to find, round/offset to read, or learning/offset alone.');
  }
  signal.throwIfAborted();
  const unavailable = () => result({unavailable: 'No verified write round for this item in your history.'});
  const resolve = () => lookup?.(learning!.startsWith('memory/') ? 'memory' : 'skill', learning!.split('/')[1]!)?.catch(() => undefined);
  const source = learning ? await resolve() : undefined;
  if (learning && (!source?.activityId || source.actor !== ownerId || source.via === 'dream')) return unavailable();
  const sessionId = source?.sessionId ?? requested ?? identity.sessionId;
  const external = sessionId !== identity.sessionId;
  // Never keep another session's (possibly large) ledger in the active window's cache.
  const journal = external && sessions ? new Journal(join(sessions.directory, 'sessions')) : current;
  async function checkSource() {
    // Do not reconstruct deleted or unregistered sessions from leftover files.
    if (!sessions || !await sessions.info(sessionId).catch(() => undefined) || await journal.pending(sessionId)) {
      throw new Error('Source session unavailable.');
    }
    signal.throwIfAborted();
  }
  if (external) await checkSource();
  else if (source && await journal.pending(sessionId)) return unavailable();
  const entries = await journal.load(sessionId, ownerId);
  signal.throwIfAborted();
  const records = await journal.rounds(sessionId, ownerId, entries);
  async function deliver(value: object) {
    signal.throwIfAborted();
    if (source) {
      const latest = await resolve();
      if (latest?.activityId !== source.activityId || latest?.actor !== ownerId || latest.sessionId !== sessionId || latest.via !== source.via ||
          await journal.pending(sessionId)) return unavailable();
    }
    if (external) await checkSource();
    if (await journal.load(sessionId, ownerId) !== entries) throw new Error('History changed while reading Echoes. Retry on the current branch.');
    signal.throwIfAborted();
    return result(external ? {sessionId, ...value} : value);
  }
  const alternatives = queries?.map(searchTerms);
  const hits = [];
  let deadline = performance.now() + 4;
  for (const record of records.slice().sort((a, b) => b.start - a.start)) {
    if (performance.now() > deadline) {await setImmediate(); deadline = performance.now() + 4;}
    signal.throwIfAborted();
    const t = record.ordinal;
    if (!t || (round && t !== round) || (before && t >= before)) continue;
    if (source && !entries.slice(record.start, record.end).some(entry => entry.activityId === source.activityId)) continue;
    const parts: Passage[] = [];
    for (let i = record.start; i < record.end; i++) {
      const entry = entries[i]!;
      if (entry.ownerId !== ownerId || entry.sessionId !== sessionId) throw new Error('Echoes history identity mismatch.');
      if (entry.role !== 'user' && entry.role !== 'assistant') continue;
      const item = passage(entry, journal.sourceLines(sessionId, ownerId, i, i + 1).start);
      if (item && (!humanOnly || item.by === 'human')) parts.push(item);
    }
    if (!parts.length) continue;
    const meta = {round: t, status: record.status};
    if (source) return deliver({...meta, learning, via: source.via, sessionId, ...readPage(parts, offset ?? 0)});
    if (round) return deliver({...meta, ...readPage(parts, offset ?? 0)});
    const title = humanOnly ? parts[0]!.text : record.memory?.title ?? record.summary.title;
    if (!humanOnly && record.memory?.source === 'model') parts.push({by: 'title', text: title}, {by: 'synopsis', text: record.memory.summary});
    const doc = {number: t, fields: parts.map(p => p.text)};
    const match = alternatives?.findIndex(terms => !!echoesMatch(doc, terms));
    if (match === -1) continue;
    if (hits.length === 8) return deliver({hits, before: hits.at(-1)!.round});
    const terms = match === undefined ? [] : alternatives![match]!;
    const indices = echoesMatch(doc, terms)!;
    const index = indices[0];
    const part = index === undefined ? undefined : parts[index];
    const term = terms.find(word => !/^#[0-9]+$/.test(word));
    const from = Math.max(0, (part && term ? part.text.toLowerCase().indexOf(term) : 0) - 40);
    hits.push({...meta, title: title.slice(0, 100), ...(match !== undefined ? {query: queries![match],
      fields: [...new Set(indices.map(i => parts[i]!.by))]} : {}),
      ...(part ? {excerpt: {...part, text: part.text.slice(from, from + 168)}} : {})});
  }
  if (source) return unavailable();
  return deliver(round ? {round, unavailable: 'No readable closed round here.'} : {hits});
}
