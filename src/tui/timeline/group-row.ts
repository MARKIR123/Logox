import {palette} from '../appearance/theme.js';
import {FOLD_MARK_COLS} from './fold-mark.js';
import {formatElapsed} from '../appearance/animation.js';
import type {ActivityVerbs} from '../appearance/actor-style.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import type {Message, Step} from '../../runtime/contracts.js';
import {memoryParts, type RunSummary, type TimelineItem, type ToolGroup, type ToolGroupCategory} from './tool-groups.js';
import {insetFrame, patchRow, type createBuilder, type FrameWrap, type SceneRow, type SceneSegment} from './scene.js';

/** A running tool row stays on screen at least this long so fast calls do not flicker. */
export const ROW_MIN_MS = 700;
const SEP = ' · ';

export type VerbCategory = 'search' | 'read' | 'list' | 'browse' | 'run';

/** Generic pool for crafted actors and installed profiles that predate `activity_verbs`. */
export const defaultActivityVerbs: Readonly<Record<VerbCategory, readonly string[]>> = {
  search: ['Searching/Searched', 'Scanning/Scanned', 'Looking up/Looked up'],
  read: ['Reading/Read', 'Reviewing/Reviewed', 'Opening/Opened'],
  list: ['Listing/Listed', 'Mapping/Mapped'],
  browse: ['Browsing/Browsed', 'Viewing/Viewed'],
  run: ['Running/Ran', 'Executing/Executed'],
};
const nouns: Readonly<Record<VerbCategory, readonly [string, string]>> = {
  search: ['pattern', 'patterns'], read: ['file', 'files'], list: ['directory', 'directories'],
  browse: ['page action', 'page actions'], run: ['command', 'commands'],
};
const order: readonly VerbCategory[] = ['search', 'read', 'list', 'browse', 'run'];
type PartCategory = VerbCategory | 'memory';
/** Categories shed first when the header is too wide; search, read and run survive longest. */
const dropOrder: readonly PartCategory[] = ['list', 'browse', 'run', 'read', 'search', 'memory'];
const verbCategory = (category: ToolGroupCategory): VerbCategory => category === 'command' ? 'run' : category;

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
    if (!step) continue;
    elapsedMs += step.elapsedMs;
    if (step.state === 'running') runningSince = Math.min(runningSince, step.runningSince ?? Infinity);
  }
  return {state: 'running', title, elapsedMs, ...(Number.isFinite(runningSince) ? {runningSince} : {})} as Step;
}

export interface ToolGroupRow {
  readonly titleSegments: readonly SceneSegment[];
  readonly status: string;
  readonly step?: Step;
}

/**
 * Header: `Scouting 2 patterns · Examining 3 files · 2.4s` (gerunds while running, past forms after).
 * The elapsed time always survives; when the row is too wide whole categories drop (list, browse, then run, read, search) and one `…` closes it.
 * `width` is the room inside the card (after its own inset).
 */
export function toolGroupRow(group: ToolGroup, opts: {id: string; open: boolean; width: number; verbs?: ActivityVerbs | undefined}): ToolGroupRow {
  const running = group.running;
  const lead = ''; // the fold mark closes the row (`fold-mark.ts`), drawn by the card
  const status = running ? '' : group.elapsedMs >= 1000 ? seconds(group.elapsedMs) : '';
  const reserve = running ? SEP.length + 7 : status ? SEP.length + status.length : 0;
  const parts: {category: PartCategory; text: string}[] = order.flatMap(category => {
    const count = group.counts[category === 'run' ? 'command' : category] ?? 0;
    if (!count) return [];
    return [{category, text: `${groupVerb(group.id, category, running, opts.verbs)} ${count} ${nouns[category][count === 1 ? 0 : 1]}`}];
  });
  // Calls on memory folders read as memory work (`recalled 2 memories`), after the file and search parts.
  for (const part of memoryParts(group.memory, running, true)) parts.push({category: 'memory', text: part.text});
  const room = Math.max(1, opts.width - reserve - FOLD_MARK_COLS);
  const kept = new Set(parts.map(part => part.category));
  const joined = () => parts.filter(part => kept.has(part.category)).map(part => part.text).join(SEP) + (parts.some(part => !kept.has(part.category)) ? SEP + '…' : '');
  for (const category of dropOrder) {
    if (kept.size <= 1 || stringWidth(joined()) <= room) break;
    kept.delete(category);
  }
  const body = fit(joined(), room);
  // Running groups read white (palette.fg) and finished ones muted; the whole title row is italic and shimmers as one.
  const tone = running ? palette.fg : palette.muted;
  const titleSegments: SceneSegment[] = [{text: lead + body, color: tone, italic: true, selectionKey: opts.id + ':title', selectionOffset: 0}];
  return {titleSegments, status, ...(running ? {step: runningStep(group, lead + body)} : {})};
}

/**
 * Header of a browser group: `Browser · 5 actions · 2.4s`. Opening, inspecting, interacting, screenshotting and closing
 * are one sequence, so every consecutive page action of one actor lives in this one card.
 */
export function browserGroupRow(group: ToolGroup, opts: {id: string; open: boolean}): ToolGroupRow & {readonly summary: readonly SceneSegment[]} {
  const running = group.running;
  const count = group.counts.browse ?? group.messages.filter(message => message.kind === 'tool').length;
  const status = running ? '' : group.elapsedMs >= 1000 ? seconds(group.elapsedMs) : '';
  const title = 'Browser';
  const tone = running ? palette.fg : palette.muted;
  const shots = group.shots ?? [];
  const viewed = shots.length ? ` · viewed ${shots.length === 1 ? shots[0] : `${shots.length} screenshots`}` : '';
  const actions = `${count} ${count === 1 ? 'action' : 'actions'}${viewed}`;
  return {
    titleSegments: [{text: title, color: tone, italic: true, selectionKey: opts.id + ':title', selectionOffset: 0}],
    summary: [{text: actions, color: palette.muted, italic: true}],
    status, ...(running ? {step: runningStep(group, title)} : {}),
  };
}

const leafName = (path: string) => path.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? path;

/** Keep file names separate from their counts, even when a name itself looks like a diff. */
function runDetails(summary: RunSummary, level: number): {text: string; color: string}[] {
  const parts: {text: string; color: string}[] = [];
  const files = level >= 3 ? [] : summary.files.slice(0, level === 0 ? 2 : 1);
  files.forEach((file, index) => {
    parts.push({text: (index ? ', ' : SEP) + leafName(file.path), color: palette.muted},
      {text: ' +' + file.added, color: file.added ? palette.diffAdded : palette.muted},
      {text: ' −' + file.removed, color: file.removed ? palette.diffRemoved : palette.muted});
  });
  if (files.length && summary.files.length > files.length) parts.push({text: ', +' + (summary.files.length - files.length) + ' more', color: palette.muted});
  if (summary.browser && level < 2) parts.push({text: SEP + 'Browser ' + summary.browser, color: palette.muted});
  if (summary.shots && level < 1) parts.push({text: SEP + summary.shots + (summary.shots === 1 ? ' screenshot' : ' screenshots'), color: palette.muted});
  return parts;
}

/**
 * Header of a run group: `14 tool calls · app.css +12 −3, index.ts +4 −0 · Browser 5 · 3 screenshots · 2 failed`, only non-zero parts, one row.
 * A narrow row drops screenshots, then Browser, then the extra files, then the files; preserve counts before elapsed time, keeping denials distinct from errors.
 */
export function runGroupRow(group: ToolGroup, opts: {id: string; open: boolean; width: number}): ToolGroupRow {
  const summary = group.summary!;
  const running = group.running;
  let status = !running && group.elapsedMs >= 1000 ? seconds(group.elapsedMs) : '';
  const reserve = running ? SEP.length + 7 : status ? SEP.length + status.length : 0;
  let room = Math.max(1, opts.width - reserve - FOLD_MARK_COLS);
  let head = summary.calls + (summary.calls === 1 ? ' tool call' : ' tool calls');
  const outcomes = [
    ...(summary.denied ? [{text: summary.denied + ' denied', color: palette.warning}] : []),
    ...(summary.failed ? [{text: summary.failed + ' failed', color: palette.error}] : []),
  ];
  let sep = SEP;
  const required = () => head.length + outcomes.reduce((n, part) => n + sep.length + part.text.length, 0);
  if (outcomes.length && required() > room && status) {status = ''; room += reserve;}
  if (required() > room) head = summary.calls + ' calls';
  if (required() > room) sep = ' ';
  if (required() > room) head = summary.calls + ':';
  let parts = runDetails(summary, 0);
  const detailRoom = room - required();
  for (let level = 1; level <= 3 && stringWidth(parts.map(part => part.text).join('')) > detailRoom; level++) {
    parts = runDetails(summary, level);
  }
  const tone = running ? palette.fg : palette.muted;
  const first = {text: head, color: tone, italic: true, selectionKey: opts.id + ':title', selectionOffset: 0};
  const titleSegments: SceneSegment[] = [first];
  let offset = head.length;
  const append = (text: string, color: string) => {
    titleSegments.push({text, color, italic: true, selectionKey: opts.id + ':title', selectionOffset: offset});
    offset += text.length;
  };
  for (const part of parts) append(part.text, part.color);
  for (const part of outcomes) append(sep + part.text, part.color);
  return {titleSegments, status, ...(running ? {step: runningStep(group, head)} : {})};
}

/** Turns the first row of a rendered tool card into `└ ▮ ...` by swapping its left inset for the connector. */
export function connect(rows: SceneRow[], index: number, insetIndex: number): void {
  const row = rows[index];
  const segment = row?.segments?.[insetIndex];
  if (!row?.segments || !segment || !/^ +$/.test(segment.text)) return;
  const segments = row.segments.map((item, at) => at === insetIndex ? {...item, text: '└' + ' '.repeat(segment.text.length - 1), color: palette.muted} : item);
  rows[index] = patchRow(row, {segments, displayText: segments.map(item => item.text).join('')});
}

/** Renders a tool group as one expandable card; the caller supplies how tool calls render. */
export function pushToolGroupCard(builder: ReturnType<typeof createBuilder>, group: ToolGroup, opts: {
  ownerId: string; open: boolean; railColor: string; parentFrame?: FrameWrap | undefined; verbs?: ActivityVerbs | undefined;
  renderChild(message: ToolGroup['messages'][number], frame: FrameWrap): void; now?: number;
  /** A run group draws its rows (`group.items`) itself: nested groups need the fold state, merged edits their own renderer. */
  isOpen?: ((id: string) => boolean) | undefined; renderEdits?: ((messages: readonly Message[], frame: FrameWrap) => void) | undefined;
}): void {
  const parentWidth = opts.parentFrame?.innerWidth ?? builder.contentWidth;
  const browser = group.kind === 'browser' ? browserGroupRow(group, {id: group.id, open: opts.open}) : undefined;
  const width = Math.max(1, parentWidth - 4);
  const row = browser ?? (group.kind === 'run' ? runGroupRow(group, {id: group.id, open: opts.open, width: parentWidth}) : toolGroupRow(group, {id: group.id, open: opts.open, width, verbs: opts.verbs}));
  builder.pushOrdinaryCard({
    id: group.id, ownerId: opts.ownerId, kind: 'Tool', title: row.titleSegments[0]!.text, titleSegments: row.titleSegments,
    ...(browser ? {summarySegments: browser.summary} : {}),
    status: row.status, bodyLines: [], open: opts.open, railColor: opts.railColor, expandable: true,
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
