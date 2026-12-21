import {setImmediate} from 'node:timers/promises';
import {z} from 'zod';
import {parseSynopsis} from '../../../context/synopsis.js';
import {steeredText} from '../../../prompts/runtime/interruption.js';
import {echoesMatch, searchTerms} from '../../../runtime/echoes-search.js';
import {inputKind} from '../../../runtime/provenance.js';
import type {HistoryEntry, Journal} from '../../../store/journal.js';
import {defineTool} from '../../metadata.js';
import type {ToolResult} from '../../types.js';
import {parseAssignmentForDisplay} from '../../orchestration/ActorTool/brief.js';
import {ECHOES_DESCRIPTION} from './prompt.js';

const positive = z.number().int().positive();
const schema = z.strictObject({queries: z.array(z.string().trim().min(1).max(128)).min(1).max(5).optional(),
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
export async function executeEchoes(journal: Journal, identity: {sessionId: string; ownerId: string; signal: AbortSignal}, input: unknown): Promise<ToolResult> {
  const {sessionId, ownerId, signal} = identity;
  const {queries, humanOnly, round, before, offset} = schema.parse(input);
  if (round ? queries || before || humanOnly : offset !== undefined) throw new Error('Use queries/before to find or round/offset to read.');
  signal.throwIfAborted();
  const entries = await journal.load(sessionId, ownerId);
  const records = await journal.rounds(sessionId, ownerId, entries);
  async function deliver(value: object) {
    signal.throwIfAborted();
    if (await journal.load(sessionId, ownerId) !== entries) throw new Error('History changed while reading Echoes. Retry on the current branch.');
    signal.throwIfAborted();
    return result(value);
  }
  const alternatives = queries?.map(searchTerms);
  const hits = [];
  let deadline = performance.now() + 4;
  for (const record of records.slice().sort((a, b) => b.start - a.start)) {
    if (performance.now() > deadline) {await setImmediate(); deadline = performance.now() + 4;}
    signal.throwIfAborted();
    const t = record.ordinal;
    if (!t || (round && t !== round) || (before && t >= before)) continue;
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
  return deliver(round ? {round, unavailable: 'No readable closed round here.'} : {hits});
}
