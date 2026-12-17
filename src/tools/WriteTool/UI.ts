import type {ToolRenderContext, ToolUI} from '../ui-types.js';
import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {cardTitle, diffSummary, failureView, renderToolCard, summaryPiece, type ToolLine, type ToolView} from '../../tui/timeline/tool-card.js';
import {codeLines, diffLines} from '../../tui/timeline/tool-code.js';
import {callArgs, stageText} from '../ui-format.js';
import type {FileChange} from './record.js';
import {fileRunView} from '../ShellTool/UI.js';
import {palette} from '../../tui/appearance/theme.js';

export function changeLines(file: FileChange, width: number): ToolLine[] {
  const lines = file.hunks?.length ? diffLines(file.hunks, 0, width).lines : [];
  if (file.truncated) lines.unshift({prose: 'Partial diff', color: palette.warning});
  if (!lines.length && (!file.stats || file.stats.added || file.stats.removed)) lines.push({prose: 'Diff unavailable', color: palette.muted});
  return lines;
}

function fileView(file: FileChange, content: unknown): ToolView {
  if (file.kind === 'create') {
    const count = file.stats?.added;
    const label = count ? ' · ' + count + (count === 1 ? ' line' : ' lines') : '';
    return {summary: [summaryPiece('new file' + label)], body: {lines: () => typeof content === 'string' && content ?
      codeLines(content.replace(/\n$/, '').split(/\r?\n/), 1, file.path) : [], empty: count === 0 ? 'Empty file' : 'Preview unavailable'}};
  }
  const summary = file.stats ? diffSummary(file.stats) : [];
  if (!summary.length) summary.push(summaryPiece(file.stats ? 'no changes' : 'diff unknown'));
  if (file.truncated) summary.push(summaryPiece(' · partial diff'));
  return {summary, body: {lines: width => changeLines(file, width), empty: 'No changes'}};
}

/** A follow-up failure never invalidates a recorded save. No record means no inferred patch. */
export function renderFileCard(context: ToolRenderContext) {
  const call = context.call ?? messageToolCall(context.message);
  if (!call) return;
  const {run, content} = callArgs(call);
  const step = context.message.step, file = step?.facts?.file;
  renderToolCard(context, {title: cardTitle(context, call), handlesFailure: true, view(result) {
    if (!file) {
      if (step?.state === 'failed' || step?.state === 'cancelled' || step?.disposition) return failureView(result, step, context.cwd);
      return {summary: [summaryPiece('Save unknown')], fixed: true};
    }
    const view = fileView(file, content);
    if (typeof run === 'string' || step?.facts?.command) {
      const width = context.frame?.innerWidth ?? context.builder.contentWidth;
      return fileRunView(view, typeof run === 'string' ? run : '', result, step, width, context.cwd);
    }
    if (step?.state === 'failed' || step?.state === 'cancelled' || step?.disposition) {
      return {...failureView(result, step, context.cwd), ...view, fixed: false, summary: [summaryPiece('Saved · '), ...view.summary ?? []]};
    }
    if (!file.stats) return {...view, summary: [summaryPiece('Saved · diff unknown')]};
    return view;
  }});
}

export const UI: ToolUI = {
  ...createToolUI(['file_path', 'path']),
  stageLabel: (call, cwd) => stageText('Writing', callArgs(call).file_path ?? callArgs(call).path, undefined, cwd),
  render: renderFileCard,
};
