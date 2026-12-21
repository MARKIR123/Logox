import {randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync, realpathSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {dirname, isAbsolute, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

/** Handlers injected by the caller to serve read-only state and accept notes. */
export interface StudioHandlers {
  snapshot: () => unknown;
  annotate: (data: unknown) => boolean;
  closed?: () => void;
}

/** Running local studio server handle. */
export interface StudioServer {
  url: string;
  close: () => void;
}

const LOOPBACK_HOST = '127.0.0.1';
const STUDIO_TTL_MS = 30 * 60 * 1000;
const MAX_NOTE_BYTES = 64 * 1024;
const TOKEN_BYTES = 32;

const CSP_HEADER = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': CSP_HEADER,
};

interface StaticAsset {
  file: string;
  contentType: string;
}

const STATIC_ASSETS: ReadonlyMap<string, StaticAsset> = new Map([
  ['/', {file: 'index.html', contentType: 'text/html; charset=utf-8'}],
  ['/index.html', {file: 'index.html', contentType: 'text/html; charset=utf-8'}],
  ['/studio.css', {file: 'studio.css', contentType: 'text/css; charset=utf-8'}],
  ['/studio.js', {file: 'studio.js', contentType: 'text/javascript; charset=utf-8'}],
  ['/room.js', {file: 'room.js', contentType: 'text/javascript; charset=utf-8'}],
  ['/paper.js', {file: 'paper.js', contentType: 'text/javascript; charset=utf-8'}],
]);

function resolveStudioAssetsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = /[\\/]dist[\\/]bundle(?:[\\/]|$)/.test(here)
    ? ['../../assets/studio']
    : ['../../../../assets/studio', '../../../assets/studio', '../../assets/studio'];
  for (const rel of candidates) {
    const dir = resolve(here, rel);
    if (existsSync(dir)) return dir;
  }
  return resolve(here, candidates[0] ?? '../../assets/studio');
}

function headerValues(req: IncomingMessage, lowerName: string): string[] {
  const out: string[] = [];
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]?.toLowerCase() === lowerName) {
      out.push(raw[i + 1] ?? '');
    }
  }
  return out;
}

function singleHeader(req: IncomingMessage, lowerName: string): string | undefined | null {
  const values = headerValues(req, lowerName);
  if (values.length === 0) return undefined;
  if (values.length > 1) return null;
  return values[0];
}

function isAuthorized(req: IncomingMessage, expectedToken: Buffer): boolean {
  const auth = singleHeader(req, 'authorization');
  if (typeof auth !== 'string') return false;
  if (!auth.startsWith('Bearer ')) return false;
  const supplied = auth.slice('Bearer '.length);
  if (supplied.length === 0 || /\s/.test(supplied)) return false;
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  if (suppliedBuf.length !== expectedToken.length) return false;
  return timingSafeEqual(suppliedBuf, expectedToken);
}

function isValidHost(req: IncomingMessage, expectedHost: string): boolean {
  const host = singleHeader(req, 'host');
  return host === expectedHost;
}

function isValidOrigin(req: IncomingMessage, expectedOrigin: string, required: boolean): boolean {
  const origin = singleHeader(req, 'origin');
  if (origin === null) return false;
  if (origin === undefined) {
    if (required) return false;
  } else if (origin !== expectedOrigin) {
    return false;
  }
  const fetchSite = singleHeader(req, 'sec-fetch-site');
  if (fetchSite === null || fetchSite === 'cross-site') return false;
  return true;
}

function isJsonContentType(req: IncomingMessage): boolean {
  const ct = singleHeader(req, 'content-type');
  if (typeof ct !== 'string') return false;
  const parts = ct.split(';').map(p => p.trim().toLowerCase());
  const mime = parts[0];
  if (mime !== 'application/json') return false;
  for (let i = 1; i < parts.length; i++) {
    const param = parts[i];
    if (!param) continue;
    if (param !== 'charset=utf-8') return false;
  }
  return true;
}

function sendJson(res: ServerResponse, status: number, body: string, extra?: Record<string, string>): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    ...extra,
  });
  res.end(body);
}

function sendBytes(res: ServerResponse, status: number, contentType: string, body: Buffer, extra?: Record<string, string>): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': String(body.length),
    ...extra,
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, error: string, extra?: Record<string, string>): void {
  sendJson(res, status, JSON.stringify({error}), extra);
}

class PayloadTooLargeError extends Error {}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = singleHeader(req, 'content-length');
  if (declared === null) {
    return Promise.reject(new Error('invalid_content_length'));
  }
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared)) {
      return Promise.reject(new Error('invalid_content_length'));
    }
    if (Number(declared) > maxBytes) {
      return Promise.reject(new PayloadTooLargeError('payload_too_large'));
    }
  }

  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      rejectBody(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        fail(new PayloadTooLargeError('payload_too_large'));
        req.pause();
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks, total));
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error('request_aborted'));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

async function readStaticAsset(asset: StaticAsset): Promise<Buffer | null> {
  const dir = resolveStudioAssetsDir();
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return null;
  }
  const candidate = resolve(realDir, asset.file);
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    return null;
  }
  const rel = relative(realDir, realFile);
  if (rel.startsWith('..') || isAbsolute(rel) || rel !== asset.file) {
    return null;
  }
  try {
    return await readFile(realFile);
  } catch {
    return null;
  }
}

/**
 * Start a temporary, read-only local studio HTTP server bound strictly to 127.0.0.1
 * on an ephemeral port. The bearer token is returned only in the URL fragment (`#`).
 */
export async function startStudio(handlers: StudioHandlers): Promise<StudioServer> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const expectedToken = Buffer.from(token, 'utf8');
  let expectedHost = '';
  let expectedOrigin = '';
  let closed = false;
  let notified = false;
  let expiryTimer: NodeJS.Timeout | undefined;

  const notifyClosed = () => {
    if (notified) return;
    notified = true;
    handlers.closed?.();
  };

  const server = createServer((req, res) => {
    req.on('error', () => {
      if (!res.headersSent) sendError(res, 400, 'bad_request');
      else res.destroy();
    });
    res.on('error', () => {});

    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, 'internal_error');
      else res.destroy();
    });
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isValidHost(req, expectedHost)) {
      sendError(res, 403, 'invalid_host');
      return;
    }

    const url = req.url;
    if (!url || !url.startsWith('/') || url.includes('\\') || url.includes('\0')) {
      sendError(res, 400, 'bad_request');
      return;
    }

    const method = req.method ?? '';

    if (url === '/state') {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', {Allow: 'GET'});
        return;
      }
      if (!isValidOrigin(req, expectedOrigin, false)) {
        sendError(res, 403, 'invalid_origin');
        return;
      }
      if (!isAuthorized(req, expectedToken)) {
        sendError(res, 401, 'unauthorized', {'WWW-Authenticate': 'Bearer'});
        return;
      }
      let payload: string;
      try {
        payload = JSON.stringify(handlers.snapshot() ?? null);
      } catch {
        sendError(res, 500, 'internal_error');
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (url === '/note') {
      if (method !== 'POST') {
        sendError(res, 405, 'method_not_allowed', {Allow: 'POST'});
        return;
      }
      if (!isValidOrigin(req, expectedOrigin, true)) {
        sendError(res, 403, 'invalid_origin');
        return;
      }
      if (!isAuthorized(req, expectedToken)) {
        sendError(res, 401, 'unauthorized', {'WWW-Authenticate': 'Bearer'});
        return;
      }
      if (!isJsonContentType(req)) {
        sendError(res, 415, 'unsupported_media_type');
        return;
      }
      let raw: Buffer;
      try {
        raw = await readBody(req, MAX_NOTE_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendError(res, 413, 'payload_too_large', {Connection: 'close'});
          req.socket?.destroySoon();
          return;
        }
        sendError(res, 400, 'bad_request');
        return;
      }
      if (raw.length === 0) {
        sendError(res, 400, 'invalid_json');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        sendError(res, 400, 'invalid_json');
        return;
      }
      let accepted: boolean;
      try {
        accepted = handlers.annotate(parsed);
      } catch {
        sendError(res, 500, 'internal_error');
        return;
      }
      if (!accepted) {
        sendJson(res, 409, JSON.stringify({ok: false}));
        return;
      }
      sendJson(res, 200, JSON.stringify({ok: true}));
      return;
    }

    const asset = STATIC_ASSETS.get(url);
    if (asset) {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', {Allow: 'GET'});
        return;
      }
      if (!isValidOrigin(req, expectedOrigin, false)) {
        sendError(res, 403, 'invalid_origin');
        return;
      }
      const data = await readStaticAsset(asset);
      if (!data) {
        sendError(res, 404, 'not_found');
        return;
      }
      sendBytes(res, 200, asset.contentType, data);
      return;
    }

    sendError(res, 404, 'not_found');
  }

  const close = () => {
    if (closed) return;
    closed = true;
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    server.closeAllConnections();
    server.close(() => notifyClosed());
  };

  server.on('close', notifyClosed);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, LOOPBACK_HOST, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    close();
    throw new Error('Failed to bind studio server to a local TCP port.');
  }

  expectedHost = `${LOOPBACK_HOST}:${addr.port}`;
  expectedOrigin = `http://${expectedHost}`;

  expiryTimer = setTimeout(close, STUDIO_TTL_MS);
  expiryTimer.unref();
  server.unref();

  return {
    url: `${expectedOrigin}/#${token}`,
    close,
  };
}
