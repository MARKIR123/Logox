import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {getActorScratchpadDir} from '../src/kernel/scratchpad.js';
import {loadConfig} from '../src/config/config.js';
import {ProjectExtensions} from '../src/extensions/runtime.js';
import {navigatesToSvg, playwrightServer, scratchOutputArguments, withOutputDir} from '../src/extensions/playwright.js';
import type {ActorContext} from '../src/actors/ensemble.js';

const enabled = process.env.LOGOX_BROWSER_TEST === '1';

test('local Playwright preserves page state and returns screenshots while offline', {skip: !enabled, timeout: 120_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-playwright-'));
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<!doctype html><html><head><title>Offline browser verification</title></head><body>' +
      '<h1>Local verification</h1><button onclick="const s=document.getElementById(\'status\');s.textContent=s.textContent===\'Running\'?\'Paused\':\'Running\'">START</button>' +
      '<p id="status" role="status">Running</p></body></html>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = await loadConfig(cwd, {}, {}, cwd, cwd);
  const browser = playwrightServer(cwd);
  config.mcp.servers.playwright = {...browser, args: [...browser.args, '--caps', 'network']};
  const extensions = new ProjectExtensions(cwd, config, {home: cwd, boundary: cwd}, async () => true);
  const context: ActorContext = {sessionId: 'browser-test', activityId: 'verify', ownerId: 'logox', history: [],
    signal: new AbortController().signal, report() {}, say() {}, record: async () => {},
    permission: async () => false, ask: async () => ({status: 'cancelled', reason: 'test'})};
  const invoke = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await extensions.mcp.execute({id: tool, name: 'mcp', arguments: JSON.stringify({
      server: 'playwright', action: 'call', tool, arguments: args,
    })}, context);
    assert.equal(result.isError, false, result.text);
    return result;
  };
  const startRef = (text: string) => {
    const match = /button "START"[^\n]*\[ref=([^\]]+)\]/.exec(text);
    assert.ok(match, text);
    return match[1]!;
  };
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    await invoke('browser_navigate', {url: `http://127.0.0.1:${address.port}`});
    const page = await invoke('browser_snapshot');
    assert.match(page.text, /Running/);
    await invoke('browser_network_state_set', {state: 'offline'});
    await invoke('browser_click', {element: 'START', target: startRef(page.text)});
    const paused = await invoke('browser_snapshot');
    assert.match(paused.text, /Paused/);
    const shot = await invoke('browser_take_screenshot', {type: 'png', scale: 'css'});
    assert.equal(shot.images?.length, 1);
    assert.equal(shot.images[0]!.mimeType, 'image/png');
    const png = Buffer.from(shot.images[0]!.data, 'base64');
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.ok(png.length > 100);
    const output = getActorScratchpadDir(cwd, context.sessionId, context.ownerId);
    assert.ok(shot.images[0]!.path?.startsWith(output), shot.text);
    const crop = await invoke('browser_take_screenshot', {clip: {x: 0, y: 2, width: 80, height: 40}});
    assert.equal(crop.images?.length, 1);
    const region = Buffer.from(crop.images[0]!.data, 'base64');
    assert.deepEqual([region.readUInt32BE(16), region.readUInt32BE(20)], [80, 40]);
    const named = await invoke('browser_take_screenshot', {filename: 'file (1).webp'});
    assert.equal(named.images?.[0]?.path, join(output, 'file (1).webp'));
    assert.equal(named.images?.[0]?.mimeType, 'image/webp');
    const paths = ['z.png', 'a.png'].map(name => join(output, name));
    const saved = await invoke('browser_run_code_unsafe', {
      code: `async page => { for (const path of ${JSON.stringify(paths)}) await page.screenshot({path}); return 'saved'; }`,
    });
    assert.match(saved.text, /saved/);
    assert.deepEqual(saved.images?.map(image => image.path), paths);
    const state = await invoke('browser_snapshot');
    await invoke('browser_click', {element: 'START', target: startRef(state.text)});
    const resumed = await invoke('browser_snapshot');
    assert.match(resumed.text, /Running/);
    await invoke('browser_close');
    const screenshots = (await readdir(output)).filter(file => file.endsWith('.png'));
    assert.ok(screenshots.length);
    console.log('Browser evidence: ' + join(output, screenshots[0]!));
  } finally {
    await extensions.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, {recursive: true, force: true});
  }
});

test('local Playwright launch allows file URLs and keeps an isolated headless profile', () => {
  const args = playwrightServer(tmpdir()).args;
  for (const flag of ['--headless', '--isolated', '--allow-unrestricted-file-access']) assert.ok(args.includes(flag), flag);
});

test('relative screenshot filenames are redirected into the actor scratchpad, absolute ones are kept', () => {
  const scratch = join(tmpdir(), 'actor-dir');
  assert.equal(scratchOutputArguments({filename: 'shot.png'}, scratch)['filename'], join(scratch, 'shot.png'));
  assert.equal(scratchOutputArguments({filename: '../../x/./shot.png'}, scratch)['filename'], join(scratch, 'x', 'shot.png'));
  const absolute = {filename: join(tmpdir(), 'abs.png')};
  assert.equal(scratchOutputArguments(absolute, scratch), absolute);
  const none = {fullPage: true};
  assert.equal(scratchOutputArguments(none, scratch), none);
  assert.deepEqual(withOutputDir(['a', '--output-dir', 'old', 'b'], 'new'), ['a', '--output-dir', 'new', 'b']);
});

test('local Playwright opens file URLs from the workspace and scratchpad', {skip: !enabled, timeout: 120_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-playwright-file-'));
  const page = join(cwd, 'page.html');
  await writeFile(page, '<!doctype html><title>File page</title><h1>File URL works</h1>');
  const config = await loadConfig(cwd, {}, {}, cwd, cwd);
  config.mcp.servers.playwright = playwrightServer(cwd);
  const extensions = new ProjectExtensions(cwd, config, {home: cwd, boundary: cwd}, async () => true);
  const context: ActorContext = {sessionId: 'browser-file', activityId: 'verify', ownerId: 'logox', history: [],
    signal: new AbortController().signal, report() {}, say() {}, record: async () => {},
    permission: async () => false, ask: async () => ({status: 'cancelled', reason: 'test'})};
  try {
    const result = await extensions.mcp.execute({id: 'nav', name: 'mcp', arguments: JSON.stringify({
      server: 'playwright', action: 'call', tool: 'browser_navigate', arguments: {url: pathToFileURL(page).href},
    })}, context);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /File URL works|File page/);
  } finally {
    await extensions.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('navigating straight to a standalone SVG is recognised (its MCP page snapshot hangs), an HTML page is not', () => {
  assert.equal(navigatesToSvg('browser_navigate', {url: 'http://127.0.0.1:8766/pelican-scene.svg'}), true);
  assert.equal(navigatesToSvg('browser_navigate', {url: 'file:///G:/a/B.SVG?v=2#top'}), true);
  assert.equal(navigatesToSvg('browser_navigate', {url: 'http://127.0.0.1:8766/'}), false);
  assert.equal(navigatesToSvg('browser_navigate', {url: 'http://127.0.0.1:8766/svg-viewer.html'}), false);
  assert.equal(navigatesToSvg('browser_take_screenshot', {url: 'x.svg'}), false);
});
