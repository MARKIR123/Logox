import type {Step} from '../../runtime/contracts.js';
import type {ToolUI} from '../ui-types.js';
import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {cardTitle, failureView, formatTimeoutDuration, renderToolCard, summaryPiece, type ToolLine, type ToolView} from '../../tui/timeline/tool-card.js';
import {faintColor} from '../../tui/appearance/colors.js';
import {palette} from '../../tui/appearance/theme.js';
import {clipLine} from '../../tui/terminal/text.js';
import {callArgs, shortenPaths, stageText} from '../ui-format.js';
import {SHELL_CUT_SHORT_LINE, WRITE_EDIT_RUN_RESULT} from './prompt.js';

const failureLine = /(error|failed|failure|exception|fatal|denied)|^\s*[✗×]/i;
/** Shell diagnostics that only locate or restate an error (PowerShell position, caret and category lines, Python file lines): never the headline. */
const locatorLine = /^\s*(?:所在位置|At (?:line|[A-Za-z]:|\S+\.ps1)|\+\s|CategoryInfo|FullyQualifiedErrorId|File "|[~^\s]+$)/i;

/** Shell card view: `$ command`, the output tail (stderr and error-looking lines in the error color), red `Exit N` / `Timed out` on failure, muted `Stopped` on deliberate stop, `No output`. */
export function shellView(command: string, result: string, step?: Pick<Step, 'state' | 'disposition'>, wake?: string): ToolView {
  const failed = step?.state === 'failed' || step?.state === 'cancelled' || Boolean(step?.disposition);
  const head: ToolLine[] = command.split(/\r?\n/).filter(line => line.trim()).slice(0, 3).map((line, index) =>
    ({segments: [{text: index === 0 ? '$ ' : '  ', color: faintColor()}, {text: line, color: palette.path}]}));
  if (wake) head.push({segments: [{text: 'wake: ', color: faintColor()}, {text: wake, color: palette.path}]});

  // Refused foreground sleeps are a muted `Refused` corner under the title row, never a red error.
  if (result.trim().startsWith('Sleep refused:')) {
    return {
      fault: {label: 'Refused', tone: 'muted', lines: ['Sleep refused', ...result.trim().replace(/^Sleep refused:\s*/, '').split(/\r?\n/)]},
      markColor: palette.muted,
      quietFault: true,
      fixed: true,
    };
  }
  // Permission denials, collateral batch skips and validation errors use the shared failure anatomy directly.
  if (step?.disposition === 'denied' || step?.disposition === 'skipped') {
    return failureView(result, step);
  }
  const timeout = /^Command timed out after (\d+)\s*ms/i.exec(result.trim());
  if (timeout || step?.disposition === 'timeout') {
    const label = timeout ? `Timed out after ${formatTimeoutDuration(Number(timeout[1]))}` : 'Timed out';
    const rest = result.replace(/\s+$/, '').split(/\r?\n/).filter(line => line.trim()).slice(timeout ? 1 : 0);
    return {
      fault: {label: 'Error', tone: 'error', lines: [label, ...rest]},
      markColor: palette.error,
      quietFault: true,
      body: {head, lines: []},
    };
  }

  // A deliberate stop is a neutral outcome, not a failure: one muted reason, the partial output still below.
  const stopped = /^Stopped by (user|Director)\./.exec(result);
  const cut = stopped ? result.indexOf(SHELL_CUT_SHORT_LINE) : -1;
  const exit = stopped ? null : /^Exit code:\s*(-?\d+)\s*\n?/i.exec(result);
  if (failed && !stopped && !exit) {
    return failureView(result, step ?? {state: 'failed'});
  }
  const output = (stopped ? cut >= 0 ? result.slice(cut + SHELL_CUT_SHORT_LINE.length) : '' : exit ? result.slice(exit[0].length) : result).replace(/^\n|\s+$/g, '');
  const rows = output ? output.split(/\r?\n/) : [];
  let stderr = false;
  const errorRows: string[] = [];
  const lines: ToolLine[] = [];
  for (const row of rows) {
    if (/^Stderr:$/.test(row)) {stderr = true; continue;}
    const isErr = stderr || failureLine.test(row);
    // A stderr warning (e.g. Git's CRLF notice) does not explain a non-zero exit.
    if (isErr && row.trim() && !locatorLine.test(row) && !/^\s*warning:/i.test(row)) errorRows.push(row.trim());
    lines.push({prose: row, color: isErr ? palette.error : palette.muted});
  }
  // The headline is the first error row that says something: a bare token is a console-wrapped path, and a Python traceback ends with its exception.
  const firstErrorLine = (rows.some(row => /^(?:Traceback \(most recent call last\)|\s*File ")/.test(row)) ? errorRows.at(-1) : errorRows.find(row => /\s/.test(row)) ?? errorRows[0]) ?? '';
  const code = exit ? Number(exit[1]) : undefined;
  if (stopped) return {
    fault: {label: 'Cancelled', tone: 'muted', lines: []},
    quietFault: true, markColor: palette.muted,
    body: {head, lines, tail: true, empty: 'No output'},
  };
  if (code !== undefined && code !== 0) {
    const hintRaw = shortenPaths(firstErrorLine).replace(/^(?:Error:\s*)+/i, '').trim();
    const hint = hintRaw ? (hintRaw.length > 60 ? clipLine(hintRaw, 59).trimEnd() + '…' : hintRaw) : '';
    return {
      fault: {label: 'Error', tone: 'error', lines: [hint ? `Exit ${code} · ${hint}` : `Exit ${code}`]},
      markColor: palette.error,
      quietFault: true,
      body: {head, lines, tail: true, empty: 'No output'},
    };
  }
  return {
    // Success is quiet: only a non-zero exit says anything.
    quietFault: true,
    body: {head, lines, tail: true, empty: 'No output'},
  };
}

/** Show the chained command and outcome alongside the file preview or diff. */
export function fileRunView(preview: () => ToolView, run: string, result: string, stateOrStep?: string | Pick<Step, 'state' | 'disposition'>): ToolView {
  const step = typeof stateOrStep === 'string' ? {state: stateOrStep as Step['state']} : stateOrStep;
  const failed = step?.state === 'failed' || step?.state === 'cancelled' || Boolean(step?.disposition);
  const split = result.indexOf(WRITE_EDIT_RUN_RESULT);
  if (split < 0) return failed ? failureView(result, step ?? {state: 'failed'}) : preview();
  const file = preview();
  const output = result.slice(split + WRITE_EDIT_RUN_RESULT.length);
  const shell = shellView(run, output, step);
  const status = shell.summary?.[0] ?? (shell.fault ? undefined : summaryPiece(/^Exit code: 0\b/.test(output) ? 'exit 0' :
    /^Still running after /.test(output) ? 'background job' : failed ? 'run failed' : 'run completed', failed ? 'error' : 'muted'));
  const expandedStatus = shell.expandedSummary?.[0] ?? status;
  const lines = (width: number): readonly ToolLine[] => {
    const getLines = (body: ToolView['body']) => typeof body?.lines === 'function' ? body.lines(width) : body?.lines ?? [];
    return [...getLines(shell.body), ...getLines(file.body)];
  };
  const joinSummary = (lead: typeof status) => [...lead ? [lead] : [], ...lead && file.summary?.length ? [{text: ' · ', color: palette.muted, separator: true as const}] : [], ...file.summary ?? []];
  return {
    ...file, quietFault: true,
    ...(shell.markColor ? {markColor: shell.markColor} : {}),
    ...(shell.fault ? {fault: shell.fault} : {}),
    summary: joinSummary(status),
    expandedSummary: joinSummary(expandedStatus),
    body: {head: shell.body?.head ?? [], lines, empty: file.body?.empty ?? 'No output'},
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
    renderToolCard(context, {title: cardTitle(context, call), handlesFailure: true, view: result => shellView(command, result, context.message.step, wake)});
  },
};
