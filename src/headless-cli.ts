/** Lightweight CLI helpers for headless mode so `cli.tsx` can parse flags without loading the full runtime. */
export const HEADLESS_HELP =
  '  -p, --print <task>             Run one task without the TUI and print the Director\'s final reply (use - to read the task from stdin)\n' +
  '  --task-file <path>             Read the task for a headless run from a file\n' +
  '  --output <text|json>           Headless output: the final reply (default) or one JSON object\n' +
  '  --verbose                      Headless progress lines on stderr: [mm:ss] <actor> · <title> · <status or tool>\n' +
  '  --permission-mode <mode>       Headless only: default, auto or creative for this run (not saved)\n' +
  '  --dangerously-skip-permissions Headless only: allow every tool call without any check (disposable sandboxes such as benchmark containers)\n' +
  '  --timeout <minutes>            Headless only: cancel all work after this wall-clock time and exit 2 (a harness guard, not an agent limit)\n';

/** True when the arguments ask for a headless run (and not for the help text). */
export function isHeadlessArgv(argv: readonly string[]): boolean {
  if (argv.includes('--help')) return false;
  return argv.some(arg => arg === '-p' || arg === '--print' || arg.startsWith('--print=') || arg === '--task-file' || arg.startsWith('--task-file='));
}
