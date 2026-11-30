import {readFileSync, writeFileSync} from 'node:fs';
import pngjs from 'pngjs';

const [id, output, tinySize, ...sources] = process.argv.slice(2);
const dimensions = /^(\d+)x(\d+)$/.exec(tinySize ?? '');
if (!id || !output || !dimensions || !sources.length || !Number(dimensions[1]) || !Number(dimensions[2])) {
  throw new Error('Usage: node scripts/theater-art-from-png.mjs <id> <output.json> <tiny-width>x<tiny-height> [pose=]<frame.png> ...');
}

const glyphs = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const heldPoses = new Set(['hold-report', 'bow', 'cane-raise', 'nod', 'shake', 'curtain']);
const colors = new Map();
const frames = new Map();
for (const source of sources) {
  const prefix = /^([a-z][a-z-]*)=/.exec(source);
  const pose = prefix?.[1] ?? 'idle';
  const file = prefix ? source.slice(prefix[0].length) : source;
  const image = pngjs.PNG.sync.read(readFileSync(file));
  const list = frames.get(pose) ?? [];
  list.push(image);
  frames.set(pose, list);
}
const idle = frames.get('idle')?.[0];
if (!idle) throw new Error('Include at least one idle PNG');
for (const list of frames.values()) for (const {width, height} of list) {
  if (width !== idle.width || height !== idle.height) throw new Error('All source frames must share a canvas size');
}

function pixelGlyph(data, offset) {
  if (data[offset + 3] < 128) return '.';
  const color = '#' + data.subarray(offset, offset + 3).toString('hex');
  const known = colors.get(color);
  if (known) return known;
  let code = 0x100 + colors.size - glyphs.length;
  if (code >= 0xd800) code += 0x800;
  if (code > 0xfffd) throw new Error('Too many distinct colors for the theater palette');
  const glyph = glyphs[colors.size] ?? String.fromCharCode(code);
  colors.set(color, glyph);
  return glyph;
}

function size(width, height) {
  const poses = Object.fromEntries([...frames].map(([pose, list]) => [pose, {
    loop: !heldPoses.has(pose), frameMs: pose === 'idle' ? 650 : 80, frames: list.map(image => Array.from({length: height}, (_, y) => {
      const sourceY = Math.floor((y + 0.5) * image.height / height);
      return Array.from({length: width}, (_, x) => {
        const sourceX = Math.floor((x + 0.5) * image.width / width);
        return pixelGlyph(image.data, (sourceY * image.width + sourceX) * 4);
      }).join('');
    })),
  }]));
  return {width, height, poses};
}

const mini = size(idle.width, idle.height);
const tiny = size(Number(dimensions[1]), Number(dimensions[2]));
const palette = Object.fromEntries([...colors].map(([color, glyph]) => [glyph, color]));
writeFileSync(output, JSON.stringify({id, palette, sizes: {tiny, mini, full: mini}}, null, 2) + '\n');
