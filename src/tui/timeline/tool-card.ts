import {expanderId, faultFoldId} from './fold-id.js';
import type {Message, Step} from '../../runtime/contracts.js';
import type {ToolFrame, ToolRenderContext} from '../../tools/ui-types.js';
import {palette} from '../appearance/theme.js';
import {faintColor} from '../appearance/colors.js';
import {hoverStyle} from '../appearance/hover.js';
import {foldMark, FOLD_MARK_COLS} from './fold-mark.js';
import {clipLine, displayWidth as stringWidth, patchRow} from '../terminal/text.js';
import type {ToolCall} from '../../runtime/messages.js';
import {BATCH_REFUSAL, RETRY_INVALID_CALL} from '../../tools/tool-errors.js';
import {baseCardTitle, shortenPaths} from '../../tools/ui-format.js';
import type {createBuilder, FrameWrap, SceneAction, SceneSegment} from './scene.js';
import {CORNER_INDENT, hostFrame, indented, LEAD, pushCornerRow} from './corner-core.js';
import type {ImageSlot} from '../terminal/image-graphics.js';

/**
 * Shared anatomy of every tool card body. A tool UI builds a `ToolView` (summary after the title plus a rendered user view of
 * the result) and calls `renderToolCard`; layout, the 12-line cap, the single `… N more lines` expander, empty states and
 * failures are owned here so all tools look and behave the same.
 */
export const TOOL_BODY_LINES = 12;

/** One rendered body row. `segments` rows are clipped to the card width, `prose` rows wrap and stay selectable. */
export interface ToolLine {
  /** The next display row continues this line without a newline when copied. */
  readonly softWrap?: boolean;
  /** Soft-wrapped rows share one selection identity. */
  readonly sourceLine?: number;
  readonly segments?: readonly SceneSegment[];
  /** Action spans relative to the first cell of a fitted line. */
  readonly links?: readonly {start: number; end: number; action: SceneAction}[];
  /** Plain text row (wrapped, selectable); drawn in `color`. */
  readonly prose?: string;
  readonly color?: string;
  /** Full-row background (diff additions and removals). */
  readonly bg?: string;
  /** A `⋯` row between hunks; the expander counts hunks when it cuts at one. */
  readonly separator?: boolean;
  /** Draws the row from the frame and the hover state (an image thumbnail), instead of `segments`; the pieces must already fit `innerWidth`. */
  readonly paint?: (context: {readonly innerWidth: number; readonly bg: string | undefined; readonly hovered: boolean; readonly windowColor?: string | undefined}) => readonly SceneSegment[];
  /** Makes the row one hover and click target (`foldId` names the hover state; `action` runs on a click). */
  readonly target?: {readonly foldId: string; readonly action: SceneAction};
  /** Marks the row as one slice of a picture the plane may draw as Sixel pixels over the row's cells; receives the row's background. */
  readonly slot?: (bg: string | undefined) => ImageSlot;
}
export interface ToolBody {
  /** Always-visible rows above the lines (Shell: `$ command`; an image's preview, which depends on the width). Not counted against the cap. */
  readonly head?: readonly ToolLine[] | ((width: number) => readonly ToolLine[]);
  /** The rendered view; a function receives the usable width (Markdown needs it). */
  readonly lines: readonly ToolLine[] | ((width: number) => readonly ToolLine[]);
  /** Italic faint line shown instead of the lines when there are none (`No output`, `No matches`). */
  readonly empty?: string;
  /** Show the last lines instead of the first; the expander then sits above them (Shell). */
  readonly tail?: boolean;
  readonly limit?: number;
}
export type ToolFault = CornerFault;
export interface ToolView {
  readonly mark?: string;
  /** Pieces after the title when folded; only what the title does not already say. A ` · ` inside a segment becomes a muted separator. */
  readonly summary?: readonly SceneSegment[];
  /** Replaces `summary` in the header when expanded (e.g. only the fault word `Error`/`Denied`/`Timed out` so the body does not repeat the header). */
  readonly expandedSummary?: readonly SceneSegment[];
  readonly body?: ToolBody;
  /** A single non-expandable row (an image, or a short single-line error with no extra body): no fold, no hover. */
  readonly fixed?: boolean;
  /** A failed, denied, cancelled or skipped result: drawn once as the `⎿` corner under the tool row (folded or open), never in the summary or the body. */
  readonly fault?: ToolFault;
  /** Drop the header's own `Error` fault label (a `fault` corner says it). */
  readonly quietFault?: boolean;
  /** Color of the leading `▮` (a console with errors is red, a cancelled or skipped call muted); defaults to the state color. */
  readonly markColor?: string;
  /**
   * Rows read under the header while the card is folded (a message between actors: its words, not a click away). With `whole` they are the entire result,
   * so the card does not fold at all; otherwise they are a faint one-line lead-in and opening shows the body.
   */
  readonly preview?: {readonly lines: (width: number) => readonly ToolLine[]; readonly whole: boolean};
}
export interface ToolCardOptions {
  /** Also applies while running or when the shared fault view replaces the tool view. */
  readonly mark?: string;
  readonly title: string;
  /** Styled title pieces (a link, a coloured actor name); `title` stays the plain-text fallback. */
  readonly titleSegments?: readonly SceneSegment[];
  /** Request content is available before the result and survives failures, beside their own corner. */
  readonly request?: Pick<ToolView, 'preview' | 'body' | 'fixed'>;
  /** Replaces the corner label `Error` of a failed call (`Refused` for a rejected Plan call). */
  readonly faultLabel?: string;
  /** Builds the user view from the result text (without the tool-name line) once the tool has completed. */
  view?(result: string): ToolView | undefined;
  /** Also run `view` when the tool failed (Shell: a non-zero exit is a normal result). */
  readonly handlesFailure?: boolean;
}

/** The result text of a tool message: everything after the tool-name line. */
export function resultText(message: Message): string {
  const start = message.text.indexOf('\n');
  return start < 0 ? '' : message.text.slice(start + 1);
}

/** Index pointers and legacy receipts are plain text, never source code, paths or search hits. */
export function receiptBody(text: string): ToolBody {
  return {lines: () => text ? text.split('\n').map(prose => ({prose})) : [], empty: 'No output'};
}

/** Reserve icon, fold, separator and a readable title. Move a long breakdown into the open body. */
export function resultView(body: ToolBody, summary: string, compact: string, width: number): ToolView {
  if (summary !== compact && stringWidth(summary) + 19 > width) {
    return {summary: [summaryPiece(compact + '…')], expandedSummary: [], body: {...body, head: room => {
      const rows: string[] = [];
      for (const part of summary.split(' · ')) {
        const combined = `${rows.at(-1)} · ${part}`;
        if (rows.length && stringWidth(combined) <= room) rows[rows.length - 1] = combined;
        else rows.push(part);
      }
      return rows.map(prose => ({prose, color: palette.muted}));
    }}};
  }
  return {summary: [summaryPiece(summary)], body};
}

export function cardTitle(context: ToolRenderContext, call: ToolCall): string {
  return messageCardTitle(context.message, call, context.cwd);
}
/** The same title from a message alone, for surfaces that name a running call without rendering its card (the actor card subtitle). */
export function messageCardTitle(message: Message, call: ToolCall, cwd?: string): string {
  return baseCardTitle(call, message.step?.title, cwd);
}

/** Tools whose single call can be stopped without ending the owner's step: they run a registered child process (`src/tools/process.ts:killActiveProcess`). */
export const CANCELLABLE_TOOLS: ReadonlySet<string> = new Set(['Shell']);
/** True while a running tool step can be cancelled directly via its `■ Stop` control (Shell commands and active Actor brief checks). */
export function isCancellableStep(step: Step | undefined): boolean {
  return step?.state === 'running' && Boolean(step.call) && (CANCELLABLE_TOOLS.has(step.call!.name) || Boolean(step.briefCheck));
}

/** A muted summary piece; `tone` colors exit codes and counts. */
export function summaryPiece(text: string, tone: 'muted' | 'faint' | 'error' | 'success' | 'added' | 'removed' = 'muted'): SceneSegment {
  const color = tone === 'error' ? palette.error : tone === 'success' ? palette.success : tone === 'added' ? palette.diffAdded : tone === 'removed' ? palette.diffRemoved : tone === 'faint' ? faintColor() : palette.muted;
  return {text, color};
}

/** `added 16 · removed 16` in faint words (a zero side is left out; nothing when both are zero); the diff body keeps the colour. */
export function diffSummary(stats: {readonly added: number; readonly removed: number}): SceneSegment[] {
  return [stats.added ? summaryPiece(`added ${stats.added}`, 'faint') : undefined, stats.removed ? summaryPiece(`removed ${stats.removed}`, 'faint') : undefined]
    .filter((piece): piece is SceneSegment => Boolean(piece))
    .flatMap((piece, index) => index ? [{text: ' · ', color: palette.muted, separator: true as const}, piece] : [piece]);
}

const LINK = /https?:\/\/[^\s<>"'`)\]]+|www\.[^\s<>"'`)\]]+|localhost:\d+(?:\/[^\s<>"'`)\]]*)?|\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|co|edu|gov|cn|info|xyz)\b(?:\/[^\s<>"'`)\]]*)?/gi;
/** Splits text into segments with every link, URL and domain underlined in the link color. */
export function linkSegments(text: string, base: Omit<SceneSegment, 'text'> = {}): SceneSegment[] {
  const parts: SceneSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(LINK)) {
    const value = match[0].replace(/[.,;:!?]+$/, '');
    if (match.index > cursor) parts.push({...base, text: text.slice(cursor, match.index)});
    parts.push({...base, text: value, color: palette.link, underline: true});
    cursor = match.index + value.length;
  }
  if (cursor < text.length) parts.push({...base, text: text.slice(cursor)});
  return parts.length ? parts : [{...base, text}];
}

/** Clips segments to `width` cells, closing with `…` when something was cut. */
export function clipSegments(segments: readonly SceneSegment[], width: number): SceneSegment[] {
  const total = segments.reduce((sum, segment) => sum + stringWidth(segment.text), 0);
  if (total <= width) return [...segments];
  const result: SceneSegment[] = [];
  let remaining = Math.max(0, width - 1);
  for (const segment of segments) {
    const size = stringWidth(segment.text);
    if (size <= remaining) {result.push(segment); remaining -= size; continue;}
    const text = clipLine(segment.text, remaining);
    if (text) result.push({...segment, text});
    break;
  }
  result.push({text: '…', color: faintColor()});
  return result;
}

/**
 * `… N more lines` (or `hunks`), and once expanded `… show less`: italic faint; the one hover look (window colour, bold) while hovered. Click and keyboard
 * toggle the fold `<id>-more`; the hit region is the text only, so the card's blank tint still closes the card.
 */
export function pushExpander(builder: ReturnType<typeof createBuilder>, id: string, accent: string, frame: ToolFrame, count: number, unit: 'lines' | 'hunks' | 'less'): void {
  const foldId = expanderId(id);
  const hovered = builder.hoveredFoldId === foldId;
  const word = unit === 'hunks' ? (count === 1 ? 'hunk' : 'hunks') : (count === 1 ? 'line' : 'lines');
  const action: SceneAction = {kind: 'toggle_fold', foldId};
  const first = builder.rows.length;
  builder.pushFramedLine(foldId, accent, [{text: unit === 'less' ? '… show less' : `… ${count} more ${word}`, italic: true, ...hoverStyle(hovered, frame.surfaceColor ?? accent, {color: faintColor()})}], frame, action);
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    const startCol = row.gutterCols, endCol = row.gutterCols + stringWidth(row.text.trimEnd());
    builder.rows[index] = patchRow(row, {hover: {foldId, startCol, endCol}, hits: [{startCol, endCol, action}], ...(frame.surfaceColor ? {hoverColor: frame.surfaceColor} : {})});
  }
}

export function pushToolLine(builder: ReturnType<typeof createBuilder>, id: string, accent: string, frame: ToolFrame, line: ToolLine): void {
  if (line.prose !== undefined) {builder.pushProse(id, line.prose, accent, 'body', frame, undefined, line.color); return;}
  const target = line.target;
  const segments = line.paint ? line.paint({innerWidth: frame.innerWidth, bg: frame.bg, hovered: Boolean(target && builder.hoveredFoldId === target.foldId), windowColor: frame.surfaceColor})
    : clipSegments(line.segments ?? [], frame.innerWidth);
  const first = builder.rows.length;
  builder.pushFramedLine(id, accent, segments, frame, target?.action, line.bg);
  if (line.softWrap) {
    const last = builder.rows.length - 1;
    builder.rows[last] = patchRow(builder.rows[last]!, {softWrap: true});
  }
  if (line.slot) {
    const image = line.slot(frame.bg);
    for (let index = first; index < builder.rows.length; index++) builder.rows[index] = patchRow(builder.rows[index]!, {image});
  }
  if (line.links?.length) {
    const row = builder.rows[first]!;
    builder.rows[first] = patchRow(row, {hits: line.links.map(({start, end, action}) =>
      ({startCol: row.gutterCols + start, endCol: row.gutterCols + end, action}))});
  }
  if (!target) return;
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    const startCol = row.gutterCols, endCol = row.gutterCols + stringWidth(row.text.trimEnd());
    builder.rows[index] = patchRow(row, {hover: {foldId: target.foldId, startCol, endCol}, hits: [{startCol, endCol, action: target.action}], ...(frame.surfaceColor ? {hoverColor: frame.surfaceColor} : {})});
  }
}

/** Body rows for a view: head, the capped lines with their expander, or the empty-state line. */
export function pushToolBody(builder: ReturnType<typeof createBuilder>, id: string, accent: string, frame: ToolFrame, body: ToolBody, expanded: boolean): void {
  const head = typeof body.head === 'function' ? body.head(frame.innerWidth) : body.head;
  head?.forEach((line, index) => pushToolLine(builder, `${id}-head-${index}`, accent, frame, line));
  const lines = typeof body.lines === 'function' ? body.lines(frame.innerWidth) : body.lines;
  if (!lines.length) {
    if (body.empty) builder.pushFramedLine(`${id}-empty`, accent, [{text: body.empty, color: faintColor(), italic: true}], frame);
    return;
  }
  const limit = body.limit ?? TOOL_BODY_LINES;
  let shown = lines, hidden = 0, unit: 'lines' | 'hunks' = 'lines';
  const collapsible = lines.length > limit;
  if (!expanded && lines.length > limit) {
    if (body.tail) {shown = lines.slice(lines.length - limit); hidden = lines.length - limit;}
    else {
      // Cut at the last hunk boundary inside the cap when there is one: the remainder is then counted in hunks.
      let cut = -1;
      for (let index = Math.min(limit, lines.length - 1); index > 0; index--) if (lines[index]!.separator) {cut = index; break;}
      if (cut > 0) {
        shown = lines.slice(0, cut);
        hidden = lines.slice(cut).filter(line => line.separator).length;
        unit = 'hunks';
      } else {shown = lines.slice(0, limit); hidden = lines.length - limit;}
    }
  }
  // Expanded bodies end with `… show less` (Shell's tail mode keeps its toggle above the lines).
  if (body.tail && collapsible) pushExpander(builder, id, accent, frame, hidden, expanded ? 'less' : unit);
  const offset = body.tail ? lines.length - shown.length : 0;
  shown.forEach((line, index) => pushToolLine(builder, `${id}-b-${line.sourceLine ?? index + offset}`, accent, frame, line));
  if (!body.tail && collapsible) pushExpander(builder, id, accent, frame, hidden, expanded ? 'less' : unit);
}

/** Formats a millisecond timeout (`120000ms`) into human units (`2m`, `30s`). */
export function formatTimeoutDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;
  if (seconds > 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * Shared failure / denial / timeout / collateral-skip / stop presentation for every tool card: the card keeps its plain title row and the reason is drawn once, as the
 * `⎿` result corner under it (`pushCornerFault`): `Error` in the error colour, `Denied` in the warning colour, `Cancelled` and `Skipped` muted. `lines[0]` is the one-row reason; more
 * lines (or a reason clipped at the width) make the corner expandable.
 */
export function failureView(text: string, stateOrCancelled: boolean | {readonly state?: Step['state'] | undefined; readonly disposition?: Step['disposition']; readonly denial?: Step['denial']} = false, cwd?: string): ToolView {
  const cancelled = typeof stateOrCancelled === 'boolean' ? stateOrCancelled : stateOrCancelled.state === 'cancelled';
  const disposition = typeof stateOrCancelled === 'boolean' ? undefined : stateOrCancelled.disposition;
  // Markdown error envelopes (`### Error`, then `Error: reason`) never reach the screen: the reason is one clean line.
  const lines = shortenPaths(text, cwd).replace(/\s+$/, '').split('\n');
  while (lines.length && (!lines[0]!.trim() || /^#{1,6}\s*Error\s*$/i.test(lines[0]!.trim()))) lines.shift();
  if (lines[0]) lines[0] = lines[0].replace(/^(?:Error:\s*)+/i, '');
  const first = (lines[0] ?? '').trim();
  const view = (fault: ToolFault, markColor: string): ToolView => ({fault, markColor, quietFault: true, fixed: true});

  // 1. User / Director stop (deliberate cancel is never an error: muted).
  if (cancelled) {
    const byUser = /user interrupted|stopped by user|cancelled by user/i.test(first);
    const byDirector = /director stopped|stopped by director/i.test(first);
    const genericStop = !first || byUser || byDirector || /^(?:tool call )?(?:cancelled|stopped|interrupted)\b/i.test(first);
    return view({label: 'Cancelled', tone: 'muted', lines: genericStop && lines.length <= 1 ? [] : lines}, palette.muted);
  }

  // 2. A call that never ran (muted, never red): every call of a truncated batch is `Not run · arguments incomplete`; a call a failing sibling voided is plain `Not run`.
  const blocked = /^Skipped:\s*blocked by (.+?)(?:\.\s*To prevent|\.$|$)/i.exec(first);
  const truncated = /^This call was not executed:/i.test(first);
  const closingRound = /^The round is closing, so this call was not executed/i.test(first);
  if (truncated) return view({label: 'Not run', tone: 'muted', lines: ['arguments incomplete']}, palette.muted);
  if (blocked) return view({label: 'Not run', tone: 'muted', lines: []}, palette.muted);
  if (disposition === 'skipped' || closingRound) {
    return view({label: 'Skipped', tone: 'muted', lines: [closingRound ? 'round closing' : first.replace(/^Skipped:\s*/i, ''), ...lines.slice(1)]}, palette.muted);
  }

  // Refusal provenance comes from the decision, never from model-facing prose.
  if (disposition === 'denied') {
    const denial = typeof stateOrCancelled === 'object' ? stateOrCancelled.denial : undefined;
    const refused = (lines: string[]) => view({label: 'Denied', tone: 'warning', lines}, palette.warning);
    if (denial?.source === 'user') return refused([denial.note ? 'by user (' + JSON.stringify(denial.note) + ')' : 'by user']);
    if (denial) {
      const prefix = denial.source === 'rule' ? 'by permission rules · ' : '';
      return refused([prefix + shortenPaths(denial.reason, cwd)]);
    }
    const reason = first.replace(/^Operation denied\.\s*|^Denied(?::|\s*·)?\s*/i, '').split('Leave this action stopped.')[0]!.trim();
    return refused([reason, ...lines.slice(1)]);
  }

  // 4. Timeout (red, distinct `Timed out` reason with human duration).
  if (disposition === 'timeout') {
    return view({label: 'Error', tone: 'error', lines: ['Timed out', ...lines.slice(1)]}, palette.error);
  }

  // 5. General error (red): noisy boilerplate stays out of the one-row reason.
  const invalidArguments = /^(?:Parameter validation failed for tool `[^`]+`:|Invalid tool arguments:)/i.test(first);
  const stripped = first
    .replace(/^Parameter validation failed for tool `[^`]+`:\s*/i, '')
    .replace(/^Invalid tool arguments:\s*/i, '')
    .replace(/^Failure reason:\s*/i, '') || first;
  if (invalidArguments) {
    const cause = stripped.endsWith(BATCH_REFUSAL) ? stripped.slice(0, -BATCH_REFUSAL.length) + '. Batch not run.'
      : stripped.endsWith(RETRY_INVALID_CALL) ? stripped.slice(0, -RETRY_INVALID_CALL.length) : stripped;
    return view({label: 'Error', tone: 'error', lines: ['invalid arguments: ' + cause, ...lines.slice(1)]}, palette.error);
  }
  const reason = /^[a-z]+\s/.test(stripped) ? stripped[0]!.toUpperCase() + stripped.slice(1) : stripped;
  return view({label: 'Error', tone: 'error', lines: [reason, ...lines.slice(1)]}, palette.error);
}

/**
 * The one entry point for tool cards: header (`▮`/`▾`, title, summary, inline time, `■ Stop` at the far right while a stoppable tool runs), then the body for the completed
 * result. Running calls draw the header only; failures show the reason; empty results never render nothing.
 */
export function renderToolCard(context: ToolRenderContext, options: ToolCardOptions): void {
  const {builder, message, frame, open, accent} = context;
  const step = message.step;
  const state = step?.state;
  const failed = state === 'failed' || state === 'cancelled' || Boolean(step?.disposition);
  const done = state === undefined || state === 'completed';
  const result = resultText(message);
  let view: ToolView | undefined;
  if (failed && !options.handlesFailure) view = failureView(result, step ?? false, context.cwd);
  else if (done || (failed && options.handlesFailure)) view = options.view?.(result);
  if (options.request) view = {...view, ...options.request};
  const fault = view?.fault && options.faultLabel && view.fault.label === 'Error' ? {...view.fault, label: options.faultLabel} : view?.fault;
  const expanded = context.isOpen?.(expanderId(message.id)) ?? false;
  // Folded, the result hangs in a corner under the header; open (like an actor card) it moves into the header, `· Error · <reason>`, and any reason line the output does
  // not already carry opens the body.
  // A short header cannot hold both the save and the command failure. Keep the error corner visible.
  const keepCorner = options.request || step?.facts?.file && (frame?.innerWidth ?? builder.contentWidth) < 48;
  const opened = Boolean(open && !view?.fixed && fault && !keepCorner);
  let expandedSummary = view?.expandedSummary, body = view?.body;
  if (opened && fault) {
    const tone = toneOf(fault), sep: SceneSegment = {text: ' · ', color: palette.muted, separator: true};
    const lines = fault.lines.map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const base = view?.expandedSummary ?? view?.summary ?? [];
    expandedSummary = [...base, ...(base.length ? [sep] : []), {text: fault.label, color: tone, bold: true}, ...(lines[0] ? [sep, {text: lines[0], color: tone}] : [])];
    const source = body?.lines ?? [], at = (width: number): readonly ToolLine[] => typeof source === 'function' ? source(width) : source;
    const output = at(1000).map(line => line.prose ?? (line.segments ?? []).map(segment => segment.text).join('')).join('\n');
    const missing = lines.slice(1).filter(line => !output.includes(line)).map((prose): ToolLine => ({prose, color: tone}));
    if (missing.length) body = {...body, lines: typeof source === 'function' ? (width: number) => [...missing, ...source(width)] : [...missing, ...source]};
  }
  const stoppable = isCancellableStep(step) && context.stop;
  builder.pushOrdinaryCard({
    id: message.id, ownerId: message.ownerId, kind: 'Tool', title: options.title, bodyLines: [], open: open && (!view?.fixed || !!context.ownsFold), railColor: accent,
    ...(options.titleSegments ? {titleSegments: options.titleSegments.map((segment, index) => ({...segment,
      selectionKey: segment.selectionKey ?? message.id + (index ? ':title_' + index : ':title'), selectionOffset: segment.selectionOffset ?? 0}))} : {}),
    mark: view?.mark ?? options.mark,
    ...(options.request ? {wrapTitle: true} : {}),
    ...(view?.markColor ? {markColor: view.markColor} : {}),
    ...(view?.summary?.length ? {summarySegments: view.summary} : {}),
    ...(expandedSummary !== undefined ? {expandedSummarySegments: expandedSummary} : {}),
    ...(view?.quietFault ? {faultLabel: ''} : {}),
    ...(!context.ownsFold && (view?.fixed || view?.preview?.whole) ? {fixed: true} : {}),
    ...(view?.preview ? {renderAfterHeader: (inner: ToolFrame) => pushToolBody(builder, message.id + '-preview', accent, indented(inner as FrameWrap, CORNER_INDENT), {lines: view!.preview!.lines}, false)} : {}),
    ...(step ? {step} : {}),
    ...(stoppable ? {stop: {...stoppable, action: {kind: 'stop_actor', foldId: message.id, owner: message.ownerId}}} : {}),
    ...(frame ? {parentFrame: frame} : {}),
    ...(fault && !opened ? {afterHeader: inner => pushCornerFault(builder, {id: message.id, fault, expanded: context.isOpen?.(faultFoldId(message.id)) ?? false,
      bodyExpanded: context.isOpen?.(expanderId(faultFoldId(message.id))) ?? false, frame: inner})} : {}),
    renderBody: inner => {if (body) pushToolBody(builder, message.id, accent, inner, body, expanded);},
  });
}

/** Greedy word wrap by display cells; words longer than a row break hard. Blank lines are kept. */
export function wrapText(text: string, width: number): string[] {
  const room = Math.max(1, width);
  const rows: string[] = [];
  for (const paragraph of text.replace(/\s+$/, '').split(/\r?\n/)) {
    let line = '', used = 0;
    const flush = () => {rows.push(line.replace(/\s+$/, '')); line = ''; used = 0;};
    for (const word of paragraph.split(/(?<= )/)) {
      let rest = word;
      while (stringWidth(rest) > room) {
        if (used > 0) flush();
        let head = '';
        for (const char of rest) {if (stringWidth(head + char) > room) break; head += char;}
        rows.push(head); rest = rest.slice(head.length);
      }
      if (used > 0 && used + stringWidth(rest.trimEnd()) > room) flush();
      line += rest; used += stringWidth(rest);
    }
    flush();
  }
  return rows;
}

/** `Q  text` rows: a faint label, the text wrapped under itself with links underlined. */
export function labelledLines(label: string, text: string, width: number, style: Omit<SceneSegment, 'text'> = {}): ToolLine[] {
  const gutter = label + '  ';
  const room = Math.max(8, width - stringWidth(gutter));
  return wrapText(text, room).map((row, index) => ({segments: [
    {text: index === 0 ? gutter : ' '.repeat(stringWidth(gutter)), color: faintColor()},
    ...linkSegments(row, {color: palette.fg, ...style})]}));
}

/** Aligned `key  value` rows: keys faint and padded to the widest (capped), values in the foreground with links underlined. */
export function keyValueLines(entries: readonly (readonly [string, string])[]): ToolLine[] {
  const width = Math.min(18, Math.max(0, ...entries.map(([key]) => stringWidth(key))));
  return entries.map(([key, value]) => ({segments: [
    {text: clipLine(key, width).padEnd(width) + '  ', color: faintColor()},
    ...linkSegments(value.replace(/\s+/g, ' ').trim(), {color: palette.fg})]}));
}

/** Plain text as wrapped rows in one color with links underlined; a blank line stays a blank row. */
export function textLines(text: string, width: number, color: string = palette.muted): ToolLine[] {
  return wrapText(text, width).map(row => ({segments: row ? linkSegments(row, {color}) : [{text: ''}]}));
}

const toneOf = (fault: CornerFault): string => palette[fault.tone];

/** What a corner row says about a failed or stopped result: `label`, then `lines[0]` as the reason (empty for a plain `Cancelled`); more lines or a clipped reason make the row expandable. */
export interface CornerFault {
  readonly label: string;
  /** Refusals are warnings, not execution errors or deliberate cancellations. */
  readonly tone: 'error' | 'warning' | 'muted';
  readonly lines: readonly string[];
}

/**
 * The one place a failure reason is drawn: `  ⎿ Error · <first line>` directly under the row whose result it is. A reason longer than one row (several lines, or clipped at
 * the width) makes the corner expandable: it ends in the fold mark (`fold-mark.ts`), hovers and toggles fold `<id>-fault`; expanded, the row keeps only the label and a corner block under it carries
 * the full reason (12 rows, shared expander). A corner that cannot expand is plain text: no arrow, no hover. The hover takes `hoverColor`, the hover colour of the row the
 * corner hangs under (an actor card's is the actor's colour; default the host frame's surface, a tool row's); `Error` keeps its colour (it names the failure); the rest of the row takes the hover look.
 */
export function pushCornerFault(builder: ReturnType<typeof createBuilder>, block: {id: string; fault: CornerFault; expanded: boolean; bodyExpanded: boolean; frame?: FrameWrap | undefined; hoverColor?: string | undefined;
  body?: ToolBody;}): void {
  const f = hostFrame(builder, block.frame), tone = toneOf(block.fault);
  const lines = block.fault.lines.map(line => line.replace(/\s+$/, '')).filter(line => line.trim());
  const headline = (lines[0] ?? '').replace(/\s+/g, ' ').trim(), label = block.fault.label;
  const room = f.innerWidth - stringWidth(LEAD) - stringWidth(label) - 3 - FOLD_MARK_COLS - 1;
  const collapsible = lines.length > 1 || (headline !== '' && stringWidth(headline) > room);
  const expanded = collapsible && block.expanded, foldId = faultFoldId(block.id);
  const hovered = collapsible && builder.hoveredFoldId === foldId;
  // Hovering lights the clickable text in the one hover look (window colour, bold); the failure words keep their error colour (they name the failure).
  const windowColor = block.hoverColor ?? f.surfaceColor;
  const mark = (segment: SceneSegment): SceneSegment => hovered && block.fault.tone === 'muted' ? {...segment, ...hoverStyle(true, windowColor)} : segment;
  const pieces: SceneSegment[] = [mark({text: label, color: tone, bold: true})];
  if (headline && !expanded) {
    const shown = collapsible && stringWidth(headline) > room ? clipLine(headline, room) : headline;
    pieces.push({text: ' · ', color: palette.muted, separator: true}, mark({text: shown, color: tone}));
  }
  if (collapsible) pieces.push(foldMark(expanded, hovered, windowColor));
  const first = builder.rows.length;
  const drawn = pushCornerRow(builder, foldId, pieces, f);
  if (collapsible) {
    const action: SceneAction = {kind: 'toggle_fold', foldId}, hoverColor = block.hoverColor ?? f.surfaceColor;
    for (let index = first; index < builder.rows.length; index++) {
      const row = builder.rows[index]!, endCol = row.gutterCols + drawn;
      builder.rows[index] = patchRow(row, {action, hover: {foldId, startCol: row.gutterCols, endCol}, hits: [{startCol: row.gutterCols, endCol, action}], ...(hoverColor ? {hoverColor} : {})});
    }
  }
  if (expanded) pushToolBody(builder, foldId, f.surfaceColor ?? builder.surfaceColor, indented(f, CORNER_INDENT + 2), block.body ?? {lines: lines.map(prose => ({prose, color: tone}))}, block.bodyExpanded);
}
