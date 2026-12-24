import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {act} from 'react';
import stringWidth from 'string-width';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {ApplicationStage} from '../src/tui/application.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {finalizingProvider} from './runtime-fixture.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
const original = 'Compare [Image #1] with [Image #1]';
const attachments = [{start: original.lastIndexOf('['), number: 1}];

async function mount(t: TestContext, reply = 'Done', columns = 120) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'message-actions-')));
  const cleanup: Array<() => Promise<void>> = [() => rm(cwd, {recursive: true, force: true, maxRetries: 5})];
  t.after(async () => {for (const dispose of cleanup.reverse()) await dispose();});
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const requests: number[] = [];
  const provider = finalizingProvider({async respond(request) {
    if (request.tools.length) requests.push(request.messages.findLast(m => m.role === 'user')?.images?.length ?? 0);
    return {stop: 'complete', message: {role: 'assistant', text: reply}};
  }});
  const app = await createTerminalApplication({cwd, config, provider, sessionId: 'first', resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  cleanup.push(() => app.close());
  const dir = app.ensemble.deliveries.pastedImages!;
  await mkdir(dir, {recursive: true}); await writeFile(join(dir, 'image-1.png'), 'image');
  const settled = (count: number) => waitFor(() => requests.length === count && !app.activeSession().ensemble.isBusy(), Boolean);
  for (const [index, text] of [original, 'later message'].entries()) {
    await app.submit(text, 'logox', {mode: 'queue', attachments: text === original ? attachments : []});
    await settled(index + 1);
  }
  const human = () => app.activeSession().store.getSnapshot().messages.filter(m => m.role === 'user' && m.inputKind === 'human');
  assert.deepEqual(human().map(m => m.text), [original, 'later message']);
  assert.deepEqual(requests, [1, 0]);
  const input = new Input(), output = new TerminalScreen();
  output.columns = columns; output.rows = 36;
  let ui!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    ui = renderTerminal(<ApplicationStage application={app}/>, {stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
  });
  cleanup.push(async () => {await act(async () => {ui.unmount();}); await ui.waitUntilExit(); input.destroy(); output.destroy();});
  await ui.waitUntilRenderFlush();
  const press = async (key: string) => {await act(async () => {input.write(key);}); await ui.waitUntilRenderFlush();};
  // Light on the page is drawn as half cells; to a reader they are blank.
  const screen = () => output.lines.join('\n').replaceAll('▄', ' ');
  const composer = () => output.lines.findLast(line => line.trimStart().startsWith('❯')) ?? '';
  const until = (label: string, check: () => boolean) => waitFor(async () => {
    await act(async () => {await delay(20);}); await ui.waitUntilRenderFlush(); return screen().split('\n').filter(line => /Compare|later message|Rewind|clear|draft|↶|❯/i.test(line)).join('\n');
  }, check, {timeoutMs: 3000, intervalMs: 0, label});
  const point = (text: string) => {
    const row = output.lines.findIndex(line => line.includes(text));
    assert.ok(row >= 0, screen());
    const line = output.lines[row]!;
    return `${stringWidth(line.slice(0, line.indexOf(text))) + 1};${row + 1}`;
  };
  const rewind = async () => {
    await press(`\x1b[<35;${point('Compare')}M`);
    await until('hover exposes rewind', () => screen().includes('↶'));
    const icon = point('↶');
    await press(`\x1b[<0;${icon}M`); await press(`\x1b[<0;${icon}m`);
  };
  const move = (text: string) => press(`\x1b[<35;${point(text)}M`);
  return {rewind, press, until, screen, composer, human, requests, settled, input, move, point};
}

test('message rewind cancels cleanly, then restores only the selected text and real image without sending', async t => {
  const f = await mount(t);
  const preview = async () => {await f.rewind(); await f.until('rewind preview', () => f.screen().includes('Rewind'));};
  await preview(); await f.press('\x1b');
  await f.until('preview dismissed', () => !f.screen().includes('Rewind'));
  assert.deepEqual(f.human().map(m => m.text), [original, 'later message']);
  assert.ok(!f.composer().includes('Compare'));
  await preview(); await f.press('\r');
  await f.until('draft restored', () => f.composer().includes(original));
  assert.deepEqual(f.human(), []); assert.deepEqual(f.requests, [1, 0]);
  // Only a second, explicit Enter sends the draft. Identical typed labels must not become attachments.
  await act(async () => {
    f.input.write('\r');
    await f.settled(3);
  });
  assert.deepEqual(f.human().map(m => [m.text, m.attachments]), [[original, attachments]]);
  assert.deepEqual(f.requests, [1, 0, 1]);
});

test('a label borrows clock cells, not another row; moving from the body to the icon keeps it fixed', async t => {
  const f = await mount(t, 'Done', 38);
  const header = () => f.screen().split('\n').find(s => s.includes('↶'))!;
  await f.move('later message'); await f.until('hover', () => !!header());
  assert.match(header(), /\d\d:\d\d.*⧉.*❝.*↶/);
  const icon = f.point('↶');
  await f.move('↶'); await f.until('label', () => header()?.includes('Rewind'));
  assert.doesNotMatch(header(), /\d\d:\d\d/);
  assert.equal(f.point('↶'), icon);
  await f.move('later message'); await f.until('clock restored', () => /\d\d:\d\d/.test(header()));
  assert.equal(f.point('↶'), icon);
  await f.rewind(); await f.until('preview', () => f.screen().includes('Enter Confirm'));
  assert.match(f.screen(), /2 activities · 0 files/);
  assert.match(f.screen(), /Shell\/MCP effects stay/);
  const cancel = f.point('Esc Cancel');
  await f.press('\x1b[<0;' + cancel + 'M'); await f.press('\x1b[<0;' + cancel + 'm');
  await f.until('cancel via pointer', () => !f.screen().includes('Enter Confirm'));
  assert.equal(f.human().length, 2);
});

test('Alt+M selects the completed answer or its code block; quoting appends and never submits', async t => {
  const f = await mount(t, 'A short example\n\n```ts\nconst answer = 42;\n```');
  await f.press('my draft');
  await f.press('\x1bm');
  await f.until('keyboard Copy', () => f.screen().includes('Copy ⧉  ❝'));
  await f.press('\x1b[A');
  await f.until('focus code', () => /ts +Copy ⧉ *\n +const answer = 42;/.test(f.screen()));
  await f.press('\x1b[B'); await f.press('\x1b[C');
  await f.until('focus Quote', () => f.screen().includes('Quote ⧉  ❝'));
  await f.press('\r');
  // The compact input shows only the tail of a long draft. Check the actual text on explicit submit.
  await f.until('quote in composer', () => f.screen().includes('> const answer = 42;'));
  assert.deepEqual(f.requests, [1, 0]);
  await act(async () => {f.input.write('\r'); await f.settled(3);});
  const sent = f.human().at(-1)!.text;
  assert.match(sent, /^my draft\n\n> \[Logox.*\]\n> A short example/);
  assert.match(sent, /> const answer = 42;/);
  assert.doesNotMatch(sent, /Synopsis|⧉|❝/);
});

test('message rewind asks to clear a draft instead of opening the preview or replacing input', async t => {
  const f = await mount(t);
  await f.press('unfinished draft'); await f.rewind();
  await f.until('clear draft notice', () => /clear.*(?:draft|input)/i.test(f.screen()));
  assert.doesNotMatch(f.screen(), /Rewind/);
  assert.match(f.composer(), /unfinished draft/);
  assert.deepEqual(f.human().map(m => m.text), [original, 'later message']);
  assert.deepEqual(f.requests, [1, 0]);
});
