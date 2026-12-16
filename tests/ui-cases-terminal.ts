import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const usage = 'npm run ui:cases -- [script | timeline | approval | flows] [--frame 80x24]\nType 1–4, r (reset) or q (quit), then press Enter.';
async function run() {
  const input = process.argv[2] ?? 'script';
  if (input === '--help' || input === '-h') {console.log(usage); return;}
  const frame = process.argv[3] === '--frame';
  const size = /^(\d{1,3})x(\d{1,3})$/.exec(process.argv[4] ?? '');
  const columns = Number(size?.[1]), rows = Number(size?.[2]);
  if (frame && (!size || columns < 24 || columns > 300 || rows < 10 || rows > 150)) throw Error('Expected --frame COLSxROWS (24–300 columns, 10–150 rows).');
  if (!frame && (!process.stdout.isTTY || !process.stdin.isTTY)) throw Error('Use --frame 80x24 without an interactive terminal.\n' + usage);
  // Isolate even import-time defaults, relative diff paths and pasted images.
  const cwd = process.cwd(), root = await mkdtemp(join(tmpdir(), 'logox-ui-cases-'));
  try {
    process.chdir(root);
    Object.assign(process.env, {HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root});
    const [{createElement}, {CaseApp, CaseInput}, {caseName, casePicture}, {renderTerminal}, {win32InputModeWanted}] = await Promise.all([
      import('react'), import('./ui-cases-app.js'), import('./ui-cases.js'),
      import('../src/tui/terminal/terminal.js'), import('../src/tui/terminal/win32-input.js'),
    ]);
    const initial = caseName(input);
    if (!initial) throw Error('Unknown case: ' + input + '\n' + usage);
    const picture = await casePicture(root);
    const app = createElement(CaseApp, {initial, picture});
    if (frame) {
      // Replay the production terminal writes, never the user's desktop or a live session.
      const {TerminalScreen} = await import('./terminal-screen.js');
      const stdin = new CaseInput(), stdout = new TerminalScreen();
      stdout.resize(columns, rows);
      const instance = renderTerminal(app, {stdin, stdout, stderr: stdout, alternateScreen: true, interactive: true,
        incrementalRendering: true, exitOnCtrlC: false, patchConsole: false});
      try {
        await instance.waitUntilRenderFlush();
        process.stdout.write(stdout.lines.join('\n') + '\n');
      } finally {
        instance.unmount();
        await instance.waitUntilExit();
        stdin.destroy(); stdout.destroy();
      }
      return;
    }
    const instance = renderTerminal(app, {
      alternateScreen: true, interactive: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false,
      ...(win32InputModeWanted() ? {} : {kittyKeyboard: {mode: 'auto' as const, flags: ['disambiguateEscapeCodes' as const]}}),
    });
    const stop = () => instance.unmount();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {await instance.waitUntilExit();}
    finally {process.off('SIGINT', stop); process.off('SIGTERM', stop);}
  } finally {
    process.chdir(cwd);
    await rm(root, {recursive: true, force: true, maxRetries: 3});
  }
}
await run().catch(error => {console.error(error.message); process.exitCode = 1;});
