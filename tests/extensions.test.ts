import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, mkdir, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {Mcp, collapseRepeatedLines} from '../src/extensions/mcp.js';
import {getActorScratchpadDir, saveToolImages} from '../src/kernel/scratchpad.js';
import {McpClient} from '../src/extensions/mcp-client.js';
import {mcpServerSchema, hooksSchema} from '../src/extensions/config.js';
import {Hooks} from '../src/extensions/hooks.js';
import {setUiNodeEnv} from '../src/project-env.js';
import {observeTasks, ProjectExtensions} from '../src/extensions/runtime.js';
import type {ActorContext} from '../src/actors/ensemble.js';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {ROUTINE_IMAGE_LIMIT} from '../src/context/images.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {waitForSnapshot} from './runtime-fixture.js';
import {answerEnvelope} from '../src/runtime/interactions.js';

function context(signal = new AbortController().signal): ActorContext {
  return {sessionId: 'synthetic', activityId: 'task', ownerId: 'logox', history: [], signal,
    report() {}, say() {}, record: async () => {}, ask: async () => ({status: 'cancelled', reason: 'fixture'}), permission: async () => false};
}
async function fixture(mode = 'normal', timeout = 2) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-mcp-')), log = join(cwd, 'server.jsonl');
  const config = mcpServerSchema.parse({command: process.execPath, args: [resolve('tests/fixtures/mcp-server.mjs'), log, mode], timeout, startup_timeout_s: 1});
  const events = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {pid?: number; method?: string});
  return {cwd, log, config, events, cleanup: () => rm(cwd, {recursive: true, force: true})};
}
const call = (args: unknown) => ({id: 'c', name: 'mcp', arguments: JSON.stringify(args)});
const invoke = (toolArgs: unknown) => call({server: 'fixture', action: 'call', tool: 'echo', arguments: toolArgs});
async function waitForCall(f: Awaited<ReturnType<typeof fixture>>) {
  for (let count = 0; count < 100; count++) {if ((await f.events().catch(() => [])).some(event => event.method === 'tools/call')) return; await delay(10);}
  throw new Error('服务未收到调用');
}
test('Playwright saved screenshots are returned as images once and preserve their actor path', async () => {
  const f = await fixture('screenshot'), ctx = {...context(), ownerId: 'kalon'};
  const mcp = new Mcp(f.cwd, {playwright: f.config}, async () => true);
  const scratch = getActorScratchpadDir(f.cwd, ctx.sessionId, ctx.ownerId);
  const invokeShot = (tool: string, args: object) => mcp.execute(call({server: 'playwright', action: 'call', tool, arguments: args}), ctx);
  try {
    const filename = 'frame (01).png', path = join(scratch, filename);
    const result = await invokeShot('browser_take_screenshot', {filename});
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(result.images, [{path, mimeType: 'image/png', data: (await readFile(path)).toString('base64')}]);
    assert.deepEqual(await saveToolImages(result.text, result.images, f.cwd, 'shot', ctx.sessionId, ctx.ownerId),
      {text: result.text, images: result.images});
    const absolute = join(f.cwd, 'explicit.png');
    assert.equal((await invokeShot('browser_capture', {filename: absolute})).images?.[0]?.path, absolute);
    assert.equal((await invokeShot('browser_capture', {filename, link: absolute})).images, undefined);
    assert.equal((await invokeShot('browser_take_screenshot', {filename, inline: true})).images?.length, 1);
  } finally {await mcp.close(); await rm(scratch, {recursive: true, force: true}); await f.cleanup();}
});

test('Playwright advertises a stable clip schema and approves only the requested screenshot', async () => {
  const f = await fixture('screenshot'), ctx = context(), approvals: string[] = [];
  const mcp = new Mcp(f.cwd, {playwright: f.config}, async request => {
    if (request.action === 'call') approvals.push(request.tool);
    return true;
  });
  const scratch = getActorScratchpadDir(f.cwd, ctx.sessionId, ctx.ownerId);
  const list = () => mcp.execute(call({server: 'playwright', action: 'list', tool: 'browser_take_screenshot'}), ctx);
  const shot = (args: object) => mcp.execute(call({server: 'playwright', action: 'call', tool: 'browser_take_screenshot', arguments: args}), ctx);
  const clip = {x: 0, y: 2.5, width: 100, height: 60};
  try {
    const first = await list();
    const params = JSON.parse(first.text).inputSchema.properties;
    assert.deepEqual(params.clip.required, Object.keys(clip));
    assert.deepEqual(mcp.folders()[0]!.tools[0]!.inputSchema.properties, params);
    for (const arg of [{target: 'e1'}, {fullPage: true}]) {
      const rejected = await shot({clip, ...arg});
      assert.equal(rejected.isError, true);
      assert.match(rejected.text, /^clip cannot be combined with target or fullPage[^\n]*$/);
    }
    for (const bad of [{x: -1}, {width: 0}, {height: '4'}, {extra: 1}]) {
      assert.equal((await shot({clip: {...clip, ...bad}})).isError, true);
    }
    assert.equal((await shot({clip, filename: join(f.cwd, 'outside.png')})).isError, true);
    const filename = "crop (it's here).png";
    const result = await shot({clip, filename});
    assert.deepEqual(approvals, ['browser_take_screenshot']);
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(result.images?.map(image => image.path), [join(scratch, filename)]);
    const requests = (await readFile(f.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(event => event.method === 'tools/call');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].params.name, 'browser_run_code_unsafe');
    assert.deepEqual(JSON.parse(/page\.screenshot\((.*)\);/.exec(requests[0].params.arguments.code)![1]!),
      {clip, path: join(scratch, filename), type: 'png', scale: 'css'});
    assert.equal((await list()).text, first.text);
  } finally {await mcp.close(); await rm(scratch, {recursive: true, force: true}); await f.cleanup();}
});

test('Playwright code attaches only changed scratch images in write order, folds overflow and audits project writes', async () => {
  const f = await fixture('screenshot'), ctx = context(), cwd = join(f.cwd, 'project');
  await mkdir(cwd);
  const mcp = new Mcp(cwd, {playwright: f.config}, async () => true);
  const scratch = getActorScratchpadDir(cwd, ctx.sessionId, ctx.ownerId);
  const run = (paths: string[], workspace?: string) => mcp.execute(call({server: 'playwright', action: 'call', tool: 'browser_run_code_unsafe',
    arguments: {code: JSON.stringify({paths, workspace})}}), ctx);
  try {
    const old = join(scratch, 'old.png'), paths = ['z.png', 'a.png'].map(name => join(scratch, name));
    assert.equal((await run([old])).images?.length, 1);
    const result = await run(paths, join(cwd, 'changed.txt'));
    assert.deepEqual(result.images?.map(image => image.path), paths);
    assert.deepEqual(result.changedFiles, ['changed.txt']);
    assert.match(result.text, /changed\.txt/);
    const overwritten = await run([paths[1]!]);
    assert.deepEqual(overwritten.images?.map(image => image.path), [paths[1]]);
    assert.equal(overwritten.changedFiles, undefined);
    const many = Array.from({length: ROUTINE_IMAGE_LIMIT + 2}, (_, i) => join(scratch, i + '.png'));
    const capped = await run(many);
    assert.deepEqual(capped.images?.map(image => image.path), many.slice(0, ROUTINE_IMAGE_LIMIT));
    for (const path of many.slice(ROUTINE_IMAGE_LIMIT)) assert.ok(capped.text.includes('[image: ' + path + ']'));
  } finally {await mcp.close(); await rm(scratch, {recursive: true, force: true}); await f.cleanup();}
});

test('MCP 惰性连接、分页目录、完整 schema 校验和唯一审批，拒绝不发远端调用', async () => {
  const f = await fixture(); let approvals = 0, allow = false;
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async (request, ctx) => {
    if (request.action === 'list') return true;
    assert.equal(ctx.activityId, 'task'); assert.equal(request.tool, 'echo'); approvals++; return allow;
  });
  try {
    assert.equal(mcp.status()[0]?.state, 'stopped'); await assert.rejects(readFile(f.log));
    assert.equal(mcp.definitions()[0]?.name, 'mcp');
    const directory = await mcp.execute(call({server: 'fixture', action: 'list'}), context());
    assert.equal(directory.isError, false); assert.ok(directory.text.includes('choice'));
    for (const args of [{value: 0}, {value: 1, extra: true}, {value: 1, nested: {tag: 'wrong'}}, {value: '1'}, {value: 1, email: 'invalid'}]) {
      assert.equal((await mcp.execute(invoke(args), context())).isError, true);
    }
    assert.equal(approvals, 0);
    assert.equal((await mcp.execute(invoke({value: 1}), context())).isError, true);
    assert.equal(approvals, 1); assert.ok(!(await f.events()).some(event => event.method === 'tools/call'));
    allow = true;
    assert.deepEqual(await mcp.execute(invoke({value: 2, nested: {tag: 'ok'}}), context()), {text: 'echo:2', isError: false});
    assert.equal(approvals, 2);
    assert.equal((await mcp.execute(invoke({value: 2, mode: 'error'}), context())).isError, true);
  } finally {await mcp.close(); await mcp.close();
    const pid = (await f.events())[0]?.pid; assert.ok(pid); assert.throws(() => process.kill(pid, 0)); await f.cleanup();}
});
test('discovery is local, paged, scoped to enabled services and starts only the selected connection', async () => {
  const f = await fixture('read-only');
  const servers = Object.fromEntries(Array.from({length: 15}, (_, i) => ['studio' + i, {...f.config, description: '3D geometry', env: {TOKEN: 'not-for-the-model'}}]));
  const mcp = new Mcp(f.cwd, {...servers, disabled: {...f.config, enabled: false}}, async () => true);
  const a = context(), b = {...context(), sessionId: 'other'}, c = {...a, ownerId: 'kalon'};
  const search = (offset = 0) => mcp.execute(call({action: 'servers', query: 'STUDIO geometry', offset}), a);
  const lookup = (ctx: ActorContext, extra = {}) => mcp.execute(call({server: 'studio0', action: 'list', query: 'ECHO 回声', ...extra}), ctx);
  try {
    const page = await search();
    assert.equal(page.observedOnly, true);
    assert.doesNotMatch(page.text, /not-for-the-model|server.jsonl|command|TOKEN/);
    const {total, items, nextOffset} = JSON.parse(page.text);
    assert.deepEqual([total, items.length, nextOffset], [15, 12, 12]);
    assert.equal(JSON.parse((await search(nextOffset)).text).items.length, 3);
    assert.equal(JSON.parse((await mcp.execute(call({action: 'servers'}), a)).text).total, 15);
    assert.ok((await lookup(a, {command: 'other'})).isError);
    await assert.rejects(readFile(f.log));
    const found = await Promise.all([lookup(a), lookup(a), lookup(a)]);
    assert.ok(found.every(item => JSON.parse(item.text).total === 1 && !item.text.includes('properties')));
    const schema = await mcp.execute(call({server: 'studio0', action: 'list', tool: 'echo'}), a);
    assert.equal(JSON.parse(schema.text).inputSchema.properties.value.minimum, 1);
    assert.equal((await f.events()).filter(event => event.method === 'tools/list').length, 2, 'one two-page fetch');
    assert.equal((await f.events()).filter(event => event.pid).length, 1);
    assert.equal(mcp.readOnlyHint('studio0', 'echo', a), true);
    for (const other of [b, c]) {
      assert.equal(mcp.readOnlyHint('studio0', 'echo', other), false);
      assert.equal(mcp.folders(other)[0]!.listed, false);
      assert.equal(mcp.status(other)[0]!.state, 'stopped');
    }
    await lookup(b);
    await mcp.releaseSession(a.sessionId);
    assert.equal(mcp.folders(a)[0]!.listed, false);
    assert.equal(mcp.readOnlyHint('studio0', 'echo', b), true);
    const unknown = await lookup(a, {server: 'missing'});
    assert.doesNotMatch(unknown.text, /other|synthetic|kalon/);
  } finally {await mcp.close(); await f.cleanup();}
});

test('refused discovery cannot start a server and oversized or deep MCP values do not cross the Script bridge', async () => {
  const f = await fixture('structured');
  let allowed = false;
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async request => request.action !== 'list' || allowed);
  try {
    const ctx = {...context(), inScript: true};
    const denied = await mcp.execute(call({server: 'fixture', action: 'list', query: 'echo'}), ctx);
    assert.equal(denied.disposition, 'denied');
    assert.equal((await mcp.execute(invoke({value: 9}), ctx)).disposition, 'denied');
    await assert.rejects(readFile(f.log));
    allowed = true;
    for (const value of [1, 2]) {
      const result = await mcp.execute(invoke({value}), ctx);
      assert.equal(result.isError, false);
      assert.equal(result.scriptData, undefined);
    }
    assert.deepEqual((await mcp.execute(invoke({value: 9}), ctx)).scriptData, {value: 9, units: 'mm'});
  } finally {await mcp.close(); await f.cleanup();}
});

test('MCP preserves image blocks alongside text', async () => {
  const f = await fixture('image');
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async () => true);
  try {
    const result = await mcp.execute(invoke({value: 1}), context());
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Screenshot captured/);
    assert.equal(result.images?.length, 1);
    assert.equal(result.images[0]!.mimeType, 'image/png');
    assert.equal(Buffer.from(result.images[0]!.data, 'base64').subarray(1, 4).toString(), 'PNG');
    assert.doesNotMatch(result.text, /iVBOR/);
  } finally {await mcp.close(); await f.cleanup();}
});

test('MCP marks catalog reads and annotated read-only output as observations', async () => {
  const f = await fixture('read-only');
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async () => true);
  try {
    const catalog = await mcp.execute({id: 'list', name: 'mcp', arguments: JSON.stringify({server: 'fixture', action: 'list'})}, context());
    assert.equal(catalog.observedOnly, true);
    assert.equal((await mcp.execute(invoke({value: 2}), context())).observedOnly, true);
    const unknown = await mcp.execute({id: 'call', name: 'mcp', arguments: JSON.stringify({server: 'fixture', action: 'call', tool: 'choice', arguments: {value: 'yes'}})}, context());
    assert.equal(unknown.observedOnly, undefined);
  } finally {await mcp.close(); await f.cleanup();}
});

test('MCP accepts screenshot responses over one MiB without discarding the image', async () => {
  const f = await fixture('large-image');
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async () => true);
  try {
    const result = await mcp.execute(invoke({value: 1}), context());
    assert.equal(result.isError, false, result.text);
    assert.equal(result.images?.length, 1);
    assert.ok(result.text.length < 65_000);
  } finally {await mcp.close(); await f.cleanup();}
});

test('MCP rejects malformed image blocks instead of reporting successful visual evidence', async () => {
  const f = await fixture('bad-image');
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async () => true);
  try {
    const result = await mcp.execute(invoke({value: 1}), context());
    assert.equal(result.isError, true);
    assert.match(result.text, /^Invalid MCP parameters or response content: /);
    assert.match(result.text, /\bdata\b/, 'the cause names the offending field');
  } finally {await mcp.close(); await f.cleanup();}
});

test('MCP collapses runs of identical lines and leaves short repeats alone', async () => {
  const f = await fixture('repeat');
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async () => true);
  try {
    const result = await mcp.execute(invoke({value: 1}), context());
    assert.equal(result.isError, false, result.text);
    assert.equal(result.text, 'header\nError: failed to load resource (×188)\nmid\na\na\nfooter');
  } finally {await mcp.close(); await f.cleanup();}
});

test('collapseRepeatedLines is conservative', () => {
  assert.equal(collapseRepeatedLines('x\nx'), 'x\nx');
  assert.equal(collapseRepeatedLines('x\nx\nx'), 'x (×3)');
  assert.equal(collapseRepeatedLines('\n\n\n\nz'), '\n\n\n\nz');
  assert.equal(collapseRepeatedLines('x\ny\nx\ny\nx\ny'), 'x\ny\nx\ny\nx\ny');
});

test('Script returns the Playwright crop to the model and journals the workspace changes from its own code', async () => {
  const f = await fixture('screenshot'), cwd = join(f.cwd, 'project');
  await mkdir(cwd);
  const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'test', context_window: 131072},
    mcp: {servers: {playwright: f.config}}}, {}, cwd, cwd);
  const approved: string[] = [];
  const extensions = new ProjectExtensions(cwd, config, {home: cwd, boundary: cwd}, async request => {
    approved.push(request.tool);
    return true;
  });
  const code = `image(await tools.call("mcp", {server:"playwright", action:"call", tool:"browser_take_screenshot",
      arguments:{clip:{x:0,y:0,width:16,height:8}}}));
    await tools.call("mcp", {server:"playwright", action:"call", tool:"browser_run_code_unsafe",
      arguments:{code:JSON.stringify({paths:[], workspace:"script.txt"})}});`;
  let turns = 0;
  const app = await createApplication({cwd, config, extensions, resourceOptions: {home: cwd, boundary: cwd},
    authPath: join(cwd, 'auth.json'), provider: {async respond(request) {
      if (++turns === 1) return {stop: 'tools', message: {role: 'assistant', text: '',
        toolCalls: [{id: 'crop', name: 'Script', arguments: JSON.stringify({description: 'Inspect a crop', code})}]}};
      const result = request.messages.find(message => message.role === 'tool' && message.callId === 'crop');
      assert.ok(result?.role === 'tool');
      assert.equal(result.isError, false, result.text);
      assert.equal(result.images?.length, 1);
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.\n\n' + synopsisBlock({title: 'Crop verified', summary: 'Saved script.txt.'})}};
    }}});
  try {
    const handle = app.ensemble.dispatch('logox', 'Inspect a crop.');
    await handle.done;
    assert.deepEqual(approved, ['list', 'browser_take_screenshot', 'browser_run_code_unsafe'], 'authorize the cold catalog once and every operation individually');
    const result = (await app.journal.load(app.sessionId, 'logox')).find(item => item.role === 'tool')?.message;
    assert.ok(result?.role === 'tool');
    assert.deepEqual(result.changedFiles, ['script.txt'], result.text);
    assert.equal(app.store.getSnapshot().activities.find(item => item.activityId === handle.activityId)?.status, 'completed');
  } finally {await app.close(); await extensions.close(); await f.cleanup();}
});

test('MCP images reach the next model request through the application', async () => {
  const f = await fixture('image');
  const config = await loadConfig(f.cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072},
    mcp: {playwright: false, servers: {fixture: f.config}}}, {}, f.cwd, f.cwd);
  const extensions = new ProjectExtensions(f.cwd, config, {home: f.cwd, boundary: f.cwd}, async () => true);
  let turns = 0;
  const app = await createApplication({cwd: f.cwd, config, extensions, resourceOptions: {home: f.cwd, boundary: f.cwd},
    authPath: join(f.cwd, 'auth.json'), provider: {async respond(request) {
      if (++turns === 1) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [invoke({value: 1})]}};
      const result = request.messages.find(message => message.role === 'tool' && message.callId === 'c');
      assert.ok(result?.role === 'tool');
      assert.equal(result.isError, false, result.text);
      assert.equal(result.images?.length, 1);
      assert.equal(result.images[0]!.mimeType, 'image/png');
      assert.equal(Buffer.from(result.images[0]!.data, 'base64').subarray(1, 4).toString(), 'PNG');
      return {stop: 'complete', message: {role: 'assistant', text: 'Screenshot received.\n\n' + synopsisBlock({title: 'Screenshot verified', summary: 'Round outcome.'})}};
    }}});
  try {
    const handle = app.ensemble.dispatch('logox', 'Inspect the screenshot.');
    await handle.done;
    assert.equal(turns, 2);
    assert.equal(app.store.getSnapshot().activities.find(item => item.activityId === handle.activityId)?.status, 'completed');
  } finally {await app.close(); await extensions.close(); await f.cleanup();}
});

test('Playwright is a lazy local default and can be disabled or explicitly overridden', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-browser-config-'));
  try {
    for (const [mcp, expected] of [[{}, true], [{playwright: false}, false],
      [{servers: {playwright: {command: process.execPath, args: ['custom-browser.mjs'], enabled: false}}}, true]] as const) {
      const config = await loadConfig(cwd, {permissions: {mode: 'default'}, mcp}, {}, cwd, cwd);
      const extensions = new ProjectExtensions(cwd, config, {home: cwd, boundary: cwd});
      try {
        const server = extensions.mcp.servers.playwright;
        assert.equal(!!server, expected);
        if ('servers' in mcp) {
          assert.equal(server?.enabled, false);
          assert.deepEqual(server?.args, ['custom-browser.mjs']);
        } else if (expected) {
          assert.equal(server?.command, process.execPath);
          assert.ok(server?.args[0]?.endsWith('cli.js'));
          assert.ok(server?.args.includes('--isolated'));
          assert.ok(server?.args.includes('--headless'));
          assert.equal(extensions.mcp.status().find(item => item.name === 'playwright')?.state, 'stopped');
        }
      } finally {await extensions.close();}
    }
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('MCP 同 $id 按工具和服务隔离，目录刷新释放旧校验并应用新约束及本地 $ref', async () => {
  for (const mode of ['schema-id-07', 'schema-id-2020']) {
    const first = await fixture(mode), second = await fixture('schema-id-other');
    let approvals = 0;
    const mcp = new Mcp(first.cwd, {first: first.config, second: second.config}, async request => {if (request.action !== 'list') approvals++; return true;});
    const invokeAt = (server: string, tool: string, value: string) => call({server, action: 'call', tool, arguments: {value}});
    const refresh = () => mcp.execute(call({server: 'first', action: 'list'}), context());
    try {
      assert.deepEqual(await mcp.execute(invokeAt('first', 'echo', 'old'), context()), {text: 'echo:old', isError: false});
      assert.deepEqual(await mcp.execute(invokeAt('first', 'choice', 'choice'), context()), {text: 'echo:choice', isError: false});
      assert.deepEqual(await mcp.execute(invokeAt('second', 'echo', 'other'), context()), {text: 'echo:other', isError: false});
      assert.equal((await mcp.execute(invokeAt('second', 'echo', 'old'), context())).isError, true);
      for (let iteration = 0; iteration < 3; iteration++) {
        assert.equal((await refresh()).isError, false);
        const before = approvals;
        assert.match((await mcp.execute(invokeAt('first', 'echo', 'old'), context())).text, /do not satisfy the full schema/);
        assert.equal(approvals, before);
        assert.deepEqual(await mcp.execute(invokeAt('first', 'echo', 'new'), context()), {text: 'echo:new', isError: false});
      }
      assert.equal(approvals, 6);
      assert.equal((await first.events()).filter(event => event.method === 'tools/call').length, 5);
      assert.equal((await second.events()).filter(event => event.method === 'tools/call').length, 1);
    } finally {await mcp.close(); await Promise.all([first.cleanup(), second.cleanup()]);}
  }
});

test('MCP 2020 schema 的 oneOf/const 生效，不只按目录类型校验', async () => {
  const f = await fixture(); let approvals = 0;
  const mcp = new Mcp(f.cwd, {fixture: f.config}, async request => {if (request.action !== 'list') approvals++; return true;});
  try {
    for (const value of ['no', 2]) assert.equal((await mcp.execute(call({server: 'fixture', action: 'call', tool: 'choice', arguments: {value}}), context())).isError, true);
    assert.equal(approvals, 0);
    assert.equal((await mcp.execute(call({server: 'fixture', action: 'call', tool: 'choice', arguments: {value: 'yes'}}), context())).text, 'echo:yes');
    assert.equal(approvals, 1);
  } finally {await mcp.close(); await f.cleanup();}
});
test('MCP 取消、超时、坏消息回收进程，下一次调用重新连接', async () => {
  for (const mode of ['cancel', 'timeout', 'bad'] as const) {
    const f = await fixture('normal', mode === 'timeout' ? 0.1 : 2);
    const mcp = new Mcp(f.cwd, {fixture: f.config}, async () => true);
    try {
      const controller = new AbortController();
      const operation = mcp.execute(invoke({value: 1, mode: mode === 'bad' ? 'bad' : 'wait'}), context(controller.signal));
      await waitForCall(f);
      if (mode === 'cancel') controller.abort();
      const result = await operation; assert.equal(result.isError, true); assert.match(result.text, /cancelled|timed out|invalid|malformed/i);
      const pid = (await f.events())[0]?.pid; assert.ok(pid); assert.throws(() => process.kill(pid, 0));
      assert.equal((await mcp.execute(invoke({value: 1}), context())).isError, false);
    } finally {await mcp.close(); await f.cleanup();}
  }
});
test('MCP 启动取消、并行惰性连接、坏初始化、分页重复与不支持 transport', async () => {
  for (const mode of ['wait-init', 'bad-init', 'repeat-page', 'normal']) {
    const f = await fixture(mode); const client = new McpClient(f.config, f.cwd);
    try {
      const controller = new AbortController();
      const first = client.request('tools/list', {}, controller.signal);
      if (mode === 'wait-init') {await delay(80); controller.abort(); await assert.rejects(first, /cancelled/);}
      else if (mode === 'bad-init') await assert.rejects(first, /malformed message/);
      else if (mode === 'normal') {
        const second = client.request('tools/list', {}, controller.signal); await Promise.all([first, second]);
        assert.equal((await f.events()).filter(event => event.pid).length, 1);
      } else {
        await first;
        const mcp = new Mcp(f.cwd, {fixture: f.config});
        try {assert.match((await mcp.execute(call({server: 'fixture', action: 'list'}), context())).text, /Duplicate MCP pagination cursor/);}
        finally {await mcp.close();}
      }
    } finally {await Promise.all([client.close(), client.close()]); await f.cleanup();}
  }
  const f = await fixture();
  for (const config of [{...f.config, transport: 'http' as const}, {...f.config, command: join(f.cwd, 'missing.exe')}]) {
    const client = new McpClient(config, f.cwd);
    try {await assert.rejects(client.request('tools/list', {}, new AbortController().signal), /stdio|failed to start/);}
    finally {await client.close();}
  }
  await f.cleanup();
});
test('Application MCP 经真实交互审批与 Agent 落账，拒绝后能继续完成', async () => {
  const f = await fixture(); let turns = 0;
  const entries = ['session_start', 'post_tool_use', 'pre_compact', 'notification', 'stop'].map(event => ({event, command: process.execPath,
    args: ['-e', "process.stdin.on('data', d => process.stdout.write(d))"]}));
  const config = await loadConfig(f.cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}, mcp: {servers: {fixture: f.config}},
    hooks: {enabled: true, entries}}, {}, f.cwd, f.cwd);
  const app = await createApplication({cwd: f.cwd, config, resourceOptions: {home: f.cwd, boundary: f.cwd}, authPath: join(f.cwd, 'auth.json'),
    provider: {async respond(request) {
      if (++turns === 1) {assert.ok(request.tools.some(tool => tool.name === 'mcp')); return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [invoke({value: 1})]}};}
      assert.ok(request.messages.some(message => message.role === 'tool' && message.isError));
      return {stop: 'complete', message: {role: 'assistant', text: '已按拒绝保留结果'}};
    }}});
  try {
    const handle = app.ensemble.dispatch('logox', '调用合成工具');
    await waitForSnapshot(app.store, state => state.interactions.some(item => item.status === 'pending'));
    const permission = app.store.interactions.list().find(item => item.status === 'pending')!;
    assert.equal(permission.kind, 'permission');
    app.store.interactions.respond(answerEnvelope(permission, {kind: 'permission', decision: 'deny'})); await handle.done;
    assert.equal(app.store.getSnapshot().activities.find(item => item.activityId === handle.activityId)?.status, 'completed');
    assert.ok(!(await f.events()).some(event => event.method === 'tools/call'));
    assert.ok((await app.journal.load(app.sessionId, 'logox')).some(item => item.message?.role === 'tool' && item.message.isError));
    await app.submit('/compact'); await app.extensions.hooks.drain();
    const history = app.extensions.hooks.history();
    for (const event of ['session_start', 'post_tool_use', 'pre_compact', 'notification', 'stop']) assert.ok(history.some(item => item.event === event && item.ok));
    const payload = JSON.parse(history.find(item => item.event === 'post_tool_use')!.output) as Record<string, unknown>;
    assert.equal(payload.tool, 'mcp'); assert.equal(payload.ok, false); assert.equal(payload.arguments, undefined);
    assert.equal(payload.text, undefined);
  } finally {await app.close(); await f.cleanup();}
});
test('外层项目扩展跨会话保留 MCP 连接，最终关闭才回收', async () => {
  const f = await fixture();
  try {
    const config = await loadConfig(f.cwd, {permissions: {mode: 'default'}, mcp: {servers: {fixture: f.config}}}, {}, f.cwd, f.cwd);
    const extensions = new ProjectExtensions(f.cwd, config, {home: f.cwd, boundary: f.cwd}, async () => true);
    await extensions.initialize();
    const first = await createApplication({cwd: f.cwd, config, extensions, resourceOptions: {home: f.cwd, boundary: f.cwd}, authPath: join(f.cwd, 'auth.json')});
    await extensions.mcp.execute(invoke({value: 1}), context()); await first.close();
    assert.equal(extensions.mcp.status()[0]?.state, 'connected');
    const second = await createApplication({cwd: f.cwd, config, extensions, resourceOptions: {home: f.cwd, boundary: f.cwd}, authPath: join(f.cwd, 'auth.json')});
    assert.equal((await extensions.mcp.execute(invoke({value: 2}), context())).text, 'echo:2');
    assert.equal((await f.events()).filter(item => item.pid).length, 1); await second.close();
    await extensions.close(); assert.equal(extensions.mcp.status()[0]?.state, 'closed');
  } finally {await f.cleanup();}
});
test('hooks and MCP exclude the UI default and respect MCP environment overrides', async t => {
  const original = process.env;
  t.after(() => {process.env = original;});
  process.env = {...original};
  delete process.env.NODE_ENV;
  setUiNodeEnv();
  const f = await fixture();
  t.after(f.cleanup);
  const hooks = new Hooks(f.cwd, hooksSchema.parse({enabled: true, entries: [{event: 'stop', command: process.execPath,
    args: ['-e', 'console.log(process.env.LOGOX_EVENT, process.env.NODE_ENV ?? "unset")']}]}));
  try {
    hooks.emit('stop', {});
    await hooks.drain();
    assert.equal(hooks.history()[0]?.output.trim(), 'stop unset');
  } finally {await hooks.close();}
  for (const value of [undefined, 'test']) {
    const check = 'import assert from "node:assert/strict"; assert.equal(process.env.NODE_ENV, ' + JSON.stringify(value) + ')';
    const client = new McpClient({...f.config, env: value ? {NODE_ENV: value} : {},
      args: ['--import', 'data:text/javascript,' + encodeURIComponent(check), ...f.config.args]}, f.cwd);
    try {await client.request('tools/list', {}, new AbortController().signal);}
    finally {await client.close();}
  }
  assert.equal(process.env.NODE_ENV, 'production');
});

test('观察 hooks 接收 JSON、筛选工具、限制输出与历史；非零退出不阻止任务', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-hooks-')), diagnostics: string[] = [];
  const config = hooksSchema.parse({enabled: true, entries: [
    {event: 'post_tool_use', tool: 'read', command: process.execPath, args: ['-e', "process.stdin.on('data', d => process.stdout.write(d));"]},
    {event: 'stop', command: process.execPath, args: ['-e', "console.log('x'.repeat(20000));process.exitCode=3"]},
  ]});
  const hooks = new Hooks(cwd, config, text => diagnostics.push(text));
  try {
    hooks.emit('post_tool_use', {tool: 'write'}); await hooks.drain(); assert.equal(hooks.history().length, 0);
    hooks.emit('post_tool_use', {tool: 'read', ok: true}); await hooks.drain();
    assert.equal(JSON.parse(hooks.history()[0]!.output).event, 'post_tool_use');
    const execute = observeTasks(hooks, async () => {throw new Error('合成失败');});
    await assert.rejects(execute('x', context()), /合成失败/); await hooks.drain();
    assert.equal(hooks.history()[1]?.ok, false); assert.equal(hooks.history()[1]?.output.length, 8192);
    assert.match(diagnostics[0]!, /exit code 3/);
  } finally {await hooks.close(); await rm(cwd, {recursive: true, force: true});}
});
test('hooks 超时与关闭等待子进程回收，失败可诊断', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-hooks-stop-'));
  try {
    for (const close of [false, true]) {
      const hooks = new Hooks(cwd, hooksSchema.parse({enabled: true, timeout_s: close ? 5 : 0.1, entries: [
        {event: 'notification', command: process.execPath, args: ['-e', "console.log(process.pid);setInterval(() => {},1000)"]},
      ]}));
      hooks.emit('notification', {source: 'synthetic'});
      if (close) {await delay(80); await hooks.close();} else await hooks.drain();
      const result = hooks.history()[0]!; assert.equal(result.ok, false); assert.equal(result.reason, close ? 'cancelled' : 'timed out');
      const pid = Number(result.output.trim()); assert.ok(pid); assert.throws(() => process.kill(pid, 0)); await hooks.close();
    }
    const hooks = new Hooks(cwd, hooksSchema.parse({enabled: true, entries: [{event: 'stop', command: join(cwd, 'missing.exe'), args: ['--version']}]}));
    hooks.emit('stop', {ok: true}); await hooks.drain(); assert.equal(hooks.history()[0]?.reason, 'failed to start'); await hooks.close();
  } finally {await rm(cwd, {recursive: true, force: true});}
});
test('用户与项目目录 hooks 发现、Shell 命令兼容与 notification 明确触发', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-hooks-discovery-')), home = join(cwd, 'home');
  try {
    for (const directory of [join(cwd, '.logox', 'hooks'), join(home, '.logox', 'hooks')]) {
      await mkdir(directory, {recursive: true}); await writeFile(join(directory, 'session_start.mjs'), "process.stdin.on('data', d => console.log(JSON.parse(d).event))");
    }
    const hooks = new Hooks(cwd, hooksSchema.parse({enabled: true, entries: [{event: 'notification', command: 'echo synthetic-notice'}]}), () => {}, home);
    await hooks.initialize(); hooks.emit('session_start', {session_id: 'synthetic'}); await hooks.drain();
    assert.equal(hooks.history().length, 2); assert.ok(hooks.history().every(item => item.ok && item.output.includes('session_start')));
    hooks.emit('notification', {session_id: 'synthetic'}); await hooks.drain();
    assert.ok(hooks.history()[2]?.output.includes('synthetic-notice')); await hooks.close();
  } finally {await rm(cwd, {recursive: true, force: true});}
});
