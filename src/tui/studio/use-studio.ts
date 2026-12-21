import {spawn} from 'node:child_process';
import {useInsertionEffect, useRef} from 'react';
import type {Draft} from '../input/editor.js';
import type {StudioServer} from './server.js';
import type {workroom} from './workspace.js';

async function openDefault(url: string): Promise<void> {
  const win = process.platform === 'win32';
  const command = win ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, win ? ['url.dll,FileProtocolHandler', url] : [url], {windowsHide: true, stdio: 'ignore'});
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Browser unavailable')));
    child.unref();
  });
}

interface Options {
  owner: string;
  session: string;
  open?: ((url: string) => Promise<void>) | undefined;
  read: () => ReturnType<typeof workroom>;
  append: (update: (draft: Draft) => Draft) => boolean;
  flash: (text: string, duration: number) => void;
}

/** One live view per mounted terminal session. No server, subscription, or browser asset work until explicitly opened. */
export function useStudio(options: Options) {
  const live = useRef(options);
  const lease = useRef<{server?: StudioServer} | undefined>(undefined);
  useInsertionEffect(() => {live.current = options;});
  function close() {
    const previous = lease.current;
    lease.current = undefined;
    previous?.server?.close();
  }
  useInsertionEffect(() => close, [options.session]);
  return async (command: string) => {
    close();
    if (command === '/studio close') {options.flash('Studio closed.', 2000); return;}
    const current: {server?: StudioServer} = {};
    lease.current = current;
    const valid = () => lease.current === current;
    try {
      const [{startStudio}, {annotation}] = await Promise.all([import('./server.js'), import('./workspace.js')]);
      if (!valid()) return;
      const server = await startStudio({
        snapshot: () => valid() ? {...options.read(), canReturn: live.current.owner === options.owner} : null,
        annotate(data) {
          if (!valid() || live.current.owner !== options.owner) return false;
          const update = annotation(data, options.read());
          if (!update || !live.current.append(update)) return false;
          live.current.flash('Studio · Added to your draft. Review before sending.', 3500);
          return true;
        },
        closed() {if (valid()) lease.current = undefined;},
      });
      if (!valid()) {server.close(); return;}
      current.server = server;
      await (options.open ?? openDefault)(server.url);
      if (valid()) options.flash('Studio · Local browser view for 30 min · /studio close', 5000);
    } catch {
      if (!valid()) return;
      close();
      throw new Error('Could not open Studio. Check the local browser and try /studio again.');
    }
  };
}
