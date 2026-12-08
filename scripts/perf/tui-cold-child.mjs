// Child-process benchmark measuring true cold TUI startup:
// 1. Module import time (cli dependencies)
// 2. loadConfig + applyTheme + createApplication time
// 3. Time to first painted frame (Ink + TerminalPlane stdout write)
// 4. Time to "composer accepts input" (typing 'x' and seeing it painted)
import {performance} from 'node:perf_hooks';
const tProcessStart = performance.now();

import {existsSync} from 'node:fs';
import {enableCompileCache} from 'node:module';
import {PassThrough, Writable} from 'node:stream';

try {enableCompileCache?.();} catch {}
if (!process.env.NODE_ENV) process.env.NODE_ENV = 'production';
const useBundle = existsSync(new URL('../../dist/bundle/cli.js', import.meta.url));
const tImports0 = performance.now();
const [
  reactMod,
  {loadConfig},
  {createApplication},
  {applyTheme},
  {renderTerminal},
  {ApplicationStage},
] = await Promise.all([
  import(useBundle ? '../../dist/bundle/react-entry.js' : 'react'),
  import(useBundle ? '../../dist/bundle/config-entry.js' : '../../dist/src/config/config.js'),
  import(useBundle ? '../../dist/bundle/app-entry.js' : '../../dist/src/application.js'),
  import(useBundle ? '../../dist/bundle/theme-entry.js' : '../../dist/src/tui/appearance/theme.js'),
  import(useBundle ? '../../dist/bundle/terminal-entry.js' : '../../dist/src/tui/terminal/terminal.js'),
  import(useBundle ? '../../dist/bundle/tui-entry.js' : '../../dist/src/tui/application.js'),
]);
const createElement = reactMod.createElement ?? reactMod.default?.createElement;
const tImportsDone = performance.now();

const cwd = process.env.LOGOX_PERF_CWD;
const home = process.env.LOGOX_PERF_HOME;
const resume = process.env.LOGOX_PERF_RESUME === '1';

class Input extends PassThrough {
  isTTY = true;
  setRawMode() { return this; }
  ref() { return this; }
  unref() { return this; }
}

let firstPaintAt = null;
let composerPaintedAt = null;
let waitingForChar = false;
let resolveFirstPaint;
let resolveComposerPainted;
const firstPaintPromise = new Promise(r => { resolveFirstPaint = r; });
const composerPaintedPromise = new Promise(r => { resolveComposerPainted = r; });

class Output extends Writable {
  isTTY = true;
  columns = 140;
  rows = 44;
  _write(chunk, _enc, done) {
    const str = chunk.toString('utf8');
    // First real frame paint includes composer prompt glyph '❯' or welcome screen
    if (firstPaintAt === null && (str.includes('❯') || str.includes('Session '))) {
      firstPaintAt = performance.now();
      resolveFirstPaint();
    }
    if (waitingForChar && composerPaintedAt === null && str.includes('Z')) {
      composerPaintedAt = performance.now();
      resolveComposerPainted();
    }
    done();
  }
}

const tConfig0 = performance.now();
const config = await loadConfig(cwd, {}, process.env, home, home);
applyTheme(config.theme);
const tConfigDone = performance.now();

const tApp0 = performance.now();
const application = await createApplication({
  cwd,
  config,
  env: process.env,
  resourceOptions: {home, boundary: home},
  authPath: home + '/.logox/auth.json',
  ...(resume ? {resume: true} : {}),
});
const tAppDone = performance.now();

const input = new Input();
const output = new Output();
const tRender0 = performance.now();
const instance = renderTerminal(createElement(ApplicationStage, {application}), {
  stdout: output, stdin: input, stderr: output,
  interactive: true, alternateScreen: true, incrementalRendering: true,
  maxFps: 60, patchConsole: false, exitOnCtrlC: false,
});

await Promise.race([
  firstPaintPromise,
  new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for first TUI paint')), 15_000)),
]);
await instance.waitUntilRenderFlush();
const tFirstFrameFlush = performance.now();

// Verify composer accepts input immediately and paints the typed character
waitingForChar = true;
const tKeySent = performance.now();
input.write('Z');
await Promise.race([
  composerPaintedPromise,
  new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for composer input echo')), 10_000)),
]);
await instance.waitUntilRenderFlush();
const tComposerReady = performance.now();

const mem = process.memoryUsage();
const result = {
  importMs: +(tImportsDone - tImports0).toFixed(2),
  configMs: +(tConfigDone - tConfig0).toFixed(2),
  createAppMs: +(tAppDone - tApp0).toFixed(2),
  mountToFirstPaintMs: +((firstPaintAt ?? tFirstFrameFlush) - tRender0).toFixed(2),
  coldToFirstPaintMs: +((firstPaintAt ?? tFirstFrameFlush) - tProcessStart).toFixed(2),
  coldToComposerReadyMs: +((composerPaintedAt ?? tComposerReady) - tProcessStart).toFixed(2),
  firstKeystrokeMs: +((composerPaintedAt ?? tComposerReady) - tKeySent).toFixed(2),
  rssMb: +(mem.rss / (1024 * 1024)).toFixed(2),
  heapUsedMb: +(mem.heapUsed / (1024 * 1024)).toFixed(2),
};

instance.unmount();
await instance.waitUntilExit();
await application.close();
input.destroy();
output.destroy();

process.stdout.write('__TUI_COLD__:' + JSON.stringify(result) + '\n');
process.exit(0);
