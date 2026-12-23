import {expanderId, faultFoldId, jobFoldId} from '../../../tui/timeline/fold-id.js';
import stringWidth from 'string-width';
import type {ToolCall} from '../../../runtime/messages.js';
import type {AutomaJobState, Step} from '../../../runtime/contracts.js';
import {stepElapsed} from '../../../runtime/steps.js';
import type {ToolRenderContext, ToolUI} from '../../ui-types.js';
import {palette} from '../../../tui/appearance/theme.js';
import {callMark, callMarkColor} from '../../../tui/appearance/call-mark.js';
import {familyPart} from '../../../tui/appearance/family.js';
import {SWARM_TIME_WIDTH, swarmElapsed} from '../../../tui/appearance/animation.js';
import {clipLine, patchRow} from '../../../tui/terminal/text.js';
import {insetFrame, type SceneRow, type SceneSegment} from '../../../tui/timeline/scene.js';
import {connect, seconds} from '../../../tui/timeline/group-row.js';
import {FOLD_MARK_COLS} from '../../../tui/timeline/fold-mark.js';
import {messageToolCall, renderDefaultTool} from '../../../tui/timeline/tool-ui.js';
import {pushToolBody, type ToolLine} from '../../../tui/timeline/tool-card.js';
import {pushCornerFault} from '../../../tui/timeline/corner-row.js';
import {AUTOMA_ANIMATION_FRAMES, FORK_MARK} from './prompt.js';

const SEP = ' · ';
const workerCallMark = familyPart((state: string) => state === 'completed' ? '✓' : state === 'failed' ? '✗' : '·', (state: string) => callMark({state}));
const LIVE = new Set(['running', 'waiting', 'queued']);
const nouns: Readonly<Record<string, readonly [string, string]>> = {
  'drone swarm': ['drone', 'drones'], 'atelier hands': ['hand', 'hands'], 'runners': ['runner', 'runners'], 'work crew': ['member', 'members'],
};

function clip(text: string, max = 80): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}
function parseArgs(arguments_: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(arguments_);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {return {};}
}
/** One line, decision-relevant first. Never throws on legacy or malformed arguments. */
function automaTitle(call: ToolCall): string {
  const args = parseArgs(call.arguments);
  const jobs = Array.isArray(args.jobs) ? args.jobs : [];
  const background = args.mode === 'background' ? SEP + 'background' : '';
  if (jobs.length === 1) {
    const first = jobs[0] && typeof jobs[0] === 'object' ? jobs[0] as Record<string, unknown> : {};
    const title = first.title, name = typeof first.name === 'string' && clip(first.name, 24) ? clip(first.name, 24) + SEP : '';
    if (typeof title === 'string' && clip(title)) return 'Automa · ' + name + clip(title) + background;
  }
  if (jobs.length > 1) return `Automa · ${jobs.length} jobs` + background;
  if (Array.isArray(args.results) && args.results.length) return 'Automa · reports ' + args.results.filter(id => typeof id === 'string').join(', ');
  if (Array.isArray(args.wait) && args.wait.length) return 'Automa · wait for ' + args.wait.filter(id => typeof id === 'string').join(', ');
  if (Array.isArray(args.release) && args.release.length) return 'Automa · release';
  if (typeof args.description === 'string' && clip(args.description)) return 'Automa · ' + clip(args.description);
  return 'Automa';
}

function capitalize(text: string): string {return text ? text[0]!.toUpperCase() + text.slice(1) : text;}
function noun(name: string, count: number): string {
  const pair = nouns[name.toLowerCase()] ?? ['job', 'jobs'];
  return pair[count === 1 ? 0 : 1]!;
}
function fit(text: string, width: number): string {
  if (width <= 0) return '';
  return stringWidth(text) <= width ? text : clipLine(text, Math.max(0, width - 1)).trimEnd() + '…';
}

/** A job still queued or running inside a step that has ended was cut off, whatever the last publication said. */
function effectiveJobs(jobs: readonly AutomaJobState[], step: Step | undefined, background = false): readonly AutomaJobState[] {
  // A background dispatch outlives its tool step (the call returned a receipt at once): its jobs are not cut off by the step having ended.
  if (!step || background || LIVE.has(step.state)) return jobs;
  return jobs.map(job => job.state === 'queued' || job.state === 'running' || job.state === 'waiting' ? {...job, state: 'interrupted' as const} : job);
}
const OPEN_JOB = new Set(['queued', 'running', 'waiting']);
/** The state word of a job row; a background job adds whether its result reached the dispatcher. */
const stateLabel = (job: AutomaJobState, background: boolean): string =>
  job.state + (background ? job.delivered ? SEP + 'delivered' : !OPEN_JOB.has(job.state) && job.state !== 'interrupted' ? SEP + 'not delivered' : '' : '');
const jobStep = (job: AutomaJobState): Step | undefined => job.state === 'running' && job.startedAt !== undefined
  ? {state: 'running', title: job.title, elapsedMs: 0, runningSince: job.startedAt} : undefined;

/** What a job row calls the job: its name first (it survives clipping), then its title; an unnamed job shows its title alone. */
const jobLabel = (job: AutomaJobState): string => job.name ? job.name + SEP + job.title : job.title;

/** The dispatcher's symbol and `⑂`: how a fork row is marked. */
const forkMark = (context: ToolRenderContext): string => (context.ownerSymbol ?? '◇') + FORK_MARK;

function renderSwarm(context: ToolRenderContext): void {
  const {builder, message, frame, open, accent} = context;
  const swarm = message.step!.swarm!;
  const step = message.step!;
  const background = swarm.background === true;
  const jobs = effectiveJobs(swarm.jobs, step, background);
  const live = LIVE.has(step.state) || (background && jobs.some(job => OPEN_JOB.has(job.state)));
  const returned = jobs.filter(job => !OPEN_JOB.has(job.state)).length;
  const failed = jobs.filter(job => job.state === 'failed').length;
  const denied = jobs.filter(job => job.state === 'denied').length;
  const blocked = jobs.filter(job => job.state === 'blocked').length;
  const skipped = jobs.filter(job => job.state === 'skipped').length;
  const waiting = jobs.filter(job => job.state === 'waiting').length;
  const undelivered = background ? jobs.filter(job => !OPEN_JOB.has(job.state) && job.state !== 'interrupted' && !job.delivered).length : 0;
  const parentWidth = frame?.innerWidth ?? builder.contentWidth;
  const lead = ''; // the fold mark closes the row (`tui/timeline/fold-mark.ts`), drawn by the card
  const baseColor = live ? palette.fg : palette.muted;
  const parts: {text: string; color: string}[] = [
    {text: capitalize(swarm.name), color: baseColor},
    {text: `${jobs.length} ${noun(swarm.name, jobs.length)}`, color: baseColor},
    ...(background ? [{text: 'background', color: baseColor}] : []),
    {text: `${returned} returned`, color: baseColor},
    ...(waiting ? [{text: `${waiting} waiting`, color: baseColor}] : []),
    ...(undelivered ? [{text: `${undelivered} not delivered`, color: baseColor}] : []),
    ...(blocked ? [{text: `${blocked} blocked`, color: baseColor}] : []),
    ...(failed ? [{text: `${failed} failed`, color: palette.error}] : []),
    ...(denied ? [{text: `${denied} denied`, color: palette.error}] : []),
    ...(skipped ? [{text: `${skipped} skipped`, color: palette.muted}] : []),
  ];
  const summary = parts.map(part => part.text).join(SEP);
  const reserve = SEP.length + 7;
  const maxSummary = Math.max(1, parentWidth - 4 - reserve - FOLD_MARK_COLS);
  const text = lead + fit(summary, maxSummary);
  const titleSegments: SceneSegment[] = [];
  if (stringWidth(summary) <= maxSummary) {
    parts.forEach((part, index) => {
      if (index > 0) titleSegments.push({text: SEP, color: palette.muted, separator: true, italic: true});
      titleSegments.push({text: (index === 0 ? lead : '') + part.text, color: part.color, italic: true,
        ...(index === 0 ? {selectionKey: message.id + ':title', selectionOffset: 0} : {})});
    });
  } else {
    titleSegments.push({text, color: baseColor, italic: true, selectionKey: message.id + ':title', selectionOffset: 0});
  }
  const elapsed = stepElapsed(step);
  const jobId = (index: number) => jobFoldId(message.id, index);
  const jobOpen = (index: number) => context.isOpen?.(jobId(index)) ?? false;

  builder.pushOrdinaryCard({
    id: message.id, ownerId: message.ownerId, kind: 'Tool', title: text, titleSegments,
    status: live ? '' : elapsed >= 1000 ? seconds(elapsed) : '', bodyLines: [], open, railColor: accent, expandable: true,
    ...(live ? {step: {state: 'running', title: text, elapsedMs: step.elapsedMs, ...(step.runningSince !== undefined ? {runningSince: step.runningSince}
      : background && jobs.some(job => job.startedAt !== undefined) ? {runningSince: Math.min(...jobs.flatMap(job => job.startedAt !== undefined ? [job.startedAt] : []))} : {})} as Step} : {}),
    ...(frame ? {parentFrame: frame} : {}),
    renderBody(inner) {
      jobs.forEach((job, index) => renderJob(context, job, jobId(index), jobOpen(index), inner, background, jobs));
    },
    renderAfterHeader(headerFrame) {
      // Collapsed only: each running job shows as a `└` row with a live frame and its own clock.
      const indented = insetFrame(insetFrame(headerFrame, headerFrame.bg), headerFrame.bg);
      jobs.forEach((job, index) => {
        const live = jobStep(job);
        if (!live) return;
        const id = jobId(index);
        // A fork wears its dispatcher's symbol with `⑂` where a worker has the spinning dot (a fixed mark: only the clock moves).
        const mark = job.kind === 'fork' ? forkMark(context) : undefined;
        const room = Math.max(1, indented.innerWidth - 2 - SEP.length - SWARM_TIME_WIDTH - (mark ? stringWidth(mark) - 1 : 0));
        const from = builder.rows.length;
        builder.pushFramedLine(id + '-live', accent, [
          mark ? {text: mark, color: accent, selectionKey: id + ':fork_icon', selectionOffset: 0}
            : {text: AUTOMA_ANIMATION_FRAMES[0]!, color: palette.automa, selectionKey: id + ':swarm_icon', selectionOffset: 0},
          {text: ' ' + fit(jobLabel(job), room), color: palette.fg, selectionKey: id + ':job_title', selectionOffset: 0},
          {text: SEP, color: palette.muted, separator: true, selectionKey: id + ':job_sep', selectionOffset: 0},
          {text: swarmElapsed(stepElapsed(live)), color: palette.muted, selectionKey: id + ':swarm_time', selectionOffset: 0},
        ], indented);
        for (let at = from; at < builder.rows.length; at++) {
          const row = builder.rows[at]!;
          const endCol = row.gutterCols + stringWidth(row.text.trimEnd());
          builder.rows[at] = patchRow(row, {animation: {step: live, thinking: false, actorColor: palette.automa, frames: AUTOMA_ANIMATION_FRAMES},
            hits: [{startCol: row.gutterCols, endCol, action: {kind: 'toggle_fold', foldId: message.id}}], hover: {foldId: message.id, startCol: row.gutterCols, endCol}});
        }
        connect(builder.rows, from, indented.leftSegments.length - 1);
      });
    },
  });
}

function formatSkippedReceipt(text: string, jobs: readonly AutomaJobState[]): string {
  return text.replace(/^Not started:\s+([A-Za-z0-9_-]+)\s+ended\s+([a-z]+)\.?$/i, (_match, depId: string, status: string) => {
    const dep = jobs.find(item => item.id === depId);
    const label = dep ? `${depId} (${jobLabel(dep)})` : depId;
    return `Skipped: blocked by ${label} (${status})`;
  });
}

function renderJob(context: ToolRenderContext, job: AutomaJobState, id: string, open: boolean, parent: NonNullable<ToolRenderContext['frame']>, background = false, jobs: readonly AutomaJobState[] = []): void {
  const {builder, message, accent} = context;
  const bad = job.state === 'failed' || job.state === 'denied';
  const running = jobStep(job);
  const tag = (job.kind === 'fork' ? forkMark(context) + ' ' : '') + (job.id ? job.id + SEP : '');
  const label = stateLabel(job, background);
  const text = tag + fit(jobLabel(job), Math.max(1, parent.innerWidth - 4 - FOLD_MARK_COLS - SEP.length - label.length - 8 - tag.length)) + SEP + label;
  const color = bad ? palette.error : job.state === 'running' ? palette.fg : palette.muted;
  const receiptLines = (job.receipt?.trim() ?? '').split(/\r?\n/).filter(line => line.trim());
  builder.pushOrdinaryCard({
    id, ownerId: message.ownerId, kind: 'Tool', title: text,
    titleSegments: [{text, color, selectionKey: id + ':title', selectionOffset: 0}],
    status: running ? '' : job.elapsedMs >= 1000 ? seconds(job.elapsedMs) : '', bodyLines: [], open, railColor: accent, expandable: true,
    ...(running ? {step: running} : {}),
    parentFrame: parent,
    // A failed or denied worker's reason is the `⎿` corner under its row (once), not receipt text in the body.
    ...(bad && receiptLines.length ? {afterHeader: (inner: NonNullable<ToolRenderContext['frame']>) => pushCornerFault(builder, {id, fault: {label: job.state === 'denied' ? 'Denied' : 'Error', tone: job.state === 'denied' ? 'muted' : 'error', lines: receiptLines},
      expanded: context.isOpen?.(faultFoldId(id)) ?? false, bodyExpanded: context.isOpen?.(expanderId(faultFoldId(id))) ?? false, frame: inner})} : {}),
    renderBody(inner) {
      // The shared body anatomy: call rows then the receipt, capped with the one `… N more lines` expander and the common empty state.
      const calls: ToolLine[] = job.calls.map(call => ({segments: [
        {text: workerCallMark()(call.state) + ' ', color: callMarkColor(call, palette.automa) ?? palette.muted},
        {text: call.name + (call.title ? ' ' + call.title : ''), color: palette.muted}]}));
      const rawReceipt = job.receipt?.trim() || (job.state === 'skipped' ? job.summary?.trim() : '') || '';
      const receiptText = job.state === 'skipped' && rawReceipt ? formatSkippedReceipt(rawReceipt, jobs) : rawReceipt;
      const receipt: ToolLine[] = receiptText && !bad ? receiptText.trimEnd().split(/\r?\n/).map(prose => ({prose, color: palette.muted})) : [];
      pushToolBody(builder, id, accent, inner, {lines: [...calls, ...receipt], empty: job.state === 'queued' ? 'Waiting for a free slot' : job.state === 'waiting' ? 'Waiting for ' + (job.after ?? []).join(', ') : 'No details'}, context.isOpen?.(expanderId(id)) ?? false);
    },
  });
}

function titled(context: ToolRenderContext): ToolRenderContext {
  const call = context.call ?? messageToolCall(context.message);
  const step = context.message.step;
  if (!call || !step?.call) return context;
  return {...context, message: {...context.message, step: {...step, title: automaTitle(call)}}};
}

export const UI: ToolUI = {
  visibility: 'visible',
  title: automaTitle,
  stageLabel(call) {
    const args = parseArgs(call.arguments), jobs = Array.isArray(args.jobs) ? args.jobs.length : 0;
    if (jobs) return `Dispatching ${jobs} ${jobs === 1 ? 'worker' : 'workers'}`;
    return Array.isArray(args.wait) && args.wait.length ? 'Waiting for workers' : undefined;
  },
  render(context) {
    const swarm = context.message.step?.swarm;
    if (swarm && swarm.jobs.length > 0) return renderSwarm(context);
    const titledContext = titled(context);
    renderDefaultTool(titledContext);
  },
};
