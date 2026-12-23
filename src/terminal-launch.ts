import {fork} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';

export interface ResumeTarget {projectRoot?: string; sessionId: string; extensions?: Record<string, unknown>}
const reloadExit = 75;

function releaseHandoff() {
  if (process.platform === 'win32' && process.stdout.isTTY) process.stdout.write('\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l');
}

/**
 * For an exit that cannot wait for the renderer: its last writes, the way back to the shell's own screen among them, may still be queued and are lost with
 * the process. A terminal write is synchronous, so this one arrives. Input modes first, then the cursor, then the screen.
 */
export const LEAVE_TERMINAL = '\x1b[?2026l\x1b[<u\x1b[?9001l\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[0m\x1b[0 q\x1b[?25h\x1b[?1049l';
export function leaveTerminal() {
  if (process.stdout.isTTY) process.stdout.write(LEAVE_TERMINAL);
}

/** Shutdown can fail before the parent knows about the replacement. */
export function guardTerminalHandoff() {
  process.once('exit', releaseHandoff);
}

export function readBuild() {
  try {
    const id = readFileSync(new URL('../src/build-id', import.meta.url), 'utf8').trim();
    return /^[a-f0-9]{64}$/.test(id) ? id : undefined;
  } catch {return undefined;}
}

export function receiveTarget<T extends ResumeTarget>() {
  delete process.env.LOGOX_TERMINAL_CHILD;
  return new Promise<T | undefined>(resolve => {
    process.once('message', ({prior}: {prior?: T}) => resolve(prior));
    process.send!('ready');
  });
}

/** Send only after the renderer, sessions and writer leases have shut down cleanly. */
export function replaceTerminal(target: ResumeTarget) {
  // Only the parent can confirm it has the target. After that, leftover handles
  // must not keep an unmounted terminal alive.
  const failed = () => {
    process.stderr.write('Could not hand off the terminal. Resume with logox --session ' + target.sessionId + '\n', () => process.exit(1));
  };
  process.once('disconnect', failed);
  process.once('message', ack => {
    if (ack !== 'received') return failed();
    process.off('disconnect', failed);
    process.off('exit', releaseHandoff); // The parent now owns failure cleanup.
    process.stderr.write('', () => process.stdout.write('', () => process.exit(process.exitCode || reloadExit)));
  });
  process.send!(target);
}

/** The parent owns no session, terminal input or mailbox. Only a clean, requested exit starts another child. */
export async function runTerminal(entry: URL, args: string[], command: string, env = process.env): Promise<number> {
  let prior: ResumeTarget | undefined;
  for (;;) {
    // A failed fork can throw before the replacement has any exit status.
    if (prior) guardTerminalHandoff();
    const child = fork(entry, args, {env: {...env, LOGOX_TERMINAL_CHILD: '1'}, stdio: ['inherit', 'inherit', 'inherit', 'ipc']});
    let next: ResumeTarget | undefined, stopping = false;
    const interrupt = () => {}; // The foreground child handles Ctrl+C.
    const stop = () => {stopping = true; child.kill('SIGTERM');};
    process.on('SIGINT', interrupt);
    process.once('SIGTERM', stop);
    child.on('message', message => {
      if (message === 'ready') child.send({prior});
      else if (message && typeof message === 'object' && 'sessionId' in message && typeof message.sessionId === 'string') {
        next = message as ResumeTarget;
        if (child.connected) child.send('received');
      }
    });
    try {
      const [code] = await once(child, 'close');
      if (prior) process.off('exit', releaseHandoff);
      if (code !== reloadExit || stopping || !next) {
        if (code !== 0 && (next || prior)) releaseHandoff();
        if (code !== 0 && prior) console.error('Resume with', command, '--session', prior.sessionId);
        return code ?? 1;
      }
      prior = next;
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', stop);
    }
  }
}
