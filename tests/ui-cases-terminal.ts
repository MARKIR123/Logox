import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';

const usage = 'npm run ui:cases -- [script | timeline | approval | flows | gallery [ADDRESS]] [--frame 80x24] [--style classic|retro-modern] [--theme NAME]\nnpm run ui:cases -- gallery --list\nType 1–4, r (reset) or q (quit), then press Enter.';
async function run() {
  const {values, positionals, tokens} = parseArgs({allowPositionals: true, tokens: true, options: {
    help: {type: 'boolean', short: 'h'}, list: {type: 'boolean'}, frame: {type: 'string'}, style: {type: 'string'}, theme: {type: 'string'},
  }});
  // parseArgs normally keeps only the last occurrence of a repeated flag.
  if (tokens.filter(token => token.kind === 'option').length !== Object.keys(values).length) throw Error(usage);
  if (values.help) {console.log(usage); return;}
  const [input = 'script', address = ''] = positionals;
  if (positionals.length > (input === 'gallery' ? 2 : 1)) throw Error(usage);
  if (values.list && (input !== 'gallery' || positionals.length !== 1 || values.style !== undefined || values.theme !== undefined || values.frame !== undefined)) throw Error(usage);
  const frame = values.frame !== undefined;
  const size = /^(\d{1,3})x(\d{1,3})$/.exec(values.frame ?? '');
  const columns = Number(size?.[1]), rows = Number(size?.[2]);
  if (frame && (!size || columns < 24 || columns > 300 || rows < 10 || rows > 150)) throw Error('Expected --frame COLSxROWS (24–300 columns, 10–150 rows).');
  // Isolate even import-time defaults, relative diff paths and pasted images.
  const cwd = process.cwd(), root = await mkdtemp(join(tmpdir(), 'logox-ui-cases-'));
  try {
    process.chdir(root);
    Object.assign(process.env, {HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root});
    let target = '';
    if (input === 'gallery') {
      const {galleryAddress, galleryAddresses} = await import('../src/commands/gallery.js');
      if (values.list) {console.log(galleryAddresses().join('\n')); return;}
      target = galleryAddress(address);
    }
    if (values.style !== undefined || values.theme !== undefined) {
      const {themeFamilies} = await import('../src/config/theme-palette.js');
      const {loadThemePresets, listThemes, applyThemePreset, defaultTheme} = await import('../src/config/theme-presets.js');
      const style = themeFamilies.find(f => f === (values.style ?? 'classic'));
      if (!style) throw Error('Expected --style ' + themeFamilies.join(' | '));
      loadThemePresets(root);
      const shipped = listThemes(style).filter(theme => theme.source === 'shipped');
      const name = values.theme ?? defaultTheme(style);
      if (!shipped.some(theme => theme.name === name)) throw Error('Expected --theme ' + shipped.map(theme => theme.name).join(' | '));
      applyThemePreset(name, style);
    }
    if (!frame && (!process.stdout.isTTY || !process.stdin.isTTY)) throw Error('Use --frame 80x24 without an interactive terminal.\n' + usage);
    const [{createElement}, {CaseApp, CaseInput}, {caseName, casePicture}, {renderTerminal}, {win32InputModeWanted}] = await Promise.all([
      import('react'), import('./ui-cases-app.js'), import('./ui-cases.js'),
      import('../src/tui/terminal/terminal.js'), import('../src/tui/terminal/win32-input.js'),
    ]);
    const initial = input === 'gallery' ? input : caseName(input);
    if (!initial) throw Error('Unknown case: ' + input + '\n' + usage);
    const picture = await casePicture(root);
    const app = createElement(CaseApp, {initial, picture, address: target, staticMode: frame});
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
