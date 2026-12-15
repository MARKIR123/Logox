import {fork} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';

export interface ResumeTarget {sessionId: string}
const reloadExit = 75;

export function readBuild(plugin?: URL) {
  const stamps = [new URL('../src/build-id', import.meta.url)];
  if (plugin) stamps.push(plugin);
  try {
    const ids = stamps.map(file => readFileSync(file, 'utf8').trim());
    return ids.every(id => /^[a-f0-9]{64}$/.test(id)) ? ids.join(':') : undefined;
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
  process.send!(target);
  process.exitCode = reloadExit;
}

/** The parent owns no session, terminal input or mailbox. Only a clean, requested exit starts another child. */
export async function runTerminal(entry: URL, args: string[], command: string): Promise<number> {
  let prior: ResumeTarget | undefined;
  for (;;) {
    const child = fork(entry, args, {env: {...process.env, LOGOX_TERMINAL_CHILD: '1'}, stdio: ['inherit', 'inherit', 'inherit', 'ipc']});
    let next: ResumeTarget | undefined, stopping = false;
    const interrupt = () => {}; // The foreground child handles Ctrl+C.
    const stop = () => {stopping = true; child.kill('SIGTERM');};
    process.on('SIGINT', interrupt);
    process.once('SIGTERM', stop);
    child.on('message', message => {
      if (message === 'ready') child.send({prior});
      else if (message && typeof message === 'object' && 'sessionId' in message && typeof message.sessionId === 'string') next = message as ResumeTarget;
    });
    try {
      const [code] = await once(child, 'close');
      if (code !== reloadExit || stopping || !next) {
        if (code !== 0 && process.platform === 'win32' && process.stdout.isTTY && (next || prior)) process.stdout.write('\x1b[?1049l');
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
