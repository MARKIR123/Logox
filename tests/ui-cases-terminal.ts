import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const usage = 'npm run ui:cases -- [script | timeline | approval | flows]\nType 1–4, r (reset) or q (quit), then press Enter.';
async function run() {
  const input = process.argv[2] ?? 'script';
  if (input === '--help' || input === '-h') {console.log(usage); return;}
  if (!process.stdout.isTTY || !process.stdin.isTTY) throw Error('UI cases need an interactive terminal.\n' + usage);
  // Isolate even import-time defaults, relative diff paths and pasted images.
  const cwd = process.cwd(), root = await mkdtemp(join(tmpdir(), 'logox-ui-cases-'));
  try {
    process.chdir(root);
    Object.assign(process.env, {HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root});
    const [{createElement}, {CaseApp}, {caseName, casePicture}, {renderTerminal}, {win32InputModeWanted}] = await Promise.all([
      import('react'), import('./ui-cases-app.js'), import('./ui-cases.js'),
      import('../src/tui/terminal/terminal.js'), import('../src/tui/terminal/win32-input.js'),
    ]);
    const initial = caseName(input);
    if (!initial) throw Error('Unknown case: ' + input + '\n' + usage);
    const picture = await casePicture(root);
    const instance = renderTerminal(createElement(CaseApp, {initial, picture}), {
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
