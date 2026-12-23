// node scripts/perf/bench-sea.mjs [dist] [width] [height] [frames per scene]
// Fixed timeline, no sleeping: measure renderer CPU time, not the host terminal's GPU or throughput.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const [dir = 'dist', W = '200', H = '46', N = '300'] = process.argv.slice(2);
const width = Number(W), height = Number(H), frames = Number(N);
const load = name => import(pathToFileURL(resolve(dir, 'src', name + '.js')).href);
const {applyThemePreset} = await load('config/theme-presets');
const {palette} = await load('config/theme-palette');
const {TerminalPlane} = await load('tui/terminal/terminal-plane');
const {retroStart} = await load('tui/retro/start');
const {startSurface} = await load('tui/timeline/start-shell');
const {PageGlass} = await load('tui/retro/page');
const {WATER_MS} = await load('tui/retro/water');
const {pageGlass} = await load('tui/appearance/page-ground');
const {setTerminalFocus} = await load('tui/terminal/focus');
setTerminalFocus(true);
const model = {version: '0.2.0', info: ['Logox'], details: [], recent: [
  {sessionId: 'a', title: 'Chart labels in narrow windows', status: 'interrupted', when: 'Today 04:07'},
  {sessionId: 'b', title: 'Login retry loop', status: '', when: 'Today 04:07'},
]};
const code = (kind, hex) => `\x1b[${kind};2;${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(';')}m`;
let now, bytes;
const real = Date.now;
function measure(scene, fps, step) {
  const samples = [];
  let total = 0, cpu;
  for (let i = -30; i < frames; i++) {
    if (!i) cpu = process.cpuUsage();
    now += 1000 / fps;
    bytes = 0;
    const start = performance.now();
    step();
    if (i >= 0) {samples.push(performance.now() - start); total += bytes;}
  }
  const {user, system} = process.cpuUsage(cpu);
  samples.sort((a,b) => a-b);
  assert(total > 0, 'no animation output');
  const ms = (user + system) / frames / 1000;
  console.log(`${scene} ${width}x${height} @${fps}, n=${frames}: CPU ${ms.toFixed(3)} ms/frame, ${(ms * fps / 10).toFixed(1)}% core at target rate; wall p50 ${samples[frames >> 1].toFixed(2)}, p95 ${samples[Math.floor(frames * 0.95)].toFixed(2)} ms; ${(total / frames / 1024).toFixed(2)} KiB/frame, ${(total * fps / frames / 1024).toFixed(1)} KiB/s`);
}
try {
  Date.now = () => now;
  for (const theme of ['moonlight', 'morning']) {
    now = 1_790_000_000_000;
    applyThemePreset(theme, 'retro-modern');
    const surface = startSurface(retroStart, model, {width, height, pointer:null, now, motion:true}, true);
    assert(surface);
    const plane = new TerminalPlane(data => {bytes += Buffer.byteLength(data);});
    try {
      plane.afterInkWrite('\x1b[?1049h');
      plane.present({width, height, rows: [], start: 0, selection: null, motion: true, startSurface: surface});
      plane.flush();
      measure(theme + ' start', 30, () => plane.flush());
    } finally {plane.dispose();}
    const page = new PageGlass();
    const text = Array.from({length: height}, (_, y) => `\x1b[${y + 1};1H${code(48, pageGlass())}${code(38, palette.fg)}${(y % 3 ? '   Settings    Appearance' : '').padEnd(width)}\x1b[0m`).join('');
    page.after(text, width, height);
    measure(theme + ' page', 1000 / WATER_MS, () => {bytes = Buffer.byteLength(page.stir(width, height, WATER_MS));});
  }
} finally {Date.now = real; setTerminalFocus(undefined);}
