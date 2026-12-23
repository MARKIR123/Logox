import type {Outbound} from '../../tools/facts.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {ASSIGNMENT_GLYPH} from './actor-dispatch.js';
import {CORNER_INDENT} from './corner-core.js';
import {FOLD_MARK_COLS} from './fold-mark.js';
import type {ToolCall} from '../../runtime/messages.js';
import {messageToolCall} from '../../runtime/contracts.js';
import type {ToolRenderContext, ToolUI} from '../../tools/ui-types.js';
import {callArgs, formatToolTitle} from '../../tools/ui-format.js';
import {cardTitle, keyValueLines, renderToolCard, resultText, type ToolView} from './tool-card.js';
import {resultLines} from './tool-code.js';

export {messageToolCall};

const MAX_ARGUMENTS = 8;
/** Arguments as aligned `key  value` rows (nested values as compact one-line JSON), then the result rendered; `No output` when empty. */
export function defaultView(call: ToolCall | undefined, result: string): ToolView {
  const entries = Object.entries(callArgs(call)).filter(([key]) => key !== 'description' && key !== 'summary')
    .map(([key, value]): [string, string] => [key, typeof value === 'string' ? value : value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value)]);
  const shown = entries.slice(0, MAX_ARGUMENTS);
  if (entries.length > shown.length) shown.push(['…', `+${entries.length - shown.length} more`]);
  const text = result.replace(/\s+$/, '');
  return {body: {...(shown.length ? {head: keyValueLines(shown)} : {}), lines: text.trim() ? width => resultLines(text, width) : [], empty: 'No output'}};
}

/** Only the recorded outbound intent selects this view. The public result is not an answer or evidence of a read. */
function renderOutbound(context: ToolRenderContext, outbound: Outbound): void {
  const {message, builder, frame} = context;
  const label = (text: string) => safeText(text).replace(/\s+/g, ' ').trim();
  const route = label(outbound.service) + ' → ', recipient = label(outbound.to);
  const text = safeText(outbound.message).replaceAll('\t', '    ').trimEnd();
  const subject = label(outbound.summary ?? '');
  const suffix = subject && subject !== label(text) ? ' · ' + subject : '';
  const title = route + recipient + suffix;
  const width = frame?.innerWidth ?? builder.contentWidth;
  const room = Math.max(1, width - CORNER_INDENT);
  // Only lay out a lead-in. Long instructions can be many screens; the open prose owns their exact spacing.
  const lead = text.trimStart().slice(0, room * 6);
  const preview = wrapCells(lead, room);
  const truncated = preview.length > 3 || lead.length < text.trimStart().length;
  const receipt = message.step?.state === 'completed' && !message.step.disposition ? resultText(message).trim() : '';
  const clock = message.step?.state === 'running' || (message.step?.elapsedMs ?? 0) >= 1000;
  const whole = !receipt && !truncated && displayWidth(title) + FOLD_MARK_COLS + 2 + (clock ? 10 : 0) <= width;
  const tone = context.open && !whole ? palette.fg : palette.muted;
  renderToolCard(context, {
    title, mark: ASSIGNMENT_GLYPH,
    titleSegments: [{text: route, color: tone}, {text: recipient, color: palette.accent, bold: true}, {text: suffix, color: tone}],
    request: {
      fixed: whole,
      preview: {whole, lines: () => preview.slice(0, 3).map((line, i) => ({
        segments: [{text: truncated && i === 2 ? clipLine(line, room - 1).trimEnd() + '…' : line, color: palette.muted}],
        ...(!whole ? {target: {foldId: message.id, action: {kind: 'toggle_fold' as const, foldId: message.id}}} : {}),
      }))},
      body: {lines: [{prose: text, color: palette.fg}, ...(receipt ? [{prose: receipt, color: palette.muted}] : [])]},
    },
  });
}

/** The default card for tools without a UI of their own: the shared anatomy with arguments and the rendered result. */
export function renderDefaultTool(context: ToolRenderContext): void {
  const outbound = context.message.step?.facts?.outbound;
  if (outbound) return renderOutbound(context, outbound);
  const call = context.call ?? messageToolCall(context.message);
  const title = call ? cardTitle(context, call) : context.message.step?.title ?? context.message.text.split('\n', 1)[0];
  renderToolCard(context, {title: title || 'Tool', view: result => defaultView(call, result)});
}


export function createToolUI(keys: readonly string[] = []): ToolUI {
  const title = (call: ToolCall) => formatToolTitle(call, keys);
  return {
    visibility: 'visible',
    title,
    render(context) {
      const call = context.call ?? messageToolCall(context.message);
      const message = call && context.message.step?.call
        ? {...context.message, step: {...context.message.step, title: title(call)}}
        : context.message;
      renderDefaultTool({...context, message});
    },
  };
}

/**
 * A tool that draws nothing on success (the work shows up elsewhere, or is internal). A failed call shows one quiet row:
 * red `▮`, the muted label (`Actor(kalon)`), ` · ` and the red reason, with the elapsed time at the right.
 */
export function hiddenToolUI(base: ToolUI, label: (call: ToolCall) => string): ToolUI {
  return {
    ...base,
    visibility: 'hidden',
    render(context) {
      const call = context.call ?? messageToolCall(context.message);
      if (!call) return;
      renderToolCard(context, {title: label(call)});
    },
  };
}

/** `Name(detail)` from the first non-empty string argument among `keys`, `Name` when there is none. */
export function callLabel(name: string, keys: readonly string[]): (call: ToolCall) => string {
  return call => {
    const args = callArgs(call);
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) return `${name}(${value.replace(/\s+/g, ' ').trim().slice(0, 60)})`;
    }
    return name;
  };
}
