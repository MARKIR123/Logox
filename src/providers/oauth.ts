import {createServer, type Server} from 'node:http';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomBytes, createHash, randomUUID} from 'node:crypto';
import {exec} from 'node:child_process';
import type {OAuthToken} from './auth.js';
import {formatNetworkError} from './error-format.js';
import {palette} from '../config/theme-palette.js';

export interface OAuthSession {
  authUrl: string;
  userCode?: string | undefined;
  waitForToken(): Promise<OAuthToken>;
  cancel(): void;
}

// Only inspect the token exchange response from the issuer. This fingerprint is a local
// re-login consistency check, never a source of authorization or a display name.
export function oauthPrincipal(idToken: unknown, accessToken: string): string | undefined {
  for (const token of [idToken, accessToken]) {
    if (typeof token !== 'string') continue;
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
      const auth = payload?.['https://api.openai.com/auth'];
      const user = auth?.chatgpt_user_id ?? payload?.sub;
      if (typeof user !== 'string' || !user) continue;
      return createHash('sha256').update(JSON.stringify([user, auth?.chatgpt_account_id])).digest('hex');
    } catch { /* Opaque token: require a new, separately selected profile. */ }
  }
  return undefined;
}

const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
const AGENT_NAME_HINT = 'LOGOX';
const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
const RESOURCE = 'https://api.openai.com/v1';
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = '/auth/callback';
const REDIRECT_URI = 'http://127.0.0.1:' + CALLBACK_PORT + CALLBACK_PATH;
const DIRECT_TOKEN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPE = 'openid profile email offline_access resource.invoke ' + DIRECT_TOKEN_SCOPE;

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function loadDeviceId(): string {
  const settingsPaths = [
    join(homedir(), '.logox', 'settings.json'),
  ];
  for (const p of settingsPaths) {
    try {
      const data = JSON.parse(readFileSync(p, 'utf8'));
      if (typeof data?.deviceId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.deviceId)) {
        return data.deviceId.toLowerCase();
      }
    } catch {}
  }
  return randomUUID().toLowerCase();
}

/**
 * Initiates OpenAI OAuth browser PKCE flow (matching Pi coding agent),
 * starts local callback server on port 1455, and launches the system browser.
 */
export async function startOpenAiOAuth(
  signal: AbortSignal = new AbortController().signal,
  fetcher: typeof fetch = fetch,
): Promise<OAuthSession> {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const state = base64url(randomBytes(32));
  const nonce = base64url(randomBytes(32));
  const hostId = 'urn:uuid:' + loadDeviceId();

  const params = new URLSearchParams({
    client_id: DYNAMIC_CLIENT_ID,
    agent_name_hint: AGENT_NAME_HINT,
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    nonce,
  });

  const authUrl = AUTHORIZE_URL + '?' + params.toString();

  let server: Server | undefined;
  let codeResolve: (value: {code: string; clientId: string}) => void;
  let codeReject: (reason?: unknown) => void;
  const codePromise = new Promise<{code: string; clientId: string}>((resolve, reject) => {
    codeResolve = resolve;
    codeReject = reject;
  });

  const closeServer = () => {
    if (server) {
      server.close();
      server = undefined;
    }
  };

  server = createServer((req, res) => {
    try {
      const parsedUrl = new URL(req.url || '', REDIRECT_URI);
      if (parsedUrl.pathname !== CALLBACK_PATH) {
        res.writeHead(404, {'Content-Type': 'text/plain'});
        res.end('Not found');
        return;
      }
      const returnedState = parsedUrl.searchParams.get('state');
      if (returnedState !== state) {
        res.writeHead(400, {'Content-Type': 'text/plain'});
        res.end('OAuth state mismatch');
        codeReject(new Error('OAuth state mismatch'));
        closeServer();
        return;
      }
      const code = parsedUrl.searchParams.get('code');
      if (!code) {
        const error = parsedUrl.searchParams.get('error') || 'Missing authorization code';
        res.writeHead(400, {'Content-Type': 'text/plain'});
        res.end('Authorization failed: ' + error);
        codeReject(new Error('OpenAI authorization failed: ' + error));
        closeServer();
        return;
      }
      const clientId = parsedUrl.searchParams.get('client_id')?.trim() || DYNAMIC_CLIENT_ID;
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!DOCTYPE html><html><body style="font-family:system-ui,-apple-system,sans-serif;text-align:center;padding:50px;background:${palette.oauthBg};color:${palette.oauthFg};">
        <h2 style="color:${palette.oauthSuccess};">Authorization Successful</h2>
        <p>You can close this browser window and return to LOGOX.</p>
      </body></html>`);
      closeServer();
      codeResolve({code, clientId});
    } catch (err) {
      res.writeHead(500, {'Content-Type': 'text/plain'});
      res.end('Internal callback error');
      codeReject(err);
      closeServer();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server?.once('error', reject);
    server?.listen(CALLBACK_PORT, '127.0.0.1', () => {
      server?.removeListener('error', reject);
      resolve();
    });
  });

  // Automatically launch default browser
  const launchCommand = process.platform === 'win32'
    ? 'start "" "' + authUrl + '"'
    : process.platform === 'darwin'
      ? 'open "' + authUrl + '"'
      : 'xdg-open "' + authUrl + '"';
  exec(launchCommand, () => {});

  const cancel = () => {
    closeServer();
    codeReject(new Error('Authorization cancelled'));
  };

  signal.addEventListener('abort', cancel, {once: true});

  return {
    authUrl,
    userCode: undefined,
    async waitForToken(): Promise<OAuthToken> {
      try {
        const {code, clientId} = await codePromise;
        signal.throwIfAborted();
        let tokenRes: Response;
        try {
          tokenRes = await fetcher(TOKEN_URL, {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              client_id: clientId,
              code,
              code_verifier: verifier,
              redirect_uri: REDIRECT_URI,
              resource: RESOURCE,
            }).toString(),
            signal,
          });
        } catch (fetchErr) {
          throw new Error(`OpenAI token exchange request failed: ${formatNetworkError(fetchErr, {url: TOKEN_URL, method: 'POST'})}`);
        }

        if (!tokenRes.ok) {
          const body = await tokenRes.text().catch(() => '');
          let detail = body;
          try {
            const parsed = JSON.parse(body);
            detail = parsed.error_description || parsed.error?.message || (typeof parsed.error === 'string' ? parsed.error : body);
          } catch {}
          throw new Error(`OpenAI token exchange failed (HTTP ${tokenRes.status}): ${detail}`);
        }

        const data = await tokenRes.json() as Record<string, unknown>;
        const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
        const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : undefined;
        const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;

        if (!accessToken) throw new Error('Token response did not contain access_token');

        return {
          access_token: accessToken,
          principal: oauthPrincipal(data.id_token, accessToken),
          ...(refreshToken ? {refresh_token: refreshToken} : {}),
          expires_at: Date.now() + expiresIn * 1000,
          account_id: clientId,
          clientId,
        };
      } finally {
        closeServer();
      }
    },
    cancel,
  };
}

export async function refreshOpenAIToken(
  cred: OAuthToken,
  fetcher: typeof fetch = fetch,
  signal: AbortSignal = new AbortController().signal,
): Promise<OAuthToken> {
  const refreshToken = String(cred.refresh_token || cred.refresh || '');
  if (!refreshToken) throw new Error('Missing refresh token for OpenAI OAuth credential');
  const clientId = String(cred.clientId || cred.account_id || DYNAMIC_CLIENT_ID);

  let res: Response;
  try {
    res = await fetcher(TOKEN_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
        resource: RESOURCE,
      }).toString(),
      signal,
    });
  } catch (fetchErr) {
    throw new Error(`OpenAI token refresh request failed: ${formatNetworkError(fetchErr, {url: TOKEN_URL, method: 'POST'})}`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let detail = body;
    try {
      const parsed = JSON.parse(body);
      detail = parsed.error_description || parsed.error?.message || (typeof parsed.error === 'string' ? parsed.error : body);
    } catch {}
    throw new Error(`OpenAI token refresh failed (HTTP ${res.status}): ${detail}`);
  }

  const data = await res.json() as Record<string, unknown>;
  const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
  const newRefreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : refreshToken;
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;

  if (!accessToken) throw new Error('Token refresh did not contain access_token');

  return {
    access_token: accessToken,
    refresh_token: newRefreshToken,
    expires_at: Date.now() + expiresIn * 1000,
    account_id: clientId,
    clientId,
  };
}
