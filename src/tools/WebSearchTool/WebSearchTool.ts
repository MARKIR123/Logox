import {defineTool} from '../metadata.js';
import {domainToASCII} from 'node:url';
import {z} from 'zod';
import type {ToolResult} from '../types.js';
import {domainMatches, type SearchQuery, type SearchResult} from './search-types.js';
import {WEB_SEARCH_DESCRIPTION, EXTERNAL_WEB_DATA} from './prompt.js';

// Validate Unicode hostnames in `.refine()` rather than `.regex(/.../u)`: JSON Schema `pattern` is not guaranteed
// to compile with Unicode mode and strict provider schema validators reject `\p{L}` / `\p{N}` escapes with HTTP 400.
const domain = z.string().trim().toLowerCase().min(1).max(253)
  .refine(value => /^[\p{L}\p{N}.-]+$/u.test(value), 'Invalid domain')
  .transform(value => domainToASCII(value).replace(/\.$/, ''))
  .pipe(z.string().min(1).max(253));
export const webSearchSchema = z.strictObject({
  query: z.string().trim().min(1).max(512).describe('Search terms, with distinctive names, versions or error text. For site filters prefer allowed_domains.'),
  allowed_domains: z.array(domain).max(20).optional().describe('Only these hostnames and their subdomains'),
  blocked_domains: z.array(domain).max(20).optional().describe('Exclude these hostnames and their subdomains'),
  count: z.number().int().min(1).max(20).optional().describe('Maximum results (default 8)'),
});

const singleLine = (text: string, max: number) => text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export function filteredSearch(query: SearchQuery, result: SearchResult): SearchResult {
  const seen = new Set<string>();
  let excluded = false;
  const hits = result.hits.filter(hit => {
    try {
      const url = new URL(hit.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) return false;
      if (query.allowed_domains?.length && !query.allowed_domains.some(domain => domainMatches(url.hostname, domain)) ||
        query.blocked_domains?.some(domain => domainMatches(url.hostname, domain))) {excluded = true; return false;}
      url.hash = '';
      if (seen.has(url.href)) return false;
      seen.add(url.href);
      return true;
    } catch {return false;}
  }).slice(0, query.count ?? 8);
  // A provider answer may cite results excluded by a client-side filter.
  const filtered = Boolean(query.allowed_domains?.length || query.blocked_domains?.length);
  const answer = filtered && (excluded || !hits.length) ? undefined : result.answer;
  return {hits, answer};
}

export function formatWebSearch(result: SearchResult, backend: string): ToolResult {
  const answer = result.answer && singleLine(result.answer, 1800);
  const urls = result.hits.map(hit => new URL(hit.url).href);
  const hits = result.hits.map((hit, index) => {
    const title = singleLine(hit.title || new URL(hit.url).hostname, 160);
    const date = hit.date && singleLine(hit.date, 40);
    const snippet = hit.snippet && singleLine(hit.snippet, 240);
    return `[${index + 1}] ${title}${date ? ` (${date})` : ''}\n${urls[index]}${snippet ? '\n' + snippet : ''}`;
  });
  return {text: `${EXTERNAL_WEB_DATA}\nSearch backend: ${backend}\n\n` +
    [answer, ...(hits.length ? hits : ['No matching results.'])].filter(Boolean).join('\n\n'), isError: false, scriptData: {urls}};
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'WebSearch', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Search the web for numbered source links'};
export const tool = defineTool({metadata, schema: webSearchSchema, description: WEB_SEARCH_DESCRIPTION});
