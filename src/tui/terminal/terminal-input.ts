// Terminal input plumbing owned by the full-screen app: enables SGR mouse and focus reporting for as long as the app is
// mounted, and wraps `stdin.read` so mouse sequences reach the mouse handler and focus reports never reach the key parser.
import {useEffect, type MutableRefObject} from 'react';
import type {useStdin, useStdout} from 'ink';
import {FocusReportFilter, FOCUS_REPORTING_OFF, FOCUS_REPORTING_ON} from './focus.js';
import {parseSgrMouse, type SgrMouseEvent} from './mouse.js';
import {imageGraphics} from './image-graphics.js';
import {WIN32_INPUT_MODE_OFF, WIN32_INPUT_MODE_ON, Win32InputTranslator, win32InputModeWanted} from './win32-input.js';

export function useTerminalInput(stdin: ReturnType<typeof useStdin>['stdin'], stdout: ReturnType<typeof useStdout>['stdout'],
  mouseHandlerRef: MutableRefObject<(event: SgrMouseEvent) => void>, foldTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>): void {
  useEffect(() => {
    if (!stdin) return;
    // On Windows the keys arrive as win32 input records (the only encoding that reports Shift+Enter there) and are translated back to VT.
    const win32 = stdin === process.stdin && process.stdin.isTTY && !process.env['NODE_TEST_CONTEXT'] && win32InputModeWanted() ? new Win32InputTranslator() : undefined;
    stdout?.write('\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[2 q' + FOCUS_REPORTING_ON + (win32 ? WIN32_INPUT_MODE_ON : ''));
    const originalRead = stdin.read.bind(stdin);
    let carry = '';
    const focusFilter = new FocusReportFilter();
    stdin.read = ((size?: number) => {
      // A chunk that held only focus reports is swallowed and the next read is taken from the stream itself: answering `null` while the
      // stream still owes its own end-of-buffer read stalls the TTY handle, and the process exits with an empty event loop.
      for (;;) {
        const chunk = originalRead(size);
        if (chunk === null || chunk === undefined) return chunk;
        const received = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        const raw = win32 ? win32.push(received) : received;
        if (raw === '') continue;
        const text = carry + raw;
        const events = parseSgrMouse(text);
        for (let i = 0; i < events.length; i++) {
          const ev = events[i]!;
          if (ev.action === 'drag' && i + 1 < events.length && events[i + 1]!.action === 'drag') continue;
          if (ev.action === 'move' && i + 1 < events.length && events[i + 1]!.action === 'move') continue;
          mouseHandlerRef.current(ev);
        }
        const tail = /\[<[\d;]*$/.exec(text);
        carry = tail ? tail[0] : '';
        // Focus reports (`ESC [ I` / `ESC [ O`) update the terminal focus state and never reach the key parser.
        // Replies to the image capability probe (Device Attributes, cell size) also never reach the key parser.
        let cleaned = raw;
        try {cleaned = focusFilter.push(imageGraphics.feed(raw));} catch {cleaned = raw;}
        if (cleaned === received) return chunk;
        if (cleaned === '') continue;
        return (typeof chunk === 'string' ? cleaned : Buffer.from(cleaned)) as typeof chunk;
      }
    }) as typeof stdin.read;
    // Ask once what the terminal can draw (Sixel, cell pixels); the answers are taken out of the stream above. Only a real terminal is asked.
    if (stdout && process.stdout.isTTY && process.stdin.isTTY && !process.env['NODE_TEST_CONTEXT'] && stdin === process.stdin) void imageGraphics.probe(text => process.stdout.write(text), process.stdout.columns ?? 80, process.stdout.rows ?? 24);
    return () => {
      if (foldTimerRef.current) clearTimeout(foldTimerRef.current);
      stdin.read = originalRead;
      stdout?.write((win32 ? WIN32_INPUT_MODE_OFF : '') + '\x1b[0 q\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l' + FOCUS_REPORTING_OFF);
    };
  }, [stdin, stdout]);
}
