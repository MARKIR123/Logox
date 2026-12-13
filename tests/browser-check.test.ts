import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {BROWSER_CHECK, browserCheckPlan, browserCheckReport, browserCheckSchema} from '../src/extensions/browser-check.js';
import {browserRow} from '../src/extensions/browser-ui.js';
import {Mcp} from '../src/extensions/mcp.js';
import {playwrightServer} from '../src/extensions/playwright.js';
import {browserAction} from '../src/tui/timeline/tool-groups.js';
import type {ActorContext} from '../src/actors/ensemble.js';

const scratch = join(tmpdir(), 'scratch-check');

test('BrowserCheck arguments: up to six states, width and height together, clip or fullPage', () => {
  assert.ok(browserCheckSchema.safeParse({url: 'file:///a.html'}).success);
  assert.ok(browserCheckSchema.safeParse({url: 'file:///a.html', states: Array.from({length: 6}, () => ({atMs: 0}))}).success);
  assert.equal(browserCheckSchema.safeParse({url: 'file:///a.html', states: Array.from({length: 7}, () => ({atMs: 0}))}).success, false);
  assert.equal(browserCheckSchema.safeParse({url: 'file:///a.html', states: [{width: 800}]}).success, false);
  assert.equal(browserCheckSchema.safeParse({url: 'file:///a.html', clip: {x: 0, y: 0, width: 10, height: 10}, fullPage: true}).success, false);
  assert.equal(browserCheckSchema.safeParse({url: 'file:///a.html', extra: 1}).success, false);
});

test('BrowserCheck plan: arguments enter the script as JSON data only; the sheet mode keeps full-size shots in a subfolder', () => {
  const hostile = "'); require('child_process').exec('calc'); ('";
  const plan = browserCheckPlan({url: 'file:///a.html', evaluate: '() => 1', states: [{width: 800, height: 600, atMs: 500, label: hostile}, {media: 'dark'}]}, scratch, 'abc');
  const spec = JSON.parse(/const spec = (.*);\n/.exec(plan.code)![1]!);
  assert.equal(spec.states[0].label, hostile, 'the label round-trips as data');
  assert.equal(spec.states[1].label, 'dark', 'an unnamed state is named by what it sets');
  assert.deepEqual(spec.states.map((state: {shot: string}) => state.shot), [join(scratch, 'check-abc', '1.png'), join(scratch, 'check-abc', '2.png')]);
  assert.equal(plan.sheet, join(scratch, 'check-abc-sheet.png'));
  const each = browserCheckPlan({url: 'file:///a.html', screenshot: 'each'}, scratch, 'abc');
  assert.equal(each.sheet, undefined);
  assert.equal(JSON.parse(/const spec = (.*);\n/.exec(each.code)![1]!).states[0].shot, join(scratch, 'check-abc-1.png'), 'each: every shot comes back as an image');
  const none = JSON.parse(/const spec = (.*);\n/.exec(browserCheckPlan({url: 'file:///a.html', screenshot: 'none'}, scratch, 'abc').code)![1]!);
  assert.equal(none.states[0].shot, null);
  assert.equal(none.sheet, null);
});

test('BrowserCheck report: one line per state, an unverified time says so, console errors and the sheet path follow', () => {
  const outcome = {url: 'file:///a.html', prepared: null, errors: ['boom'], sheet: 'C:/s/check-sheet.png', states: [
    {label: '800×600 0ms', viewport: '800×600', seek: 'animations 2', value: '{"x":1}', shot: 'C:/s/1.png'},
    {label: 'mid', viewport: '800×600', seek: 'none', error: 'bad', shot: null}]};
  assert.equal(browserCheckReport('### Result\n' + JSON.stringify(JSON.stringify(outcome))), [
    'Checked file:///a.html · 2 states · console 1 error',
    '1. 800×600 0ms · viewport 800×600 · seek animations 2 · value {"x":1} · shot C:/s/1.png',
    '2. mid · viewport 800×600 · seek none (time unverified) · evaluate failed: bad',
    'console error: boom',
    'Sheet: C:/s/check-sheet.png (states in order, left to right)'].join('\n'));
  assert.equal(browserCheckReport('### Error\nfailed'), undefined, 'anything else keeps the server text');
});

test('BrowserCheck is offered only beside a playwright server and reads as a browser row', () => {
  assert.deepEqual(new Mcp(tmpdir(), {playwright: playwrightServer(tmpdir())}).definitions().map(tool => tool.name), ['mcp', BROWSER_CHECK]);
  assert.deepEqual(new Mcp(tmpdir(), {}).definitions(), []);
  const call = {id: 'c', name: BROWSER_CHECK, arguments: JSON.stringify({url: 'file:///G:/p/page.html', states: [{atMs: 0}, {atMs: 500}]})};
  const action = browserAction(call)!;
  assert.equal(action.action, 'check');
  const row = browserRow(action.action, action.args, 'Checked file:///G:/p/page.html · 2 states · console 1 error\n1. a\nconsole error: x', '#ffffff');
  assert.match(row.title, /^Checked file:\/\/\/G:\/p\/page\.html · 2 states · 1 console error$/);
});

test('BrowserCheck runs every state in one browser call (real browser)', {skip: process.env.LOGOX_BROWSER_TEST !== '1', timeout: 120_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-check-'));
  const page = join(cwd, 'page.html');
  await writeFile(page, '<!doctype html><style>#b{position:absolute;left:0;width:60px;height:60px;background:red;animation:m 2s linear infinite}' +
    '@keyframes m{to{left:740px}}</style><div id="b"></div><script>console.error("demo")</script>');
  const mcp = new Mcp(cwd, {playwright: playwrightServer(cwd)}, async () => true);
  const context = {sessionId: 'check-test', activityId: 'a', ownerId: 'techne', history: [], signal: new AbortController().signal,
    report() {}, say() {}, record: async () => {}, permission: async () => true, ask: async () => ({status: 'cancelled', reason: 'test'})} as unknown as ActorContext;
  try {
    const result = await mcp.execute({id: 'c', name: BROWSER_CHECK, arguments: JSON.stringify({url: pathToFileURL(page).href,
      states: [{width: 800, height: 400, atMs: 0}, {width: 800, height: 400, atMs: 1000}], evaluate: "() => document.getElementById('b').getBoundingClientRect().left"})}, context);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /· 2 states · console 1 error/);
    assert.match(result.text, /^1\. .*seek animations 1 · value 0 /m);
    assert.match(result.text, /^2\. .*seek animations 1 · value 370 /m, 'seeked to the middle of the animation');
    assert.equal(result.images?.length, 1, 'one sheet image');
  } finally {
    await mcp.close();
    await rm(cwd, {recursive: true, force: true});
  }
});
