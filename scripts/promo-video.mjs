// Run: node scripts/promo-video.mjs
// Renders Logox v1 Launch Promo Video (1920x1080, 30fps, 26s, H.264 + AAC)
// directly from the brand sources in assets/brand/ into assets/promo/logox-promo-v1.mp4.

import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const brandDir = join(root, 'assets', 'brand');
const promoDir = join(root, 'assets', 'promo');
mkdirSync(promoDir, { recursive: true });

const master = JSON.parse(readFileSync(join(brandDir, 'master-52.json'), 'utf8'));
const outlines = JSON.parse(readFileSync(join(brandDir, 'outlines.json'), 'utf8'));
const bannerSvg = readFileSync(join(root, 'assets', 'banner.svg'), 'utf8');

const FPS = 30;
const DURATION_S = 26;
const TOTAL_FRAMES = FPS * DURATION_S; // 780
const OUT_MP4 = join(promoDir, 'logox-promo-v1.mp4');
const OUT_POSTER = join(promoDir, 'logox-promo-v1-poster.png');

// Brand colors (from scripts/brand-assets.mjs and docs/COLORS.md)
const DARK = { B: '#97B5E8', b: '#7DA1DE', d: '#6688C8', W: '#F4F1EA', w: '#E8E4DA', e: '#CCC7BB' };

function shade(grid) {
  const n = grid.length, at = (x, y) => grid[y]?.[x] ?? '.';
  const LIT = { b: 'B', w: 'W' }, DIM = { b: 'd', w: 'e' };
  const toned = grid.map((row, y) => [...row].map((c, x) => {
    if (c === '.') return c;
    const lit = (at(x - 1, y) !== c && at(x, y - 1) !== c) || (at(x - 1, y - 1) === '.' && (at(x - 1, y) !== c || at(x, y - 1) !== c));
    const dark = (at(x + 1, y) !== c && at(x, y + 1) !== c) || (at(x + 1, y + 1) === '.' && (at(x + 1, y) !== c || at(x, y + 1) !== c));
    return lit && !dark ? LIT[c] : dark && !lit ? DIM[c] : c;
  }));
  const base = { B: 'b', d: 'b', W: 'w', e: 'w' };
  return toned.map((row, y) => row.map((t, x) => {
    if (!base[t]) return t;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && toned[y + dy]?.[x + dx] === t) return t;
    return base[t];
  }).join('')).slice(0, n);
}

function pixels(rows, palette, x0 = 0, y0 = 0, cell = 1) {
  const out = [];
  rows.forEach((row, y) => {
    for (let start = 0, x = 1; x <= row.length; x++) {
      if (x < row.length && row[x] === row[start]) continue;
      if (row[start] !== '.') out.push(`<rect x="${+(x0 + start * cell).toFixed(2)}" y="${+(y0 + y * cell).toFixed(2)}" width="${+((x - start) * cell).toFixed(2)}" height="${+cell.toFixed(2)}" fill="${palette[row[start]]}"/>`);
      start = x;
    }
  });
  return `<g shape-rendering="crispEdges">${out.join('')}</g>`;
}

function textPaths(face, value, size, x, y, fill, tracking = 0) {
  const k = size / face.upm, parts = [];
  let pen = 0;
  for (const ch of value) {
    const glyph = face.glyphs[ch];
    if (!glyph) continue;
    if (glyph.d) parts.push(`<path transform="matrix(${k} 0 0 ${-k} ${+(x + pen).toFixed(2)} ${+y.toFixed(2)})" d="${glyph.d}"/>`);
    pen += glyph.advance * k + tracking * size;
  }
  return [`<g fill="${fill}">${parts.join('')}</g>`, pen - tracking * size];
}

function core() {
  const c = master.length / 2;
  const kept = master.map((row, y) => [...row].map((p, x) => Math.abs(x + 0.5 - c) + Math.abs(y + 0.5 - c) <= 12.5 ? p : '.').join(''));
  const live = kept.filter(row => row.replace(/\./g, ''));
  const left = Math.min(...live.map(row => row.search(/[^.]/))), right = Math.max(...live.map(row => row.replace(/\.+$/, '').length));
  return live.map(row => row.slice(left, right));
}

function wordmarkSvg(ink, palette) {
  const face = outlines.wordmark, size = face.upm * 100 / face.capHeight, track = 0.12 * size;
  let x = 0;
  const parts = [];
  for (const ch of 'LOG') { const [svg, w] = textPaths(face, ch, size, x, 100, ink); parts.push(svg); x += w + track; }
  const crop = core(), height = 94, cell = height / crop.length, oWidth = face.glyphs.O.advance * size / face.upm;
  parts.push(pixels(crop, palette, x + (oWidth - crop[0].length * cell) / 2, (100 - height) / 2, cell));
  x += oWidth + track;
  const [svg, w] = textPaths(face, 'X', size, x, 100, ink);
  parts.push(svg);
  return { svg: parts.join(''), width: x + w };
}

const shadedMaster = shade(master);
const wm = wordmarkSvg('#E8E4DA', DARK);
const [taglineSvg] = textPaths(outlines.tagline, outlines.tagline.text, 29, 0, 29, '#E8E4DA');

// Build individual pixel data list for the Act 1 blossom reveal (sorted by radial distance from center 25.5, 25.5)
const flowerCells = [];
shadedMaster.forEach((row, y) => {
  [...row].forEach((ch, x) => {
    if (ch === '.') return;
    const dx = x - 25.5, dy = y - 25.5;
    const dist = Math.hypot(dx, dy);
    const angle = Math.atan2(dy, dx);
    flowerCells.push({ x, y, color: DARK[ch], dist, angle });
  });
});

// ---- Minimalist Ambient + UI Sound Synthesis (48kHz Stereo 16-bit PCM WAV) ----
function synthesizeAudio(wavPath) {
  const SR = 48000;
  const N = Math.floor(SR * DURATION_S);
  const L = new Float32Array(N);
  const R = new Float32Array(N);

  const addTone = (t0, dur, freq, amp, type = 'sine', pan = 0, attack = 0.012, harmonic = 0.18) => {
    const start = Math.max(0, Math.floor(t0 * SR));
    const end = Math.min(N, Math.floor((t0 + dur) * SR));
    const gL = amp * Math.cos((pan + 1) * Math.PI * 0.25);
    const gR = amp * Math.sin((pan + 1) * Math.PI * 0.25);
    for (let i = start; i < end; i++) {
      const dt = (i - start) / SR;
      const env = (dt < attack ? dt / attack : 1) * Math.exp(-3.6 * Math.max(0, dt - attack) / dur) * (1 - Math.pow(dt / dur, 4));
      let s = 0;
      if (type === 'sine') s = Math.sin(2 * Math.PI * freq * dt) + harmonic * Math.sin(4 * Math.PI * freq * dt) * Math.exp(-5 * dt);
      else if (type === 'pad') s = Math.sin(2 * Math.PI * freq * dt) * 0.75 + Math.sin(2 * Math.PI * (freq * 1.003) * dt) * 0.25;
      else if (type === 'click') s = Math.sin(2 * Math.PI * freq * dt * Math.exp(-40 * dt)) * Math.exp(-75 * dt);
      L[i] += s * env * gL;
      R[i] += s * env * gR;
    }
  };

  // Warm atmospheric pad across the film (C2 / G2 / D3 / Eb3 / Bb3 warm suspended voicing)
  const padChord1 = [130.81, 196.0, 293.66, 311.13, 466.16]; // Cm9(11) airy
  padChord1.forEach((f, idx) => addTone(0.2, 20.5, f, idx === 0 ? 0.08 : 0.032, 'pad', (idx - 2) * 0.18, 2.2, 0));

  // Act 6 resolving warm major chord (EbMaj9 from 20.0s -> 26.0s)
  const padChord2 = [155.56, 233.08, 293.66, 392.0, 587.33];
  padChord2.forEach((f, idx) => addTone(19.8, 6.2, f, idx === 0 ? 0.085 : 0.038, 'pad', (idx - 2) * 0.2, 1.4, 0));

  // Act 1: Blossom crystalline notes (0.8s -> 2.3s)
  [523.25, 587.33, 622.25, 783.99, 932.33, 1046.5].forEach((f, i) => {
    addTone(0.82 + i * 0.22, 1.4, f, 0.048, 'sine', (i % 2 === 0 ? -0.35 : 0.35), 0.008, 0.22);
  });

  // Act 2: Crisp terminal reveal & realistic typing clicks (3.4s, 4.13s -> 5.87s, Enter @ 5.95s)
  addTone(3.4, 0.55, 220, 0.06, 'sine', 0, 0.01, 0.1);
  for (let i = 0; i < 34; i++) {
    const t = 4.15 + i * 0.05 + ((i * 7) % 3) * 0.006;
    addTone(t, 0.035, 900 + ((i * 137) % 420), 0.042, 'click', ((i % 5) - 2) * 0.12, 0.001, 0);
  }
  // Enter + 3 parallel dispatches
  addTone(5.95, 0.65, 392.0, 0.075, 'sine', 0, 0.005, 0.25);
  addTone(6.35, 0.9, 523.25, 0.055, 'sine', -0.5, 0.01, 0.18);
  addTone(6.50, 0.9, 622.25, 0.055, 'sine', 0.0, 0.01, 0.18);
  addTone(6.65, 0.9, 783.99, 0.055, 'sine', 0.5, 0.01, 0.18);

  // Act 3: Lock & SendMessage pulse (11.2s, 11.7s, 12.8s)
  addTone(11.15, 0.45, 783.99, 0.05, 'sine', -0.25, 0.006, 0.15);
  addTone(11.65, 0.6, 1046.5, 0.048, 'sine', 0.3, 0.006, 0.2);

  // Act 4: Three crisp bento card transitions (14.5s, 16.17s, 17.83s)
  addTone(14.50, 0.5, 466.16, 0.055, 'sine', -0.2, 0.005, 0.15);
  addTone(16.17, 0.5, 587.33, 0.055, 'sine', 0.0, 0.005, 0.15);
  addTone(17.83, 0.5, 698.46, 0.055, 'sine', 0.2, 0.005, 0.15);

  // Act 5-6: Convergence & Banner Sheen Lockup (20.2s, 22.3s, 23.0s)
  addTone(20.1, 1.5, 311.13, 0.07, 'sine', 0, 0.02, 0.2);
  addTone(22.3, 2.5, 622.25, 0.06, 'sine', -0.25, 0.015, 0.25);
  addTone(22.45, 2.5, 783.99, 0.06, 'sine', 0.25, 0.015, 0.25);
  addTone(22.65, 2.8, 932.33, 0.055, 'sine', 0, 0.02, 0.2);

  // Master soft limiter + fade in/out -> 16-bit PCM WAV
  const pcm = Buffer.alloc(44 + N * 4);
  pcm.write('RIFF', 0);
  pcm.writeUInt32LE(36 + N * 4, 4);
  pcm.write('WAVE', 8);
  pcm.write('fmt ', 12);
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(2, 22);
  pcm.writeUInt32LE(SR, 24);
  pcm.writeUInt32LE(SR * 4, 28);
  pcm.writeUInt16LE(4, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36);
  pcm.writeUInt32LE(N * 4, 40);

  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const masterFade = Math.min(1, t / 0.35) * Math.min(1, (DURATION_S - t) / 1.4);
    const l = Math.tanh(L[i] * masterFade * 1.4);
    const r = Math.tanh(R[i] * masterFade * 1.4);
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(l * 32000))), 44 + i * 4);
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(r * 32000))), 44 + i * 4 + 2);
  }
  writeFileSync(wavPath, pcm);
}

// ---- HTML Stage Generator (driven deterministically by window.seekFrame(frame)) ----
function buildStageHtml() {
  const bannerInner = bannerSvg
    .replace(/^<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .replace(/<title>.*?<\/title>/, '');

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px; height: 1080px; overflow: hidden;
    background: #0A0E16; color: #E8E6E0;
    font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: 'Cascadia Mono', 'Consolas', 'DejaVu Sans Mono', monospace; }
  #stage {
    position: relative; width: 1920px; height: 1080px; overflow: hidden;
    background: radial-gradient(ellipse 110% 85% at 50% 42%, #151C2B 0%, #0D121C 58%, #070A10 100%);
  }
  #dotgrid {
    position: absolute; inset: 0; pointer-events: none;
    background-image: radial-gradient(rgba(125,161,222,0.18) 1px, transparent 1px);
    background-size: 28px 28px;
    mask-image: radial-gradient(ellipse 75% 75% at 50% 50%, #000 35%, transparent 95%);
  }
  .aura {
    position: absolute; border-radius: 50%; filter: blur(110px); pointer-events: none;
  }
  .layer { position: absolute; inset: 0; pointer-events: none; }
  .corner-ticks {
    position: absolute; inset: 36px; pointer-events: none;
    border: 1px solid rgba(125,161,222,0.06);
  }
  /* Terminal Stage Shell */
  #terminal {
    position: absolute; left: 180px; top: 108px; width: 1560px; height: 816px;
    border-radius: 22px;
    background: linear-gradient(165deg, #161E2E 0%, #111723 55%, #0D121C 100%);
    border: 1px solid rgba(125, 161, 222, 0.22);
    box-shadow: 0 36px 90px rgba(0,0,0,0.68), inset 0 1px 0 rgba(190,215,255,0.16);
    overflow: hidden;
    transform-origin: center center;
  }
  .term-top {
    height: 48px; padding: 0 24px;
    display: flex; align-items: center; justify-content: space-between;
    border-bottom: 1px solid rgba(52, 66, 92, 0.55);
    background: rgba(14, 19, 30, 0.65);
    font-size: 14px; color: #969EB0;
  }
  .term-dots { display: flex; gap: 8px; align-items: center; }
  .term-dot { width: 10px; height: 10px; border-radius: 50%; background: #2A3447; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 10px; border-radius: 999px; font-size: 12px;
    border: 1px solid rgba(125,161,222,0.28); background: rgba(125,161,222,0.08); color: #B8CCF0;
  }
  .prompt-box {
    margin: 26px 28px 18px; padding: 18px 22px;
    border-radius: 14px; background: rgba(20, 27, 41, 0.85);
    border: 1px solid rgba(215, 119, 87, 0.28);
    border-left: 4px solid #D77757;
    display: flex; align-items: center; justify-content: space-between; gap: 18px;
  }
  .prompt-text { font-size: 20px; color: #F0EEE8; letter-spacing: -0.2px; }
  .enter-key {
    padding: 5px 12px; border-radius: 8px; font-size: 13px; color: #D77757;
    border: 1px solid rgba(215,119,87,0.45); background: rgba(215,119,87,0.12);
    flex-shrink: 0;
  }
  .director-line {
    margin: 0 28px 16px; padding: 14px 20px; border-radius: 12px;
    background: rgba(125,161,222,0.08); border: 1px solid rgba(125,161,222,0.24);
    border-left: 4px solid #7DA1DE;
    display: flex; align-items: center; justify-content: space-between;
    font-size: 16px; color: #DCE6F7;
  }
  .cards-grid {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px;
    margin: 14px 28px 0; height: 468px; position: relative;
  }
  .actor-card {
    border-radius: 16px; padding: 20px;
    background: linear-gradient(180deg, rgba(25,33,50,0.94) 0%, rgba(18,24,37,0.96) 100%);
    border: 1px solid rgba(60, 74, 102, 0.6);
    display: flex; flex-direction: column; gap: 14px;
    position: relative; overflow: hidden;
  }
  .card-head {
    display: flex; align-items: center; justify-content: space-between;
    padding-bottom: 12px; border-bottom: 1px solid rgba(60,74,102,0.45);
  }
  .card-title { font-size: 19px; font-weight: 700; display: flex; align-items: center; gap: 9px; }
  .card-sub { font-size: 13px; color: #969EB0; margin-top: 2px; }
  .timer { font-size: 13px; padding: 3px 9px; border-radius: 999px; background: rgba(255,255,255,0.05); color: #A6B0C4; }
  .code-block {
    background: #0C1019; border: 1px solid rgba(55,68,94,0.6); border-radius: 10px;
    padding: 14px; font-size: 13.5px; line-height: 1.68; overflow: hidden;
  }
  .diff-del { color: #E58C97; background: rgba(229,140,151,0.09); padding: 1px 6px; border-radius: 4px; display: block; }
  .diff-add { color: #8DD0A8; background: rgba(127,174,153,0.10); padding: 1px 6px; border-radius: 4px; display: block; margin-top: 2px; }
  .ui-preview {
    background: #0C1019; border: 1px solid rgba(179,160,212,0.28); border-radius: 10px; padding: 14px;
    display: flex; flex-direction: column; gap: 10px;
  }
  .wcag-pill {
    display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600;
    color: #7FAE99; background: rgba(127,174,153,0.12); border: 1px solid rgba(127,174,153,0.35);
    padding: 4px 10px; border-radius: 999px; width: fit-content;
  }
  .test-row {
    display: flex; align-items: center; gap: 10px; font-size: 14px;
    padding: 8px 12px; border-radius: 8px; background: rgba(127,174,153,0.08);
    border: 1px solid rgba(127,174,153,0.2); color: #D7ECE2;
  }
  /* Live bottom 4-track cadence strip inside terminal */
  .term-cadence {
    position: absolute; left: 28px; right: 28px; bottom: 24px;
    padding: 12px 18px; border-radius: 12px;
    background: rgba(11, 15, 23, 0.85); border: 1px solid rgba(60, 74, 102, 0.45);
    display: flex; align-items: center; gap: 16px;
  }
  .cadence-rows { flex: 1; display: flex; flex-direction: column; gap: 6px; }
  .cadence-rail { height: 5px; border-radius: 3px; background: #192233; position: relative; overflow: hidden; }
  .cadence-seg { position: absolute; top: 0; bottom: 0; border-radius: 3px; }
  /* Lock / Message overlay */
  #coord-overlay {
    position: absolute; left: 50%; top: 530px; transform: translateX(-50%);
    padding: 12px 22px; border-radius: 999px;
    background: rgba(15, 21, 33, 0.96);
    border: 1px solid rgba(127,174,153,0.55);
    box-shadow: 0 18px 50px rgba(0,0,0,0.65);
    display: flex; align-items: center; gap: 14px; font-size: 15px; color: #E8E6E0;
  }
  /* Floating editorial caption */
  #caption {
    position: absolute; left: 0; right: 0; bottom: 52px; text-align: center;
    font-size: 28px; font-weight: 500; letter-spacing: 0.4px; color: #E8E6E0;
  }
  #caption span { color: #7DA1DE; }
  /* Act 4 Bento */
  #act4 {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  }
  .bento-card {
    width: 1180px; border-radius: 26px; padding: 52px 58px;
    background: linear-gradient(160deg, #192234 0%, #111723 100%);
    border: 1px solid rgba(125,161,222,0.28);
    box-shadow: 0 40px 100px rgba(0,0,0,0.65), inset 0 1px 0 rgba(210,230,255,0.18);
  }
  .bento-kicker { font-size: 15px; letter-spacing: 2.5px; text-transform: uppercase; margin-bottom: 14px; }
  .bento-h { font-size: 46px; font-weight: 700; color: #F2F0EA; margin-bottom: 24px; letter-spacing: -0.5px; }
  .bento-body { font-size: 21px; color: #A8B1C4; line-height: 1.6; }
  .theme-chip {
    flex: 1; padding: 18px; border-radius: 14px; border: 1px solid rgba(255,255,255,0.08);
  }
  /* Finale */
  #finale-wrap {
    position: absolute; inset: 0; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 38px;
  }
  #banner-card-wrap {
    position: relative; width: 1380px; height: 422px;
    filter: drop-shadow(0 30px 70px rgba(0,0,0,0.55));
  }
  .cta-pill {
    display: inline-flex; align-items: center; gap: 18px;
    padding: 16px 32px; border-radius: 999px;
    background: rgba(22, 30, 45, 0.92);
    border: 1px solid rgba(125, 161, 222, 0.35);
    font-size: 22px; color: #E8E6E0;
  }
</style>
</head>
<body>
<div id="stage">
  <div id="dotgrid"></div>
  <div id="aura1" class="aura" style="width:700px;height:700px;left:220px;top:120px;background:#7DA1DE;opacity:0.06;"></div>
  <div id="aura2" class="aura" style="width:620px;height:620px;right:180px;bottom:80px;background:#B3A0D4;opacity:0.05;"></div>
  <div class="corner-ticks"></div>

  <!-- ACT 1: Seed & Pixel Blossom -->
  <div id="act1" class="layer" style="display:flex;flex-direction:column;align-items:center;justify-content:center;">
    <svg id="blossom-svg" width="468" height="468" viewBox="0 0 468 468" style="overflow:visible"></svg>
    <div id="act1-cursor" class="mono" style="position:absolute;font-size:48px;color:#7DA1DE;display:flex;align-items:center;gap:10px;">
      <span>❯</span><span id="cursor-block" style="display:inline-block;width:22px;height:44px;background:#D77757;border-radius:3px;"></span>
    </div>
    <div id="act1-title" class="mono" style="margin-top:34px;font-size:20px;letter-spacing:6px;color:#9BA5B8;opacity:0;">
      ONE TERMINAL · FOUR MINDS
    </div>
  </div>

  <!-- ACT 2 & 3: Live TUI Workspace -->
  <div id="act23" class="layer" style="opacity:0;">
    <div id="terminal">
      <div class="term-top">
        <div style="display:flex;align-items:center;gap:14px;">
          <div class="term-dots"><div class="term-dot"></div><div class="term-dot"></div><div class="term-dot"></div></div>
          <span class="mono" style="color:#E8E6E0;font-weight:600;">◈ Logox</span>
          <span class="mono" style="color:#6E788C;">~/projects/payments-api</span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;" class="mono">
          <span class="pill">mode: auto</span>
          <span class="pill" style="border-color:rgba(229,192,123,0.3);background:rgba(229,192,123,0.08);color:#E5C07B;">logox-dark</span>
          <span style="font-size:12px;color:#788296;">ctx 18k/200k</span>
        </div>
      </div>

      <div class="prompt-box">
        <div class="mono prompt-text"><span style="color:#D77757;margin-right:10px;">❯</span><span id="typed-prompt"></span><span id="prompt-caret" style="display:inline-block;width:10px;height:22px;background:#D77757;vertical-align:text-bottom;margin-left:3px;"></span></div>
        <div id="enter-badge" class="mono enter-key">↵ Enter</div>
      </div>

      <div id="director-row" class="director-line" style="opacity:0;transform:translateY(10px);">
        <div class="mono" style="display:flex;align-items:center;gap:10px;">
          <span style="color:#7DA1DE;font-weight:700;">◈ Logox</span>
          <span id="director-msg">Splitting request into 3 isolated dispatches...</span>
        </div>
        <span id="director-badge" class="mono pill">3 active</span>
      </div>

      <!-- Dispatch bezier traces -->
      <svg id="dispatch-svg" width="1504" height="58" viewBox="0 0 1504 58" style="display:block;margin:-8px 28px -10px;">
        <path id="path-1" d="M 752 2 C 752 34, 240 16, 240 56" fill="none" stroke="#E5C07B" stroke-width="2.2" stroke-dasharray="600" stroke-dashoffset="600" opacity="0.85"/>
        <path id="path-2" d="M 752 2 L 752 56" fill="none" stroke="#B3A0D4" stroke-width="2.2" stroke-dasharray="100" stroke-dashoffset="100" opacity="0.85"/>
        <path id="path-3" d="M 752 2 C 752 34, 1264 16, 1264 56" fill="none" stroke="#7FAE99" stroke-width="2.2" stroke-dasharray="600" stroke-dashoffset="600" opacity="0.85"/>
      </svg>

      <div class="cards-grid">
        <!-- Techne -->
        <div id="card-techne" class="actor-card" style="border-top:3px solid #E5C07B;opacity:0;transform:translateY(24px);">
          <div class="card-head">
            <div>
              <div class="card-title mono" style="color:#E5C07B;">⊞ Techne</div>
              <div class="card-sub mono">Editing src/store/session.ts</div>
            </div>
            <div id="timer-techne" class="timer mono">0.0s</div>
          </div>
          <div class="code-block mono">
            <div style="color:#6E788C;margin-bottom:6px;">// atomic write under lock</div>
            <span id="diff-1" class="diff-del" style="opacity:0;">- fs.writeFileSync(file, data)</span>
            <span id="diff-2" class="diff-add" style="opacity:0;">+ await withLock(file, () =&gt;</span>
            <span id="diff-3" class="diff-add" style="opacity:0;">+   atomicReplace(db, state)</span>
            <span id="diff-4" class="diff-add" style="opacity:0;">+ )</span>
          </div>
          <div id="techne-foot" class="mono" style="margin-top:auto;font-size:13px;color:#9BA5B8;display:flex;justify-content:space-between;">
            <span>● Build clean</span><span style="color:#E5C07B;">lock acquired</span>
          </div>
        </div>

        <!-- Kalon -->
        <div id="card-kalon" class="actor-card" style="border-top:3px solid #B3A0D4;opacity:0;transform:translateY(24px);">
          <div class="card-head">
            <div>
              <div class="card-title mono" style="color:#B3A0D4;">✧ Kalon</div>
              <div class="card-sub mono">Polishing src/tui/status-card.tsx</div>
            </div>
            <div id="timer-kalon" class="timer mono">0.0s</div>
          </div>
          <div class="ui-preview">
            <div id="wcag-badge" class="wcag-pill mono" style="opacity:0;">✓ WCAG AA 7.42 · Legible</div>
            <div style="display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:8px;background:#141C2B;border:1px solid rgba(179,160,212,0.22);">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span class="mono" style="font-size:13px;color:#E8E6E0;">StatusCard</span>
                <span class="mono" style="font-size:12px;color:#B3A0D4;">aligned · 12px gap</span>
              </div>
              <div style="height:6px;border-radius:3px;background:#232D42;overflow:hidden;">
                <div id="kalon-bar" style="height:100%;width:0%;background:linear-gradient(90deg,#7DA1DE,#B3A0D4);border-radius:3px;"></div>
              </div>
            </div>
          </div>
          <div class="mono" style="margin-top:auto;font-size:13px;color:#9BA5B8;display:flex;justify-content:space-between;">
            <span>● Layout verified</span><span style="color:#B3A0D4;">contrast pass</span>
          </div>
        </div>

        <!-- Aletheia -->
        <div id="card-aletheia" class="actor-card" style="border-top:3px solid #7FAE99;opacity:0;transform:translateY(24px);">
          <div class="card-head">
            <div>
              <div class="card-title mono" style="color:#7FAE99;">◎ Aletheia</div>
              <div class="card-sub mono">Verifying tests/session.test.ts</div>
            </div>
            <div id="timer-aletheia" class="timer mono">0.0s</div>
          </div>
          <div style="display:flex;flex-direction:column;gap:9px;">
            <div id="test-1" class="test-row mono" style="opacity:0;"><span style="color:#7FAE99;">✓</span><span>serializes concurrent file writes</span></div>
            <div id="test-2" class="test-row mono" style="opacity:0;"><span style="color:#7FAE99;">✓</span><span>blocks stale-read overwrite</span></div>
            <div id="test-3" class="test-row mono" style="opacity:0;"><span style="color:#7FAE99;">✓</span><span>preserves undo snapshot history</span></div>
          </div>
          <div class="mono" style="margin-top:auto;font-size:13px;color:#9BA5B8;display:flex;justify-content:space-between;">
            <span>● 14/14 assertions</span><span style="color:#7FAE99;">0 races</span>
          </div>
        </div>
      </div>

      <div id="coord-overlay" class="mono" style="opacity:0;transform:translateX(-50%) scale(0.92);">
        <span style="color:#7FAE99;">●</span>
        <span>Per-file write lock active · <span style="color:#B8CCF0;">SendMessage → @techne</span></span>
      </div>

      <!-- 4-track live cadence strip -->
      <div class="term-cadence">
        <span class="mono" style="color:#7DA1DE;font-size:16px;font-weight:700;">❯</span>
        <div class="cadence-rows">
          <div class="cadence-rail"><div id="cad-1" class="cadence-seg" style="left:0%;width:0%;background:#7DA1DE;"></div></div>
          <div class="cadence-rail"><div id="cad-2" class="cadence-seg" style="left:8%;width:0%;background:#E5C07B;"></div></div>
          <div class="cadence-rail"><div id="cad-3" class="cadence-seg" style="left:14%;width:0%;background:#B3A0D4;"></div></div>
          <div class="cadence-rail"><div id="cad-4" class="cadence-seg" style="left:24%;width:0%;background:#7FAE99;"></div></div>
        </div>
        <span class="mono" style="font-size:12px;color:#788296;">Ctrl+G switch view</span>
      </div>
    </div>

    <div id="caption" style="opacity:0;">Parallel specialists. <span>Zero file collisions.</span></div>
  </div>

  <!-- ACT 4: Rapid 3-Beat Feature Bento -->
  <div id="act4" class="layer" style="opacity:0;">
    <div id="bento-a" class="bento-card" style="position:absolute;opacity:0;">
      <div class="bento-kicker mono" style="color:#7DA1DE;">01 · RELIABILITY</div>
      <div class="bento-h">No turn limits. Verified receipts.</div>
      <div class="bento-body">
        Tasks run with <span class="mono" style="color:#E5C07B;background:rgba(229,192,123,0.12);padding:3px 10px;border-radius:6px;">max_iterations = 0</span> until genuinely complete — backed by runtime records of every file touched and command executed.
      </div>
    </div>

    <div id="bento-b" class="bento-card" style="position:absolute;opacity:0;">
      <div class="bento-kicker mono" style="color:#B8CCF0;">02 · ANAMNESIS</div>
      <div class="bento-h">Session recaps &amp; lasting project memory.</div>
      <div class="bento-body">
        When idle, <span class="mono" style="color:#C9D7F2;">◇ Anamnesis</span> writes a clear handoff note and distills conventions into <span class="mono" style="color:#7FAE99;">.logox/memory/</span> — shared automatically across all actors.
      </div>
    </div>

    <div id="bento-c" class="bento-card" style="position:absolute;opacity:0;">
      <div class="bento-kicker mono" style="color:#B3A0D4;">03 · CRAFT &amp; CONTROL</div>
      <div class="bento-h">Contrast-checked themes, cost clarity &amp; undo.</div>
      <div style="display:flex;gap:16px;margin-top:20px;">
        <div class="theme-chip" style="background:#121722;border-color:#7DA1DE;">
          <div class="mono" style="color:#7DA1DE;font-size:16px;font-weight:700;">logox-dark</div>
          <div class="mono" style="color:#969EB0;font-size:13px;margin-top:6px;">WCAG Pass · Default</div>
        </div>
        <div class="theme-chip" style="background:#1A1B26;border-color:#7AA2F7;">
          <div class="mono" style="color:#7AA2F7;font-size:16px;font-weight:700;">tokyo-night</div>
          <div class="mono" style="color:#9AA5CE;font-size:13px;margin-top:6px;">WCAG Pass · Balanced</div>
        </div>
        <div class="theme-chip" style="background:#262624;border-color:#D97757;">
          <div class="mono" style="color:#D97757;font-size:16px;font-weight:700;">claude-warm</div>
          <div class="mono" style="color:#A9A598;font-size:13px;margin-top:6px;">/usage · /undo ready</div>
        </div>
      </div>
    </div>
  </div>

  <!-- ACT 5 & 6: Convergence & Raised Banner Lockup -->
  <div id="finale-wrap" style="opacity:0;">
    <div id="banner-card-wrap">
      <svg viewBox="0 0 1280 392" width="1380" height="422" style="overflow:visible;">
        ${bannerInner}
        <!-- Extra dynamic sheen sweep during Act 6 -->
        <defs>
          <linearGradient id="anim-sheen" x1="0" y1="0" x2="1" y2="0.4">
            <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/>
            <stop offset="50%" stop-color="#C8DEFF" stop-opacity="0.14"/>
            <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
          </linearGradient>
          <clipPath id="promo-banner-clip"><rect x="10" y="6" width="1260" height="374" rx="22"/></clipPath>
        </defs>
        <g clip-path="url(#promo-banner-clip)">
          <rect id="sheen-sweep" x="-420" y="0" width="380" height="400" fill="url(#anim-sheen)" transform="skewX(-18)"/>
        </g>
      </svg>
    </div>

    <div id="cta-row" class="cta-pill mono" style="opacity:0;transform:translateY(14px);">
      <span style="color:#D77757;">$</span>
      <span>npx @kurios/logox --demo</span>
      <span style="color:#46546E;">|</span>
      <span style="color:#7DA1DE;font-size:18px;">github.com/MARKIR123/Logox</span>
    </div>
    <div id="sub-footer" class="mono" style="font-size:15px;letter-spacing:1.5px;color:#6E7A90;opacity:0;">
      EARLY PREVIEW · OPEN SOURCE TERMINAL CODING ENSEMBLE
    </div>
  </div>
</div>

<script>
const CELLS = ${JSON.stringify(flowerCells)};
const PROMPT_TEXT = "Migrate session store to SQLite, polish TUI card, verify locks.";

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const prog = (f, f0, f1) => clamp((f - f0) / (f1 - f0));
const easeOut = t => 1 - Math.pow(1 - t, 3);
const easeInOut = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

// Build pixel rects once in SVG for smooth blossom animation
const blossomSvg = document.getElementById('blossom-svg');
const cellSize = 9; // 52 * 9 = 468
const cellEls = CELLS.map(c => {
  const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  r.setAttribute('x', c.x * cellSize);
  r.setAttribute('y', c.y * cellSize);
  r.setAttribute('width', cellSize);
  r.setAttribute('height', cellSize);
  r.setAttribute('fill', c.color);
  r.setAttribute('opacity', '0');
  blossomSvg.appendChild(r);
  return { el: r, dist: c.dist };
});

window.seekFrame = (f) => {
  // Act 1: 0..108
  const act1 = document.getElementById('act1');
  const cursor = document.getElementById('act1-cursor');
  const cursorBlock = document.getElementById('cursor-block');
  const act1Title = document.getElementById('act1-title');

  const act1FadeOut = 1 - easeInOut(prog(f, 92, 112));
  act1.style.opacity = act1FadeOut;
  act1.style.transform = 'scale(' + (1 - 0.08 * easeInOut(prog(f, 92, 112))) + ')';

  // Cursor blink 0..24 then fade out
  const blinkOn = (Math.floor(f / 8) % 2) === 0;
  cursorBlock.style.opacity = blinkOn ? '1' : '0.25';
  cursor.style.opacity = 1 - easeOut(prog(f, 20, 32));
  cursor.style.transform = 'scale(' + (1 + 0.5 * easeOut(prog(f, 20, 32))) + ')';

  // Blossom pixels pop by distance 22..75
  const revealR = easeOut(prog(f, 22, 74)) * 28;
  for (const c of cellEls) {
    c.el.setAttribute('opacity', c.dist <= revealR ? '1' : '0');
  }
  const flowerScale = 0.85 + 0.15 * easeOut(prog(f, 22, 74));
  blossomSvg.style.transform = 'scale(' + flowerScale.toFixed(4) + ')';

  const t1 = easeOut(prog(f, 56, 82));
  act1Title.style.opacity = t1;
  act1Title.style.transform = 'translateY(' + (14 * (1 - t1)) + 'px)';

  // Act 2 & 3: 100..445
  const act23 = document.getElementById('act23');
  const termIn = easeOut(prog(f, 100, 126));
  const termOut = 1 - easeInOut(prog(f, 422, 444));
  act23.style.opacity = Math.min(termIn, termOut);

  const term = document.getElementById('terminal');
  term.style.transform = 'scale(' + (0.93 + 0.07 * termIn - 0.04 * (1 - termOut)).toFixed(4) + ')';

  // Typing prompt 122..176
  const typedCount = Math.floor(prog(f, 122, 176) * PROMPT_TEXT.length);
  document.getElementById('typed-prompt').textContent = PROMPT_TEXT.slice(0, typedCount);
  document.getElementById('prompt-caret').style.opacity = f < 184 && ((Math.floor(f / 6) % 2) === 0 || typedCount < PROMPT_TEXT.length) ? '1' : '0';
  const enterFlash = f >= 176 && f <= 188;
  document.getElementById('enter-badge').style.background = enterFlash ? '#D77757' : 'rgba(215,119,87,0.12)';
  document.getElementById('enter-badge').style.color = enterFlash ? '#121722' : '#D77757';

  // Director dispatch line 184..205
  const dirIn = easeOut(prog(f, 184, 204));
  const dirRow = document.getElementById('director-row');
  dirRow.style.opacity = dirIn;
  dirRow.style.transform = 'translateY(' + (12 * (1 - dirIn)) + 'px)';

  // Dispatch bezier traces 200..236
  const traceP = easeInOut(prog(f, 200, 236));
  document.getElementById('path-1').style.strokeDashoffset = (600 * (1 - traceP)).toFixed(1);
  document.getElementById('path-2').style.strokeDashoffset = (100 * (1 - traceP)).toFixed(1);
  document.getElementById('path-3').style.strokeDashoffset = (600 * (1 - traceP)).toFixed(1);

  // Actor cards reveal 224..255
  const cardData = [
    ['card-techne', 224, 'timer-techne', 1.15],
    ['card-kalon', 232, 'timer-kalon', 1.08],
    ['card-aletheia', 240, 'timer-aletheia', 1.22],
  ];
  cardData.forEach(([id, startF, timerId, speed]) => {
    const p = easeOut(prog(f, startF, startF + 22));
    const el = document.getElementById(id);
    el.style.opacity = p;
    el.style.transform = 'translateY(' + (24 * (1 - p)) + 'px)';
    const secs = Math.max(0, ((f - startF) / 30) * speed);
    document.getElementById(timerId).textContent = secs.toFixed(1) + 's';
  });

  // Diff lines in Techne (252..300)
  ['diff-1', 'diff-2', 'diff-3', 'diff-4'].forEach((id, i) => {
    document.getElementById(id).style.opacity = easeOut(prog(f, 252 + i * 11, 266 + i * 11));
  });

  // Kalon WCAG & bar (262..325)
  document.getElementById('wcag-badge').style.opacity = easeOut(prog(f, 265, 285));
  document.getElementById('kalon-bar').style.width = (easeOut(prog(f, 270, 360)) * 100).toFixed(1) + '%';

  // Aletheia tests (275..340)
  ['test-1', 'test-2', 'test-3'].forEach((id, i) => {
    document.getElementById(id).style.opacity = easeOut(prog(f, 275 + i * 18, 293 + i * 18));
  });

  // Coordination lock overlay (330..405)
  const lockIn = easeOut(prog(f, 330, 348));
  const lockOut = 1 - easeInOut(prog(f, 392, 412));
  const coord = document.getElementById('coord-overlay');
  coord.style.opacity = Math.min(lockIn, lockOut);
  coord.style.transform = 'translateX(-50%) scale(' + (0.92 + 0.08 * Math.min(lockIn, lockOut)).toFixed(4) + ')';

  // Live 4-track cadence bars grow smoothly across 200..420
  const cadP = easeOut(prog(f, 200, 410));
  document.getElementById('cad-1').style.width = (cadP * 92).toFixed(1) + '%';
  document.getElementById('cad-2').style.width = (clamp((cadP - 0.05) / 0.95) * 78).toFixed(1) + '%';
  document.getElementById('cad-3').style.width = (clamp((cadP - 0.1) / 0.9) * 74).toFixed(1) + '%';
  document.getElementById('cad-4').style.width = (clamp((cadP - 0.15) / 0.85) * 68).toFixed(1) + '%';

  // Bottom caption in Act 3 (245..420)
  const capIn = easeOut(prog(f, 245, 268));
  const capOut = 1 - easeInOut(prog(f, 410, 432));
  document.getElementById('caption').style.opacity = Math.min(capIn, capOut);

  // Act 4: 3 rapid feature cards (435..590)
  const act4 = document.getElementById('act4');
  act4.style.opacity = Math.min(easeOut(prog(f, 434, 448)), 1 - easeInOut(prog(f, 578, 594)));

  const bentos = [
    ['bento-a', 435, 486],
    ['bento-b', 485, 536],
    ['bento-c', 535, 588],
  ];
  bentos.forEach(([id, s, e]) => {
    const enter = easeOut(prog(f, s, s + 12));
    const exit = 1 - easeInOut(prog(f, e - 10, e));
    const vis = Math.min(enter, exit);
    const el = document.getElementById(id);
    el.style.opacity = vis;
    const tx = (1 - enter) * 44 - (1 - exit) * 44;
    el.style.transform = 'translateX(' + tx.toFixed(1) + 'px) scale(' + (0.97 + 0.03 * vis).toFixed(4) + ')';
  });

  // Act 5 & 6: Raised Banner Finale (588..780)
  const finWrap = document.getElementById('finale-wrap');
  const finIn = easeOut(prog(f, 588, 636));
  finWrap.style.opacity = finIn;
  document.getElementById('banner-card-wrap').style.transform = 'scale(' + (0.90 + 0.10 * finIn).toFixed(4) + ')';

  // Specular sheen glide across the raised banner card (650..725)
  const sheenP = easeInOut(prog(f, 650, 725));
  document.getElementById('sheen-sweep').setAttribute('x', (-420 + sheenP * 2120).toFixed(1));

  // CTA + Footer reveal (665..720)
  const ctaP = easeOut(prog(f, 665, 700));
  const ctaEl = document.getElementById('cta-row');
  ctaEl.style.opacity = ctaP;
  ctaEl.style.transform = 'translateY(' + (14 * (1 - ctaP)).toFixed(1) + 'px)';
  document.getElementById('sub-footer').style.opacity = easeOut(prog(f, 688, 720));
};
</script>
</body>
</html>`;
}

// ---- Render Frames & Encode via FFmpeg Pipe ----
const workTmp = join(tmpdir(), 'logox-promo-render');
mkdirSync(workTmp, { recursive: true });
const wavPath = join(workTmp, 'audio.wav');
const htmlPath = join(workTmp, 'stage.html');

console.log('Synthesizing soundtrack...');
synthesizeAudio(wavPath);
writeFileSync(htmlPath, buildStageHtml());

console.log('Launching headless Edge + ffmpeg pipe...');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
await page.goto('file:///' + htmlPath.replaceAll('\\', '/'));

const ffmpeg = spawn('ffmpeg', [
  '-y',
  '-f', 'image2pipe',
  '-vcodec', 'png',
  '-framerate', String(FPS),
  '-i', '-',
  '-i', wavPath,
  '-c:v', 'libx264',
  '-profile:v', 'high',
  '-pix_fmt', 'yuv420p',
  '-crf', '17',
  '-preset', 'medium',
  '-c:a', 'aac',
  '-b:a', '192k',
  '-shortest',
  '-movflags', '+faststart',
  OUT_MP4,
], { stdio: ['pipe', 'inherit', 'pipe'] });

let ffErr = '';
ffmpeg.stderr.on('data', d => { ffErr += d.toString(); });

for (let i = 0; i < TOTAL_FRAMES; i++) {
  await page.evaluate(idx => window.seekFrame(idx), i);
  const png = await page.screenshot({ type: 'png' });
  if (i === 710) writeFileSync(OUT_POSTER, png);
  if (!ffmpeg.stdin.write(png)) {
    await new Promise(resolve => ffmpeg.stdin.once('drain', resolve));
  }
  if ((i + 1) % 120 === 0 || i === TOTAL_FRAMES - 1) {
    console.log(`Rendered frame ${i + 1}/${TOTAL_FRAMES}`);
  }
}
ffmpeg.stdin.end();

const exitCode = await new Promise(resolve => ffmpeg.on('close', resolve));
await browser.close();
rmSync(workTmp, { recursive: true, force: true });

if (exitCode !== 0) {
  console.error(ffErr);
  process.exit(exitCode);
}
console.log('Saved promo video:', OUT_MP4);
console.log('Saved poster:', OUT_POSTER);
