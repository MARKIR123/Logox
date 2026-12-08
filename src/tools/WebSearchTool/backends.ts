import {setTimeout as delay} from 'node:timers/promises';
import type {Config, ModelSettings} from '../../config/config.js';
import {hit, nativeWebSearch, objects, record, replyBody, searchEvents, searchJson, string, type NativeSearchKind, type SearchUsage} from '../../providers/web-search.js';
import {filteredSearch, formatWebSearch} from './WebSearchTool.js';
import type {SearchHit, SearchQuery, SearchResult} from './search-types.js';

export interface WebSearchOptions {
  config: Config['web'];
  fetcher: typeof fetch;
  native?: {kind: NativeSearchKind; settings: ModelSettings} | undefined;
  exaKey?: string | undefined;
  onRequest?(): void;
  onUsage?: SearchUsage | undefined;
}

type Backend = Exclude<Config['web']['backend'], 'auto'>;
export function webSearchBackends(options: Pick<WebSearchOptions, 'config' | 'native' | 'exaKey'>): readonly Backend[] {
  const available: Backend[] = [];
  if (options.native?.settings.key) available.push('native');
  if (options.exaKey?.trim()) available.push('exa');
  if (options.config.keyless) available.push('exa-free', 'duckduckgo');
  return options.config.backend === 'auto' ? available : available.filter(backend => backend === options.config.backend);
}

function exaTextHits(text: string): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const part of text.split(/(?=^Title:\s*)/mi)) {
    const field = (name: string) => new RegExp('^' + name + ':\\s*(.+)$', 'mi').exec(part)?.[1]?.trim();
    const url = field('URL');
    if (url) hits.push({url, title: field('Title'), date: field('Published Date') ?? field('Published'),
      snippet: field('Highlights?') ?? field('Snippet') ?? /^Text:\s*([\s\S]*)/mi.exec(part)?.[1]?.trim()});
  }
  return hits;
}

let nextExaRequestAt = 0;
async function exaFree(query: SearchQuery, fetcher: typeof fetch, signal: AbortSignal): Promise<SearchResult> {
  const now = Date.now(), at = Math.max(now, nextExaRequestAt);
  nextExaRequestAt = at + 500;
  if (at > now) await delay(at - now, undefined, {signal});
  const response = await fetcher('https://mcp.exa.ai/mcp', {method: 'POST', signal, redirect: 'error',
    headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'web_search_exa', arguments: {
      query: query.query, numResults: query.count ?? 8, contextMaxCharacters: 4000}}})});
  const body = await replyBody(response, 1024 * 1024);
  const envelope = response.headers.get('content-type')?.includes('text/event-stream')
    ? searchEvents(body).find(message => message.id === 1)
    : record(JSON.parse(body));
  const result = record(envelope?.result), structured = record(result.structuredContent);
  if (!envelope || envelope.error || result.isError || !Object.keys(result).length) throw new Error('Exa MCP search failed');
  if (Array.isArray(structured.results)) return {hits: objects(structured.results).flatMap(hit), answer: string(structured.answer)};
  const hits = objects(result.content).flatMap(block => exaTextHits(string(block.text) ?? ''));
  if (!hits.length) throw new Error('Exa MCP returned no result links');
  return {hits};
}

function duckLink(href: string): string | undefined {
  try {
    const url = new URL(href, 'https://lite.duckduckgo.com/');
    return url.hostname.endsWith('.duckduckgo.com') || url.hostname === 'duckduckgo.com' ? url.searchParams.get('uddg') ?? undefined : url.href;
  } catch {return undefined;}
}

async function duckDuckGo(query: SearchQuery, fetcher: typeof fetch, signal: AbortSignal): Promise<SearchResult> {
  const response = await fetcher('https://lite.duckduckgo.com/lite/?' + new URLSearchParams({q: query.query}), {signal, redirect: 'error'});
  const body = await replyBody(response, 1024 * 1024);
  const {parseHTML} = await import('linkedom');
  const {document} = parseHTML(body);
  if (document.querySelector('#anomaly-modal, #challenge-form, .anomaly-modal') || /bots use DuckDuckGo too/i.test(body)) {
    throw new Error('DuckDuckGo returned a challenge page');
  }
  const hits = [...document.querySelectorAll('a.result-link, a.result__a')].flatMap(link => {
    const url = duckLink(link.getAttribute('href') ?? '');
    const row = link.closest('tr');
    const snippet = (link.closest('.result')?.querySelector('.result__snippet') ?? row?.nextElementSibling?.querySelector('.result-snippet'))?.textContent ?? undefined;
    return url ? [{url, title: link.textContent ?? undefined, snippet}] : [];
  });
  if (!hits.length && !/no results/i.test(document.body.textContent ?? '')) throw new Error('DuckDuckGo returned no readable search results');
  return {hits};
}

async function runBackend(backend: Backend, query: SearchQuery, options: WebSearchOptions, signal: AbortSignal): Promise<SearchResult> {
  const {fetcher, native} = options;
  switch (backend) {
    case 'native': return nativeWebSearch(native!.kind, native!.settings, query, fetcher, signal, options.onRequest, options.onUsage);
    case 'exa': {
      // Exa accepts include OR exclude. All adapters also enforce both filters locally.
      const filter = query.allowed_domains?.length ? {includeDomains: query.allowed_domains}
        : query.blocked_domains?.length ? {excludeDomains: query.blocked_domains} : {};
      const value = await searchJson(fetcher, 'https://api.exa.ai/search', {query: query.query, numResults: query.count ?? 8,
        contents: {highlights: true}, ...filter}, {'x-api-key': options.exaKey!.trim()}, signal);
      if (!Array.isArray(value.results)) throw new Error('Search response has no results field');
      return {hits: objects(value.results).flatMap(hit), answer: string(value.answer)};
    }
    case 'exa-free': return exaFree(query, fetcher, signal);
    case 'duckduckgo': return duckDuckGo(query, fetcher, signal);
  }
}

export async function executeWebSearch(query: SearchQuery, options: WebSearchOptions, signal: AbortSignal) {
  const backends = webSearchBackends(options);
  if (!backends.length) return {text: `Web search backend unavailable: ${options.config.backend}. Ask the user to configure an available search backend, or use WebFetch if you have a source URL.`, isError: true};
  const failures: string[] = [];
  let empty: Backend | undefined;
  for (const backend of backends) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(15_000);
    try {
      const result = filteredSearch(query, await runBackend(backend, query, options, AbortSignal.any([signal, timeout])));
      if (result.hits.length || result.answer || options.config.backend !== 'auto') {
        return formatWebSearch(result, backend === 'native' ? options.native!.kind : backend);
      }
      empty ??= backend;
    } catch (error) {
      signal.throwIfAborted();
      // Never show raw transport errors, which can contain service authentication or request data.
      const detail = error instanceof Error && /^(?:HTTP \d{3}|Search response has no results field|Response exceeds the size limit|Server search did not|Google Search grounding returned|Exa MCP (?:search failed|returned no result links)|DuckDuckGo returned)/.test(error.message)
        ? error.message : timeout.aborted ? 'timed out' : 'request failed';
      failures.push(`${backend === 'native' ? options.native!.kind : backend}: ${detail}`);
    }
  }
  return empty ? formatWebSearch({hits: []}, empty === 'native' ? options.native!.kind : empty)
    : {text: 'Web search failed. ' + failures.join('. ') + '. Use WebFetch if you have a source URL. If search is required, report the backend failure before retrying.', isError: true};
}
