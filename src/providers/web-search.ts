import {setTimeout as delay} from 'node:timers/promises';
import type {ModelSettings} from '../config/config.js';
import type {ModelTurn} from '../runtime/messages.js';
import {NATIVE_SEARCH_INSTRUCTIONS} from '../tools/WebSearchTool/prompt.js';
import type {SearchHit, SearchQuery, SearchResult} from '../tools/WebSearchTool/search-types.js';
import {isAccountRoute} from './capabilities.js';
import {responsesInput} from './http.js';

export type NativeSearchKind = 'deepseek' | 'anthropic' | 'openai' | 'gemini';
export type SearchUsage = (usage: ModelTurn['usage']) => void;

export function nativeSearchKind(settings: ModelSettings): NativeSearchKind | undefined {
  const url = new URL(settings.baseUrl);
  if (!settings.model || url.protocol !== 'https:' || url.username || url.password) return undefined;
  switch (url.host) {
    case 'api.deepseek.com': return 'deepseek';
    case 'api.openai.com': return /^(?:gpt-|o[134])/.test(settings.model) ? 'openai' : undefined;
    case 'generativelanguage.googleapis.com': return /^gemini-/i.test(settings.model) ? 'gemini' : undefined;
    default: return settings.kind === 'anthropic' ? 'anthropic' : undefined;
  }
}

let nextDeepSeekRequestAt = 0;
async function reserveDeepSeek(signal: AbortSignal) {
  // The limit belongs to the account. Several keys may point to the same account.
  const now = performance.now(), at = Math.max(now, nextDeepSeekRequestAt);
  nextDeepSeekRequestAt = at + 205;
  if (at > now) await delay(at - now, undefined, {signal});
}

type ObjectRecord = Record<string, unknown>;
export const record = (value: unknown): ObjectRecord => typeof value === 'object' && value !== null ? value as ObjectRecord : {};
export const objects = (value: unknown): ObjectRecord[] => Array.isArray(value) ? value.map(record) : [];
export const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;

export function hit(value: ObjectRecord): SearchHit[] {
  const url = string(value.url ?? value.uri);
  if (!url) return [];
  return [{url, title: string(value.title), date: string(value.date ?? value.publishedDate),
    snippet: string(value.snippet) || (Array.isArray(value.highlights) ? string(value.highlights[0]) : undefined) || string(value.summary ?? value.cited_text)}];
}

export async function replyBody(response: Response, limit: number): Promise<string> {
  if (!response.ok) {await response.body?.cancel(); throw new Error(`HTTP ${response.status}`);}
  if (!response.body) return '';
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, body = '';
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {await reader.cancel(); throw new Error('Response exceeds the size limit');}
      body += decoder.decode(value, {stream: true});
    }
  } finally {reader.releaseLock();}
}

const API_LIMIT = 1024 * 1024;
export function searchEvents(body: string): ObjectRecord[] {
  return body.split(/\r?\n\r?\n/).flatMap(event => {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    try {return data ? [record(JSON.parse(data))] : [];} catch {return [];}
  });
}

export async function searchJson(fetcher: typeof fetch, url: string, body: ObjectRecord, headers: Record<string, string>, signal: AbortSignal) {
  const response = await fetcher(url, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body), signal, redirect: 'error'});
  const text = await replyBody(response, API_LIMIT);
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    return record(searchEvents(text).findLast(event => event.type === 'response.completed' || event.type === 'response.incomplete')?.response);
  }
  return record(JSON.parse(text));
}

function meteredUsage(kind: NativeSearchKind, value: ObjectRecord): ModelTurn['usage'] {
  const usage = record(kind === 'gemini' ? value.usageMetadata : value.usage);
  if (!Object.keys(usage).length) return undefined;
  if (kind === 'gemini') {
    const reasoning = usage.thoughtsTokenCount;
    return {input: number(usage.promptTokenCount), output: number(usage.candidatesTokenCount) + number(reasoning),
      cacheRead: number(usage.cachedContentTokenCount), ...(typeof reasoning === 'number' ? {reasoning} : {})};
  }
  const details = record(usage.output_tokens_details), read = number(usage.cache_read_input_tokens), write = number(usage.cache_creation_input_tokens);
  return {input: number(usage.input_tokens) + read + write, output: number(usage.output_tokens),
    cacheRead: read || number(record(usage.input_tokens_details).cached_tokens), cacheWrite: write,
    ...(typeof details.reasoning_tokens === 'number' ? {reasoning: details.reasoning_tokens} : {})};
}

export async function nativeWebSearch(kind: NativeSearchKind, settings: ModelSettings, query: SearchQuery, fetcher: typeof fetch, signal: AbortSignal,
  onRequest?: () => void, onUsage?: SearchUsage): Promise<SearchResult> {
  const count = query.count ?? 8;
  const bearer = {Authorization: 'Bearer ' + settings.key};
  if (kind === 'deepseek') {
    await reserveDeepSeek(signal);
    const value = await searchJson(fetcher, 'https://api.deepseek.com/v1/tools/search',
      {query: query.query, count, need_content: false, ori_question: query.query}, bearer, signal);
    if (!Array.isArray(value.results)) throw new Error('Search response has no results field');
    return {hits: objects(value.results).flatMap(hit), answer: string(value.answer)};
  }

  const domains = [query.allowed_domains?.length ? `Allowed domains: ${query.allowed_domains.join(', ')}` : '',
    query.blocked_domains?.length ? `Blocked domains: ${query.blocked_domains.join(', ')}` : ''].filter(Boolean).join('\n');
  const input = [query.query, domains].filter(Boolean).join('\n\n');
  onRequest?.();
  if (kind === 'anthropic') {
    const filter = query.allowed_domains?.length ? {allowed_domains: query.allowed_domains}
      : query.blocked_domains?.length ? {blocked_domains: query.blocked_domains} : {};
    const value = await searchJson(fetcher, settings.baseUrl.replace(/\/$/, '') + '/messages', {model: settings.model, max_tokens: 1024,
      system: NATIVE_SEARCH_INSTRUCTIONS, messages: [{role: 'user', content: input}],
      tools: [{type: 'web_search_20250305', name: 'web_search', max_uses: 1, ...filter}], tool_choice: {type: 'tool', name: 'web_search'}},
    {'x-api-key': settings.key, 'anthropic-version': '2023-06-01'}, signal);
    onUsage?.(meteredUsage(kind, value));
    const blocks = objects(value.content);
    const sources = blocks.filter(block => block.type === 'web_search_tool_result');
    if (!sources.some(block => Array.isArray(block.content))) throw new Error('Server search did not return results');
    return {hits: [...sources.flatMap(block => objects(block.content).flatMap(hit)), ...blocks.flatMap(block => objects(block.citations).flatMap(hit))],
      answer: blocks.filter(block => block.type === 'text').map(block => string(block.text)).join('\n')};
  }
  if (kind === 'openai') {
    const filters = query.allowed_domains?.length ? {allowed_domains: query.allowed_domains}
      : query.blocked_domains?.length ? {blocked_domains: query.blocked_domains} : undefined;
    const account = isAccountRoute(settings);
    const value = await searchJson(fetcher, 'https://api.openai.com/v1/responses', {model: settings.model, store: false,
      instructions: NATIVE_SEARCH_INSTRUCTIONS, input: responsesInput([{role: 'user', text: input}]),
      tools: [{type: 'web_search', ...(filters ? {filters} : {})}],
      ...(account ? {stream: true} : {tool_choice: 'required', include: ['web_search_call.action.sources'], max_output_tokens: 2048})},
    {...bearer, ...(account ? {Accept: 'text/event-stream'} : {})}, signal);
    onUsage?.(meteredUsage(kind, value));
    const output = objects(value.output), searches = output.filter(item => item.type === 'web_search_call');
    if (!searches.some(item => item.status === 'completed')) throw new Error('Server search did not complete');
    const parts = output.filter(item => item.type === 'message').flatMap(item => objects(item.content));
    return {hits: [...parts.flatMap(part => objects(part.annotations).flatMap(hit)), ...searches.flatMap(item => objects(record(item.action).sources).flatMap(hit))],
      answer: parts.map(part => string(part.text)).join('\n')};
  }

  const value = await searchJson(fetcher, 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(settings.model) + ':generateContent',
    {systemInstruction: {parts: [{text: NATIVE_SEARCH_INSTRUCTIONS}]}, contents: [{parts: [{text: input}]}], tools: [{googleSearch: {}}],
      generationConfig: {maxOutputTokens: 2048}}, {'x-goog-api-key': settings.key}, signal);
  onUsage?.(meteredUsage(kind, value));
  const candidates = objects(value.candidates), grounding = candidates.map(item => record(item.groundingMetadata));
  if (!grounding.some(item => Array.isArray(item.groundingChunks))) throw new Error('Google Search grounding returned no sources');
  return {hits: grounding.flatMap(item => objects(item.groundingChunks).flatMap(chunk => hit(record(chunk.web)))),
    answer: candidates.flatMap(item => objects(record(item.content).parts)).filter(part => part.thought !== true).map(part => string(part.text)).join('\n')};
}
