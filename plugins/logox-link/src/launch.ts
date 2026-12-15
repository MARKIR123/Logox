#!/usr/bin/env node
import {runTerminal} from '../../../dist/src/terminal-launch.js';

try {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.env.ORCA_TERMINAL_HANDLE) throw new Error('Run logox-orca in an Orca terminal.');
  process.exitCode = await runTerminal(new URL('./terminal.js', import.meta.url), process.argv.slice(2), 'logox-orca');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
