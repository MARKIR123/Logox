import {readFileSync, writeFileSync} from 'node:fs';
import pngjs from 'pngjs';

const [id, output, tinySize, ...args] = process.argv.slice(2);
const perchOption = args.find(arg => arg.startsWith('--perch-height='));
const perchHeight = perchOption ? Number(perchOption.slice('--perch-height='.length)) : undefined;
const sources = args.filter(arg => arg !== perchOption);
const dimensions = /^(\d+)x(\d+)$/.exec(tinySize ?? '');
if (!id || !output || !dimensions || !sources.length || !Number(dimensions[1]) || !Number(dimensions[2])) {
  throw new Error('Usage: node scripts/theater-art-from-png.mjs <id> <output.json> <tiny-width>x<tiny-height> [--perch-height=<pixels>] [pose=]<frame.png> ...');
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
if (perchHeight !== undefined && (!Number.isInteger(perchHeight) || perchHeight < 1 || perchHeight >= idle.height)) {
  throw new Error('The perch height must be a positive integer smaller than the native PNG height');
}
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

function size(width, height, sample) {
  const poses = Object.fromEntries([...frames].map(([pose, list]) => [pose, {
    loop: !heldPoses.has(pose), frameMs: pose === 'idle' ? 650 : 80, frames: list.map(image => Array.from({length: height}, (_, y) => {
      return Array.from({length: width}, (_, x) => sample(image, x, y, width, height)).join('');
    })),
  }]));
  return {width, height, poses};
}

function nearest(image, x, y, width, height) {
  const sourceX = Math.floor((x + 0.5) * image.width / width);
  const sourceY = Math.floor((y + 0.5) * image.height / height);
  return pixelGlyph(image.data, (sourceY * image.width + sourceX) * 4);
}

const mini = size(idle.width, idle.height, nearest);
const tiny = size(Number(dimensions[1]), Number(dimensions[2]), nearest);
const palette = Object.fromEntries([...colors].map(([color, glyph]) => [glyph, color]));
const sizes = {tiny, mini, full: mini};
if (perchHeight !== undefined) {
  const artColors = [...colors].map(([color, glyph]) => ({rgb: Buffer.from(color.slice(1), 'hex'), glyph}));
  const snapped = new Map();
  const area = (image, x, y, width, height) => {
    const x0 = x * image.width / width, x1 = (x + 1) * image.width / width;
    const y0 = y * image.height / height, y1 = (y + 1) * image.height / height;
    const sum = [0, 0, 0];
    let alpha = 0;
    for (let py = Math.floor(y0); py < Math.ceil(y1); py++) for (let px = Math.floor(x0); px < Math.ceil(x1); px++) {
      const at = (py * image.width + px) * 4;
      const weight = (Math.min(x1, px + 1) - Math.max(x0, px)) * (Math.min(y1, py + 1) - Math.max(y0, py)) * image.data[at + 3] / 255;
      alpha += weight;
      for (let channel = 0; channel < 3; channel++) sum[channel] += image.data[at + channel] * weight;
    }
    if (alpha < (x1 - x0) * (y1 - y0) * 0.5) return '.';
    const rgb = sum.map(channel => Math.round(channel / alpha));
    const key = rgb.join(',');
    const known = snapped.get(key);
    if (known) return known;
    let glyph = '.', distance = Infinity;
    for (const color of artColors) {
      const squared = rgb.reduce((d, value, channel) => d + (value - color.rgb[channel]) ** 2, 0);
      if (squared < distance) {glyph = color.glyph; distance = squared;}
    }
    snapped.set(key, glyph);
    return glyph;
  };
  sizes.perch = size(Math.max(1, Math.round(idle.width * perchHeight / idle.height)), perchHeight, area);
}
writeFileSync(output, JSON.stringify({id, palette, sizes}, null, 2) + '\n');
