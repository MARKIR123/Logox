import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {renderToolCard} from '../../tui/timeline/tool-card.js';
import {markdownLines} from '../../tui/timeline/tool-code.js';
import {callArgs, stageText} from '../ui-format.js';
import type {ToolUI} from '../ui-types.js';

export const UI: ToolUI = {
  ...createToolUI(['query']),
  stageLabel: call => stageText('Searching', String(callArgs(call).query ?? '')),
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    renderToolCard(context, {title: `WebSearch(${String(callArgs(call).query ?? '').slice(0, 80)})`,
      view: result => ({body: {lines: width => markdownLines(result, width), empty: 'No results'}})});
  },
};
