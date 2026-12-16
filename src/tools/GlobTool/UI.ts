import type {ToolFacts} from '../facts.js';
import type {SceneSegment} from '../../tui/timeline/scene.js';
import type {ToolUI} from '../ui-types.js';
import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {cardTitle, receiptBody, renderToolCard, resultView, type ToolView} from '../../tui/timeline/tool-card.js';
import {faintColor} from '../../tui/appearance/colors.js';
import {palette} from '../../tui/appearance/theme.js';
import {callArgs, stageText} from '../ui-format.js';

/** A path with its directory part faint and the file name in the path color. */
export function pathSegments(path: string): SceneSegment[] {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return [...(at >= 0 ? [{text: path.slice(0, at + 1), color: faintColor()}] : []), {text: path.slice(at + 1), color: palette.path}];
}

export function globView(result: string, facts?: ToolFacts, width = Infinity): ToolView {
  const search = facts?.search;
  if (search?.mode !== 'glob') return {body: receiptBody(result)};
  const {files, limited} = search;
  const count = files + (files === 1 ? ' file' : ' files');
  const summary = [limited && 'limited', facts?.indexed && 'indexed', count].filter(Boolean).join(' · ');
  const body = facts?.indexed ? receiptBody(result) : {empty: 'No files matched',
    lines: () => result.split('\n', files).map(path => ({segments: pathSegments(path)}))};
  return resultView(body, summary, limited ? 'limited' : facts?.indexed ? 'indexed' : count, width);
}

export const UI: ToolUI = {
  ...createToolUI(['pattern', 'path']),
  stageLabel: call => stageText('Finding', callArgs(call).pattern),
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    renderToolCard(context, {title: cardTitle(context, call), view: result => globView(result, context.message.step?.facts,
      context.frame?.innerWidth ?? context.builder.contentWidth)});
  },
};
