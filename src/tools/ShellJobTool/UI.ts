import type {ToolUI} from '../ui-types.js';
import {createToolUI, defaultView, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {renderToolCard, summaryPiece} from '../../tui/timeline/tool-card.js';

import type {CommandFact} from '../facts.js';

/** The querying tool may succeed even when the observed process did not. */
export function shellJobStatus(fact?: CommandFact, compact = false) {
  if (fact?.state === 'exited' && fact.exitCode !== undefined) {
    return summaryPiece((compact ? 'Exit ' : 'Job exit ') + fact.exitCode, fact.exitCode === 0 ? 'muted' : 'error');
  }
  if (fact?.state === 'stopped') return summaryPiece('Job stopped');
  if (fact?.state === 'stopping') return summaryPiece('Job stopping');
  if (fact?.state === 'running') return summaryPiece(fact.stalled ? 'Job may need input' : 'Job running');
  return summaryPiece('Job unknown');
}

export const UI: ToolUI = {
  ...createToolUI(['id']),
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    renderToolCard(context, {title: call ? UI.title(call) : 'ShellJob', view(result) {
      const width = context.frame?.innerWidth ?? context.builder.contentWidth;
      const status = shellJobStatus(context.message.step?.facts?.command, width < 24);
      return {...defaultView(call, result), summary: [status]};
    }});
  },
};
