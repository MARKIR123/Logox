import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import net from 'node:net';
import type {Dispatcher, EnvHttpProxyAgent} from 'undici';
import {ProviderError} from './http.js';
import {formatNetworkError} from './error-format.js';

/** TCP keep-alive probes after 10 s of silence, so a connection that is idle but alive (a provider thinking without streaming) is not dropped by a NAT or proxy. */
export const KEEP_ALIVE = {keepAlive: true, keepAliveInitialDelay: 10_000} as const;
const ignoreDispatcherError = () => {};
function guarded<T extends Dispatcher>(dispatcher: T): T {
  // Stream reads still throw the original failure; swallow Undici's unsubscribed internal error so the process does not exit.
  if (dispatcher instanceof EventEmitter) EventEmitter.prototype.on.call(dispatcher, 'error', ignoreDispatcherError);
  return dispatcher;
}
type UndiciModule = typeof import('undici');
let undiciPromise: Promise<UndiciModule> | undefined;
function loadUndici(): Promise<UndiciModule> {
  return undiciPromise ??= import('undici');
}

function isLocalPortListening(port: number, timeout = 100): Promise<boolean> {
  return new Promise(resolve => {
    const s = new net.Socket();
    s.setTimeout(timeout);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => { s.destroy(); resolve(false); });
    s.connect(port, '127.0.0.1');
  });
}

async function findActiveLocalProxy(currentPort: number): Promise<string | null> {
  const commonPorts = [7898, 7890, 7897, 10808, 10809].filter(p => p !== currentPort);
  for (const p of commonPorts) {
    if (await isLocalPortListening(p)) return 'http://127.0.0.1:' + p;
  }
  return null;
}

function loadConfiguredProxy(env: NodeJS.ProcessEnv, home: string): string {
  const envProxy = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY;
  if (envProxy) return envProxy;
  const settingsPaths = [
    join(home, '.logox', 'settings.json'),
  ];
  for (const p of settingsPaths) {
    try {
      const data = JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, ''));
      if (typeof data?.httpProxy === 'string' && data.httpProxy.trim()) {
        return data.httpProxy.trim();
      }
    } catch {}
  }
  return '';
}

function proxyConfig(env: NodeJS.ProcessEnv, home = homedir()) {
  const configured = loadConfiguredProxy(env, home);
  const normalize = (value: string) => {
    if (!value) return '';
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    } catch {}
    throw new ProviderError('[Network] Proxy configuration is invalid; check HTTP_PROXY / HTTPS_PROXY (only HTTP(S) proxies are supported).');
  };
  const httpProxy = normalize(env.http_proxy || env.HTTP_PROXY || configured);
  const httpsProxy = normalize(env.https_proxy || env.HTTPS_PROXY || httpProxy);
  const noProxy = (env.no_proxy ?? env.NO_PROXY ?? 'localhost,127.0.0.1,::1').split(/[,\s]+/).filter(Boolean).sort().join(',');
  return {httpProxy, httpsProxy, noProxy};
}

/** Registries borrow one lazy dispatcher per effective proxy policy. */
export class HttpTransports {
  private readonly groups = new Map<string, ReturnType<typeof createHttpTransport>>();
  private closed = false;
  constructor(private readonly home: string) {}
  get(env: NodeJS.ProcessEnv) {
    if (this.closed) throw new ProviderError('Model network service is closed');
    const config = proxyConfig(env, this.home), key = JSON.stringify(config);
    let group = this.groups.get(key);
    if (!group) {
      group = transport(config);
      this.groups.set(key, group);
    }
    return group;
  }
  async close() {
    this.closed = true;
    await Promise.all([...this.groups.values()].map(group => group.close()));
    this.groups.clear();
  }
}

export function createHttpTransport(env: NodeJS.ProcessEnv = process.env) {
  return transport(proxyConfig(env));
}

function transport({httpProxy, httpsProxy, noProxy}: ReturnType<typeof proxyConfig>) {
  function buildDispatcher(undici: UndiciModule): EnvHttpProxyAgent {
    const client = (origin: string | URL, options: object) => guarded(new undici.Client(origin, options));
    return guarded(new undici.EnvHttpProxyAgent({
      httpProxy, httpsProxy, noProxy,
      allowH2: false,
      proxyTunnel: true,
      headersTimeout: 0,
      bodyTimeout: 0,
      connect: {autoSelectFamilyAttemptTimeout: 2000, ...KEEP_ALIVE},
      // The socket to a proxy is built from `proxyTls`, not from `connect`; without this the 60 s Undici default would apply to every tunnel.
      // `requestTls` stays unset on purpose: setting it makes Undici drop the SNI name of tunneled HTTPS requests.
      proxyTls: KEEP_ALIVE,
      clientFactory: client,
      factory: (origin, options) => Reflect.get(options, 'connections') === 1
        ? client(origin, options)
        : guarded(new undici.Pool(origin, {...options, factory: client})),
    }));
  }

  let dispatcher: EnvHttpProxyAgent | undefined;
  let closing: Promise<void> | undefined;

  async function ensureTransport(): Promise<{request: (input: Parameters<typeof fetch>[0], init?: RequestInit & {dispatcher: Dispatcher}) => Promise<Response>; dispatcher: EnvHttpProxyAgent; undici: UndiciModule}> {
    const undici = await loadUndici();
    if (closing) throw new ProviderError('Model network service is closed');
    if (!dispatcher) {
      try {dispatcher = buildDispatcher(undici);}
      catch {throw new ProviderError('[Network] Proxy configuration is invalid; check HTTP_PROXY / HTTPS_PROXY (only HTTP(S) proxies are supported).');}
    }
    const request = undici.fetch as unknown as (input: Parameters<typeof fetch>[0], init?: RequestInit & {dispatcher: Dispatcher}) => Promise<Response>;
    return {request, dispatcher, undici};
  }

  return {
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const {request, dispatcher: currentDispatcher, undici} = await ensureTransport();
      try {
        return await request(input, {...init, dispatcher: currentDispatcher});
      } catch (error: any) {
        // If connecting to local proxy failed with ECONNREFUSED, probe alternative local Clash ports
        const isConnRefused = error?.cause?.code === 'ECONNREFUSED';
        const isLocalProxy = httpProxy && (httpProxy.includes('127.0.0.1') || httpProxy.includes('localhost'));
        if (isConnRefused && isLocalProxy) {
          try {
            const currentPort = Number(new URL(httpProxy).port) || 0;
            const fallback = await findActiveLocalProxy(currentPort);
            if (fallback && !closing && currentDispatcher === dispatcher) {
              httpProxy = fallback;
              httpsProxy = fallback;
              dispatcher = buildDispatcher(undici);
              void currentDispatcher.close().catch(() => {});
              return await request(input, {...init, dispatcher});
            }
          } catch {}
        }
        // Enhance error message with target URL and proxy context
        const targetUrl = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : (input as Request)?.url || '');
        const method = init?.method || (typeof input === 'object' && 'method' in input ? (input as Request).method : 'GET');
        const formatted = formatNetworkError(error, {url: targetUrl, method, proxy: httpProxy});
        const enhancedError = new Error(formatted);
        (enhancedError as any).cause = error;
        throw enhancedError;
      }
    }) as typeof fetch,
    close(): Promise<void> {
      return closing ??= dispatcher ? dispatcher.destroy() : Promise.resolve();
    },
    activeProxy(): string {
      return httpProxy;
    },
  };
}
