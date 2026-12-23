import stringWidth from 'string-width';
import {contextCategories, type ContextCategory} from '../../context/breakdown.js';
import type {StatusbarId} from '../../config/statusbar-preferences.js';
import {uiSettings} from '../../config/ui-settings.js';
import type {StageStatus} from '../../runtime/stage-status.js';
import type {ShellJobView} from '../../app/shell-jobs.js';
import {permissionModes} from '../../runtime/permission-mode.js';
import type {NoticeTone} from '../../runtime/notices.js';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {mixHex, windowAccent} from '../appearance/colors.js';
import {cacheHitRate, cacheLook, clockTime, contextOver, contextRamp, contextTone, formatCountdown, formatMinutes} from './statusbar.js';
import {formatElapsed} from '../appearance/animation.js';

/** One styled run of the notification line (row 2 of the footer). */
export interface NoteSegment {readonly text: string; readonly color?: string; readonly bold?: boolean; readonly italic?: boolean; readonly underline?: boolean}
export type {NoticeTone} from '../../runtime/notices.js';
export interface Notice {readonly text: string; readonly tone: NoticeTone}

const faint = () => mixHex(palette.muted, palette.bg, 0.6);
const dim = (text: string): NoteSegment => ({text, color: palette.muted});
const value = (text: string, color: string = palette.fg): NoteSegment => ({text, color, bold: true});
const dot: () => NoteSegment = () => ({text: ' · ', color: faint()});
const click = (verb: string): NoteSegment => ({text: verb, color: palette.muted, italic: true});

/** `9.2k`, `121k`, `1.4M`: compact token counts for detail text. */
export function formatTokens(count: number, fixed = false): string {
  if (!Number.isFinite(count)) return '?';
  const n = Math.max(0, Math.round(count));
  const trim = (text: string) => fixed ? text : text.replace(/[.]0+(?=[kM]$)/u, '');
  if (n < 1000) return String(n);
  if (n < 1_000_000) return trim((n / 1000).toFixed(n < 100_000 ? 1 : 0) + 'k');
  return trim((n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1) + 'M');
}
/** Per-million price: `$5`, `$0.5`, `EUR 2.5`. */
function formatRate(rate: number, currency: string | undefined): string {
  const amount = String(+rate.toFixed(4));
  return !currency || currency === 'USD' ? '$' + amount : currency + ' ' + amount;
}
function join(groups: readonly (readonly NoteSegment[])[]): NoteSegment[] {
  const out: NoteSegment[] = [];
  groups.filter(group => group.length).forEach((group, index) => {if (index) out.push(dot()); out.push(...group);});
  return out;
}

const categoryAbbreviation: Readonly<Record<ContextCategory, string>> = {system: 'sys', prompt: 'pr', assistant: 'ast', thinking: 'th', tools: 'tl'};
const share = (amount: number, window: number): string => {
  const percent = window > 0 ? amount / window * 100 : 0;
  return (amount > 0 && percent < 1 ? '<1' : String(Math.round(percent))) + '%';
};
const flatWidth = (segments: readonly NoteSegment[]): number => segments.reduce((sum, segment) => sum + stringWidth(segment.text), 0);
/** Context gauge detail in percentages of the window; variants from longest to shortest, the first that fits `width` wins (never clipped with an ellipsis). */
function contextDetail(status: StageStatus, actor: string, width?: number): NoteSegment[] {
  const context = status.context;
  if (!context) return [dim('ctx '), value('not measured yet')];
  const ramp = contextRamp(actor), window = context.window, tilde = context.estimated ? '~' : '';
  const percent = share(context.tokens, window);
  const ratio = context.high ? Math.round(context.high / window * 100) + '%' : '';
  const tone = palette[contextOver(status) ? 'error' : contextTone(status) === 'muted' ? 'fg' : contextTone(status)];
  const compacts = (full: boolean): NoteSegment[] => context.high ? [dim(full ? 'compacts at ' : 'compacts '), value(ratio, tone)] : [];
  const categories = (full: boolean): NoteSegment[][] => {
    const out: NoteSegment[][] = [];
    if (context.categories) for (const category of contextCategories) {
      const amount = context.categories[category];
      if (amount > 0) out.push([{text: '▌', color: ramp[category]}, dim((full ? category : categoryAbbreviation[category]) + ' '), value(share(amount, window))]);
    }
    return out;
  };
  const free: NoteSegment[] = [{text: '▌', color: mixHex(palette.muted, palette.bg, 0.22)}, dim('free '), value(share(Math.max(0, window - context.tokens), window))];
  const head = [dim('ctx '), value(tilde + formatTokens(context.tokens)), dim('/' + formatTokens(window) + ' '), value(percent)];
  const variants: NoteSegment[][] = [];
  if (categories(true).length) {
    variants.push(join([head, ...categories(true), free, compacts(true)]));
    variants.push(join([head, ...categories(false), free, compacts(false)]));
    variants.push(join([head, ...categories(false), compacts(false)]));
  }
  variants.push(join([head, compacts(false)]));
  variants.push(join([[dim('ctx '), value(tilde + percent)], compacts(false)]));
  return (width === undefined ? variants[0] : variants.find(variant => flatWidth(variant) <= width) ?? variants[variants.length - 1])!;
}
/** `1h`, `30m`, `90s`: a lifetime in its natural unit. */
function formatLifetime(ms: number): string {
  if (ms % 3_600_000 === 0) return ms / 3_600_000 + 'h';
  if (ms % 60_000 === 0) return ms / 60_000 + 'm';
  return Math.round(ms / 1000) + 's';
}
/**
 * `cache hit 87% · 182k cached of 209k · TTL 1h (known) · warm 3:41 · keep-alive while peers work`. Variants from longest to shortest; the first that
 * fits `width` wins and none is clipped. Without lifetime facts only the first two groups exist.
 */
function cacheDetail(status: StageStatus, width: number | undefined, now: number): NoteSegment[] {
  const usage = status.usage?.window, rate = cacheHitRate(status);
  if (!usage || rate === undefined) return [dim('No cache data yet')];
  const hit = [dim('cache hit '), value(rate + '%')];
  const cached = [dim(formatTokens(usage.cached) + ' cached of ' + formatTokens(usage.input + usage.cached))];
  const cache = status.cache;
  if (!cache) return join([hit, cached]);
  const look = cacheLook(status, now), estimated = cache.confidence === 'estimated';
  const ttl = [dim('TTL '), value(formatLifetime(cache.lifetimeMs)), dim(' (' + cache.confidence + ')')];
  const remaining = cache.startedAt + cache.lifetimeMs - now;
  const state = look.kind === 'cold' ? [value('cold', palette.muted)]
    : look.kind === 'harvesting' ? [value('harvesting')]
    : look.kind === 'harvested' ? [dim('harvested '), value(clockTime(look.at), palette.muted)]
    : [dim(look.kind === 'warning' ? 'expires ' : 'warm '), value(estimated ? '~' + formatMinutes(remaining) : formatCountdown(remaining), look.kind === 'warning' ? palette.warning : palette.fg)];
  const keep = cache.keepAlive;
  const keeping = keep ? [dim('keep-alive '), value(keep.reason === 'answer' ? 'while awaiting your answer' : 'while peers work')] : [];
  const variants = [join([hit, cached, ttl, state, keeping]), join([hit, cached, ttl, state]), join([hit, cached, state]), join([hit, state]), join([hit])];
  return (width === undefined ? variants[0] : variants.find(variant => flatWidth(variant) <= width) ?? variants[variants.length - 1])!;
}
function modelDetail(status: StageStatus): NoteSegment[] {
  if (!status.model) return [dim('No model selected'), dot(), click('click to change')];
  const info = status.modelInfo;
  const groups: NoteSegment[][] = [[value(status.model.model)], [dim(status.model.provider)]];
  if (info?.window) groups.push([dim('window '), value(formatTokens(info.window))]);
  if (info?.maxOutput) groups.push([dim('max out '), value(formatTokens(info.maxOutput))]);
  if (info && (info.input !== undefined || info.output !== undefined)) {
    const rates = [info.input, info.output].filter((rate): rate is number => rate !== undefined).map(rate => formatRate(rate, info.currency));
    groups.push([dim(rates.join(' / ') + ' per M' + (info.subscription ? ' (API-equivalent)' : ''))]);
  }
  if (info?.cacheRead !== undefined) groups.push([dim('cache read ' + formatRate(info.cacheRead, info.currency))]);
  groups.push([click('click to change')]);
  return join(groups);
}
function tokensDetail(status: StageStatus): NoteSegment[] {
  const session = status.usage?.session, window = status.usage?.window;
  if (!session) return [dim('session tokens '), value(status.tokens === undefined ? 'N/A' : status.tokens.toLocaleString('en-US'))];
  const split = (totals: {input: number; output: number; cached: number}) => [dim('in '), value(formatTokens(totals.input)), dim(' out '), value(formatTokens(totals.output)), dim(' cached '), value(formatTokens(totals.cached))];
  const groups: NoteSegment[][] = [[dim('session '), ...split(session)]];
  if (window) groups.push([dim('this window '), ...split(window)]);
  return join(groups);
}
function costDetail(status: StageStatus): NoteSegment[] {
  if (status.cost === undefined) return [dim('No price known for the models used')];
  const amount = (status.costPartial ? '~' : '') + (status.costCurrency ? status.costCurrency + ' ' : '') + status.cost.toFixed(4);
  const groups: NoteSegment[][] = [[dim('session cost '), value(amount)]];
  if (status.modelInfo?.subscription) groups.push([dim('API-equivalent, not billed on a subscription')]);
  if (status.costPartial) groups.push([dim('partial: some usage is unpriced or billed at the input rate')]);
  return join(groups);
}
function gitDetail(status: StageStatus): NoteSegment[] {
  const git = status.git;
  if (!git) return [dim('Not a git repository')];
  const groups: NoteSegment[][] = [[dim('branch '), value(git.branch)], [git.dirty ? value(String(git.dirty), palette.warning) : dim('clean'), ...(git.dirty ? [dim(' changed')] : [])]];
  if (git.ahead) groups.push([value('↑' + git.ahead, palette.success), dim(' ahead')]);
  if (git.behind) groups.push([value('↓' + git.behind, palette.warning), dim(' behind')]);
  return join(groups);
}

/** Row-2 detail of the hovered status widget. Click actions are named here and executed by `widgetCommand`. */
export function widgetDetail(id: StatusbarId, status: StageStatus, actor: string = windowAccent(status.ownerId, status.color), width?: number, now: number = Date.now()): NoteSegment[] {
  switch (id) {
    case 'context': return contextDetail(status, actor, width);
    case 'model': return modelDetail(status);
    case 'account': return join([[value(status.account?.label ?? 'ChatGPT')], ...(status.account?.next ? [[dim('Next turn: ' + status.account.next)]] : []), [click('click to choose account')]]);
    case 'permission': {
      const mode = status.permission, known = mode && Object.hasOwn(permissionModes, mode) ? permissionModes[mode as keyof typeof permissionModes] : undefined;
      return join([[value(mode ?? 'none', known ? palette[known.colorToken] : palette.fg), ...(known ? [dim(' — ' + known.description)] : [])], [click('click to change')]]);
    }
    case 'effort': return join([[dim('thinking effort '), value(status.effort ?? 'unsupported')], [click('click to change')]]);
    case 'cache': return cacheDetail(status, width, now);
    case 'tokens': return tokensDetail(status);
    case 'cost': return costDetail(status);
    case 'git': return gitDetail(status);
    case 'role': return join([[value(status.name, actor)], [dim(status.state)]]);
    case 'state': return join([[dim('run state '), value(status.state)]]);
    case 'session': return join([[dim('session '), value(status.session ?? 'unsaved')]]);
    case 'critters': return join([[dim('critters '), value(uiSettings().theater === 'off' ? 'off' : 'on')], [click(uiSettings().theater === 'off' ? 'click to bring them back' : 'click to send them away')]]);
    case 'project': return join([[dim('project '), value(status.project ?? 'N/A')]]);
  }
}
/** Slash command a click on the widget runs for the window, or undefined when the widget is read-only. */
export function widgetCommand(id: StatusbarId): string | undefined {
  return id === 'account' ? '/login openai-auth' : id === 'model' ? '/model' : id === 'permission' ? '/permissions' : id === 'effort' ? '/effort' : id === 'critters' ? '/critters' : undefined;
}

export interface PillDetailInput {
  readonly symbol: string; readonly name: string; readonly color?: string | undefined; readonly title?: string | undefined;
  readonly stage: string; readonly elapsedMs?: number | undefined; readonly contextPercent?: number | undefined;
}
function elapsed(ms: number): string {
  return formatElapsed(ms, 'spaced');
}
/** `<symbol> Name · <task title> · <stage or wait state> · <elapsed> · ctx NN%` · `click to open`. */
export function pillDetail(input: PillDetailInput, openHint = 'click to open'): NoteSegment[] {
  const groups: NoteSegment[][] = [[value(input.symbol + ' ' + input.name, input.color ?? palette.accent)]];
  if (input.title) groups.push([value(input.title)]);
  groups.push([{text: input.stage, color: palette.strong}]);
  if (input.elapsedMs !== undefined) groups.push([dim(elapsed(input.elapsedMs))]);
  if (input.contextPercent !== undefined) groups.push([dim('ctx ' + input.contextPercent + '%')]);
  groups.push([click(openHint)]);
  return join(groups);
}

/** The jobs pill's hover detail: the running jobs (actor, id, run time, command), the most recent first, and what a click does. */
export function jobsHoverDetail(jobs: readonly ShellJobView[], now: number, windowColor?: string): NoteSegment[] {
  const running = jobs.filter(job => job.state === 'running').sort((a, b) => b.startedAt - a.startedAt);
  const shown = running.slice(0, 3).map(job => [value(job.actor + ' ' + job.id), dim(' ' + elapsed(now - job.startedAt) + ' · ' + job.command.replace(/\s+/g, ' ').trim().slice(0, 48))]);
  return join([[value('⧗ ' + running.length + (running.length === 1 ? ' background job' : ' background jobs'), accentFor(windowColor))], ...shown, ...(running.length > shown.length ? [[dim('+' + (running.length - shown.length) + ' more')]] : []), [click('click to open')]]);
}

/** Context-aware key hints: the quiet default of row 2. */
export function footerHints(input: {readonly own: boolean; readonly queued: number; readonly menu: boolean; readonly closing: boolean; readonly width: number; readonly newlineEnter?: boolean}): string {
  if (input.closing) return 'Closing…';
  if (input.menu) return input.width < 45 ? 'Arrows select · Tab complete · Esc close' : 'Arrows select · Tab complete · Enter confirm · Esc close';
  const back = input.own ? 'Esc back to Logox · ' : '';
  if (input.newlineEnter) return back + (input.width < 40 ? 'Ctrl+S send' : 'Enter newline · Ctrl+S send · / commands');
  if (input.queued > 0) return back + 'Enter send · Ctrl+T send queued now · / commands';
  if (input.width < 40) return input.own ? 'Esc back · Enter send' : 'Enter send · / commands';
  return back + (input.own ? 'Enter send · / commands' : 'Enter send · Shift+Enter newline · @actor switch · / commands');
}

export const toneGlyph: Readonly<Record<NoticeTone, string>> = {success: '✓ ', warning: '▲ ', error: '✗ ', info: ''};
/**
 * Row 2 shows exactly one thing: a transient notice, else the hovered widget's detail, else the persistent notice (`persistent`, already laid
 * out to fit by `status/notice-line.ts:noticeRow`), else the faint key hints.
 */
export function notificationSegments(input: {readonly notice?: Notice | undefined; readonly detail?: readonly NoteSegment[] | undefined; readonly persistent?: readonly NoteSegment[] | undefined; readonly hints: string}, width: number): NoteSegment[] {
  let segments: NoteSegment[];
  if (input.notice?.text) {
    const tone = input.notice.tone, color = tone === 'info' ? palette.fg : palette[tone];
    segments = [...(toneGlyph[tone] ? [{text: toneGlyph[tone], color, bold: true}] : []), {text: input.notice.text, color: palette.fg, bold: true}];
  } else if (input.detail?.length) segments = [...input.detail];
  else if (input.persistent?.length) segments = [...input.persistent];
  else segments = [{text: input.hints, color: faint(), italic: true}];
  return fitSegments(segments, width);
}
/** Clips the run list to `width` cells with a trailing ellipsis; the notification line is prose, so a cut is fine here. */
export function fitSegments(segments: readonly NoteSegment[], width: number): NoteSegment[] {
  const out: NoteSegment[] = [];
  let used = 0;
  for (const segment of segments) {
    const size = stringWidth(segment.text);
    if (used + size <= width) {out.push(segment); used += size; continue;}
    let text = '';
    for (const char of segment.text) {
      if (used + stringWidth(text + char) > width - 1) break;
      text += char;
    }
    if (width - used >= 1) out.push({...segment, text: text + '…'});
    break;
  }
  return out;
}
