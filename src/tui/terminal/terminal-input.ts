// Terminal input plumbing owned by the full-screen app: enables SGR mouse and focus reporting for as long as the app is
// mounted, and wraps `stdin.read` so mouse sequences reach the mouse handler and focus reports never reach the key parser.
import {useEffect, type MutableRefObject} from 'react';
import type {useStdin, useStdout} from 'ink';
import {FocusReportFilter, FOCUS_REPORTING_OFF, FOCUS_REPORTING_ON} from './focus.js';
import {parseSgrMouse, type SgrMouseEvent} from './mouse.js';
import {perf} from '../../runtime/perf.js';
import {imageGraphics} from './image-graphics.js';
import {WIN32_INPUT_MODE_OFF, WIN32_INPUT_MODE_ON, Win32InputTranslator, win32InputModeWanted} from './win32-input.js';

const reporting = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h' + FOCUS_REPORTING_ON;

type TerminalInput = Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'resume' | 'read' | 'destroyed' | 'readableLength' | 'emit'>;
const pendingRestores = new WeakMap<TerminalInput, () => void>();

/** Batch child exits into one restore outside Ink's readable callback. A continuous
 * stream of exits must not postpone recovery indefinitely. */
export function reassertInput(stdin: TerminalInput, writeRaw: (text: string) => void, platform: string = process.platform,
  records = win32InputModeWanted(platform)): (() => void) | undefined {
  if (platform !== 'win32' || !stdin.isTTY) return;
  const pending = pendingRestores.get(stdin);
  if (pending) return pending;
  const timer = setTimeout(() => {
    pendingRestores.delete(stdin);
    if (stdin.destroyed) return;
    // libuv skips the mode change if its cached raw flag still matches.
    stdin.setRawMode(false);
    stdin.setRawMode(true);
    writeRaw(reporting + (records ? WIN32_INPUT_MODE_ON : ''));
    stdin.resume();
    // Restart the underlying read without consuming a key intended for Ink.
    stdin.read(0);
    if (stdin.readableLength) stdin.emit('readable');
  }, 16);
  const cancel = () => {
    if (pendingRestores.get(stdin) !== cancel) return;
    clearTimeout(timer);
    pendingRestores.delete(stdin);
  };
  pendingRestores.set(stdin, cancel);
  return cancel;
}

export interface TerminalPointerCapture {
  active(): boolean;
  cancel(): boolean;
}

export function useTerminalInput(stdin: ReturnType<typeof useStdin>['stdin'], stdout: ReturnType<typeof useStdout>['stdout'],
  mouseHandlerRef: MutableRefObject<(event: SgrMouseEvent) => void>, foldTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>,
  pointerCapture: MutableRefObject<TerminalPointerCapture>): void {
  useEffect(() => {
    if (!stdin) return;
    // On Windows the keys arrive as win32 input records (the only encoding that reports Shift+Enter there) and are translated back to VT.
    const win32 = stdin === process.stdin && process.stdin.isTTY && !process.env['NODE_TEST_CONTEXT'] && win32InputModeWanted() ? new Win32InputTranslator() : undefined;
    stdout?.write(reporting + '\x1b[2 q' + (win32 ? WIN32_INPUT_MODE_ON : ''));
    const originalRead = stdin.read.bind(stdin);
    let carry = '';
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let released = '';
    const focusFilter = new FocusReportFilter();
    stdin.read = ((size?: number) => {
      // A chunk that held only focus reports is swallowed and the next read is taken from the stream itself: answering `null` while the
      // stream still owes its own end-of-buffer read stalls the TTY handle, and the process exits with an empty event loop.
      for (;;) {
        const expired = size !== 0 && released !== '';
        const chunk = expired ? released : originalRead(size);
        if (chunk === null || chunk === undefined) return chunk;
        if (expired) released = '';
        // Count stages only; never pass input, mouse positions or paste data to diagnostics.
        if (perf.active && !expired) perf.recordRender('input_read', 0);
        const received = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        let raw = received;
        if (win32 && !expired && received) {
          if (holdTimer) {clearTimeout(holdTimer); holdTimer = undefined;}
          raw = win32.push(received);
          // Give a split record a chance to finish, then let Ink see a raw Esc.
          // Re-enter through readable without feeding it back into the translator.
          if (win32.pending) holdTimer = setTimeout(() => {
            holdTimer = undefined;
            released = win32.flushHold();
            if (released && stdin.readable) stdin.emit('readable');
          }, 20);
        }
        // Strip terminal replies before looking for Escape, including replies split before their terminator.
        try {raw = imageGraphics.feed(raw);} catch {/* keep the input if a probe failed */}
        if (raw === '') {
          if (perf.active && !expired && received && !win32?.pending) perf.recordRender('input_dropped', 0);
          continue;
        }
        const text = carry + raw;
        const tokens = [...text.matchAll(/\x1b(?:\[<\d+;\d+;\d+[Mm]|\[27(?:;1(?::1)?)?u|(?=\x1b|$))/g)]
          .map(match => ({event: parseSgrMouse(match[0])[0], at: match.index - carry.length, length: match[0].length}));
        const consumedKeys: typeof tokens = [];
        for (const [i, token] of tokens.entries()) {
          const {event} = token;
          if (!event) {
            // Ink delays a standalone Esc to distinguish it from a key sequence. A captured pointer
            // needs the cancellation before the next mouse release, including in the same read.
            if (pointerCapture.current.cancel()) consumedKeys.push(token);
          } else {
            if (!pointerCapture.current.active() && (event.action === 'drag' || event.action === 'move') &&
                tokens[i + 1]?.event?.action === event.action) continue;
            if (perf.active && (event.action === 'wheel_up' || event.action === 'wheel_down')) perf.recordRender('input_wheel', 0);
            try {mouseHandlerRef.current(event);} catch {if (perf.active) perf.recordRender('input_mouse_error', 0);}
          }
        }
        const tail = /\[<[\d;]*$/.exec(text);
        carry = tail ? tail[0] : '';
        // Focus reports (`ESC [ I` / `ESC [ O`) update the terminal focus state and never reach the key parser.
        let keys = raw;
        for (const {at, length} of consumedKeys.reverse()) keys = keys.slice(0, at) + keys.slice(at + length);
        let cleaned = keys;
        try {cleaned = focusFilter.push(keys);} catch {cleaned = keys;}
        if (perf.active && !expired && received && !cleaned && cleaned === keys && !consumedKeys.length && !tokens.some(token => token.event)) {
          perf.recordRender('input_dropped', 0);
        }
        if (cleaned === received) return chunk;
        if (cleaned === '') continue;
        return (typeof chunk === 'string' ? cleaned : Buffer.from(cleaned)) as typeof chunk;
      }
    }) as typeof stdin.read;
    // A resize can change the font cell. Wait until the grid settles before measuring again.
    const realTerminal = stdout && process.stdout.isTTY && process.stdin.isTTY && !process.env['NODE_TEST_CONTEXT'] && stdin === process.stdin;
    const probeWrite = (text: string) => process.stdout.write(text);
    let measureTimer: ReturnType<typeof setTimeout> | undefined;
    const measureAfterResize = () => {
      if (measureTimer) clearTimeout(measureTimer);
      measureTimer = setTimeout(() => imageGraphics.refreshCellSize(probeWrite, process.stdout.columns ?? 80, process.stdout.rows ?? 24), 100);
      measureTimer.unref?.();
    };
    if (realTerminal) {
      void imageGraphics.probe(probeWrite, process.stdout.columns ?? 80, process.stdout.rows ?? 24);
      process.stdout.on('resize', measureAfterResize);
    }
    return () => {
      if (realTerminal) process.stdout.off('resize', measureAfterResize);
      if (measureTimer) clearTimeout(measureTimer);
      if (holdTimer) clearTimeout(holdTimer);
      if (foldTimerRef.current) clearTimeout(foldTimerRef.current);
      stdin.read = originalRead;
      stdout?.write((win32 ? WIN32_INPUT_MODE_OFF : '') + '\x1b[0 q\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l' + FOCUS_REPORTING_OFF);
    };
  }, [stdin, stdout]);
}
