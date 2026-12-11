// An original 8-bit score for the concept film, synthesized sample by sample (square, triangle and noise voices), plus sound effects
// placed on the film's own cue times. Writes a WAV and muxes it onto the rendered video.
//   node scripts/promo-concept/music.mjs            -> assets/promo/logox-concept-music.wav and assets/promo/logox-concept-music.mp4
import {writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SR = 44100, LENGTH = 68.5, N = Math.ceil(SR * LENGTH);
// two buses: the score sits under the sound effects (MUSIC_GAIN), so every cue stays audible
const MUSIC_GAIN = 0.35, SFX_GAIN = 1.0;
const music = [new Float32Array(N), new Float32Array(N)], sfx = [new Float32Array(N), new Float32Array(N)];
let [L, R] = music;
const BPM = 120, BEAT = 60 / BPM, BAR = 4 * BEAT, START = 3.6; // the first downbeat lands when the terminal window opens
const hz = midi => 440 * 2 ** ((midi - 69) / 12);
let seed = 7;
const noise = () => {seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x3fffffff - 1;};

// ---- voices ----
const WAVES = {
  square: (phase, duty = 0.5) => (phase % 1) < duty ? 1 : -1,
  triangle: phase => 1 - 4 * Math.abs((phase % 1) - 0.5),
};
/** One note: wave, start (s), length (s), midi, volume, pan (-1..1); short attack, gentle release, optional vibrato and pitch slide. */
function note({wave = 'square', duty = 0.5, at, len, midi, vol = 0.1, pan = 0, attack = 0.005, release = 0.06, vibrato = 0, slide = 0}) {
  const start = Math.floor(at * SR), end = Math.min(N, Math.floor((at + len + release) * SR));
  const gl = vol * Math.cos((pan + 1) * Math.PI / 4), gr = vol * Math.sin((pan + 1) * Math.PI / 4);
  let phase = 0;
  for (let i = Math.max(0, start); i < end; i++) {
    const t = (i - start) / SR;
    const f = hz(midi + slide * Math.min(1, t / Math.max(len, 0.01))) * (1 + vibrato * Math.sin(2 * Math.PI * 5.5 * t) * Math.min(1, t / 0.15));
    phase += f / SR;
    const env = Math.min(1, t / attack) * (t < len ? 1 : Math.max(0, 1 - (t - len) / release));
    const s = (wave === 'square' ? WAVES.square(phase, duty) : WAVES.triangle(phase)) * env;
    L[i] += s * gl; R[i] += s * gr;
  }
}
function drum(kind, at, vol = 0.18) {
  const len = kind === 'kick' ? 0.16 : kind === 'snare' ? 0.12 : kind === 'crash' ? 1.2 : 0.035;
  const start = Math.floor(at * SR), end = Math.min(N, start + Math.floor(len * SR));
  let phase = 0, held = 0;
  for (let i = Math.max(0, start); i < end; i++) {
    const t = (i - start) / SR, env = (1 - t / len) ** (kind === 'crash' ? 2.5 : 1.6);
    let s;
    if (kind === 'kick') {phase += (150 * Math.exp(-t * 28) + 42) / SR; s = WAVES.triangle(phase) * 1.4;}
    else {if ((i & (kind === 'hat' ? 0 : 3)) === 0) held = noise(); s = held * (kind === 'hat' ? 0.5 : 1);}
    L[i] += s * env * vol; R[i] += s * env * vol;
  }
}
const sweep = (at, from, to, len, vol = 0.05) => note({wave: 'square', duty: 0.25, at, len, midi: from, slide: to - from, vol, release: 0.03});
const blip = (at, midi, vol = 0.07, pan = 0) => note({wave: 'square', duty: 0.125, at, len: 0.07, midi, vol, pan, release: 0.05});
const chime = (at, midis, vol = 0.06) => midis.forEach((m, i) => note({wave: 'triangle', at: at + i * 0.06, len: 0.25, midi: m, vol, release: 0.4}));
const whoosh = (at, vol = 0.05) => {const s = Math.floor(at * SR), e = Math.min(N, s + Math.floor(0.35 * SR)); let y = 0;
  for (let i = s; i < e; i++) {const t = (i - s) / (e - s), a = 0.02 + 0.3 * t; y += a * (noise() - y); const v = y * Math.sin(Math.PI * t) * vol * 3; L[i] += v; R[i] += v;}};

// ---- harmony and melody ----
const CHORDS = {C: [60, 64, 67], G: [55, 59, 62], Am: [57, 60, 64], F: [53, 57, 60]};
const PROGRESSION = ['C', 'G', 'Am', 'F'];
const NIGHT = ['Am', 'F', 'C', 'G'];
const LEAD = [
  [[0, 76, .5], [.5, 79, .5], [1, 84, 1], [2, 79, .5], [2.5, 76, .5], [3, 74, 1]],
  [[0, 74, .5], [.5, 71, .5], [1, 74, 1], [2, 79, 1.5], [3.5, 77, .5]],
  [[0, 76, 1], [1, 72, .5], [1.5, 76, .5], [2, 81, 1], [3, 79, 1]],
  [[0, 77, .5], [.5, 76, .5], [1, 74, .5], [1.5, 72, .5], [2, 74, 2]],
];
const LEAD_B = [
  [[0, 84, .5], [.5, 83, .5], [1, 79, .5], [1.5, 76, .5], [2, 79, 1], [3, 81, .5], [3.5, 79, .5]],
  [[0, 79, 1], [1, 74, .5], [1.5, 79, .5], [2, 83, 1], [3, 81, 1]],
  [[0, 81, .5], [.5, 84, .5], [1, 88, 1], [2, 86, .5], [2.5, 84, .5], [3, 81, 1]],
  [[0, 81, 1], [1, 79, .5], [1.5, 77, .5], [2, 79, 1], [3, 84, 1]],
];
const NIGHT_LEAD = [[[0, 69, 2], [2, 72, 2]], [[0, 65, 2], [2, 69, 2]], [[0, 67, 4]], [[0, 62, 2], [2, 67, 2]]];

/** Sections by real time; each bar takes the section its downbeat falls in. */
const SECTIONS = [
  {until: 16.5, name: 'A'}, {until: 30.4, name: 'B'}, {until: 39.9, name: 'C'},
  {until: 47.4, name: 'night'}, {until: 64.7, name: 'D'}, {until: 99, name: 'end'},
];
for (let bar = 0; ; bar++) {
  const at = START + bar * BAR;
  if (at >= 64.8) break;
  const section = SECTIONS.find(s => at < s.until).name;
  const night = section === 'night';
  const chordName = (night ? NIGHT : PROGRESSION)[bar % 4], chord = CHORDS[chordName];
  const b = beats => at + beats * BEAT;
  // bass: root on the beat, octave bounce on the off-beats
  for (let k = 0; k < (night ? 2 : 8); k++) {
    const len = night ? 2 * BEAT * 0.95 : BEAT * 0.45;
    note({wave: 'triangle', at: b(night ? k * 2 : k * 0.5), len, midi: chord[0] - 24 + (!night && k % 2 ? 12 : 0), vol: night ? 0.16 : 0.2, release: 0.03});
  }
  // pads: soft square chord stabs (A, B, D) or a long triangle chord (night)
  if (night) chord.forEach(m => note({wave: 'triangle', at: b(0), len: BAR * 0.95, midi: m, vol: 0.035, release: 0.3}));
  else for (const beat of [1, 3]) chord.forEach((m, i) => note({wave: 'square', duty: 0.25, at: b(beat), len: BEAT * 0.25, midi: m, vol: 0.022, pan: (i - 1) * 0.4}));
  // arpeggio from B on, sparser at night
  if (section !== 'A') {
    const step = night ? 0.5 : 0.25;
    for (let k = 0; k < 4 / step; k++) note({wave: 'square', duty: 0.125, at: b(k * step), len: step * BEAT * 0.6, midi: chord[k % 3] + 12 + (k % 6 === 5 ? 12 : 0), vol: night ? 0.022 : 0.03, pan: 0.35, release: 0.03});
  }
  // lead
  const phrase = night ? NIGHT_LEAD : section === 'C' || (section === 'D' && Math.floor(bar / 4) % 2) ? LEAD_B : LEAD;
  for (const [beat, midi, len] of phrase[bar % 4]) note({wave: night ? 'triangle' : 'square', duty: 0.5, at: b(beat), len: len * BEAT * 0.9, midi, vol: night ? 0.06 : 0.055, pan: -0.15, vibrato: len >= 1 ? 0.006 : 0});
  // drums
  if (!night) {
    for (const beat of [0, 2]) drum('kick', b(beat), 0.26);
    if (section === 'C' || section === 'D') drum('kick', b(2.5), 0.2);
    for (const beat of [1, 3]) drum('snare', b(beat), 0.09);
    const hatStep = section === 'C' ? 0.25 : 0.5;
    for (let k = 0; k < 4 / hatStep; k++) drum('hat', b(k * hatStep), k % 2 ? 0.03 : 0.045);
  } else if (bar % 2 === 0) drum('hat', b(0), 0.02);
  // a fill into the next section
  const next = START + (bar + 1) * BAR, nextSection = SECTIONS.find(s => next < s.until)?.name;
  if (nextSection && nextSection !== section && !night) for (let k = 0; k < 4; k++) drum('snare', b(3 + k * 0.25), 0.05 + k * 0.015);
}
// ending: the home chord rings out under the end card
drum('crash', 64.8, 0.08);
[48, 60, 64, 67, 72].forEach((m, i) => note({wave: i ? 'square' : 'triangle', duty: 0.25, at: 64.8, len: 2.6, midi: m, vol: i ? 0.03 : 0.18, release: 1.0, vibrato: 0.004}));
note({wave: 'triangle', at: 65.6, len: 1.8, midi: 84, vol: 0.05, release: 0.8});

[L, R] = sfx; // everything from here on is a sound effect
// ---- hook: quiet drone, typed keys, Enter, then the window ----
note({wave: 'triangle', at: 0, len: 3.6, midi: 48, vol: 0.05, attack: 1.5, release: 0.3});
for (let i = 0; i < 5; i++) blip(1.4 + i / 6, 96, 0.03);
drum('kick', 2.85, 0.15); blip(2.85, 84, 0.05);
drum('crash', START, 0.06); sweep(START - 0.25, 60, 84, 0.25, 0.04);

// ---- sound effects on the film's cues (real time) ----
const shift = t => t < 23.85 ? t : t < 40.95 ? t + 6.5 : t + 13.5; // base timeline -> real time (see GAPS in stage.js)
for (let i = 0; i < 10; i++) blip(9.3 + i / 9, 93, 0.02);                 // typing the request
[7.12, 7.47, 7.82, 8.17].forEach((t, i) => blip(t, 72 + [0, 4, 7, 12][i], 0.07));   // the troupe lands
[16.5, 17.6, 18.7].forEach(t => whoosh(t, 0.05));                             // role cards flip
[0, 1, 2, 3].forEach(i => blip(23.85 + 1.4 + i * 0.45, 79 + i * 2, 0.05));      // model rows
for (const t of [26.3, 28.7]) {sweep(shift(t), 72, 84, 0.12, 0.04); blip(shift(t) + 0.7, 88, 0.05);} // letters fly and land
chime(shift(31.0), [72, 76, 79, 84, 88], 0.06);                               // the pelican photo
[35.9, 36.6, 37.3, 38.0].forEach((t, i) => blip(shift(t), 84 + [0, 2, 4, 7][i], 0.04, 0.3)); // memories land
chime(shift(39.0), [79, 84, 88, 91], 0.05);                                    // a skill
for (let i = 0; i < 26; i++) blip(47.45 + 0.5 + i / 13, 93, 0.018);            // "让 Kalon 吸收 …"
chime(47.45 + 4.2, [76, 81, 84, 88, 93], 0.06);                                // Kalon absorbs the skill
[41.3, 42.7, 44.0, 45.2].forEach(t => blip(shift(t), 81, 0.04));                // question pages
blip(shift(45.9), 88, 0.06);                                                    // Create
sweep(shift(46.5), 88, 64, 0.4, 0.04); drum('kick', shift(46.95), 0.18); chime(shift(47.0), [72, 79, 84], 0.05); // the new member drops in
for (let i = 0; i < 17; i++) blip(shift(48.4) + i / 11, 93, 0.018);            // npx @kurios/logox

// ---- master: soft clip, fades, normalise, write ----
[L, R] = [new Float32Array(N), new Float32Array(N)];
for (let i = 0; i < N; i++) {L[i] = music[0][i] * MUSIC_GAIN + sfx[0][i] * SFX_GAIN; R[i] = music[1][i] * MUSIC_GAIN + sfx[1][i] * SFX_GAIN;}
let peak = 0;
for (let i = 0; i < N; i++) {
  const t = i / SR, fade = Math.min(1, t / 0.05) * Math.min(1, (LENGTH - t) / 1.6);
  L[i] = Math.tanh(L[i] * 1.2) * fade; R[i] = Math.tanh(R[i] * 1.2) * fade;
  peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
}
const gain = 0.89 / peak;
const wav = Buffer.alloc(44 + N * 4);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + N * 4, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(SR, 24); wav.writeUInt32LE(SR * 4, 28);
wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(N * 4, 40);
for (let i = 0; i < N; i++) {wav.writeInt16LE(Math.round(L[i] * gain * 32767), 44 + i * 4); wav.writeInt16LE(Math.round(R[i] * gain * 32767), 46 + i * 4);}
const wavPath = join(root, 'assets', 'promo', 'logox-concept-music.wav');
writeFileSync(wavPath, wav);
console.log(wavPath);
const video = join(root, 'assets', 'promo', 'logox-concept.mp4'), out = join(root, 'assets', 'promo', 'logox-concept-music.mp4');
const mux = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-i', wavPath, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', out], {stdio: 'inherit'});
console.log(mux.status === 0 ? out : 'ffmpeg mux failed');
