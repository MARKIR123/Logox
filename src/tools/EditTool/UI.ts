import type {Message} from '../../runtime/contracts.js';
import type {ToolRenderContext, ToolUI} from '../ui-types.js';
import {messageToolCall} from '../../tui/timeline/tool-ui.js';
import {cardTitle, diffSummary, renderToolCard, type ToolLine} from '../../tui/timeline/tool-card.js';
import {callArgs, formatToolCardTitle, stageText} from '../ui-format.js';
import {changeLines, renderFileCard} from '../WriteTool/UI.js';
import {faintColor} from '../../tui/appearance/colors.js';

/** Only complete, applied patches on the same recorded path share a fold. */
export function mergeableEditPath(message: Message): string | undefined {
  const step = message.step, file = step?.facts?.file;
  if (message.kind !== 'tool' || step?.state !== 'completed' || step.disposition || step.facts?.command ||
      !file?.stats || !file.hunks?.length || file.truncated || file.kind === 'create') return;
  const call = messageToolCall(message);
  if (call && typeof callArgs(call).run !== 'string') return file.path;
}

export function renderEditRun(context: Omit<ToolRenderContext, 'call'>, run: readonly Message[]): void {
  const first = run[0]!;
  const call = messageToolCall(first);
  if (!call) return;
  const files = run.map(item => item.step!.facts!.file!);
  const step = {...first.step!, elapsedMs: run.reduce((sum, item) => sum + item.step!.elapsedMs, 0)};
  const message = {...first, step};
  renderToolCard({...context, message, call}, {title: cardTitle({...context, message, call}, call) + ' ×' + run.length, view: () => {
    const stats = {added: 0, removed: 0};
    for (const file of files) {
      stats.added += file.stats!.added; stats.removed += file.stats!.removed;
    }
    return {summary: diffSummary(stats), body: {lines(width) {
      const lines: ToolLine[] = [];
      for (const file of files) {
        if (lines.length) lines.push({separator: true, segments: [{text: '    ⋯', color: faintColor()}]});
        lines.push(...changeLines(file, width));
      }
      return lines;
    }, empty: 'No changes'}};
  }});
}

export const UI: ToolUI = {
  visibility: 'visible',
  title: formatToolCardTitle,
  stageLabel: (call, cwd) => stageText('Editing', callArgs(call).file_path ?? callArgs(call).path, undefined, cwd),
  render: renderFileCard,
};
