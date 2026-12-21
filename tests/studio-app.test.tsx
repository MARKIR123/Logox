import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {act} from 'react';
import {join} from 'node:path';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {loadConfig} from '../src/config/config.js';
import type {Provider} from '../src/runtime/messages.js';
import {createTestApplication} from './runtime-fixture.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

class TerminalInput extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(value: boolean): this {
    this.isRaw = value;
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

const ENTER = '\r';

interface StudioPaperShape {
  id: string;
  owner: string;
  title: string;
  source: string;
  text: string;
}

interface StudioStateShape {
  papers: StudioPaperShape[];
}

interface StudioEndpoint {
  raw: string;
  baseUrl: string;
  origin: string;
  token: string;
}

function screenText(output: TerminalScreen): string {
  return output.lines.join('\n');
}

function createCountingProvider(): {provider: Provider; getCalls: () => number} {
  let calls = 0;
  const provider: Provider = {
    async respond() {
      calls++;
      throw new Error('Model provider must not be called during /studio interactions');
    },
  };
  return {provider, getCalls: () => calls};
}

function parseStudioUrl(raw: string): StudioEndpoint {
  const parsed = new URL(raw);
  assert.equal(parsed.protocol, 'http:', `Expected http studio URL, got ${raw}`);
  assert.equal(parsed.hostname, '127.0.0.1', `Studio must bind strictly to 127.0.0.1, got ${raw}`);
  assert.ok(parsed.port.length > 0, `Studio URL must include an ephemeral port, got ${raw}`);
  assert.ok(parsed.hash.startsWith('#') && parsed.hash.length > 1, `Studio URL must carry token in hash fragment, got ${raw}`);
  const token = parsed.hash.slice(1);
  assert.equal(/\s/.test(token), false, 'Studio token must not contain whitespace');
  return {
    raw,
    baseUrl: parsed.origin,
    origin: parsed.origin,
    token,
  };
}

function assertPaperShape(paper: unknown): asserts paper is StudioPaperShape {
  assert.ok(paper && typeof paper === 'object', 'Each paper entry must be an object');
  const record = paper as Record<string, unknown>;
  for (const field of ['id', 'owner', 'title', 'source', 'text'] as const) {
    assert.equal(typeof record[field], 'string', `paper.${field} must be a string`);
  }
  assert.ok((record.id as string).length > 0, 'paper.id must be non-empty');
  assert.ok((record.text as string).length > 0, 'paper.text must be non-empty');
}

async function fetchState(endpoint: StudioEndpoint, headers?: Record<string, string>): Promise<Response> {
  return fetch(`${endpoint.baseUrl}/state`, {
    method: 'GET',
    headers: headers ?? {Authorization: `Bearer ${endpoint.token}`},
  });
}

async function postNote(
  endpoint: StudioEndpoint,
  body: unknown,
  headers?: Record<string, string>,
): Promise<Response> {
  return fetch(`${endpoint.baseUrl}/note`, {
    method: 'POST',
    headers: headers ?? {
      Authorization: `Bearer ${endpoint.token}`,
      Origin: endpoint.origin,
      'Content-Type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function mountApp(options: {
  cwd: string;
  app: Awaited<ReturnType<typeof createTestApplication>>;
  onSubmit: (text: string) => Promise<void>;
  openStudioUrl?: (url: string) => Promise<void>;
  columns?: number;
  rows?: number;
}) {
  const input = new TerminalInput();
  const output = new TerminalScreen();
  output.columns = options.columns ?? 100;
  output.rows = options.rows ?? 26;
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(
      <App
        projectRoot={options.cwd}
        stage
        sessionId={options.app.sessionId}
        store={options.app.store}
        surfaces={options.app.surfaces}
        {...(options.openStudioUrl ? {openStudioUrl: options.openStudioUrl} : {})}
        onSubmit={options.onSubmit}
        onCancel={() => {}}
        onClose={async () => {}}
      />,
      {
        stdout: output,
        stdin: input,
        stderr: output,
        interactive: true,
        alternateScreen: true,
        patchConsole: false,
        exitOnCtrlC: false,
      },
    );
  });
  const shows = (label: string, timeoutMs = 5000) =>
    waitFor(() => screenText(output), text => text.includes(label), {label: `shows ${label}`, timeoutMs});
  const send = async (raw: string) => {
    await act(async () => {
      input.write(raw);
      await instance.waitUntilRenderFlush();
    });
  };
  const submitCommand = async (command: string) => {
    await send(command);
    await send(ENTER);
  };
  const unmount = async () => {
    await act(async () => {
      instance.unmount();
      await instance.waitUntilExit();
    });
    input.destroy();
    output.destroy();
  };
  return {input, output, instance, shows, send, submitCommand, unmount};
}

test('/studio opens local server, serves /state papers, appends /note into preserved draft with no model calls, and rejects after /studio close', {timeout: 20000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-studio-app-')));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const {provider, getCalls} = createCountingProvider();
  const app = await createTestApplication({
    cwd,
    config,
    provider,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });

  const excerpt = '潮汐表需要校准到凌晨两点';
  const paperText = `🧭 观测记录：${excerpt}，并复核备用灯塔。`;
  const otherSessionText = '另一个窗口的私有草稿，不应出现在当前会话。';
  app.store.message(app.sessionId, 'logox', 'assistant', paperText);
  app.store.message('other-session', 'logox', 'assistant', otherSessionText);

  const openedUrls: string[] = [];
  const submissions: string[] = [];
  const ui = await mountApp({
    cwd,
    app,
    openStudioUrl: async url => {
      openedUrls.push(url);
    },
    onSubmit: async text => {
      submissions.push(text);
    },
  });
  t.after(async () => {
    await ui.unmount();
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  });

  await ui.shows('观测记录');

  // 1. Enter /studio; verify openStudioUrl receives a valid loopback URL with a fragment token.
  await ui.submitCommand('/studio');
  await waitFor(() => openedUrls.length, count => count === 1, {label: 'openStudioUrl called for /studio', timeoutMs: 5000});
  const endpoint = parseStudioUrl(openedUrls[0]!);
  assert.equal(submissions.length, 0, '/studio 不得提交普通消息');
  assert.equal(getCalls(), 0, '/studio 不得触发模型调用');

  // 2. GET /state with Bearer token extracted from url.hash without '#'.
  const stateRes = await fetchState(endpoint);
  assert.equal(stateRes.status, 200, 'GET /state 应返回 200');
  const state = (await stateRes.json()) as StudioStateShape;
  assert.ok(Array.isArray(state.papers), '/state 响应应包含 papers 数组');
  for (const entry of state.papers) assertPaperShape(entry);
  const paper = state.papers.find(entry => entry.text.includes(excerpt));
  assert.ok(paper, '当前会话的消息应出现在 papers 中');
  assert.equal(
    state.papers.some(entry => entry.text.includes('另一个窗口的私有草稿')),
    false,
    '其他会话的消息不得混入当前窗口的 papers',
  );

  // 3. Keep an existing draft in the composer before sending an HTTP annotation.
  const originalDraft = '保留原草稿：';
  await ui.send(originalDraft);
  await ui.shows(originalDraft);

  // 4. POST /note with exact UTF-16 offset (after emoji surrogate pair + CJK prefix).
  const offset = paper.text.indexOf(excerpt);
  assert.ok(offset > 0, '摘录在原文中的 UTF-16 起始位置应大于 0');
  const note = '请先核对时区';
  const noteRes = await postNote(endpoint, {
    id: paper.id,
    offset,
    text: excerpt,
    note,
  });
  assert.equal(noteRes.status, 200, '合法 POST /note 应返回 200');

  // 5. Quote and note append to the composer draft without auto-sending or calling the model.
  await ui.shows(`> ${excerpt}`);
  await ui.shows(note);
  assert.equal(submissions.length, 0, 'HTTP 批注追加不得自动发送草稿');
  assert.equal(getCalls(), 0, 'HTTP 批注追加不得触发模型调用');

  // 6. Explicitly submitting the composer delivers the preserved original draft, quote, and note.
  await ui.send(ENTER);
  await waitFor(() => submissions.length, count => count === 1, {label: 'explicit submit after studio note', timeoutMs: 5000});
  const sent = submissions[0]!;
  assert.ok(sent.startsWith(originalDraft), `原输入应保留在开头，实际发送：${sent}`);
  assert.ok(sent.includes(`> ${excerpt}`), `发送内容应包含摘录引用，实际发送：${sent}`);
  assert.ok(sent.includes(note), `发送内容应包含批注意见，实际发送：${sent}`);
  assert.equal(getCalls(), 0, '整个过程不得触发模型调用');

  // 7. Close with /studio close; subsequent HTTP requests must be rejected.
  await ui.submitCommand('/studio close');
  await waitFor(
    async () => {
      try {
        const res = await fetchState(endpoint);
        return res.status;
      } catch {
        return 'rejected';
      }
    },
    result => result === 'rejected',
    {label: '/studio close rejects GET /state', timeoutMs: 5000},
  );
  await assert.rejects(() => fetchState(endpoint), '关闭后 GET /state 应被拒绝');
  await assert.rejects(
    () => postNote(endpoint, {id: paper.id, offset, text: excerpt, note: '关闭后不应接收'}),
    '关闭后 POST /note 应被拒绝',
  );
  assert.equal(submissions.length, 1, '/studio close 不得作为普通消息提交');
  assert.equal(getCalls(), 0, '/studio close 不得触发模型调用');
});

test('/studio rejects mismatched excerpts, wrong offsets, wrong window ids, and invalid HTTP headers without altering draft', {timeout: 20000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-studio-neg-')));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const {provider, getCalls} = createCountingProvider();
  const app = await createTestApplication({
    cwd,
    config,
    provider,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });

  const excerpt = '边界条件已核对';
  const paperText = `🧭 第一段：${excerpt}，等待复核。`;
  app.store.message(app.sessionId, 'logox', 'assistant', paperText);
  const foreignPaperId = app.store.message('other-window', 'logox', 'assistant', '错窗口消息：不可批注');

  const openedUrls: string[] = [];
  const submissions: string[] = [];
  const ui = await mountApp({
    cwd,
    app,
    openStudioUrl: async url => {
      openedUrls.push(url);
    },
    onSubmit: async text => {
      submissions.push(text);
    },
  });
  t.after(async () => {
    await ui.unmount();
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  });

  await ui.shows('第一段');
  await ui.submitCommand('/studio');
  await waitFor(() => openedUrls.length, count => count === 1, {label: 'openStudioUrl called', timeoutMs: 5000});
  const endpoint = parseStudioUrl(openedUrls[0]!);

  const stateRes = await fetchState(endpoint);
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as StudioStateShape;
  const paper = state.papers.find(entry => entry.text.includes(excerpt));
  assert.ok(paper, '预期在 papers 中找到当前会话消息');
  const offset = paper.text.indexOf(excerpt);
  assert.ok(offset > 0);

  const originalDraft = '原输入不变';
  await ui.send(originalDraft);
  await ui.shows(originalDraft);

  // Auth & Origin & Content-Type rejections
  assert.equal((await fetchState(endpoint, {})).status, 401, '缺少 Authorization 应返回 401');
  assert.equal(
    (await fetchState(endpoint, {Authorization: 'Bearer wrong-token'})).status,
    401,
    '错误 Authorization 应返回 401',
  );
  assert.equal(
    (await postNote(endpoint, {id: paper.id, offset, text: excerpt, note: '无 Origin'}, {
      Authorization: `Bearer ${endpoint.token}`,
      'Content-Type': 'application/json',
    })).status,
    403,
    'POST /note 缺少 Origin 应返回 403',
  );
  assert.equal(
    (await postNote(endpoint, {id: paper.id, offset, text: excerpt, note: '错 Origin'}, {
      Authorization: `Bearer ${endpoint.token}`,
      Origin: 'http://127.0.0.1:1',
      'Content-Type': 'application/json',
    })).status,
    403,
    'POST /note 错误 Origin 应返回 403',
  );
  assert.equal(
    (await postNote(endpoint, {id: paper.id, offset, text: excerpt, note: '错 Token'}, {
      Authorization: 'Bearer wrong-token',
      Origin: endpoint.origin,
      'Content-Type': 'application/json',
    })).status,
    401,
    'POST /note 错误 token 应返回 401',
  );
  assert.equal(
    (await postNote(endpoint, JSON.stringify({id: paper.id, offset, text: excerpt, note: '非 JSON'}), {
      Authorization: `Bearer ${endpoint.token}`,
      Origin: endpoint.origin,
      'Content-Type': 'text/plain',
    })).status,
    415,
    'POST /note 非 JSON Content-Type 应返回 415',
  );

  // Payload mismatch / wrong UTF-16 offset / wrong window rejections
  assert.equal(
    (await postNote(endpoint, {id: paper.id, offset, text: '并不存在于原文的摘录', note: '失配摘录'})).status,
    409,
    '失配摘录应返回 409',
  );
  assert.equal(
    (await postNote(endpoint, {id: paper.id, offset: offset + 1, text: excerpt, note: '错偏移'})).status,
    409,
    '错误的 UTF-16 offset 应返回 409',
  );
  assert.equal(
    (await postNote(endpoint, {id: paper.id, offset: -1, text: excerpt, note: '负偏移'})).status,
    409,
    '负数 offset 应返回 409',
  );
  assert.equal(
    (await postNote(endpoint, {id: foreignPaperId, offset: 0, text: '错窗口消息', note: '错窗口'})).status,
    409,
    '错窗口 paper id 应返回 409',
  );
  assert.equal(
    (await postNote(endpoint, {id: 'missing-paper-id', offset: 0, text: excerpt, note: '不存在 id'})).status,
    409,
    '不存在的 paper id 应返回 409',
  );

  // None of the rejected requests may modify the draft, submit input, or call the model.
  const screen = screenText(ui.output);
  assert.ok(screen.includes(originalDraft), '拒绝的请求不得破坏原草稿');
  for (const rejectedText of ['失配摘录', '错偏移', '负偏移', '错窗口', '不存在 id', '无 Origin', '错 Origin', '错 Token', '非 JSON']) {
    assert.equal(screen.includes(rejectedText), false, `被拒绝的批注不得进入草稿：${rejectedText}`);
  }
  assert.equal(submissions.length, 0, '任何拒绝场景不得触发提交');
  assert.equal(getCalls(), 0, '任何拒绝场景不得触发模型调用');

  // Return to an empty prompt first. A command appended to a human draft is plain text.
  await ui.send('\x15');

  await ui.submitCommand('/studio close');
  await waitFor(
    async () => {
      try {
        await fetchState(endpoint);
        return 'open';
      } catch {
        return 'rejected';
      }
    },
    result => result === 'rejected',
    {label: '/studio close shuts down server after negative tests', timeoutMs: 5000},
  );
});

test('unmounting App closes an active /studio server', {timeout: 15000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-studio-unmount-')));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 32000}}, {}, cwd, cwd);
  const {provider, getCalls} = createCountingProvider();
  const app = await createTestApplication({
    cwd,
    config,
    provider,
    env: {},
    resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'),
  });
  app.store.message(app.sessionId, 'logox', 'assistant', '关闭组件时自动释放端口');

  const openedUrls: string[] = [];
  const ui = await mountApp({
    cwd,
    app,
    openStudioUrl: async url => {
      openedUrls.push(url);
    },
    onSubmit: async () => {},
  });
  let unmounted = false;
  t.after(async () => {
    if (!unmounted) await ui.unmount();
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  });

  await ui.shows('关闭组件时自动释放端口');
  await ui.submitCommand('/studio');
  await waitFor(() => openedUrls.length, count => count === 1, {label: 'openStudioUrl called', timeoutMs: 5000});
  const endpoint = parseStudioUrl(openedUrls[0]!);
  assert.equal((await fetchState(endpoint)).status, 200);

  await ui.unmount();
  unmounted = true;

  await assert.rejects(() => fetchState(endpoint), '卸载 App 后 /studio HTTP 服务应拒绝连接');
  assert.equal(getCalls(), 0, '卸载过程中不得触发模型调用');
});
