import type {Message, Step} from '../../runtime/contracts.js';
import type {ToolFrame, ToolRenderContext} from '../../tools/ui-types.js';
import {palette} from '../appearance/theme.js';
import {faintColor} from '../appearance/colors.js';
import {clipLine, displayWidth as stringWidth, patchRow} from '../terminal/text.js';
import type {ToolCall} from '../../runtime/messages.js';
import {baseCardTitle, shortenPaths} from '../../tools/ui-format.js';
import type {createBuilder, SceneAction, SceneSegment} from './scene.js';
import type {ImageSlot} from '../terminal/image-graphics.js';

/**
 * Shared anatomy of every tool card body. A tool UI builds a `ToolView` (summary after the title plus a rendered user view of
 * the result) and calls `renderToolCard`; layout, the 12-line cap, the single `… N more lines` expander, empty states and
 * failures are owned here so all tools look and behave the same.
 */
export const TOOL_BODY_LINES = 12;

/** One rendered body row. `segments` rows are clipped to the card width, `prose` rows wrap and stay selectable. */
export interface ToolLine {
  readonly segments?: readonly SceneSegment[];
  /** Plain text row (wrapped, selectable); drawn in `color`. */
  readonly prose?: string;
  readonly color?: string;
  /** Full-row background (diff additions and removals). */
  readonly bg?: string;
  /** A `⋯` row between hunks; the expander counts hunks when it cuts at one. */
  readonly separator?: boolean;
  /** Draws the row from the frame and the hover state (an image thumbnail), instead of `segments`; the pieces must already fit `innerWidth`. */
  readonly paint?: (context: {readonly innerWidth: number; readonly bg: string | undefined; readonly hovered: boolean}) => readonly SceneSegment[];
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
export interface ToolView {
  /** Pieces after the title when folded; only what the title does not already say. A ` · ` inside a segment becomes a muted separator. */
  readonly summary?: readonly SceneSegment[];
  /** Replaces `summary` in the header when expanded (e.g. only the fault word `Error`/`Denied`/`Timed out` so the body does not repeat the header). */
  readonly expandedSummary?: readonly SceneSegment[];
  readonly body?: ToolBody;
  /** A single non-expandable row (an image, or a short single-line error with no extra body): no fold, no hover. */
  readonly fixed?: boolean;
  /** Drop the red `Error` fault label (the summary already says it, for example `Exit 1`). */
  readonly quietFault?: boolean;
  /** Color of the leading `▮` (a console with errors is red, a cancelled or skipped call muted); defaults to the state color. */
  readonly markColor?: string;
}
export interface ToolCardOptions {
  readonly title: string;
  /** Styled title pieces (a link, a coloured actor name); `title` stays the plain-text fallback. */
  readonly titleSegments?: readonly SceneSegment[];
  /** Failures show one quiet row (red mark, reason) without the `Error` label: tools that are normally invisible. */
  readonly quietFailure?: boolean;
  /** Builds the user view from the result text (without the tool-name line) once the tool has completed. */
  view?(result: string): ToolView | undefined;
  /** Also run `view` when the tool failed (Shell: a non-zero exit is a normal result). */
  readonly handlesFailure?: boolean;
}

/** The result text of a tool message: everything after the tool-name line. */
export function resultText(message: Message): string {
  const [, ...rest] = message.text.split('\n');
  return rest.join('\n');
}

/** The card title: built from the structured call, or the recorded step title for legacy messages without one. */
export function cardTitle(context: ToolRenderContext, call: ToolCall): string {
  return messageCardTitle(context.message, call);
}
/** The same title from a message alone, for surfaces that name a running call without rendering its card (the actor card subtitle). */
export function messageCardTitle(message: Message, call: ToolCall): string {
  const step = message.step;
  return step?.call ? baseCardTitle(call, step.title) : step?.title ?? baseCardTitle(call);
}

/** Tools whose single call can be stopped without ending the owner's step: they run a registered child process (`src/tools/process.ts:killActiveProcess`). */
export const CANCELLABLE_TOOLS: ReadonlySet<string> = new Set(['Shell']);
/** True while a running tool step can be cancelled directly via its `■ Stop` control (Shell commands and active Actor brief checks). */
export function isCancellableStep(step: Step | undefined): boolean {
  return step?.state === 'running' && Boolean(step.call) && (CANCELLABLE_TOOLS.has(step.call!.name) || Boolean(step.briefCheck));
}

export const expanderId = (messageId: string): string => messageId + '-more';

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
 * `… N more lines` (or `hunks`), and once expanded `… show less`: italic faint; brighter and underlined while hovered. Click and keyboard
 * toggle the fold `<id>-more`; the hit region is the text only, so the card's blank tint still closes the card.
 */
export function pushExpander(builder: ReturnType<typeof createBuilder>, id: string, accent: string, frame: ToolFrame, count: number, unit: 'lines' | 'hunks' | 'less'): void {
  const foldId = expanderId(id);
  const hovered = builder.hoveredFoldId === foldId;
  const word = unit === 'hunks' ? (count === 1 ? 'hunk' : 'hunks') : (count === 1 ? 'line' : 'lines');
  const action: SceneAction = {kind: 'toggle_fold', foldId};
  const first = builder.rows.length;
  builder.pushFramedLine(foldId, accent, [{text: unit === 'less' ? '… show less' : `… ${count} more ${word}`, color: hovered ? palette.fg : faintColor(), italic: true, ...(hovered ? {underline: true} : {})}], frame, action);
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    const startCol = row.gutterCols, endCol = row.gutterCols + stringWidth(row.text.trimEnd());
    builder.rows[index] = patchRow(row, {hover: {foldId, startCol, endCol}, hits: [{startCol, endCol, action}], ...(frame.surfaceColor ? {hoverColor: frame.surfaceColor} : {})});
  }
}

function pushLine(builder: ReturnType<typeof createBuilder>, id: string, accent: string, frame: ToolFrame, line: ToolLine): void {
  if (line.prose !== undefined) {builder.pushProse(id, line.prose, accent, 'body', frame, undefined, line.color); return;}
  const target = line.target;
  const segments = line.paint ? line.paint({innerWidth: frame.innerWidth, bg: frame.bg, hovered: Boolean(target && builder.hoveredFoldId === target.foldId)})
    : clipSegments(line.segments ?? [], frame.innerWidth);
  const first = builder.rows.length;
  builder.pushFramedLine(id, accent, segments, frame, target?.action, line.bg);
  if (line.slot) {
    const image = line.slot(frame.bg);
    for (let index = first; index < builder.rows.length; index++) builder.rows[index] = patchRow(builder.rows[index]!, {image});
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
  head?.forEach((line, index) => pushLine(builder, `${id}-head-${index}`, accent, frame, line));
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
  shown.forEach((line, index) => pushLine(builder, `${id}-b-${index + offset}`, accent, frame, line));
  if (!body.tail && collapsible) pushExpander(builder, id, accent, frame, hidden, expanded ? 'less' : unit);
}

/** Formats a millisecond timeout (`120000ms`) into human units (`2m`, `30s`). */
export function formatTimeoutDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;
  if (seconds > 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/** First sentence or line clipped to `max` characters with `…` only when truncated. */
function shortSentence(text: string, max = 80): {readonly text: string; readonly cut: boolean} {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return {text: '', cut: false};
  const sentence = /^(.+?[.!?])(?:\s|$)/.exec(clean)?.[1] ?? clean;
  const trimmed = sentence.replace(/\.+$/, '');
  if (trimmed.length <= max) return {text: trimmed, cut: sentence.length < clean.length};
  return {text: clipLine(trimmed, max - 1).trimEnd() + '…', cut: true};
}

/**
 * Shared failure / denial / timeout / collateral-skip / stop presentation for every tool card.
 * Folded: short reason in the header (first sentence, clipped). Expanded: fault word only in the header,
 * full reason once in the body. Single-line uncut errors with no extra detail are `fixed` (non-expandable).
 */
export function failureView(text: string, stateOrCancelled: boolean | {readonly state?: Step['state'] | undefined; readonly disposition?: Step['disposition']} = false): ToolView {
  const cancelled = typeof stateOrCancelled === 'boolean' ? stateOrCancelled : stateOrCancelled.state === 'cancelled';
  const disposition = typeof stateOrCancelled === 'boolean' ? undefined : stateOrCancelled.disposition;
  // Markdown error envelopes (`### Error`, then `Error: reason`) never reach the screen: the reason is one clean line.
  const lines = shortenPaths(text.replace(/\s+$/, '')).split('\n');
  while (lines.length && (!lines[0]!.trim() || /^#{1,6}\s*Error\s*$/i.test(lines[0]!.trim()))) lines.shift();
  if (lines[0]) lines[0] = lines[0].replace(/^(?:Error:\s*)+/i, '');
  const first = (lines[0] ?? '').trim();

  // 1. User / Director stop (deliberate cancel is never an error: muted).
  if (cancelled) {
    const byUser = /user interrupted|stopped by user|cancelled by user/i.test(first);
    const byDirector = /director stopped|stopped by director/i.test(first);
    const genericStop = !first || byUser || byDirector || /^(?:tool call )?(?:cancelled|stopped|interrupted)\b/i.test(first);
    const label = byUser ? 'Stopped by user' : byDirector ? 'Stopped by Director' : 'Stopped';
    const hasExtra = lines.length > 1 || !genericStop;
    return {
      summary: [{text: label, color: palette.muted}],
      ...(hasExtra ? {expandedSummary: [{text: 'Stopped', color: palette.muted}], body: {lines: lines.map(line => ({prose: line, color: palette.muted}))}} : {fixed: true}),
      markColor: palette.muted,
      quietFault: true,
    };
  }

  // 2. Collateral skip / truncated batch (muted, never red).
  const blocked = /^Skipped:\s*blocked by (.+?)(?:\.\s*To prevent|\.$|$)/i.exec(first);
  const hitLimit = /^This call was not executed:\s*the response hit the output token limit/i.test(first);
  const abnormal = /^This call was not executed:\s*the model response did not end normally/i.test(first);
  const closingRound = /^The round is closing, so this call was not executed/i.test(first);
  if (disposition === 'skipped' || blocked || hitLimit || abnormal || closingRound) {
    const faultWord = hitLimit || abnormal ? 'Not run' : 'Skipped';
    const detail = blocked ? 'blocked by ' + blocked[1]!.trim()
      : hitLimit ? 'response hit output limit'
      : abnormal ? 'response ended abnormally'
      : closingRound ? 'round closing'
      : shortSentence(first.replace(/^Skipped:\s*/i, ''), 72).text;
    const summaryText = detail ? `${faultWord} · ${detail}` : faultWord;
    const clipped = summaryText.length > 88 ? clipLine(summaryText, 87).trimEnd() + '…' : summaryText;
    const hasExtra = lines.length > 1 || summaryText.length > 88;
    return {
      summary: [{text: clipped, color: palette.muted}],
      ...(hasExtra ? {expandedSummary: [{text: faultWord, color: palette.muted}], body: {lines: lines.map(line => ({prose: line, color: palette.muted}))}} : {fixed: true}),
      markColor: palette.muted,
      quietFault: true,
    };
  }

  // 3. Permission / grant denial (red, strips model-facing lecture from the header).
  if (disposition === 'denied') {
    const noteMatch = /The user said why:\s*"([^"]+)"/i.exec(text);
    let reason = '';
    let condensed = false;
    if (/^Operation denied\./i.test(first) || /^The user denied this MCP call/i.test(first) || /^Denied by user/i.test(first)) {
      condensed = true;
      reason = noteMatch ? `by user ("${clipLine(noteMatch[1]!, 48)}${noteMatch[1]!.length > 48 ? '…' : ''}")` : 'by user';
    } else if (/denied by permission rules/i.test(first)) {
      condensed = true;
      reason = 'by permission rules';
    } else {
      const stripped = first.replace(/^Denied(?::|\s*·)?\s*/i, '');
      const s = shortSentence(stripped, 72);
      reason = s.text;
      condensed = s.cut;
    }
    const summarySegments: SceneSegment[] = reason
      ? [{text: 'Denied', color: palette.error, bold: true}, {text: ' · ', color: palette.muted, separator: true}, {text: reason, color: palette.error}]
      : [{text: 'Denied', color: palette.error, bold: true}];
    const hasExtra = lines.length > 1 || (noteMatch ? noteMatch[1]!.length > 48 : false) || (!condensed && first.length > 72);
    return {
      summary: summarySegments,
      ...(hasExtra ? {expandedSummary: [{text: 'Denied', color: palette.error, bold: true}], body: {lines: lines.map(line => ({prose: line, color: palette.error}))}} : {fixed: true}),
      markColor: palette.error,
      quietFault: true,
    };
  }

  // 4. Timeout (red, distinct `Timed out` fault word with human duration).
  const cmdTimeout = /^Command timed out after (\d+)\s*ms/i.exec(first);
  if (disposition === 'timeout' || cmdTimeout || /^MCP operation timed out/i.test(first)) {
    const summaryText = cmdTimeout ? `Timed out after ${formatTimeoutDuration(Number(cmdTimeout[1]))}` : 'Timed out';
    const hasExtra = lines.length > 1;
    return {
      summary: [{text: summaryText, color: palette.error}],
      ...(hasExtra ? {expandedSummary: [{text: 'Timed out', color: palette.error}], body: {lines: lines.map(line => ({prose: line, color: palette.error}))}} : {fixed: true}),
      markColor: palette.error,
      quietFault: true,
    };
  }

  // 5. General error (red): strip noisy boilerplate from folded summary; expanded header shows `Error` only.
  const stripped = first
    .replace(/^Parameter validation failed for tool `[^`]+`:\s*/i, '')
    .replace(/^This call was not executed:\s*/i, '')
    .replace(/^Invalid tool arguments:\s*/i, '')
    .replace(/^Failure reason:\s*/i, '');
  const short = shortSentence(stripped || first, 80);
  const summaryText = short.text && /^[a-z]+\s/.test(short.text) ? short.text[0]!.toUpperCase() + short.text.slice(1) : short.text;
  const hasExtra = lines.length > 1 || short.cut || first.length > 80;
  return {
    ...(summaryText ? {summary: [{text: summaryText, color: palette.error}]} : {}),
    ...(hasExtra ? {expandedSummary: [{text: 'Error', color: palette.error}], body: {lines: lines.map(line => ({prose: line, color: palette.error}))}} : {fixed: true}),
    markColor: palette.error,
  };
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
  // Legacy records carry no structured call: their text is all there is, shown as plain output.
  if (!step?.call) view = result.trim() ? {body: {lines: result.replace(/\s+$/, '').split('\n').map(prose => ({prose, color: palette.muted}))}} : undefined;
  else if (failed && !options.handlesFailure) view = {...failureView(result, {state: step?.state, disposition: step?.disposition}), ...(options.quietFailure ? {quietFault: true} : {})};
  else if (done || (failed && options.handlesFailure)) view = options.view?.(result);
  const expanded = context.isOpen?.(expanderId(message.id)) ?? false;
  const stoppable = isCancellableStep(step) && context.stop;
  builder.pushOrdinaryCard({
    id: message.id, ownerId: message.ownerId, kind: 'Tool', title: options.title, bodyLines: [], open: view?.fixed ? false : open, railColor: accent,
    ...(options.titleSegments ? {titleSegments: options.titleSegments.map((segment, index) => ({...segment,
      selectionKey: segment.selectionKey ?? message.id + (index ? ':title_' + index : ':title'), selectionOffset: segment.selectionOffset ?? 0}))} : {}),
    ...(view?.markColor ? {markColor: view.markColor} : {}),
    ...(view?.summary?.length ? {summarySegments: view.summary} : {}),
    ...(view?.expandedSummary !== undefined ? {expandedSummarySegments: view.expandedSummary} : {}),
    ...(view?.quietFault ? {faultLabel: ''} : {}),
    ...(view?.fixed ? {fixed: true} : {}),
    ...(step ? {step} : {}),
    ...(stoppable ? {stop: {...stoppable, action: {kind: 'stop_actor', foldId: message.id, owner: message.ownerId}}} : {}),
    ...(frame ? {parentFrame: frame} : {}),
    renderBody: inner => {if (view?.body) pushToolBody(builder, message.id, accent, inner, view.body, expanded);},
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
