// LOGOX concept film: an HTML stage seeked frame by frame in Chromium, piped to ffmpeg.
//   npm run build                     (the critter sprites are baked from dist/)
//   node scripts/promo-concept/render.mjs                    -> assets/promo/logox-concept.mp4
//   node scripts/promo-concept/render.mjs --stills 2,6.5,12  -> PNG stills in the scratch folder printed at the end
//   node scripts/promo-concept/render.mjs --from 0 --to 16   -> only that time range
// The stage itself is stage.js + stage.css beside this file; everything on screen is drawn there from `seek(t)`.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const {values} = parseArgs({options: {stills: {type: 'string'}, from: {type: 'string'}, to: {type: 'string'}, fps: {type: 'string'}, out: {type: 'string'}}});
const FPS = Number(values.fps ?? 30);

// ---- critter sprites, baked from the real theater art and pose recipes ----
const art = await import(pathToFileURL(join(root, 'dist/src/tui/theater/critter-art.js')).href);
const critter = await import(pathToFileURL(join(root, 'dist/src/tui/theater/critter.js')).href);
const POSES = ['idle', 'hop', 'wave', 'happy', 'doze', 'type', 'write', 'plan', 'letter', 'conduct', 'salute', 'walking', 'read', 'think', 'easel', 'bench', 'surprised', 'sit', 'lookAround', 'stretch', 'yawn'];
const CAST = {logox: ['logox'], techne: ['techne'], kalon: ['kalon'], aletheia: ['aletheia'], recruit: ['logox', '#B48EAD']};
const sprites = {};
for (const [name, [id, tint]] of Object.entries(CAST)) {
  const source = art.loadCritter(id, tint);
  sprites[name] = {width: source.width, height: source.height, poses: {}};
  for (const pose of POSES) {
    if (!critter.critterRecipes[pose]) continue;
    const length = critter.poseDuration(pose);
    sprites[name].poses[pose] = {loop: critter.critterRecipes[pose].loop, frames: Array.from({length}, (_, tick) => {
      const grid = critter.composeCritter(source, pose, tick, {});
      return {pixels: grid.pixels, symbol: grid.symbol ?? null, lift: grid.lift ?? 0};
    })};
  }
}
const symbols = art.loadCritterSymbols();

// ---- brand logo cells (pixel flower), shaded like the old film ----
const brand = join(root, 'assets', 'brand');
const master = JSON.parse(readFileSync(join(brand, 'master-52.json'), 'utf8'));
const LOGO = {B: '#97B5E8', b: '#7DA1DE', d: '#6688C8', W: '#F4F1EA', w: '#E8E4DA', e: '#CCC7BB'};
function shade(grid) {
  const at = (x, y) => grid[y]?.[x] ?? '.';
  const LIT = {b: 'B', w: 'W'}, DIM = {b: 'd', w: 'e'};
  return grid.map((row, y) => [...row].map((c, x) => {
    if (c === '.') return c;
    const lit = (at(x - 1, y) !== c && at(x, y - 1) !== c);
    const dark = (at(x + 1, y) !== c && at(x, y + 1) !== c);
    return lit && !dark ? LIT[c] ?? c : dark && !lit ? DIM[c] ?? c : c;
  }).join(''));
}
const logoCells = [];
shade(master).forEach((row, y) => [...row].forEach((c, x) => {if (c !== '.') logoCells.push([x, y, LOGO[c] ?? '#7DA1DE']);}));

// ---- page ----
const pelican = readFileSync(join(root, 'tests', 'promo', 'pelican.ts'), 'utf8');
const pick = name => {const m = new RegExp(`export const ${name} = \`([\\s\\S]*?)\`;`).exec(pelican); return m[1].replace(/\\`/g, '`').replace(/\\\\/g, '\\');};
const pelicanSvg = pick('PELICAN_SVG'); // static: the stage turns the wheels itself, so every frame is deterministic
const data = {sprites, symbols, logo: {size: master.length, cells: logoCells}, pelicanSvg};
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${readFileSync(join(here, 'stage.css'), 'utf8')}</style></head>
<body><div id="stage"></div><script>window.DATA = ${JSON.stringify(data)};</script><script>${readFileSync(join(here, 'stage.js'), 'utf8')}</script></body></html>`;
const work = join(tmpdir(), 'logox-concept');
mkdirSync(work, {recursive: true});
const page_ = join(work, 'stage.html');
writeFileSync(page_, html);

const browser = await chromium.launch();
const page = await browser.newPage({viewport: {width: 1920, height: 1080}, deviceScaleFactor: 1});
page.on('pageerror', error => {console.error('stage error:', error.message); process.exitCode = 1;});
await page.goto(pathToFileURL(page_).href);
await page.evaluate(() => document.fonts.ready);
const DURATION = await page.evaluate(() => window.DURATION);

if (values.stills) {
  const times = values.stills.split(',').map(Number);
  for (const t of times) {
    await page.evaluate(time => window.seek(time), t);
    const file = join(work, `still-${String(t).replace('.', '_')}.png`);
    await page.screenshot({path: file});
    console.log(file);
  }
  await browser.close();
  process.exit();
}

const from = Number(values.from ?? 0), to = Math.min(Number(values.to ?? DURATION), DURATION);
const out = values.out ?? join(root, 'assets', 'promo', 'logox-concept.mp4');
mkdirSync(dirname(out), {recursive: true});
const ffmpeg = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow', '-movflags', '+faststart', out], {stdio: ['pipe', 'inherit', 'inherit']});
const frames = Math.round((to - from) * FPS);
for (let i = 0; i < frames; i++) {
  await page.evaluate(time => window.seek(time), from + i / FPS);
  const png = await page.screenshot({type: 'png'});
  if (!ffmpeg.stdin.write(png)) await new Promise(resolve => ffmpeg.stdin.once('drain', resolve));
  if (i % FPS === 0) process.stdout.write(`\r${(from + i / FPS).toFixed(0)}s / ${to}s`);
}
ffmpeg.stdin.end();
const code = await new Promise(resolve => ffmpeg.on('close', resolve));
await browser.close();
console.log(code === 0 ? `\n${out}` : `\nffmpeg exited with ${code}`);
