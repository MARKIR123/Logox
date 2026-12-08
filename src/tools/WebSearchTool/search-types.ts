export interface SearchQuery {
  query: string;
  count?: number | undefined;
  allowed_domains?: readonly string[] | undefined;
  blocked_domains?: readonly string[] | undefined;
}

export interface SearchHit {title?: string | undefined; url: string; snippet?: string | undefined; date?: string | undefined}
export interface SearchResult {answer?: string | undefined; hits: readonly SearchHit[]}

export function domainMatches(host: string, domain: string): boolean {
  host = host.toLowerCase().replace(/\.$/, '');
  return host === domain || host.endsWith('.' + domain);
}
