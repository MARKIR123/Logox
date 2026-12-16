import type {ToolUI} from '../ui-types.js';
import {createToolUI, defaultView, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {renderToolCard, summaryPiece} from '../../tui/timeline/tool-card.js';

/** Only the host's first line is authoritative. A non-zero job exit is not a failed wait/read call. */
export function shellJobStatus(result: string, compact = false) {
  const state = /^(?:Background job \S+ |Job \S+ \(pid \d+\) )([^\r\n]+)/.exec(result)?.[1];
  if (!state) return;
  const code = /^exited with code (-?\d+)[.,]/.exec(state)?.[1];
  if (code) return summaryPiece((compact ? 'Exit ' : 'Job exit ') + code, code === '0' ? 'muted' : 'error');
  if (/^(?:stopped|exited with code null)\b/.test(state)) return summaryPiece('Job stopped');
  if (/^stopping\b/.test(state)) return summaryPiece('Job stopping');
  if (/^is probably waiting for input\b/.test(state)) return summaryPiece('Job may need input');
  if (/^(?:is still )?running\b/.test(state)) return summaryPiece('Job running');
}

export const UI: ToolUI = {
  ...createToolUI(['id']),
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    renderToolCard(context, {title: call ? UI.title(call) : 'ShellJob', view(result) {
      const width = context.frame?.innerWidth ?? context.builder.contentWidth;
      const status = shellJobStatus(result, width < 24);
      return {...defaultView(call, result), ...(status ? {summary: [status]} : {})};
    }});
  },
};
