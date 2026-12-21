import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {request as httpRequest, type IncomingHttpHeaders} from 'node:http';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {startStudio, type StudioServer} from '../src/tui/studio/server.js';

const execFileAsync = promisify(execFile);

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function parseStudioUrl(url: string): {origin: string; host: string; port: number; token: string} {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'http:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/');
  assert.equal(parsed.search, '');
  assert.ok(parsed.hash.startsWith('#') && parsed.hash.length > 32, 'expected strong token in URL fragment');
  const port = Number(parsed.port);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  return {
    origin: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    port,
    token: parsed.hash.slice(1),
  };
}

function rawRequest(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string | string[]>;
    body?: string | Buffer;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers ?? {},
        setHost: false,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function assertSecurityHeaders(headers: IncomingHttpHeaders): void {
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['pragma'], 'no-cache');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(headers['access-control-allow-origin'], undefined);

  const csp = String(headers['content-security-policy'] ?? '');
  assert.ok(csp.includes("default-src 'none'"), `CSP missing default-src 'none': ${csp}`);
  assert.ok(csp.includes("script-src 'self'"), `CSP missing script-src 'self': ${csp}`);
  assert.ok(csp.includes("style-src 'self'"), `CSP missing style-src 'self': ${csp}`);
  assert.ok(csp.includes("connect-src 'self'"), `CSP missing connect-src 'self': ${csp}`);
  assert.ok(csp.includes("frame-ancestors 'none'"), `CSP missing frame-ancestors 'none': ${csp}`);
  assert.ok(!csp.includes('unsafe-inline'), `CSP must not allow unsafe-inline: ${csp}`);
  assert.ok(!csp.includes('unsafe-eval'), `CSP must not allow unsafe-eval: ${csp}`);
  assert.ok(!/https?:/i.test(csp), `CSP must not allow external origins: ${csp}`);
}

test('startStudio enforces loopback, fragment token, Host/Origin, auth, and security headers', async () => {
  let state: unknown = {round: 1, actors: ['Techne']};
  const notes: unknown[] = [];
  let acceptNote = true;
  let closedCount = 0;

  const studio = await startStudio({
    snapshot: () => state,
    annotate: data => {
      notes.push(data);
      return acceptNote;
    },
    closed: () => {
      closedCount += 1;
    },
  });

  try {
    const {host, origin, port, token} = parseStudioUrl(studio.url);

    // GET /state works with valid Host + Bearer and no Origin
    const okState = await rawRequest(port, {
      method: 'GET',
      path: '/state',
      headers: {
        Host: host,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(okState.status, 200);
    assert.equal(okState.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(JSON.parse(okState.body), state);
    assertSecurityHeaders(okState.headers);

    // Updated snapshot is reflected dynamically
    state = {round: 2, actors: ['Techne', 'Kalon']};
    const nextState = await rawRequest(port, {
      method: 'GET',
      path: '/state',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(nextState.status, 200);
    assert.deepEqual(JSON.parse(nextState.body), state);

    // Authorization checks
    for (const badAuth of [
      undefined,
      '',
      token,
      `Basic ${token}`,
      `Bearer  ${token}`,
      `Bearer ${token}x`,
      `Bearer ${token.slice(0, -1)}`,
    ]) {
      const headers: Record<string, string> = {Host: host};
      if (badAuth !== undefined) headers['Authorization'] = badAuth;
      const res = await rawRequest(port, {method: 'GET', path: '/state', headers});
      assert.equal(res.status, 401, `expected 401 for auth=${String(badAuth)}`);
      assert.equal(res.headers['www-authenticate'], 'Bearer');
      assertSecurityHeaders(res.headers);
    }

    // Query token is never accepted
    const queryRes = await rawRequest(port, {
      method: 'GET',
      path: `/state?token=${encodeURIComponent(token)}`,
      headers: {Host: host},
    });
    assert.equal(queryRes.status, 404);
    assertSecurityHeaders(queryRes.headers);

    // Strict Host checks (DNS rebinding defence)
    for (const badHost of [
      `localhost:${port}`,
      `evil.example:${port}`,
      '127.0.0.1',
      `127.0.0.1:${port}.`,
    ]) {
      const res = await rawRequest(port, {
        method: 'GET',
        path: '/state',
        headers: {Host: badHost, Authorization: `Bearer ${token}`},
      });
      assert.equal(res.status, 403, `expected 403 for host=${badHost}`);
      assertSecurityHeaders(res.headers);
    }

    // Missing Host header rejected at HTTP/1.1 parser layer (400) or handler (403)
    const missingHostRes = await rawRequest(port, {
      method: 'GET',
      path: '/state',
      headers: {Authorization: `Bearer ${token}`},
    });
    assert.ok(missingHostRes.status === 400 || missingHostRes.status === 403, `unexpected status ${missingHostRes.status}`);

    // Duplicate Host header sent raw on the wire is rejected
    const dupHostRaw = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({host: '127.0.0.1', port}, () => {
        socket.write(
          `GET /state HTTP/1.1\r\nHost: ${host}\r\nHost: evil.example\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
        );
      });
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        data += chunk;
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    assert.match(dupHostRaw, /^HTTP\/1\.1 (400|403) /);

    // GET /state rejects cross-origin Origin or Sec-Fetch-Site: cross-site
    for (const badOrigin of ['http://evil.example', 'null', `https://127.0.0.1:${port}`, `http://localhost:${port}`]) {
      const res = await rawRequest(port, {
        method: 'GET',
        path: '/state',
        headers: {
          Host: host,
          Origin: badOrigin,
          Authorization: `Bearer ${token}`,
        },
      });
      assert.equal(res.status, 403, `expected 403 for GET Origin=${badOrigin}`);
    }

    const crossSiteGet = await rawRequest(port, {
      method: 'GET',
      path: '/state',
      headers: {
        Host: host,
        'Sec-Fetch-Site': 'cross-site',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(crossSiteGet.status, 403);

    // POST /note requires exact Origin
    const noOriginNote = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({text: 'hi'}),
    });
    assert.equal(noOriginNote.status, 403);
    assert.equal(notes.length, 0);

    const wrongOriginNote = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Origin: 'http://evil.example',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({text: 'hi'}),
    });
    assert.equal(wrongOriginNote.status, 403);
    assert.equal(notes.length, 0);

    // POST /note requires application/json
    for (const badCt of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
      const headers: Record<string, string> = {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
      };
      if (badCt !== undefined) headers['Content-Type'] = badCt;
      const res = await rawRequest(port, {
        method: 'POST',
        path: '/note',
        headers,
        body: JSON.stringify({text: 'hi'}),
      });
      assert.equal(res.status, 415, `expected 415 for Content-Type=${String(badCt)}`);
      assertSecurityHeaders(res.headers);
    }

    // POST /note rejects empty or invalid JSON
    for (const badBody of ['', '{not json']) {
      const res = await rawRequest(port, {
        method: 'POST',
        path: '/note',
        headers: {
          Host: host,
          Origin: origin,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: badBody,
      });
      assert.equal(res.status, 400);
    }

    // POST /note rejects oversized body (with Content-Length)
    const bigPayload = JSON.stringify({text: 'a'.repeat(70 * 1024)});
    const bigRes = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(bigPayload)),
      },
      body: bigPayload,
    });
    assert.equal(bigRes.status, 413);
    assertSecurityHeaders(bigRes.headers);

    // POST /note rejects oversized streamed body (without Content-Length)
    const chunkedBigRes = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      },
      body: bigPayload,
    });
    assert.equal(chunkedBigRes.status, 413);
    assertSecurityHeaders(chunkedBigRes.headers);

    // POST /note accepted (200) and conflict (409)
    const noteBody = JSON.stringify({target: 'Techne', text: 'Check edge case'});
    const okNote = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: noteBody,
    });
    assert.equal(okNote.status, 200);
    assert.deepEqual(JSON.parse(okNote.body), {ok: true});
    assert.deepEqual(notes, [{target: 'Techne', text: 'Check edge case'}]);
    assertSecurityHeaders(okNote.headers);

    acceptNote = false;
    const conflictNote = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({text: 'stale'}),
    });
    assert.equal(conflictNote.status, 409);
    assert.deepEqual(JSON.parse(conflictNote.body), {ok: false});
    assertSecurityHeaders(conflictNote.headers);

    // Wrong methods rejected with 405
    const postState = await rawRequest(port, {
      method: 'POST',
      path: '/state',
      headers: {Host: host, Origin: origin, Authorization: `Bearer ${token}`},
    });
    assert.equal(postState.status, 405);
    assert.equal(postState.headers['allow'], 'GET');

    const getNote = await rawRequest(port, {
      method: 'GET',
      path: '/note',
      headers: {Host: host, Authorization: `Bearer ${token}`},
    });
    assert.equal(getNote.status, 405);
    assert.equal(getNote.headers['allow'], 'POST');

    const optionsNote = await rawRequest(port, {
      method: 'OPTIONS',
      path: '/note',
      headers: {Host: host, Origin: origin},
    });
    assert.equal(optionsNote.status, 405);

    // Unknown and traversal paths rejected with 404
    for (const badPath of ['/other', '/../package.json', '/%2e%2e/package.json', '/state/extra', '/favicon.ico']) {
      const res = await rawRequest(port, {
        method: 'GET',
        path: badPath,
        headers: {Host: host, Authorization: `Bearer ${token}`},
      });
      assert.equal(res.status, 404, `expected 404 for path=${badPath}`);
      assertSecurityHeaders(res.headers);
    }

    // Backslash path rejected with 400
    const backslashRes = await rawRequest(port, {
      method: 'GET',
      path: '/..\\package.json',
      headers: {Host: host},
    });
    assert.equal(backslashRes.status, 400);

    assert.equal(closedCount, 0);
  } finally {
    studio.close();
    studio.close();
  }

  // Wait briefly for server close callback to fire
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closedCount, 1);

  // Subsequent connections fail after close
  const {port, host, token} = parseStudioUrl(studio.url);
  await assert.rejects(() =>
    rawRequest(port, {
      method: 'GET',
      path: '/state',
      headers: {Host: host, Authorization: `Bearer ${token}`},
    }),
  );
});

test('startStudio masks handler exceptions without leaking details', async () => {
  const studio = await startStudio({
    snapshot: () => {
      throw new Error('secret-snapshot-boom');
    },
    annotate: () => {
      throw new Error('secret-annotate-boom');
    },
  });
  try {
    const {host, origin, port, token} = parseStudioUrl(studio.url);
    const snapRes = await rawRequest(port, {
      method: 'GET',
      path: '/state',
      headers: {Host: host, Authorization: `Bearer ${token}`},
    });
    assert.equal(snapRes.status, 500);
    assert.ok(!snapRes.body.includes('secret-snapshot-boom'));

    const noteRes = await rawRequest(port, {
      method: 'POST',
      path: '/note',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(noteRes.status, 500);
    assert.ok(!noteRes.body.includes('secret-annotate-boom'));
  } finally {
    studio.close();
  }
});

test('startStudio serves only whitelisted static assets from package root in both dist layouts', async () => {
  const currentModule = fileURLToPath(import.meta.url);
  const compiledServerPath = fileURLToPath(new URL('../src/tui/studio/server.js', import.meta.url));
  const tempRoot = await mkdtemp(join(tmpdir(), 'logox-studio-assets-'));

  try {
    for (const relTarget of ['dist/bundle/server.js', 'dist/src/tui/studio/server.js']) {
      const pkgRoot = join(tempRoot, relTarget.includes('bundle') ? 'bundle-pkg' : 'src-pkg');
      const studioDir = join(pkgRoot, 'assets', 'studio');
      const serverDest = join(pkgRoot, relTarget);
      await mkdir(studioDir, {recursive: true});
      await mkdir(join(serverDest, '..'), {recursive: true});

      await cp(compiledServerPath, serverDest);
      await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({type: 'module'}));

      const expected: Record<string, {content: string; contentType: string}> = {
        'index.html': {content: '<!doctype html><title>Studio</title>', contentType: 'text/html; charset=utf-8'},
        'studio.css': {content: 'body { color: #000; }', contentType: 'text/css; charset=utf-8'},
        'studio.js': {content: 'export const ok = true;', contentType: 'text/javascript; charset=utf-8'},
        'room.js': {content: 'export const room = 1;', contentType: 'text/javascript; charset=utf-8'},
        'paper.js': {content: 'export const paper = 1;', contentType: 'text/javascript; charset=utf-8'},
      };
      for (const [file, info] of Object.entries(expected)) {
        await writeFile(join(studioDir, file), info.content);
      }
      // Decoy non-whitelisted file inside assets/studio/ and outside
      await writeFile(join(studioDir, 'secret.txt'), 'do-not-serve');
      await writeFile(join(pkgRoot, 'secret-outside.txt'), 'outside');

      // Symlink escape test on a whitelisted name is skipped if platform disallows symlinks
      const mod = (await import(pathToFileURL(serverDest).href)) as {
        startStudio: (h: {snapshot: () => unknown; annotate: (d: unknown) => boolean}) => Promise<StudioServer>;
      };
      const studio = await mod.startStudio({snapshot: () => ({}), annotate: () => true});
      try {
        const {host, port} = parseStudioUrl(studio.url);
        assert.notEqual(process.cwd(), pkgRoot, `test must not rely on cwd=${currentModule}`);

        // Root serves index.html
        const rootRes = await rawRequest(port, {method: 'GET', path: '/', headers: {Host: host}});
        assert.equal(rootRes.status, 200);
        assert.equal(rootRes.headers['content-type'], expected['index.html']!.contentType);
        assert.equal(rootRes.body, expected['index.html']!.content);
        assertSecurityHeaders(rootRes.headers);

        for (const [file, info] of Object.entries(expected)) {
          const res = await rawRequest(port, {method: 'GET', path: `/${file}`, headers: {Host: host}});
          assert.equal(res.status, 200, `${relTarget}: expected 200 for /${file}`);
          assert.equal(res.headers['content-type'], info.contentType);
          assert.equal(res.body, info.content);
          assertSecurityHeaders(res.headers);
        }

        // Non-whitelisted files return 404
        for (const denied of ['/secret.txt', '/../secret-outside.txt', '/../../secret-outside.txt', '/package.json']) {
          const res = await rawRequest(port, {method: 'GET', path: denied, headers: {Host: host}});
          assert.equal(res.status, 404, `${relTarget}: expected 404 for ${denied}`);
        }

        // Static assets reject cross-origin Origin and non-GET methods
        const crossOriginStatic = await rawRequest(port, {
          method: 'GET',
          path: '/studio.js',
          headers: {Host: host, Origin: 'http://evil.example'},
        });
        assert.equal(crossOriginStatic.status, 403);

        const postStatic = await rawRequest(port, {
          method: 'POST',
          path: '/studio.js',
          headers: {Host: host},
        });
        assert.equal(postStatic.status, 405);
      } finally {
        studio.close();
      }
    }

    // Symlink pointing outside assets/studio/ must not be served
    const symPkg = join(tempRoot, 'sym-pkg');
    const symStudio = join(symPkg, 'assets', 'studio');
    const symDest = join(symPkg, 'dist', 'bundle', 'server.js');
    await mkdir(symStudio, {recursive: true});
    await mkdir(join(symDest, '..'), {recursive: true});
    await cp(compiledServerPath, symDest);
    await writeFile(join(symPkg, 'package.json'), JSON.stringify({type: 'module'}));
    const outsideFile = join(symPkg, 'outside.js');
    await writeFile(outsideFile, 'secret');
    let symlinkCreated = false;
    try {
      await symlink(outsideFile, join(symStudio, 'paper.js'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const mod = (await import(pathToFileURL(symDest).href)) as {
        startStudio: (h: {snapshot: () => unknown; annotate: (d: unknown) => boolean}) => Promise<StudioServer>;
      };
      const studio = await mod.startStudio({snapshot: () => ({}), annotate: () => true});
      try {
        const {host, port} = parseStudioUrl(studio.url);
        const res = await rawRequest(port, {method: 'GET', path: '/paper.js', headers: {Host: host}});
        assert.equal(res.status, 404);
      } finally {
        studio.close();
      }
    }
  } finally {
    await rm(tempRoot, {recursive: true, force: true});
  }
});

test('startStudio never hangs process exit when unclosed', async () => {
  const compiledServerUrl = pathToFileURL(fileURLToPath(new URL('../src/tui/studio/server.js', import.meta.url))).href;
  const script = `
    import {startStudio} from ${JSON.stringify(compiledServerUrl)};
    await startStudio({snapshot: () => ({}), annotate: () => true});
  `;
  const {stdout, stderr} = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 5_000,
  });
  assert.equal(stdout, '');
  assert.equal(stderr, '');
});
