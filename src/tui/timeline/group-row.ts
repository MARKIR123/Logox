import type {ActivityVerbs} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {FOLD_MARK_COLS} from './fold-mark.js';
import {formatElapsed} from '../appearance/animation.js';
import {familyPart} from '../appearance/family.js';
import {faintColor} from '../appearance/colors.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import type {Message, Step} from '../../runtime/contracts.js';
import {memoryParts, type ToolGroup, type ToolGroupCategory} from './tool-groups.js';
import {insetFrame, patchRow, type createBuilder, type FrameWrap, type SceneRow, type SceneSegment} from './scene.js';

/** A running tool row stays on screen at least this long so fast calls do not flicker. */
export const ROW_MIN_MS = 700;
const SEP = ' · ';

type VerbCategory = keyof ActivityVerbs;
/** Generic pool for crafted actors and installed profiles that predate `activity_verbs`. */
export const defaultActivityVerbs: Readonly<Record<VerbCategory, readonly string[]>> = {
  search: ['Searching/Searched'],
  read: ['Reading/Read'],
  list: ['Listing/Listed'],
  browse: ['Browsing/Browsed'],
  run: ['Running/Ran'],
};
const nouns: Readonly<Record<VerbCategory, readonly [string, string]>> = {
  search: ['pattern', 'patterns'], read: ['file', 'files'], list: ['directory', 'directories'],
  browse: ['page action', 'page actions'], run: ['command', 'commands'],
};
/** FNV-1a: the same group and category always pick the same word, on every frame and re-render. */
function stableIndex(key: string, size: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193) >>> 0;
  return hash % size;
}
/** Pools are `Gerund/Past` entries; categories missing from the actor's own pool use the defaults. */
export function groupVerb(groupId: string, category: VerbCategory, running: boolean, verbs?: ActivityVerbs | undefined): string {
  const pool = verbs?.[category]?.length ? verbs[category]! : defaultActivityVerbs[category];
  const entry = pool[stableIndex(groupId + category, pool.length)]!;
  const slash = entry.indexOf('/');
  return (running ? entry.slice(0, slash) : entry.slice(slash + 1)).trim();
}

const categories: readonly [ToolGroupCategory, string, string][] = [
  ['search', 'search', 'searches'], ['read', 'read', 'reads'], ['list', 'listing', 'listings'],
  ['browse', 'browser action', 'browser actions'], ['edit', 'edit', 'edits'], ['command', 'command', 'commands'],
];

/** Counts describe operations, not distinct paths or successful changes. */
function operationTitle(group: ToolGroup, fallback: string, verbs?: ActivityVerbs): string {
  const parts = categories.flatMap(([key, one, many]) => {
    const n = group.counts[key];
    if (!n) return [];
    if (group.kind === 'explore' && key !== 'edit') {
      const category = key === 'command' ? 'run' : key;
      return [groupVerb(group.id, category, group.running, verbs) + ' ' + n + ' ' + nouns[category][n === 1 ? 0 : 1]];
    }
    return [n + ' ' + (n === 1 ? one : many)];
  });
  const classified = categories.reduce((n, [key]) => n + (group.counts[key] ?? 0), 0);
  if (parts.length > 3 || (group.summary && !group.memory && classified < group.summary.calls)) return fallback;
  for (const part of memoryParts(group.memory, group.running, true)) parts.push(part.text);
  return parts.join(SEP) || fallback;
}

export function seconds(ms: number): string {
  return formatElapsed(ms, 'compact');
}
function fit(text: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(text) <= width) return text;
  return clipLine(text, Math.max(0, width - 1)).trimEnd() + '…';
}

/** Tool calls shown as `└` rows under a collapsed running group: running ones, each kept at least ROW_MIN_MS. */
const seen = new Map<string, Map<string, number>>();
export function visibleRunningCalls(group: ToolGroup, now = Date.now()): readonly Message[] {
  if (!group.running) { seen.delete(group.id); return []; }
  const since = seen.get(group.id) ?? new Map<string, number>();
  seen.set(group.id, since);
  const shown: Message[] = [];
  for (const message of group.messages) {
    if (message.kind !== 'tool') continue;
    if (message.step?.state === 'running') {
      if (!since.has(message.id)) since.set(message.id, now);
      shown.push(message);
    } else if (since.has(message.id)) {
      if (now - since.get(message.id)! < ROW_MIN_MS) shown.push(message); else since.delete(message.id);
    }
  }
  return shown;
}

/** Live clock for a running group: finished calls plus the running calls' own clock. */
export function runningStep(group: ToolGroup, title: string): Step {
  let elapsedMs = 0;
  let runningSince = Infinity;
  for (const message of group.messages) {
    const step = message.step;
    if (!step || message.kind !== 'tool') continue;
    elapsedMs += step.elapsedMs;
    if (step.state === 'running') runningSince = Math.min(runningSince, step.runningSince ?? Infinity);
  }
  return {state: 'running', title, elapsedMs, ...(Number.isFinite(runningSince) ? {runningSince} : {})} as Step;
}

export interface ToolGroupRow {
  readonly titleSegments: readonly SceneSegment[];
  readonly summarySegments: readonly SceneSegment[];
  readonly status: string;
  readonly step?: Step;
}

/** One grammar for all work groups. Keep denials and errors ahead of time and optional counts. */
export function toolGroupRow(group: ToolGroup, opts: {id: string; open: boolean; width: number; verbs?: ActivityVerbs | undefined}): ToolGroupRow {
  const {running, heading, summary} = group;
  const count = summary?.calls ?? group.messages.filter(m => m.kind === 'tool').length;
  const calls = count + (count === 1 ? ' call' : ' calls');
  const browser = group.kind === 'browser';
  const title = heading || (browser ? 'Browser' : operationTitle(group, calls, opts.verbs));
  const room = Math.max(1, opts.width - FOLD_MARK_COLS);
  const outcomes: SceneSegment[] = [];
  if (summary?.denied) outcomes.push({text: summary.denied + ' denied', color: palette.warning});
  if (summary?.failed) outcomes.push({text: summary.failed + ' failed', color: palette.error});
  const stats: SceneSegment[] = [];
  if (browser) {
    const n = group.counts.browse ?? count;
    stats.push({text: n + (n === 1 ? ' action' : ' actions'), color: faintColor()});
  }
  if (heading) stats.push({text: calls, color: faintColor()});
  if (summary?.files.length) stats.push({text: summary.files.length + ' saved', color: faintColor()});
  const shots = summary?.shots ?? group.shots?.length ?? 0;
  if (browser && shots) stats.push({text: 'viewed ' + (shots === 1 ? group.shots![0] : shots + ' screenshots'), color: faintColor()});
  let status = !running && group.elapsedMs >= 1000 ? seconds(group.elapsedMs) : '';
  let clock = running ? 7 + SEP.length : status ? status.length + SEP.length : 0;
  let sep = SEP;
  const available = () => room - clock - [...stats, ...outcomes].reduce((n, s, i) => n + (i ? sep : SEP).length + stringWidth(s.text), 0);
  const minimum = Math.min(stringWidth(title), heading ? 18 : calls.length);
  if (available() < minimum || (available() < stringWidth(title) && available() + clock >= stringWidth(title))) {
    clock = 0; status = '';
  }
  while (stats.length && available() < minimum) stats.pop();
  if (available() < 6) sep = ' ';
  // Shed counts before words. Inside a deep card, use compact flags only as a last resort.
  for (let i = 0; i < outcomes.length && available() < 1; i++) {
    const part = outcomes[i]!;
    outcomes[i] = {...part, text: part.text.replace(/^\d+ /, '')};
  }
  if (available() < 1 && outcomes.length === 2) outcomes[0] = {text: 'D', color: palette.warning};
  const summarySegments = [...stats, ...outcomes].flatMap((s, i) => i ? [{text: sep, separator: true as const, color: palette.muted}, s] : [s]);
  const displayed = heading && opts.open ? heading : fit(!heading && stringWidth(title) > available() ? calls : title, available());
  const titleSegments = [{text: displayed, color: heading || running || opts.open ? palette.fg : palette.muted,
    ...(heading ? {bold: true} : {}), selectionKey: opts.id + ':title', selectionOffset: 0}];
  return {titleSegments, summarySegments, status, ...(running && clock ? {step: runningStep(group, title)} : {})};
}

/** Turns the first row of a rendered tool card into `└ ▮ ...` by swapping its left inset for the connector. */
export function connect(rows: SceneRow[], index: number, insetIndex: number): void {
  const row = rows[index];
  const segment = row?.segments?.[insetIndex];
  if (!row?.segments || !segment || !/^ +$/.test(segment.text)) return;
  const segments = row.segments.map((item, at) => at === insetIndex ? {...item, text: '└' + ' '.repeat(segment.text.length - 1), color: palette.muted} : item);
  rows[index] = patchRow(row, {segments, displayText: segments.map(item => item.text).join('')});
}

/** Retro Modern puts the tool square in front of a group too, so work never reads as somebody's words. */
const groupMarked = familyPart(false, true);
/** Renders a tool group as one expandable card; the caller supplies how tool calls render. */
export function pushToolGroupCard(builder: ReturnType<typeof createBuilder>, group: ToolGroup, opts: {
  ownerId: string; verbs?: ActivityVerbs | undefined; open: boolean; railColor: string; parentFrame?: FrameWrap | undefined;
  renderChild(message: ToolGroup['messages'][number], frame: FrameWrap): void; now?: number;
  /** A run group draws its rows (`group.items`) itself: nested groups need the fold state, merged edits their own renderer. */
  isOpen?: ((id: string) => boolean) | undefined; renderEdits?: ((messages: readonly Message[], frame: FrameWrap) => void) | undefined;
}): void {
  const parentWidth = opts.parentFrame?.innerWidth ?? builder.contentWidth;
  const marked = groupMarked();
  const row = toolGroupRow(group, {id: group.id, open: opts.open, width: marked ? Math.max(1, parentWidth - 2) : parentWidth, verbs: opts.verbs});
  builder.pushOrdinaryCard({
    id: group.id, ownerId: opts.ownerId, kind: 'Tool', title: row.titleSegments[0]!.text, titleSegments: row.titleSegments,
    summarySegments: row.summarySegments, wrapTitle: Boolean(group.heading),
    status: row.status, bodyLines: [], open: opts.open, railColor: opts.railColor, expandable: true, ...(marked ? {group: true} : {}),
    ...(row.step ? {step: row.step} : {}),
    ...(opts.parentFrame ? {parentFrame: opts.parentFrame} : {}),
    renderBody(inner) {
      if (group.kind !== 'run' || !group.items) {for (const message of group.messages) opts.renderChild(message, inner); return;}
      for (const item of group.items) {
        if (item.type === 'group') pushToolGroupCard(builder, item, {...opts, open: opts.isOpen?.(item.id) ?? false, parentFrame: inner});
        else if (item.type === 'edits') {if (opts.renderEdits) opts.renderEdits(item.messages, inner); else opts.renderChild(item.messages[0]!, inner);}
        else opts.renderChild(item.message, inner);
      }
    },
    renderAfterHeader(frame) {
      // Collapsed only: each running call shows as its real tool row behind a `└`; expanded groups list them as children.
      const calls = visibleRunningCalls(group, opts.now);
      if (!calls.length) return;
      const indented = insetFrame(frame, frame.bg);
      for (const call of calls) {
        const from = builder.rows.length;
        opts.renderChild(call, indented);
        if (builder.rows.length > from) connect(builder.rows, from, indented.leftSegments.length - 1);
      }
    },
  });
}
