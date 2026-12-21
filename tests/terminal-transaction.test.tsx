import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {perf} from '../src/runtime/perf.js';
import {setTimeout as delay} from 'node:timers/promises';
import {RuntimeStore} from '../src/runtime/store.js';
import {App} from '../src/tui/app.js';
import {useContext} from 'react';
import {Text, useCursor, useInput, useStdin, useStdout} from 'ink';
import {reassertInput, useTerminalInput} from '../src/tui/terminal/terminal-input.js';
import {waitFor} from './wait-for.js';
import {copyToClipboard, osc52Clipboard, COPY_TOO_LARGE} from '../src/tui/terminal/clipboard.js';
import {renderTerminal, TerminalPlaneContext} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';

test('Windows child exits share one raw-mode restore and resume readable input without consuming keys', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const events: (boolean | string)[] = [];
  const input = {isTTY: true, setRawMode(raw: boolean) {events.push(raw); return this;},
    resume() {events.push('resume'); return this;}, read(size: number) {events.push('read ' + size);},
    readableLength: 1, emit(event: string) {events.push(event); return true;}} as NodeJS.ReadStream;
  const write = (text: string) => events.push(text);
  reassertInput(input, write, 'linux');
  const cancel = reassertInput(input, write, 'win32', true);
  t.mock.timers.tick(5);
  assert.equal(reassertInput(input, write, 'win32', true), cancel);
  assert.deepEqual(events, []);
  t.mock.timers.tick(11);
  assert.deepEqual(events, [false, true, '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?9001h', 'resume', 'read 0', 'readable']);
  events.length = 0;
  reassertInput(input, write, 'win32', true)?.();
  t.mock.timers.tick(20);
  assert.deepEqual(events, [], 'unmount cancels the pending restore');
});

test('OSC 52 bypasses the synchronized Ink output and rejects oversized UTF-8 selections', async () => {
  const output = new TerminalScreen(), input = new Input();
  let plane: React.ContextType<typeof TerminalPlaneContext> = null;
  function Capture() {plane = useContext(TerminalPlaneContext); return null;}
  const ui = renderTerminal(<Capture/>, {stdout: output, stdin: input, stderr: output, alternateScreen: true,
    interactive: true, patchConsole: false, exitOnCtrlC: false});
  try {
    await ui.waitUntilRenderFlush();
    assert.ok(plane);
    const notices: string[] = [];
    const ctx = {plane, stdout: new PassThrough(), flash: (text: string) => notices.push(text)};
    const start = output.text.length;
    assert.ok(copyToClipboard(ctx, 'hello'));
    assert.equal(copyToClipboard(ctx, '界'.repeat(35000)), false);
    assert.deepEqual(notices, [COPY_TOO_LARGE]);
    assert.equal(output.text.slice(start), osc52Clipboard('hello'));
  } finally {ui.unmount(); await ui.waitUntilExit(); input.destroy(); output.destroy();}
});

test('opt-in input diagnostics count keyboard, paste and wheel routing without input content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-input-')), log = join(root, 'perf.log');
  const before = process.env['LOGOX_PERF_FILE'], enabled = perf.active;
  t.after(async () => {
    perf.configure(false);
    if (before === undefined) delete process.env['LOGOX_PERF_FILE']; else process.env['LOGOX_PERF_FILE'] = before;
    perf.configure(enabled);
    await rm(root, {recursive: true, force: true});
  });
  process.env['LOGOX_PERF_FILE'] = log;
  perf.configure(true);
  const output = new TerminalScreen(), input = new Input();
  const ui = renderTerminal(<App projectRoot={root} stage store={new RuntimeStore()} sessionId="s" onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, patchConsole: false, exitOnCtrlC: false});
  try {
    await ui.waitUntilRenderFlush();
    input.write('\x1b[O\x1b[I');
    await waitFor(() => input.readableLength, n => n === 0, {label: 'focus reports consumed'});
    perf.flush();
    const afterFocus = await readFile(log, 'utf8');
    assert.doesNotMatch(afterFocus, /input_dropped/, 'focus reports consumed by focusFilter are not counted as dropped');
    input.write('\x1b[?62;4c');
    await waitFor(() => input.readableLength, n => n === 0, {label: 'probe reply stripped'});
    input.write('x\x1b[200~PRIVATE_MARKER\x1b[201~\x1b[<64;5;4M');
    await delay(90); await ui.waitUntilRenderFlush();
    assert.ok(output.lines.some(line => line.includes('xPRIVATE_MARKER')));
    perf.flush();
    const data = await readFile(log, 'utf8');
    assert.doesNotMatch(data, /PRIVATE_MARKER|64;5;4/);
    for (const name of ['input_read', 'input_dropped', 'input_key', 'input_paste', 'input_wheel']) assert.ok(data.includes(name), name);
  } finally {ui.unmount(); await ui.waitUntilExit(); input.destroy(); output.destroy();}
});

class Input extends PassThrough {
  isTTY = true;
  setRawMode() {return this;}
  ref() {return this;}
  unref() {return this;}
}

test('synchronized repaints keep the native caret without repeating its visibility command', async () => {
  const input = new Input(), output = new TerminalScreen();
  function Line({x, label}: {x: number | null; label: string}) {
    useCursor().setCursorPosition(x === null ? undefined : {x, y: 0});
    return <Text>{label}</Text>;
  }
  const ui = renderTerminal(<Line x={1} label="first"/>, {stdout: output, stdin: input, stderr: output,
    alternateScreen: true, interactive: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false});
  const repaint = async (x: number | null, label: string) => {
    const before = output.text.length;
    ui.rerender(<Line x={x} label={label}/>);
    await ui.waitUntilRenderFlush();
    return output.text.slice(before);
  };
  try {
    await ui.waitUntilRenderFlush();
    assert.match(output.text, /\x1b\[\?25h/);
    const hidden = await repaint(null, 'hidden');
    assert.match(hidden, /\x1b\[\?25l/);
    const visible = await repaint(2, 'visible');
    assert.match(visible, /\x1b\[\?25h/);
    assert.equal(output.cursorPosition.x, 2);
    const next = await repaint(3, 'changed');
    assert.match(next, /changed/);
    assert.equal(output.cursorPosition.x, 3);
    if (!next.includes('\x1b[?25l')) assert.doesNotMatch(next, /\x1b\[\?25h/);
  } finally {ui.unmount(); await ui.waitUntilExit(); input.destroy(); output.destroy();}
});

test('a throwing mouse callback leaves the Ink readable loop available for the next key', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-mouse-err-')), log = join(root, 'perf.log');
  const before = process.env['LOGOX_PERF_FILE'], enabled = perf.active;
  t.after(async () => {
    perf.configure(false);
    if (before === undefined) delete process.env['LOGOX_PERF_FILE']; else process.env['LOGOX_PERF_FILE'] = before;
    perf.configure(enabled);
    await rm(root, {recursive: true, force: true});
  });
  process.env['LOGOX_PERF_FILE'] = log;
  perf.configure(true);
  const input = new Input(), output = new TerminalScreen();
  let calls = 0, keys = '';
  function Capture() {
    const {stdin} = useStdin(), {stdout} = useStdout();
    useTerminalInput(stdin, stdout, {current: () => {calls++; throw new Error('mouse failure');}},
      {current: null}, {current: {active: () => false, cancel: () => false}});
    useInput(key => {keys += key;});
    return null;
  }
  const ui = renderTerminal(<Capture/>, {stdout: output, stdin: input, stderr: output, interactive: true,
    alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
  try {
    await ui.waitUntilRenderFlush();
    input.write('\x1b[<64;5;4M');
    await waitFor(() => calls, n => n === 1, {label: 'throwing mouse handler'});
    input.write('z');
    await waitFor(() => keys, text => text.endsWith('z'), {label: 'key after mouse exception'});
    perf.flush();
    const data = await readFile(log, 'utf8');
    assert.ok(data.includes('input_mouse_error'), 'mouse handler errors are recorded in perf diagnostics');
  } finally {ui.unmount(); await ui.waitUntilExit(); input.destroy(); output.destroy();}
});

test('Ink 与历史恢复共用输出事务，每个可见提交都保留历史，异步输出不露出清空中间帧', {timeout: 8000}, async () => {
  for (const latency of [0, 5]) {
    class ObservedScreen extends TerminalScreen {
      observe = false;
      synchronized = false;
      missing = 0;
      override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
        const parts = chunk.toString().split(/(\x1b\[\?2026[hl])/);
        for (const part of parts) {
          if (part === '\x1b[?2026h') this.synchronized = true;
          else if (part === '\x1b[?2026l') this.synchronized = false;
          else super._write(Buffer.from(part), encoding, () => {});
          if (this.observe && !this.synchronized && !this.lines.some(line => line.includes('MARKER'))) this.missing++;
        }
        if (latency) setTimeout(done, latency); else done();
      }
    }
    const store = new RuntimeStore(), output = new ObservedScreen(), input = new Input();
    const id = store.message('s', 'logox', 'assistant', 'MARKER TOKEN00');
    const ui = renderTerminal(<App projectRoot={process.cwd()} stage store={store} sessionId="s" onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
      {stdout: output, stdin: input, stderr: output, alternateScreen: true, interactive: true, incrementalRendering: true,
        maxFps: 100, patchConsole: false, exitOnCtrlC: false});
    try {
      await delay(100); await ui.waitUntilRenderFlush();
      assert.ok(output.lines.some(line => line.includes('MARKER')));
      output.observe = true;
      for (let index = 1; index <= 12; index++) {
        store.updateMessage(id, {text: 'MARKER TOKEN' + String(index).padStart(2, '0')});
        await delay(35);
      }
      await ui.waitUntilRenderFlush(); output.observe = false;
      assert.equal(output.missing, 0, '事务结束和非同步写入都不能让历史消失；stdout 延迟 ' + latency + 'ms');
      assert.ok(output.lines.some(line => line.includes('TOKEN12')));
      assert.equal(output.synchronized, false, '绘制后退出同步模式');
    } finally {output.observe = false; ui.unmount(); await ui.waitUntilExit(); input.destroy(); output.destroy();}
  }
});
