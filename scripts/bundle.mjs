// Bundles the LOGOX CLI, TUI, headless, and sixel-worker entrypoints into dist/bundle/
// with ESM code-splitting so cold startup resolves a few flat chunks instead of ~1,600 files.
// `tsc` still compiles dist/src/ and dist/tests/ for typechecking and tests.
import {cp, mkdir, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {build} from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const outdir = join(root, 'dist', 'bundle');

await rm(outdir, {recursive: true, force: true});
await mkdir(outdir, {recursive: true});

const cjsShimBanner =
  "import {createRequire as __logoxCreateRequire} from 'node:module';\n" +
  'const require = __logoxCreateRequire(import.meta.url);';

const external = [
  '@vscode/ripgrep',
  '@playwright/mcp',
  'quickjs-emscripten',
  'undici',
  'ajv',
  'ajv-formats',
  'pngjs',
  'jpeg-js',
  'react-devtools-core',
];

// 1. Main split ESM bundle: cli.js + shared flat chunks (`chunk-*.js` in dist/bundle/ so every
//    chunk shares the exact same directory depth as dist/bundle/cli.js for import.meta.url assets).
//    Also emit a tiny tui-entry.js entrypoint sharing the same chunks for offline TUI cold-start benchmarks.
await build({
  entryPoints: {
    'page-worker': join(root, 'src', 'tools', 'WebFetchTool', 'page-worker.ts'),
    'script-worker': join(root, 'src', 'tools', 'ScriptTool', 'script-worker.ts'),
    cli: join(root, 'src', 'cli.tsx'),
    'tui-entry': join(root, 'src', 'tui', 'application.tsx'),
    'app-entry': join(root, 'src', 'application.ts'),
    'config-entry': join(root, 'src', 'config', 'config.ts'),
    'theme-entry': join(root, 'src', 'tui', 'appearance', 'theme.ts'),
    'terminal-entry': join(root, 'src', 'tui', 'terminal', 'terminal.tsx'),
    'react-entry': join(root, 'node_modules', 'react', 'index.js'),
  },
  outdir,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  chunkNames: 'chunk-[name]-[hash]',
  external,
  jsx: 'automatic',
  minify: true,
  treeShaking: true,
  sourcemap: false,
  banner: {js: cjsShimBanner},
  logLevel: 'warning',
});

// 2. Standalone Sixel worker bundle (spawned via `new Worker(new URL('./sixel-worker.js', import.meta.url))`).
await build({
  entryPoints: [join(root, 'src', 'tui', 'terminal', 'sixel-worker.ts')],
  outfile: join(outdir, 'sixel-worker.js'),
  bundle: true,
  splitting: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external,
  minify: true,
  treeShaking: true,
  sourcemap: false,
  banner: {js: cjsShimBanner},
  logLevel: 'warning',
});

// 3. Copy theater JSON art assets next to dist/bundle/*.js so untouched src/tui/theater/
//    `new URL('./art/...', import.meta.url)` and `new URL('./critters/...', import.meta.url)` resolve directly.
for (const [srcRel, dstRel] of [
  ['src/tui/theater/art', 'art'],
  ['src/tui/theater/critters', 'critters'],
]) {
  const srcPath = join(root, srcRel);
  if (existsSync(srcPath)) {
    await cp(srcPath, join(outdir, dstRel), {recursive: true});
  }
}
