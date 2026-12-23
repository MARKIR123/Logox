import type {ScriptCall} from '../../runtime/contracts.js';
import type {ToolCall} from '../../runtime/messages.js';
import {hoverStyle} from '../../tui/appearance/hover.js';
import {palette} from '../../tui/appearance/theme.js';
import {clipEllipsis, displayWidth} from '../../tui/terminal/text.js';
import {pushCornerText} from '../../tui/timeline/corner-row.js';
import {expanderId, scriptChildId, scriptCodeId, scriptOutputId, toolGroupFoldId} from '../../tui/timeline/fold-id.js';
import {foldMark, FOLD_MARK_COLS} from '../../tui/timeline/fold-mark.js';
import {imageThumbnailLines} from '../../tui/timeline/image-thumb.js';
import {callMark, callMarkColor, type CallState} from '../../tui/appearance/call-mark.js';
import {insetFrame, patchRow, toolMark, type SceneRow, type SceneSegment} from '../../tui/timeline/scene.js';
import {pushToolBody, resultText} from '../../tui/timeline/tool-card.js';
import {codeLines} from '../../tui/timeline/tool-code.js';
import {messageToolCall, renderDefaultTool} from '../../tui/timeline/tool-ui.js';
import {callArgs, defaultToolTitle} from '../ui-format.js';
import {getToolUI} from '../ui-registry.js';
import type {ToolFrame, ToolRenderContext, ToolUI} from '../ui-types.js';
import {scriptFlow, type FlowNode, type FlowRow} from './flow.js';

function title(call: ToolCall): string {
  return clipEllipsis(String(callArgs(call).description ?? ''), 96) || 'Script';
}

interface Control {
  id: string;
  col: number;
  parts: SceneSegment[];
}

// One measured span per fold. The reserved mark cells also belong to the
// control while it is at rest, exactly like an ordinary tool card.
function controls(context: ToolRenderContext, frame: ToolFrame, items: Control[]) {
  const {builder, accent, isOpen} = context;
  const parts: SceneSegment[] = [], hits: NonNullable<SceneRow['hits']>[number][] = [];
  const window = frame.surfaceColor ?? accent;
  let x = 0;
  for (const {id, col, parts: body} of items) {
    const hovered = builder.hoveredFoldId === id;
    if (col > x) parts.push({text: ' '.repeat(col - x)});
    const mark = foldMark(!!isOpen?.(id), hovered, window);
    const cells = [...body, mark];
    const width = cells.reduce((sum, s) => sum + displayWidth(s.text), 0);
    if (col + width > frame.innerWidth) {
      // A very deeply nested card can leave fewer cells than the mark itself.
      parts.push({text: clipEllipsis(body.map(s => s.text).join(''), frame.innerWidth - col), color: palette.muted});
      x = frame.innerWidth;
    } else {
      parts.push(...cells);
      x = col + width;
    }
    const left = builder.baseGutterCols + frame.leftCols;
    hits.push({startCol: left + col, endCol: left + x, action: {kind: 'toggle_fold', foldId: id}});
  }
  builder.pushFramedLine(items[0]!.id + '-controls', accent, parts, frame);
  const index = builder.rows.length - 1;
  // Missing a branch by one cell must not collapse the whole Script (including when nested in an actor).
  const gaps = hits.slice(1).flatMap((hit, i) => {
    const startCol = hits[i]!.endCol;
    return startCol < hit.startCol ? [{startCol, endCol: hit.startCol, disabled: true, action: hit.action}] : [];
  });
  builder.rows[index] = patchRow(builder.rows[index]!, {hits, ownHover: true, ...(gaps.length ? {controls: gaps} : {})});
}

function detail(context: ToolRenderContext, frame: ToolFrame, child: ScriptCall, index: number, mode: 'inline' | 'group' | 'below') {
  const {builder, message, isOpen, accent} = context;
  const id = scriptChildId(message.id, index), {call, auto} = child;
  const open = mode !== 'group' || !!isOpen?.(id);
  if (auto) builder.leadCorner(parent => pushCornerText(builder, id + '-auto',
    [auto.decision === 'approved' ? 'Auto-approved' : 'Auto-denied', auto.reason], parent));
  const ui = getToolUI(call.name);
  // A denied attempt to invoke Script cannot recurse into this renderer.
  const render = ui === UI ? renderDefaultTool : ui.render ?? renderDefaultTool;
  render({cwd: context.cwd, builder, accent, frame, open, call, ownsFold: mode === 'inline', ...(isOpen ? {isOpen} : {}),
    message: {...message, id, text: call.name + '\n' + child.text,
      step: {...child, title: defaultToolTitle(call, context.cwd), callId: call.id}}});
  builder.takeLeadCorner()?.(frame);
  // Read already owns its image preview. Other tools can produce multiple
  // artifacts whose paths exist only on the Script receipt.
  if (open && call.name !== 'Read' && child.images?.length) {
    const inner = insetFrame(frame, frame.bg);
    pushToolBody(builder, id, accent, inner, {lines: [], head: child.images.flatMap((path, n) =>
      imageThumbnailLines(path, id + '-picture-' + n, inner.innerWidth))}, false);
  }
}

// Reuse only the Script body's own two-space inset. Every wave keeps the same
// baseline and native renderers carry the vertical stroke through their bodies.
function sideFrame(base: ToolFrame, stroke: string, color: string): ToolFrame {
  const borrow = base.leftSegments.at(-1)?.text === '  ' ? 2 : 0;
  const left = borrow ? base.leftSegments.slice(0, -1) : base.leftSegments;
  return {...base, leftCols: base.leftCols + 3 - borrow, innerWidth: base.innerWidth - 3 + borrow,
    leftSegments: [...left, {text: stroke, color, ...(base.bg ? {bg: base.bg} : {})}]};
}

function joinSide(context: ToolRenderContext, frame: ToolFrame, start: number, side: NonNullable<FlowRow['side']>) {
  const {builder, message} = context;
  const endCol = builder.baseGutterCols + frame.leftCols;
  // Exclude the line from the parent card's click-to-close tint as well.
  const guard = {startCol: endCol - 3, endCol, disabled: true, action: {kind: 'toggle_fold' as const, foldId: message.id}};
  const stop = side === '╰→ ' ? start + 1 : builder.rows.length;
  for (let i = start; i < stop; i++) {
    const row = builder.rows[i];
    if (!row) break;
    const controls = [guard, ...row.controls ?? []];
    if (i === start && side !== '│  ' && row.segments) {
      const segments = row.segments.slice(), at = frame.leftSegments.length - 1;
      segments[at] = {...segments[at], text: side};
      builder.rows[i] = patchRow(row, {controls, segments, displayText: segments.map(s => s.text).join('')});
    } else builder.rows[i] = patchRow(row, {controls});
  }
}

/** One mark for a run of calls: held by the person, else running, else all in line, else over. */
function callsState(calls: readonly ScriptCall[]): CallState {
  return calls.find(item => item.state === 'waiting') ?? calls.find(item => item.state === 'running') ?? (calls.every(item => item.state === 'queued') ? {state: 'queued'} : {state: 'completed'});
}

function graph(context: ToolRenderContext, base: ToolFrame, calls: readonly ScriptCall[]) {
  const {builder, message, accent, isOpen} = context;
  const window = base.surfaceColor ?? accent;
  const rows = scriptFlow(calls, base.innerWidth);
  const lane = rows.some(row => row.side);
  const plain = lane ? sideFrame(base, '   ', window) : base;
  const linked = lane ? sideFrame(base, '│  ', window) : base;
  const key = (node: FlowNode) => {
    const id = scriptChildId(message.id, node.first);
    return node.first === node.last ? id : toolGroupFoldId(id);
  };
  for (const row of rows) {
    const frame = row.side && row.side !== '╰→ ' ? linked : plain;
    const head = row.nodes[0]!;
    if (row.line) {
      const id = key(head) + '-links';
      builder.pushFramedLine(id, accent, [{text: row.line, color: window}], frame);
      const at = builder.rows.length - 1;
      builder.rows[at] = patchRow(builder.rows[at]!, {noSelect: true});
    }
    // A single card keeps its column and fold. The next connector starts below its body.
    const start = builder.rows.length;
    if (row.nodes.length === 1 && head.first === head.last && isOpen?.(key(head))) {
      const child = calls[head.first]!;
      detail(context, frame, child, head.first, 'inline');
      context.renderApproval?.(child.call.id, frame);
      if (row.side) joinSide(context, frame, start, row.side);
      continue;
    }
    controls(context, frame, row.nodes.map(node => {
      const id = key(node), hovered = builder.hoveredFoldId === id, state = callsState(calls.slice(node.first, node.last + 1));
      const look = hoverStyle(hovered, window, {color: isOpen?.(id) ? window : palette.fg});
      const parts: SceneSegment[] = [
        {text: callMark(state) + ' ', color: node.allFailed ? palette.error : callMarkColor(state, window) ?? (hovered ? window : palette.muted)},
        {text: node.label, ...look},
      ];
      if (node.failure) parts.push({text: node.failure, color: palette.error});
      return {id, col: node.col, parts};
    }));
    if (context.renderApproval) for (const node of row.nodes) {
      for (let i = node.first; i <= node.last; i++) context.renderApproval(calls[i]!.call.id, frame);
    }
    if (row.side) joinSide(context, frame, start, row.side);
    // Preserve shared rows above their details, in column order.
    for (const node of row.nodes) if (isOpen?.(key(node))) {
      for (let i = node.first; i <= node.last; i++) detail(context, frame, calls[i]!, i, node.first === node.last ? 'below' : 'group');
    }
  }
}

function sections(context: ToolRenderContext, frame: ToolFrame, code: string, done: boolean) {
  const {builder, message, accent, isOpen} = context;
  const codeId = scriptCodeId(message.id), outputId = scriptOutputId(message.id);
  const section = (id: string, text: string, col = 0): Control => ({id, col, parts: [
    {text: clipEllipsis(text, Math.max(1, frame.innerWidth - FOLD_MARK_COLS)),
      ...hoverStyle(builder.hoveredFoldId === id, frame.surfaceColor ?? accent, {color: isOpen?.(id) ? palette.fg : palette.muted})},
  ]});
  const codeLink = section(codeId, 'Code'), offset = displayWidth('Code') + FOLD_MARK_COLS + 2;
  if (done && frame.innerWidth >= offset + displayWidth('Output') + FOLD_MARK_COLS) {
    controls(context, frame, [codeLink, section(outputId, 'Output', offset)]);
  } else {
    controls(context, frame, [codeLink]);
    if (done) controls(context, frame, [section(outputId, 'Output')]);
  }
  const inner = insetFrame(frame, frame.bg);
  if (isOpen?.(codeId)) pushToolBody(builder, codeId, accent, inner,
    {lines: codeLines(code.split(/\r?\n/), 1, 'script.js')}, !!isOpen(expanderId(codeId)));
  if (done && isOpen?.(outputId)) {
    const lines = (resultText(message) || 'returned · undefined').split('\n').map(prose =>
      ({prose, color: message.step?.state === 'failed' ? palette.error : palette.muted}));
    pushToolBody(builder, outputId, accent, inner, {lines}, !!isOpen(expanderId(outputId)));
  }
}

export const UI: ToolUI = {
  visibility: 'visible', title, stageLabel: title,
  render(context) {
    const {builder, message, open, frame, accent} = context;
    const call = context.call ?? messageToolCall(message), step = message.step;
    if (!call || !step) return renderDefaultTool(context);
    const description = title(call);
    // In narrow panes, keep a short description intact rather than clipping it to fit the type label.
    const width = frame?.innerWidth ?? builder.contentWidth;
    const showType = description !== 'Script' && (width >= 48 || displayWidth(toolMark() + ' Script · ' + description) + FOLD_MARK_COLS <= width);
    const children = step.script ?? [], failed = children.filter(row => row.state === 'failed').length;
    const done = ['completed', 'cancelled', 'failed'].includes(step.state);
    const saved = children.filter(row => row.facts?.file).length;
    const summary: SceneSegment[] = [];
    if (saved) summary.push({text: saved + ' saved', color: palette.muted});
    if (step.state === 'failed' && saved || !open && failed && step.state === 'completed') {
      if (summary.length) summary.push({text: ' · ', color: palette.muted, separator: true});
      summary.push({text: step.state === 'failed' ? 'Error' : failed + ' failed', color: palette.error});
    }
    builder.pushOrdinaryCard({id: message.id, ownerId: message.ownerId, kind: 'Tool', step, bodyLines: [], open, railColor: accent,
      title: showType ? 'Script · ' + description : description, ...(frame ? {parentFrame: frame} : {}),
      summarySegments: summary,
      renderBody(inner) {
        graph(context, inner, children);
        sections(context, inner, String(callArgs(call).code ?? ''), done);
      },
    });
  },
};
