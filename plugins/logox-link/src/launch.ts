#!/usr/bin/env node
import {randomUUID} from 'node:crypto';
import {createElement} from 'react';
import {createTerminalApplication} from '../../../dist/src/application.js';
import {ApplicationStage} from '../../../dist/src/tui/application.js';
import {renderTerminal} from '../../../dist/src/tui/terminal/terminal.js';
import {win32InputModeWanted} from '../../../dist/src/tui/terminal/win32-input.js';
import {withOrca} from './link.js';

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.env.ORCA_TERMINAL_HANDLE) throw new Error('Run logox-orca in an Orca terminal.');
  const cwd = process.cwd();
  // A new session keeps an existing writer and its conversation private. /resume is available before pairing.
  const native = await createTerminalApplication({cwd, sessionId: randomUUID(), anamnesis: {recall: true}});
  const application = withOrca(native, cwd, process.env);
  try {
    const interrupts = new Set<() => void>();
    const registerInterrupt = (handler: () => void) => {interrupts.add(handler); return () => {interrupts.delete(handler);};};
    const ui = renderTerminal(createElement(ApplicationStage, {application, registerInterrupt}), {
      alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false,
      ...(win32InputModeWanted() ? {} : {kittyKeyboard: {mode: 'auto' as const, flags: ['disambiguateEscapeCodes' as const]}}),
    });
    process.on('SIGINT', () => {for (const handler of interrupts) handler();});
    process.once('SIGTERM', () => ui.unmount());
    await application.submit('/orca');
    await ui.waitUntilExit();
  } finally {await application.close();}
}

await main().catch(error => {console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;});
