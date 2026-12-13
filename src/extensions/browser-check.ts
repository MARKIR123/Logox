import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';

/** The built-in batched browser verification tool: one call opens a page once and checks up to six states. */
export const BROWSER_CHECK = 'BrowserCheck';
/** Its name in approvals and permission rules (`mcp:playwright:browser_check`), beside the server's own tools. */
export const BROWSER_CHECK_TOOL = 'browser_check';
export const MAX_CHECK_STATES = 6;
const VALUE_CHARS = 1500, ERROR_ROWS = 10;

const pageFunction = z.string().min(1).max(8000);
const stateSchema = z.strictObject({
  width: z.number().int().min(200).max(4000).optional(),
  height: z.number().int().min(200).max(4000).optional(),
  atMs: z.number().min(0).optional().describe('Animation time to seek to'),
  media: z.enum(['light', 'dark', 'print']).optional(),
  label: z.string().min(1).max(60).optional(),
}).refine(state => (state.width === undefined) === (state.height === undefined), {message: 'Give width and height together'});

export const browserCheckSchema = z.strictObject({
  url: z.string().min(1).describe('file:///G:/p/page.html or local http; reloaded each call'),
  states: z.array(stateSchema).min(1).max(MAX_CHECK_STATES).optional().describe('Checked in order; width with height. Default: one state as opened'),
  prepare: pageFunction.optional().describe('Page function run once after load, e.g. "() => anim.pause()"'),
  seek: pageFunction.optional().describe('Page function given atMs, e.g. "ms => anim.seek(ms/1000)". Default: CSS/Web Animations and SVG SMIL; requestAnimationFrame-only pages report seek none (time unverified)'),
  evaluate: pageFunction.optional().describe('Page function run in each state; its JSON value is reported'),
  screenshot: z.enum(['sheet', 'each', 'none']).optional().describe('sheet (default): one labelled image, full-size PNGs on disk; each: an image per state; none'),
  clip: z.strictObject({x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive()}).optional().describe('CSS px'),
  fullPage: z.boolean().optional(),
}).refine(args => !(args.clip && args.fullPage), {message: 'Choose clip or fullPage, not both'});
export type BrowserCheckArgs = z.infer<typeof browserCheckSchema>;

export const BROWSER_CHECK_DESCRIPTION = `Check a page in your own Playwright browser in one call: open it fresh, then per state (viewport, animation time, color scheme) seek, run evaluate and capture; console errors included. Use it instead of separate navigate/resize/evaluate/screenshot calls; after an edit, re-run the same check. Returns a line per state and a labelled sheet.`;

/** Runs in the page: the caller's seek function, else a `window.__seek` hook, else paused CSS/Web Animations and SVG SMIL. */
const SEEK = `async ({ms, seek}) => {
  if (seek) { const fn = (0, eval)('(' + seek + ')'); await fn(ms); return 'function'; }
  if (typeof window.__seek === 'function') { await window.__seek(ms); return 'window.__seek'; }
  const animations = document.getAnimations ? document.getAnimations() : [];
  for (const a of animations) { a.pause(); a.currentTime = ms; }
  let smil = 0;
  for (const svg of document.querySelectorAll('svg')) {
    if (svg.querySelector('animate, animateTransform, animateMotion, set') && svg.setCurrentTime) { svg.pauseAnimations(); svg.setCurrentTime(ms / 1000); smil++; }
  }
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return animations.length || smil ? 'animations ' + animations.length + (smil ? ', svg ' + smil : '') : 'none';
}`;

export interface CheckPlan {readonly code: string; readonly sheet?: string; readonly dir: string}

const stateLabel = (state: NonNullable<BrowserCheckArgs['states']>[number], index: number) => state.label ??
  ([state.width ? state.width + '×' + state.height : '', state.atMs !== undefined ? state.atMs + 'ms' : '', state.media ?? ''].filter(Boolean).join(' ') || 'state ' + (index + 1));

/**
 * The fixed Playwright script for one check. Every argument is interpolated as JSON data; the page functions are strings the page
 * evaluates, exactly as `browser_evaluate` would. Sheet mode saves full-size shots in a subfolder so only the sheet comes back as an image.
 */
export function browserCheckPlan(args: BrowserCheckArgs, scratch: string, id = randomUUID().slice(0, 8)): CheckPlan {
  const mode = args.screenshot ?? 'sheet';
  const states = (args.states ?? [{}]).map((state, index) => ({...state, label: stateLabel(state, index)}));
  const dir = mode === 'sheet' ? join(scratch, 'check-' + id) : scratch;
  const shot = (index: number) => mode === 'none' ? null : join(dir, (mode === 'sheet' ? '' : 'check-' + id + '-') + (index + 1) + '.png');
  const sheet = mode === 'sheet' ? join(scratch, 'check-' + id + '-sheet.png') : undefined;
  const spec = {url: args.url, prepare: args.prepare ?? null, seek: args.seek ?? null, evaluate: args.evaluate ?? null,
    clip: args.clip ?? null, fullPage: args.fullPage === true, sheet: sheet ?? null, valueChars: VALUE_CHARS, errorRows: ERROR_ROWS,
    states: states.map((state, index) => ({...state, shot: shot(index)}))};
  const code = `async page => {
  const spec = ${JSON.stringify(spec)};
  const seekInPage = ${SEEK};
  const errors = [];
  const onConsole = message => { if (message.type() === 'error' && errors.length < spec.errorRows) errors.push(message.text().slice(0, 300)); };
  const onError = error => { if (errors.length < spec.errorRows) errors.push(String(error && error.message || error).slice(0, 300)); };
  const call = async source => { const fn = (0, eval)('(' + source + ')'); return typeof fn === 'function' ? await fn() : fn; };
  const run = async source => { try { return {value: await page.evaluate(call, source)}; } catch (error) { return {error: String(error && error.message || error).split('\\n')[0].slice(0, 300)}; } };
  const clipText = value => { const text = JSON.stringify(value); return text === undefined ? 'undefined' : text.length > spec.valueChars ? text.slice(0, spec.valueChars) + '…' : text; };
  page.on('console', onConsole); page.on('pageerror', onError);
  const rows = [], shots = [];
  try {
    await page.goto(spec.url, {waitUntil: 'load'});
    await page.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
    let prepared = null;
    if (spec.prepare) { const done = await run(spec.prepare); if (done.error) prepared = 'prepare failed: ' + done.error; }
    for (const state of spec.states) {
      if (state.width) await page.setViewportSize({width: state.width, height: state.height});
      if (state.media) await page.emulateMedia(state.media === 'print' ? {media: 'print'} : {media: 'screen', colorScheme: state.media});
      let seek = null;
      if (state.atMs !== undefined) { try { seek = await page.evaluate(seekInPage, {ms: state.atMs, seek: spec.seek}); } catch (error) { seek = 'failed: ' + String(error && error.message || error).split('\\n')[0].slice(0, 200); } }
      const measured = spec.evaluate ? await run(spec.evaluate) : null;
      const size = page.viewportSize();
      let shot = null;
      if (state.shot) {
        const buffer = await page.screenshot({path: state.shot, scale: 'css', ...(spec.clip ? {clip: spec.clip} : {}), ...(spec.fullPage ? {fullPage: true} : {})});
        shot = state.shot; shots.push({label: state.label, data: buffer.toString('base64')});
      }
      rows.push({label: state.label, viewport: size ? size.width + '×' + size.height : null, seek,
        ...(measured ? measured.error ? {error: measured.error} : {value: clipText(measured.value)} : {}), shot});
    }
    let sheet = null;
    if (spec.sheet && shots.length) {
      const width = 480, cols = shots.length <= 2 ? shots.length : shots.length <= 4 ? 2 : 3;
      const escape = text => text.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
      const html = '<body style="margin:0;padding:8px;font:14px sans-serif;display:grid;grid-template-columns:repeat(' + cols + ',' + width + 'px);gap:8px;width:max-content">' +
        shots.map((s, i) => '<figure style="margin:0"><img style="display:block;border:1px solid;width:' + width + 'px" src="data:image/png;base64,' + s.data + '"><figcaption style="padding-top:4px">' + (i + 1) + '. ' + escape(s.label) + '</figcaption></figure>').join('') + '</body>';
      const board = await page.context().newPage();
      try {
        await board.setViewportSize({width: cols * (width + 8) + 8, height: 200});
        await board.setContent(html, {waitUntil: 'load'});
        await board.screenshot({path: spec.sheet, fullPage: true});
        sheet = spec.sheet;
      } finally { await board.close(); }
    }
    return JSON.stringify({url: page.url(), prepared, states: rows, errors, sheet});
  } finally { page.off('console', onConsole); page.off('pageerror', onError); }
}`;
  return {code, dir, ...(sheet ? {sheet} : {})};
}

interface CheckOutcome {url?: string; prepared?: string | null; states?: {label: string; viewport: string | null; seek: string | null; value?: string; error?: string; shot: string | null}[]; errors?: string[]; sheet?: string | null}

/** The script's JSON as the lines the model reads: one per state, then console errors and where the images are. */
export function browserCheckReport(text: string): string | undefined {
  const section = text.split(/^### /m).find(part => /^Result\r?\n/.test(part))?.replace(/^Result\r?\n/, '').trim();
  if (!section) return undefined;
  let outcome: CheckOutcome;
  try {
    const first: unknown = JSON.parse(section);
    outcome = (typeof first === 'string' ? JSON.parse(first) : first) as CheckOutcome;
  } catch {return undefined;}
  if (!outcome || !Array.isArray(outcome.states)) return undefined;
  const errors = outcome.errors ?? [];
  const lines = ['Checked ' + (outcome.url ?? 'page') + ' · ' + outcome.states.length + (outcome.states.length === 1 ? ' state' : ' states') +
    ' · console ' + (errors.length ? errors.length + (errors.length === 1 ? ' error' : ' errors') : 'clean')];
  if (outcome.prepared) lines.push(outcome.prepared);
  outcome.states.forEach((state, index) => {
    const parts = [(index + 1) + '. ' + state.label, ...(state.viewport ? ['viewport ' + state.viewport] : []),
      ...(state.seek ? ['seek ' + state.seek + (state.seek === 'none' ? ' (time unverified)' : '')] : []),
      ...(state.error ? ['evaluate failed: ' + state.error] : state.value !== undefined ? ['value ' + state.value] : []),
      ...(state.shot ? ['shot ' + state.shot] : [])];
    lines.push(parts.join(' · '));
  });
  for (const error of errors) lines.push('console error: ' + error);
  if (outcome.sheet) lines.push('Sheet: ' + outcome.sheet + ' (states in order, left to right)');
  return lines.join('\n');
}
