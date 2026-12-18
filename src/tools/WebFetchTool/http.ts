import {lookup} from 'node:dns/promises';
import {Worker} from 'node:worker_threads';
import {isIP, type LookupFunction} from 'node:net';
import {Agent, fetch as undiciFetch} from 'undici';
import ipaddr from 'ipaddr.js';
import {replyBody} from '../../providers/web-search.js';

const TIMEOUT_MS = 15_000;
const RESPONSE_BYTES = 5 * 1024 * 1024;
const CACHE_MS = 15 * 60_000;
const CACHE_BYTES = 20 * 1024 * 1024;
const REDIRECT_LIMIT = 10;
const HEADERS = {'User-Agent': 'LOGOX-Agent/1.0', Accept: 'text/markdown, text/plain;q=0.9, text/html;q=0.8'};
const BLOCKED_STATUSES = new Set([403, 429, 503, 999]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface Page {url: string; status: number; text: string; title: string}

/** DOM construction and Markdown conversion can outlast the network timeout on large pages. */
export async function convertPage(html: string, url: string, signal: AbortSignal): Promise<Pick<Page, 'text' | 'title'>> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./page-worker.js', import.meta.url), {
    workerData: {html, url}, resourceLimits: {maxOldGenerationSizeMb: 256},
  });
  const abort = () => {void worker.terminate();};
  signal.addEventListener('abort', abort, {once: true});
  try {
    return await new Promise<Pick<Page, 'text' | 'title'>>((resolve, reject) => {
      worker.once('message', page => signal.aborted ? reject(signal.reason) : resolve(page));
      worker.once('error', error => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        reject(code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new Error('Page could not be read: the page is too large to convert. Try a smaller page from the same site or use WebSearch for another source.', {cause: error})
          : error);
      });
      worker.once('exit', () => reject(signal.reason ?? new Error('Page conversion ended without a result.')));
    });
  } finally {
    signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}
interface Address {address: string; family: number}
interface FetchNetwork {
  lookup(host: string): Promise<readonly Address[]>;
  request<T>(url: URL, addresses: readonly Address[], init: RequestInit, read: (response: Response) => Promise<T>): Promise<T>;
}

export function webUrl(raw: string): URL {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS URLs are supported. Set url to the HTTP or HTTPS page address, or use Read for a local file.');
  if (url.username || url.password) throw new Error('A web URL cannot include credentials. Remove the username and password and use a public page or an approved tool for authenticated access.');
  url.hash = '';
  return url;
}

export function explicitlyRequestedOrigin(text: string | undefined, target: URL): boolean {
  if (!text) return false;
  return [...text.matchAll(/https?:\/\/(?:\[[a-f\d:]+\](?::\d+)?|[^\s<>"'`()\[\]/]+)[^\s<>"'`()\[\]]*/gi)]
    .some(match => {
      try {return webUrl(match[0].replace(/[.,;!?，。]+$/, '')).origin === target.origin;} catch {return false;}
    });
}

function isPublicAddress(address: string): boolean {
  try {return ipaddr.process(address).range() === 'unicast';}
  catch {return false;}
}

const network: FetchNetwork = {
  lookup: host => lookup(host, {all: true}),
  async request(url, addresses, init, read) {
    const pinned: LookupFunction = (_hostname, options, callback) => {
      const compatible = addresses.filter(address => !options.family || address.family === options.family);
      if (!compatible.length) {callback(new Error('No address for the requested address family'), ''); return;}
      if (options.all) callback(null, compatible);
      else callback(null, compatible[0]!.address, compatible[0]!.family);
    };
    // A direct, pinned connector keeps the checked address through TLS and avoids remote proxy DNS resolution.
    const dispatcher = new Agent({connect: {lookup: pinned}});
    const request = undiciFetch as unknown as (url: URL, init: RequestInit & {dispatcher: Agent}) => Promise<Response>;
    try {return await read(await request(url, {...init, dispatcher}));}
    finally {await dispatcher.destroy();}
  },
};

function lookupUntil(transport: FetchNetwork, host: string, signal: AbortSignal): Promise<readonly Address[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, {once: true});
    void transport.lookup(host).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export class WebFetchClient {
  private readonly pages = new Map<string, {page: Page; expires: number; bytes: number}>();
  private readonly redirects = new Map<string, {key: string; expires: number}>();
  private bytes = 0;

  constructor(private readonly transport = network, private readonly now = Date.now) {}

  async fetch(raw: string, signal?: AbortSignal, privateOrigin?: string): Promise<Page> {
    signal?.throwIfAborted();
    const start = webUrl(raw), deadline = AbortSignal.timeout(TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const cacheKey = (url: URL) => 'readable\0' + url.href;
    const aliases: string[] = [];
    let cacheable = true;
    let current = start;
    for (let hop = 0; hop <= REDIRECT_LIMIT; hop++) {
      combined.throwIfAborted();
      const key = cacheKey(current), cached = cacheable ? this.cached(key) : undefined;
      if (cached) {this.rememberAliases(aliases, cached.key); return cached.page;}
      const host = current.hostname.replace(/^\[|\]$/g, ''), family = isIP(host);
      const addresses = family ? [{address: host, family}] : await lookupUntil(this.transport, host, combined);
      combined.throwIfAborted();
      const isPrivate = addresses.some(address => !isPublicAddress(address.address));
      if (!addresses.length) throw new Error('WebFetch found no address for the hostname. Check url or use WebSearch to find the site.');
      if (current.origin !== privateOrigin && isPrivate) {
        throw new Error('Page could not be read: WebFetch requires an explicitly requested URL for local or private addresses. Use Shell or Playwright for local checks.');
      }
      if (isPrivate) cacheable = false;
      const step = await this.transport.request(current, addresses, {headers: HEADERS, redirect: 'manual', signal: combined}, async response => {
        if (REDIRECTS.has(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (!location) throw new Error('Page could not be read: redirect without a location. Use WebSearch to find the current page address.');
          const target = webUrl(new URL(location, current).href);
          if (target.hostname !== current.hostname) throw new Error('Page redirected to another host. Review the new URL before requesting it: ' + target.href);
          return {target};
        }
        if (BLOCKED_STATUSES.has(response.status) || response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge') {
          await response.body?.cancel();
          throw new Error(`Page could not be read: HTTP ${response.status}, site blocked the request or requires verification. Use a publicly accessible version or find another source with WebSearch.`);
        }
        const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (response.ok && type && !type.startsWith('text/') && !['application/xhtml+xml', 'application/markdown', 'application/json', 'application/xml'].includes(type)) {
          await response.body?.cancel();
          throw new Error(`Page could not be read: unsupported content type ${type}. Use a page with a readable HTML, text, JSON, or XML version.`);
        }
        const raw = await replyBody(response, RESPONSE_BYTES);
        const html = type === 'text/html' || type === 'application/xhtml+xml' || !type && /<(?:!doctype\s+html|html\b)/i.test(raw.slice(0, 500));
        const convertSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
        const content = html ? await convertPage(raw, current.href, convertSignal) : {text: raw, title: ''};
        return {page: {url: current.href, status: response.status, ...content}};
      });
      if (step.page) {
        if (cacheable) {this.remember(key, step.page); this.rememberAliases(aliases, key);}
        return step.page;
      }
      aliases.push(key);
      current = step.target;
    }
    throw new Error(`Page could not be read: more than ${REDIRECT_LIMIT} redirects from ${start.href}. Use WebSearch to find the canonical page address.`);
  }

  private forget(key: string) {
    this.bytes -= this.pages.get(key)?.bytes ?? 0;
    this.pages.delete(key);
  }

  private cached(key: string) {
    const alias = this.redirects.get(key);
    if (alias && alias.expires <= this.now()) this.redirects.delete(key);
    const target = alias && alias.expires > this.now() ? alias.key : key;
    const cached = this.pages.get(target);
    if (!cached) return undefined;
    if (cached.expires <= this.now()) {this.forget(target); return undefined;}
    this.pages.delete(target);
    this.pages.set(target, cached);
    return {key: target, page: cached.page};
  }

  private remember(key: string, page: Page) {
    const bytes = Buffer.byteLength(page.text);
    if (bytes > CACHE_BYTES) return;
    this.forget(key);
    this.pages.set(key, {page, expires: this.now() + CACHE_MS, bytes});
    this.bytes += bytes;
    while (this.bytes > CACHE_BYTES || this.pages.size > 64) this.forget(this.pages.keys().next().value!);
  }

  private rememberAliases(aliases: readonly string[], key: string) {
    const cached = this.pages.get(key);
    if (!cached) return;
    for (const alias of aliases) this.redirects.set(alias, {key, expires: cached.expires});
    while (this.redirects.size > 128) this.redirects.delete(this.redirects.keys().next().value!);
  }
}
