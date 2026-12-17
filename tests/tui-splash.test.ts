import test from 'node:test';
import assert from 'node:assert/strict';
import stringWidth from 'string-width';
import {readFileSync} from 'node:fs';
import {EMBLEM_PIXELS, EMBLEM_MASTER, EMBLEM_WORDMARK_PIXELS, emblemLines, masterLines, wordmarkLines, shadeEmblem, splashLines, EMBLEM_WORDMARK, EMBLEM_TAGLINE} from '../src/tui/appearance/emblem.js';
import {activeTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyTheme, palette} from '../src/tui/appearance/theme.js';
import {
  bevelLightColor, hexLuminance, keyLightColor, pointLightTextSegments,
  specularTextSegments, stepSplashLight, TAB_GLIDE_MS,
} from '../src/tui/appearance/lighting.js';
import {applyThemePreset} from '../src/config/theme-presets.js';

const colors = {blue: 'blue', bone: 'bone', title: 'title', muted: 'muted'};
const text = (line: readonly {text: string}[]) => line.map(segment => segment.text).join('');

test('the emblem is 26 square pixels per side: 13 rows of 26 half-block cells', () => {
  assert.equal(EMBLEM_PIXELS.length, 26);
  assert.ok(EMBLEM_PIXELS.every(row => row.length === 26 && /^[.bw]+$/.test(row)));
  const lines = emblemLines(colors);
  assert.equal(lines.length, 13);
  assert.ok(lines.every(line => stringWidth(text(line)) === 26));
  assert.ok(lines.some(line => line.some(segment => segment.color === 'blue')) && lines.some(line => line.some(segment => segment.color === 'bone')));
});

test('wide terminals put the words beside the emblem; narrow ones stack; tiny ones fall back to plain text', () => {
  const info = ['anthropic/claude-opus-5-5 · Type /help for assistance'];
  const wide = splashLines({width: 100, height: 30, colors, title: 'Session abc', info})!;
  assert.equal(wide.length, 15);
  assert.ok(wide.some(line => text(line).includes(EMBLEM_WORDMARK) && /[█▀▄]/.test(text(line))), 'wordmark sits on an emblem row');
  assert.ok(wide.every(line => stringWidth(text(line)) <= 100));
  const narrow = splashLines({width: 52, height: 34, colors, title: 'Session abc', info})!;
  assert.ok(narrow.findIndex(line => text(line).includes(EMBLEM_WORDMARK)) > 13, 'words come below the emblem');
  assert.ok(narrow.every(line => stringWidth(text(line)) <= 52));
  assert.ok(narrow.some(line => text(line).trim() === EMBLEM_TAGLINE));
  assert.equal(splashLines({width: 20, height: 40, colors, info}), undefined);
  assert.equal(splashLines({width: 120, height: 10, colors, info}), undefined);
});

const hexColors = {blue: '#7da1de', bone: '#e8e4da', title: '#7da1de', muted: '#8d95a6'};
const asset = (name: string) => JSON.parse(readFileSync(new URL(`../../assets/brand/${name}`, import.meta.url), 'utf8')) as string[];

test('the embedded master and wordmark equal the brand assets', () => {
  assert.deepEqual([...EMBLEM_MASTER], asset('master-52.json'));
  assert.deepEqual([...EMBLEM_WORDMARK_PIXELS], asset('wordmark-16.json'));
  assert.ok(EMBLEM_MASTER.length === 52 && EMBLEM_MASTER.every(row => row.length === 52));
  assert.ok(EMBLEM_WORDMARK_PIXELS.length === 16 && EMBLEM_WORDMARK_PIXELS.every(row => row.length === 72));
});

test('edge shading adds subtle tones to the master without moving pixels', () => {
  const shaded = shadeEmblem(EMBLEM_MASTER);
  assert.equal(shaded.length, 52);
  assert.ok(shaded.every((row, y) => row.length === 52 && [...row].every((c, x) => (c === '.') === (EMBLEM_MASTER[y]![x] === '.'))));
  const joined = shaded.join('');
  assert.ok(/[BWde]/.test(joined) && /[bw]/.test(joined));
  const lines = masterLines(hexColors);
  assert.equal(lines.length, 26);
  assert.ok(lines.every(line => stringWidth(text(line)) === 52));
  const used = new Set(lines.flatMap(line => line.flatMap(segment => [segment.color, segment.bg])).filter(Boolean));
  assert.ok(used.size > 2 && used.size <= 6, `tones ${used.size}`);
});

test('the wordmark is eight rows with a blue-to-bone gradient on the letters', () => {
  const lines = wordmarkLines(hexColors);
  assert.equal(lines.length, 8);
  assert.ok(lines.every(line => stringWidth(text(line)) === 72));
  assert.ok(lines[0]!.some(segment => segment.color === hexColors.blue || segment.bg === hexColors.blue));
  assert.notEqual(lines[1]!.find(segment => segment.color)?.color, lines[7]!.find(segment => segment.color)?.color);
});

test('the splash picks the largest layout that fits and never exceeds the width', () => {
  const info = ['anthropic/claude-opus-5-5 · Type /help for assistance'];
  const base = {colors: hexColors, title: 'Session abc', info, version: '0.1.0'};
  const rows = (lines: ReturnType<typeof splashLines>) => lines!.map(text);
  for (const [width, height] of [[160, 40], [134, 30], [110, 24], [108, 17], [100, 30], [60, 40], [40, 40]] as const) {
    const lines = splashLines({...base, width, height})!;
    assert.ok(lines.every(line => stringWidth(text(line)) <= width), `${width}x${height}`);
    assert.ok(lines.length <= height, `${width}x${height} rows`);
  }
  const large = rows(splashLines({...base, width: 160, height: 40}));
  assert.equal(large.length, 30);
  assert.ok(large.some(row => row.includes('◈ LOGOX  v0.1.0')) && large.some(row => row.includes('anthropic/claude-opus-5-5 · Type /help')));
  assert.ok(large.some(row => row.trim() === EMBLEM_TAGLINE) && large.some(row => row.includes('λόγος')));
  assert.ok(large.some(row => /[█▀▄]/.test(row) && row.length >= 52 + 6 + 72), 'wordmark beside the 52 emblem');
  const regular = rows(splashLines({...base, width: 120, height: 24}));
  assert.equal(regular.length, 17);
  assert.ok(regular.some(row => row.includes('◈ LOGOX')) && regular.some(row => row.trim() === EMBLEM_TAGLINE));
  assert.ok(splashLines({...base, width: 133, height: 40})!.length < 30, 'one column short of large drops to regular');
  assert.ok(rows(splashLines({...base, width: 100, height: 30})).some(row => row.includes(EMBLEM_WORDMARK)), 'small tier keeps the plain wordmark');
  assert.equal(splashLines({...base, width: 20, height: 40}), undefined);
  assert.equal(splashLines({...base, width: 160, height: 10}), undefined);
});

test('the splash emblem is the brand draft in assets/brand/draft-26.json', () => {
  const draft = JSON.parse(readFileSync(new URL('../../assets/brand/draft-26.json', import.meta.url), 'utf8')) as string[];
  assert.deepEqual([...EMBLEM_PIXELS], draft);
});

test('interactive cursor point-light rotates 3D bevel rims, cast shadows, wordmark relief and hairline across dark and light themes', () => {
  const previous = {...palette}, previousName = activeTheme();
  try {
    const pixelColors = (lines: ReturnType<typeof emblemLines>) => {
      const cells: {top?: string | undefined; bottom?: string | undefined}[][] = [];
      for (const line of lines) {
        const row: {top?: string | undefined; bottom?: string | undefined}[] = [];
        for (const seg of line) {
          for (const ch of seg.text) {
            row.push(ch === '█' ? {top: seg.color, bottom: seg.color}
              : ch === '▀' ? {top: seg.color, bottom: seg.bg}
              : ch === '▄' ? {bottom: seg.color} : {});
          }
        }
        cells.push(row);
      }
      return cells;
    };
    for (const preset of ['logox-dark', 'antigravity-light'] as const) {
      applyThemePreset(preset);
      const themeColors = {blue: palette.accent, bone: palette.fg, title: palette.accent, muted: palette.muted, line: palette.line};
      // At rest (no light): calm flat 26x26 emblem with zero noise.
      const restLines = emblemLines(themeColors);
      const restTones = new Set(restLines.flatMap(line => line.flatMap(s => [s.color, s.bg])).filter(Boolean));
      assert.equal(restTones.size, 2, `${preset} resting emblem stays calm`);

      // Moving the cursor from top-left to bottom-right flips which edges catch the bright bevel vs opposite shadow!
      const topLeft = pixelColors(emblemLines(themeColors, {x: 4, y: 0, intensity: 1}, {col: 0, row: 0}));
      const bottomRight = pixelColors(emblemLines(themeColors, {x: 22, y: 13, intensity: 1}, {col: 0, row: 0}));
      // Top-left petal tip (col 12, pixel row 1 -> cell row 0 bottom) vs bottom-right petal tip (col 13, pixel row 24 -> cell row 12 top).
      const topTipTL = hexLuminance(topLeft[0]![12]!.bottom!);
      const botTipTL = hexLuminance(topLeft[12]![13]!.top!);
      const topTipBR = hexLuminance(bottomRight[0]![12]!.bottom!);
      const botTipBR = hexLuminance(bottomRight[12]![13]!.top!);
      assert.ok(topTipTL > botTipTL + 0.08, `${preset} top-left light makes top-left rim brighter than bottom-right shadow (${topTipTL.toFixed(3)} vs ${botTipTL.toFixed(3)})`);
      assert.ok(botTipBR > topTipBR + 0.08, `${preset} bottom-right light flips brightness to bottom-right rim (${botTipBR.toFixed(3)} vs ${topTipBR.toFixed(3)})`);

      // Wordmark peak illumination follows light.x (left 'L' vs right 'X').
      const leftLit = pointLightTextSegments(EMBLEM_WORDMARK, themeColors.bone, 32, 5, {x: 32, y: 5, intensity: 1}, {bold: true, crestTint: themeColors.blue});
      const rightLit = pointLightTextSegments(EMBLEM_WORDMARK, themeColors.bone, 32, 5, {x: 48, y: 5, intensity: 1}, {bold: true, crestTint: themeColors.blue});
      assert.equal(text(leftLit), EMBLEM_WORDMARK);
      assert.equal(text(rightLit), EMBLEM_WORDMARK);
      assert.notEqual(leftLit[0]!.color, leftLit.at(-1)!.color);
      assert.notEqual(leftLit[0]!.color, rightLit[0]!.color);
      if (preset === 'logox-dark') {
        assert.ok(hexLuminance(leftLit[0]!.color) > hexLuminance(leftLit.at(-1)!.color), 'dark: left cursor illuminates L brighter than X');
        assert.ok(hexLuminance(rightLit.at(-1)!.color) > hexLuminance(rightLit[0]!.color), 'dark: right cursor illuminates X brighter than L');
      } else {
        assert.ok(hexLuminance(leftLit[0]!.color) < 0.15, 'light: lit wordmark stays crisp dark');
      }

      // Static helpers remain theme-valid too.
      const staticMark = specularTextSegments(EMBLEM_WORDMARK, themeColors.bone, {bold: true, crestTint: themeColors.blue});
      assert.equal(text(staticMark), EMBLEM_WORDMARK);
      assert.notEqual(bevelLightColor(themeColors.blue, 1, 0.5), bevelLightColor(themeColors.blue, -1, -0.5));
      assert.notEqual(keyLightColor(themeColors.blue, 1), keyLightColor(themeColors.blue, -1));
    }

    // stepSplashLight eases 0 -> 1 on enter, tracks cursor with zero lag, eases 1 -> 0 on leave, and snaps when motion = false.
    const t0 = 1000;
    assert.equal(stepSplashLight(undefined, null, t0, true, TAB_GLIDE_MS).busy, false);
    const enter = stepSplashLight(undefined, {x: 10, y: 4}, t0, true, TAB_GLIDE_MS);
    assert.equal(enter.busy, true);
    const mid = stepSplashLight(enter.state, {x: 14, y: 5}, t0 + TAB_GLIDE_MS * 0.5, true, TAB_GLIDE_MS);
    assert.equal(mid.busy, true);
    assert.equal(mid.light?.x, 14);
    assert.ok(mid.light!.intensity > 0.5 && mid.light!.intensity < 1);
    const full = stepSplashLight(mid.state, {x: 16, y: 5}, t0 + TAB_GLIDE_MS, true, TAB_GLIDE_MS);
    assert.equal(full.busy, false);
    assert.deepEqual(full.light, {x: 16, y: 5, intensity: 1});
    const leave = stepSplashLight(full.state, null, t0 + 400, true, TAB_GLIDE_MS);
    assert.equal(leave.busy, true);
    const gone = stepSplashLight(leave.state, null, t0 + 400 + TAB_GLIDE_MS, true, TAB_GLIDE_MS);
    assert.equal(gone.busy, false);
    assert.equal(gone.light, undefined);
    const snapped = stepSplashLight(undefined, {x: 10, y: 4}, t0, false, TAB_GLIDE_MS);
    assert.equal(snapped.busy, false);
    assert.deepEqual(snapped.light, {x: 10, y: 4, intensity: 1});
  } finally {
    setActiveTheme(previousName);
    applyTheme(previous);
  }
});
