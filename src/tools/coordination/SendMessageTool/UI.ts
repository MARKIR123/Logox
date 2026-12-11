import type {ToolCall} from '../../../runtime/messages.js';
import type {ToolRenderContext, ToolUI} from '../../ui-types.js';
import {messageToolCall} from '../../../tui/timeline/tool-ui.js';
import {labelledLines, renderToolCard, summaryPiece, textLines, type ToolLine, type ToolView} from '../../../tui/timeline/tool-card.js';
import {palette} from '../../../tui/appearance/theme.js';
import {pushCornerBlock} from '../../../tui/timeline/corner-row.js';
import {expanderId, replyFoldId} from '../../../tui/timeline/fold-id.js';
import {cast} from '../../../actors/ensemble.js';
import {callArgs} from '../../ui-format.js';
import type {SendPairing} from './pairing.js';

function recipient(call: ToolCall) {
  const to = String(callArgs(call).to ?? '').toLowerCase();
  const role = (cast as Record<string, {symbol: string; name: string; color: string} | undefined>)[to];
  return {label: role ? `${role.symbol} ${role.name}` : to || 'actor', color: role?.color ?? palette.accent};
}

/** The sender's own label for the message (the `summary` argument), one line. */
function summaryText(args: Record<string, unknown>): string {
  return typeof args.summary === 'string' ? args.summary.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

/** `ask · awaiting reply`, `ask · answered`, `ask · no reply`, `inform`, `reply`, or `ask` for a follow-up question; `interrupt` is appended when it cut in. */
function summaryOf(args: Record<string, unknown>, pairing: SendPairing): string {
  const type = args.type === 'ask' || args.type === 'reply' || args.type === 'withdraw' ? args.type : 'inform';
  const base = type === 'ask' && pairing.withdrawn ? 'ask · withdrawn' : type === 'ask' && !pairing.question
    ? `ask · ${pairing.answered ? 'answered' : pairing.ended ? 'no reply' : 'awaiting reply'}` : type;
  return args.mode === 'interrupt' ? base + ' · interrupt' : base;
}

/** SendMessage view: `Q` and `A` rows for a conversation, the message text for an inform. */
export function sendMessageView(args: Record<string, unknown>, pairing: SendPairing): ToolView {
  const type = args.type === 'ask' || args.type === 'reply' || args.type === 'withdraw' ? args.type : 'inform';
  const text = typeof args.message === 'string' ? args.message : '';
  const lines = (width: number): readonly ToolLine[] => {
    if (type === 'inform' || type === 'withdraw') return textLines(text, width, palette.fg);
    return [
      ...(pairing.question ? labelledLines('Q', pairing.question, width) : []),
      ...(type === 'ask' ? labelledLines('Q', text, width) : labelledLines('A', text, width)),
    ];
  };
  return {summary: [summaryPiece(summaryOf(args, pairing))], body: {lines, empty: 'No message'}};
}

export const UI: ToolUI = {
  visibility: 'visible',
  title(call: ToolCall): string {
    const summary = summaryText(callArgs(call));
    return `SendMessage to ${recipient(call).label}${summary ? ' · ' + summary : ''}`;
  },
  render(context: ToolRenderContext): void {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    const {label, color} = recipient(call);
    const args = callArgs(call), summary = summaryText(args), pairing = context.pairing ?? {};
    renderToolCard(context, {
      title: `SendMessage to ${label}${summary ? ' · ' + summary : ''}`,
      titleSegments: [
        {text: 'SendMessage to ', color: context.open ? palette.fg : palette.muted},
        {text: label, color, bold: true},
        ...(summary ? [{text: ' · ' + summary, color: context.open ? palette.fg : palette.muted}] : []),
      ],
      view: () => sendMessageView(args, pairing),
    });
    // The reply that closed this ask hangs under its card.
    if (args.type === 'ask' && pairing.reply) {
      const id = replyFoldId(context.message.id);
      pushCornerBlock(context.builder, {id, from: pairing.reply.from, tag: 'reply', body: pairing.reply.text, expanded: context.isOpen?.(expanderId(id)) ?? false, frame: context.frame});
    }
  },
};
