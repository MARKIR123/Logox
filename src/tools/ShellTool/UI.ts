import type {Step} from '../../runtime/contracts.js';
import type {ToolUI} from '../ui-types.js';
import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {cardTitle, failureView, formatTimeoutDuration, renderToolCard, summaryPiece, type ToolLine, type ToolView} from '../../tui/timeline/tool-card.js';
import {faintColor} from '../../tui/appearance/colors.js';
import {palette} from '../../tui/appearance/theme.js';
import {clipLine} from '../../tui/terminal/text.js';
import {callArgs, shortenPaths, stageText} from '../ui-format.js';
import {commandText} from '../facts.js';

const failureLine = /(error|failed|failure|exception|fatal|denied)|^\s*[✗×]/i;
/** Shell diagnostics that only locate or restate an error (PowerShell position, caret and category lines, Python file lines): never the headline. */
const locatorLine = /^\s*(?:所在位置|At (?:line|[A-Za-z]:|\S+\.ps1)|\+\s|CategoryInfo|FullyQualifiedErrorId|File "|[~^\s]+$)/i;

/** Shell card view: `$ command`, the output tail (stderr and error-looking lines in the error color), red `Exit N` / `Timed out` on failure, muted `Stopped` on deliberate stop, `No output`. */
export function shellView(command: string, result: string, step?: Pick<Step, 'state' | 'disposition' | 'denial' | 'facts'>, wake?: string, cwd?: string): ToolView {
  const fact = step?.facts?.command;
  const failed = step?.state === 'failed' || step?.state === 'cancelled' || Boolean(step?.disposition);
  const head: ToolLine[] = command.split(/\r?\n/).filter(line => line.trim()).slice(0, 3).map((line, index) =>
    ({segments: [{text: index === 0 ? '$ ' : '  ', color: faintColor()}, {text: line, color: palette.path}]}));
  if (wake) head.push({segments: [{text: 'wake: ', color: faintColor()}, {text: wake, color: palette.path}]});

  // Refused foreground sleeps are a muted `Refused` corner under the title row, never a red error.
  if (fact?.sleepRefused) {
    return {
      fault: {label: 'Refused', tone: 'muted', lines: ['Sleep refused', ...result.trim().replace(/^Sleep refused:\s*/, '').split(/\r?\n/)]},
      markColor: palette.muted,
      quietFault: true,
      fixed: true,
    };
  }
  // Permission denials, collateral batch skips and validation errors use the shared failure anatomy directly.
  if (fact?.state === 'denied' || fact?.state === 'skipped') {
    return failureView(result, {...step, disposition: fact.state}, cwd);
  }
  if (fact?.state === 'error' || (!fact && failed)) return failureView(result, step ?? false, cwd);
  const output = fact?.indexed ? result : fact?.outputStart === undefined ? '' : result.slice(fact.outputStart).replace(/^\n|\s+$/g, '');
  if (fact?.state === 'timeout') {
    const label = fact.timeoutMs === undefined ? 'Timed out' : 'Timed out after ' + formatTimeoutDuration(fact.timeoutMs);
    return {
      fault: {label: 'Error', tone: 'error', lines: [label, ...output.split(/\r?\n/).filter(line => line.trim())]},
      markColor: palette.error, quietFault: true, body: {head, lines: []},
    };
  }
  const rows = output ? output.split(/\r?\n/) : [];
  let stderr = false;
  const errorRows: string[] = [];
  const lines: ToolLine[] = [];
  for (const row of rows) {
    if (!fact?.indexed && /^Stderr:$/.test(row)) {stderr = true; continue;}
    const isErr = !fact?.indexed && (stderr || failureLine.test(row));
    // A stderr warning (e.g. Git's CRLF notice) does not explain a non-zero exit.
    if (isErr && row.trim() && !locatorLine.test(row) && !/^\s*warning:/i.test(row)) errorRows.push(row.trim());
    lines.push({prose: row, color: isErr ? palette.error : palette.muted});
  }
  // The headline is the first error row that says something: a bare token is a console-wrapped path, and a Python traceback ends with its exception.
  const firstErrorLine = (rows.some(row => /^(?:Traceback \(most recent call last\)|\s*File ")/.test(row)) ? errorRows.at(-1) : errorRows.find(row => /\s/.test(row)) ?? errorRows[0]) ?? '';
  const code = fact?.state === 'exited' ? fact.exitCode : undefined;
  if (fact?.state === 'stopped' || fact?.state === 'stopping') return {
    fault: {label: 'Cancelled', tone: 'muted', lines: []},
    quietFault: true, markColor: palette.muted,
    body: {head, lines, tail: true, empty: 'No output'},
  };
  if (code !== undefined && code !== 0) {
    const hintRaw = shortenPaths(firstErrorLine, cwd).replace(/^(?:Error:\s*)+/i, '').trim();
    const hint = hintRaw ? (hintRaw.length > 60 ? clipLine(hintRaw, 59).trimEnd() + '…' : hintRaw) : '';
    return {
      fault: {label: 'Error', tone: 'error', lines: [hint ? `Exit ${code} · ${hint}` : `Exit ${code}`]},
      markColor: palette.error,
      quietFault: true,
      body: {head, lines, tail: true, empty: 'No output'},
    };
  }
  const background = fact?.state === 'running';
  const status = background ? (fact.stalled ? 'Job may need input' : fact.jobId ? 'Started ' + fact.jobId : 'Job running') : code === undefined ? 'Exit unknown' : '';
  return {
    ...(status ? {summary: [summaryPiece(status)]} : {}),
    quietFault: true,
    body: {head, lines: !fact?.indexed && fact?.outputStart === undefined && result ? result.trimEnd().split(/\r?\n/).map(prose => ({prose, color: palette.muted})) : lines, tail: true, empty: 'No output'},
  };
}

/** A saved change and the outcome of its command are independent observations. */
export function fileRunView(file: ToolView, run: string, result: string, step?: Step, width = Infinity, cwd?: string): ToolView {
  const fact = step?.facts?.command;
  const shell = shellView(run, commandText(result, step?.facts), step, undefined, cwd);
  const status = shell.summary?.[0] ?? (fact?.state === 'exited' && fact.exitCode === 0 ? summaryPiece(width < 28 ? 'OK' : 'exit 0') : undefined);
  const lines = (width: number): readonly ToolLine[] => {
    const getLines = (body: ToolView['body']) => typeof body?.lines === 'function' ? body.lines(width) : body?.lines ?? [];
    return [...getLines(shell.body), ...getLines(file.body)];
  };
  const dot = {text: ' · ', color: palette.muted, separator: true as const};
  const summary = [summaryPiece('Saved'), ...status ? [dot, status] : [], ...width >= 54 && file.summary?.length ? [dot, ...file.summary] : []];
  return {
    quietFault: true,
    ...(shell.markColor ? {markColor: shell.markColor} : {}),
    ...(shell.fault ? {fault: shell.fault} : {}),
    summary, expandedSummary: shell.fault ? [summary[0]!] : summary,
    body: {head: shell.body?.head ?? [{prose: '$ ' + run, color: palette.path}], lines, empty: file.body?.empty ?? 'No output'},
  };
}

export const UI: ToolUI = {
  ...createToolUI(['command']),
  stageLabel: call => {
    const args = callArgs(call), command = typeof args.command === 'string' ? args.command.split(/\r?\n/).find(line => line.trim() && !line.trim().startsWith('#')) : undefined;
    return stageText('Running', command);
  },
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    const args = callArgs(call), command = String(args.command ?? ''), wake = typeof args.wake === 'string' && args.wake.trim() && args.run_in_background ? args.wake.trim() : undefined;
    renderToolCard(context, {title: cardTitle(context, call), handlesFailure: true, view: result => shellView(command, result, context.message.step, wake, context.cwd)});
  },
};
