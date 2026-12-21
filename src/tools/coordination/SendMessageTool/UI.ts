import type {ToolCall} from '../../../runtime/messages.js';
import type {ToolRenderContext, ToolUI} from '../../ui-types.js';
import {ASSIGNMENT_GLYPH} from '../../../tui/timeline/actor-dispatch.js';
import {isShortMessage} from '../../../tui/timeline/peer-message.js';
import {messageToolCall} from '../../../tui/timeline/tool-ui.js';
import {labelledLines, renderToolCard, summaryPiece, textLines, type ToolLine, type ToolView} from '../../../tui/timeline/tool-card.js';
import {faintColor} from '../../../tui/appearance/colors.js';
import {clipLine} from '../../../tui/terminal/text.js';
import {CORNER_INDENT} from '../../../tui/timeline/corner-core.js';
import {palette} from '../../../tui/appearance/theme.js';
import {pushCornerBlock} from '../../../tui/timeline/corner-row.js';
import {expanderId, replyFoldId} from '../../../tui/timeline/fold-id.js';
import {cast} from '../../../actors/ensemble.js';
import {callArgs} from '../../ui-format.js';
import type {SendPairing} from './pairing.js';

function recipient(call: ToolCall) {
  const to = String(callArgs(call).to ?? '').toLowerCase();
  const role = (cast as Record<string, {symbol: string; name: string; color: string} | undefined>)[to];
  return {label: role ? `${role.symbol} ${role.name}` : to || 'actor', color: role?.color ?? palette.accent, all: to === 'all'};
}

/** The kind of message as the row's first word: `Inform`, `Ask`, `Reply`, `Withdraw`, or `Broadcast` to everyone. */
function kindWord(args: Record<string, unknown>, all: boolean): string {
  if (args.type === 'ask') return args.about === 'work' ? 'Ask about work' : 'Ask';
  if (args.type === 'reply') return 'Reply';
  if (args.type === 'withdraw') return 'Withdraw';
  return all ? 'Broadcast' : 'Inform';
}

/** The sender's own label for the message (the `summary` argument), one line. */
function summaryText(args: Record<string, unknown>): string {
  return typeof args.summary === 'string' ? args.summary.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

/** The state after the title, always shown: an ask's `awaiting reply` / `answered` / `no reply` / `withdrawn`, then `interrupt` when it cut in. The kind is the title's first word. */
function summaryOf(args: Record<string, unknown>, pairing: SendPairing): string {
  const state = args.type === 'ask' && !pairing.question
    ? pairing.withdrawn ? 'withdrawn' : pairing.answered ? 'answered' : pairing.ended ? 'no reply' : 'awaiting reply' : '';
  return [state, args.mode === 'interrupt' ? 'interrupt' : ''].filter(Boolean).join(' · ');
}

/**
 * SendMessage view: the words read under the row while folded (`preview`): whole for short plain messages (the row then never folds), else one
 * faint lead-in row and the card opens to the message (`Q` and `A` rows for a conversation, the text for an inform).
 */
export function sendMessageView(args: Record<string, unknown>, pairing: SendPairing, width = 80): ToolView {
  const type = args.type === 'ask' || args.type === 'reply' || args.type === 'withdraw' ? args.type : 'inform';
  const text = typeof args.message === 'string' ? args.message : '';
  const lines = (width: number): readonly ToolLine[] => {
    if (type === 'inform' || type === 'withdraw') return textLines(text, width, palette.fg);
    return [
      ...(pairing.question ? labelledLines('Q', pairing.question, width) : []),
      ...(type === 'ask' ? labelledLines('Q', text, width) : labelledLines('A', text, width)),
    ];
  };
  const flat = text.trim();
  const whole = isShortMessage(flat, width);
  const preview = !flat ? undefined : whole ? {whole, lines: (room: number) => textLines(flat, room, palette.muted)}
    : {whole, lines: (room: number): readonly ToolLine[] => {
      const clipped = clipLine(flat.replace(/\s+/g, ' '), Math.max(1, room - 2));
      return [{segments: [{text: clipped.endsWith('…') ? clipped : clipped.trimEnd() + ' …', color: faintColor()}]}];
    }};
  const summary = summaryOf(args, pairing);
  return {mark: ASSIGNMENT_GLYPH, ...(summary ? {summary: [summaryPiece(summary)]} : {}), body: {lines, empty: 'No message'}, ...(preview ? {preview} : {})};
}

export const UI: ToolUI = {
  visibility: 'visible',
  stageLabel(call: ToolCall): string {
    const to = recipient(call);
    return to.all ? 'Messaging everyone' : 'Messaging ' + to.label.replace(/^\S+\s/, '');
  },
  title(call: ToolCall): string {
    const summary = summaryText(callArgs(call));
    const to = recipient(call);
    return `${kindWord(callArgs(call), to.all)} → ${to.label}${summary ? ' · ' + summary : ''}`;
  },
  render(context: ToolRenderContext): void {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    const {label, color, all} = recipient(call);
    const args = callArgs(call), summary = summaryText(args), pairing = context.pairing ?? {}, word = kindWord(args, all);
    // The preview sits two columns in from the card's own frame.
    const width = (context.frame?.innerWidth ?? context.builder.contentWidth) - CORNER_INDENT;
    renderToolCard(context, {
      mark: ASSIGNMENT_GLYPH,
      title: `${word} → ${label}${summary ? ' · ' + summary : ''}`,
      titleSegments: [
        {text: word + ' → ', color: context.open ? palette.fg : palette.muted},
        {text: label, color, bold: true},
        ...(summary ? [{text: ' · ' + summary, color: context.open ? palette.fg : palette.muted}] : []),
      ],
      view: () => sendMessageView(args, pairing, width),
    });
    // The reply that closed this ask hangs under its card.
    if (args.type === 'ask' && pairing.reply) {
      const id = replyFoldId(context.message.id);
      pushCornerBlock(context.builder, {id, from: pairing.reply.from, tag: 'reply', body: pairing.reply.text, expanded: context.isOpen?.(expanderId(id)) ?? false, frame: context.frame});
    }
  },
};
