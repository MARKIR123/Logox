import {parseArgs} from 'node:util';
import {readBuild, receiveTarget, replaceTerminal} from '../../../dist/src/terminal-launch.js';
import {randomUUID} from 'node:crypto';
import {createElement} from 'react';
import {createTerminalApplication} from '../../../dist/src/application.js';
import {ApplicationStage, withBuildReload} from '../../../dist/src/tui/application.js';
import {renderTerminal} from '../../../dist/src/tui/terminal/terminal.js';
import {win32InputModeWanted} from '../../../dist/src/tui/terminal/win32-input.js';
import {withOrca, type Restart} from './link.js';

async function main() {
  if (!process.send) throw new Error('Start with logox-orca.');
  const prior = await receiveTarget<Restart>();
  const {values} = parseArgs({options: {session: {type: 'string'}}});
  const build = () => readBuild(new URL('./build-id', import.meta.url));
  let next: Restart | undefined;
  const cwd = process.cwd();
  // A new session keeps an existing writer and its conversation private. /resume is available before pairing.
  const native = await createTerminalApplication({cwd, sessionId: prior?.sessionId ?? values.session ?? randomUUID(), anamnesis: {recall: true}});
  let ui: ReturnType<typeof renderTerminal>;
  const link = withOrca(native, cwd, process.env);
  const application = withBuildReload(link, build, () => {
    next = link.prepareReload();
    ui.unmount();
  });
  try {
    const interrupts = new Set<() => void>();
    const registerInterrupt = (handler: () => void) => {interrupts.add(handler); return () => {interrupts.delete(handler);};};
    ui = renderTerminal(createElement(ApplicationStage, {application, registerInterrupt}), {
      ...(process.platform === 'win32' ? {handoff: {incoming: !!prior, outgoing: () => !!next}} : {}),
      alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false,
      ...(win32InputModeWanted() ? {} : {kittyKeyboard: {mode: 'auto' as const, flags: ['disambiguateEscapeCodes' as const]}}),
    });
    process.on('SIGINT', () => {for (const handler of interrupts) handler();});
    process.once('SIGTERM', () => ui.unmount());
    if (prior?.pairing) {
      try {await link.restorePairing(prior);}
      catch {native.activeSession().systemNotice('Orca disconnected. Check the project and permissions before reconnecting.');}
    } else await application.submit('/orca');
    if (prior) native.activeSession().systemNotice('New build loaded. Prompt cache may be cold.', 'command_result');
    await ui.waitUntilExit();
  } finally {await application.close();}
  if (next) replaceTerminal(next);
}

await main().catch(error => {console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;});
