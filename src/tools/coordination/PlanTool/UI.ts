import stringWidth from 'string-width';
import type {Message} from '../../../runtime/contracts.js';
import type {ToolRenderContext, ToolUI} from '../../ui-types.js';
import {callArgs} from '../../ui-format.js';
import {isDirector} from '../../../runtime/director-id.js';
import {renderOutline, type NodeStatus} from '../../../runtime/plan.js';
import {livePlan} from '../../../tui/timeline/live-plan.js';
import {createToolUI, messageToolCall} from '../../../tui/timeline/tool-ui.js';
import {renderToolCard, resultText, summaryPiece, wrapText, type ToolLine, type ToolView} from '../../../tui/timeline/tool-card.js';
import {normalizePlanInput} from './PlanTool.js';
import type {SceneSegment} from '../../../tui/timeline/scene.js';
import {palette} from '../../../tui/appearance/theme.js';
import {faintColor} from '../../../tui/appearance/colors.js';
import {PLAN_GLYPHS, PLAN_STATUS_NOTE, planStatusColor} from '../../../tui/appearance/plan-status.js';
import type {SceneAction} from '../../../tui/timeline/scene.js';

/**
 * The Plan tool's timeline presentation. The model reads the compact runtime answer (`PlanTool.ts:executePlan`); the person sees ONE card per plan, the
 * Director's `create` call, drawn from the live plan (`planCardOutline`). Other calls draw nothing, except a refused call and `abandon` (one line each).
 * Internal ids (`p2`, `1.1`) never appear: they only order and indent the steps, and resolve `after` references to titles. Each step of the card is one hover
 * and click target (`planNodeAction`) that opens the step's detail page, the page the sidebar Plan tab opens.
 */

interface Step {
  /** The runtime id, used only to indent and to resolve references; never shown. */
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly status: string;
  readonly after: readonly string[];
  /** `done/total` of the children, from the outline. */
  readonly progress?: string;
  readonly acceptance: readonly string[];
  readonly accepted?: {readonly by: string; readonly evidence: string};
  readonly note?: string;
}
type Block =
  | {readonly kind: 'heading'; readonly text: string}
  | {readonly kind: 'plan'; readonly title: string}
  | {readonly kind: 'step'; readonly step: Step}
  | {readonly kind: 'text'; readonly text: string};

interface PlanProgress {
  readonly text: string;
  readonly status: string;
  readonly accepted: number;
  readonly total: number;
}

const ID = '\\d+(?:\\.\\d+){0,2}';
const LABEL = new RegExp(`^(${ID}) (.+) \\(([^()\\s]+)\\)$`);
const SPLIT_LABELS = new RegExp(`; (?=${ID} )`);
const NODE = new RegExp(`^(\\s*)(${ID}) (.+) \\[(\\w+)\\] (\\S+)(?: after ([\\d.,]+))?(?: (\\d+)/(\\d+))?$`);
const depth = (id: string) => id.split('.').length;
const PLAN_BODY_LIMIT = 48;

/** `techne` -> `Techne`. */
export const ownerName = (owner: string): string => owner ? owner[0]!.toUpperCase() + owner.slice(1) : owner;

/** Glyph, colour and status word of a step, from the one table every plan view shares; `removed` only appears in a `Removed …` result. */
function statusLook(status: string): {glyph: string; color: string; note?: string} {
  if (status === 'removed') return {glyph: PLAN_GLYPHS.abandoned, color: faintColor(), note: 'removed'};
  const known = (Object.hasOwn(PLAN_GLYPHS, status) ? status : 'pending') as NodeStatus;
  const note = PLAN_STATUS_NOTE[known];
  return {glyph: PLAN_GLYPHS[known], color: planStatusColor(known), ...(note ? {note} : {})};
}

/** The click on a step of a plan card: opens that step's detail page (`CommandSurfaces.openPlanTask`); `foldId` names its hover state. */
export const planNodeAction = (planId: string, nodeId: string): SceneAction => ({kind: 'open_plan_task', foldId: `plan-node:${planId}:${nodeId}`, value: nodeId});

function labelSteps(text: string, status: string): Block[] {
  return text.split(SPLIT_LABELS).map((part): Block => {
    const match = LABEL.exec(part.trim());
    return match ? {kind: 'step', step: {id: match[1]!, title: match[2]!, owner: match[3]!, status, after: [], acceptance: []}} : {kind: 'text', text: part};
  });
}

function formatProgress(status: string, accepted: number, total: number): PlanProgress {
  const text = status === 'abandoned'
    ? 'abandoned'
    : status === 'closed' ? 'closed'
    : (status === 'done' || (total > 0 && accepted === total)) ? 'all done' : `${accepted} of ${total} done`;
  return {text, status, accepted, total};
}

/** The blocks of a result or outline text, line by line (consecutive identical headings collapse to one). */
export function planBlocks(result: string): {blocks: Block[]; progress?: string; progressInfo?: PlanProgress; planTitle?: string} {
  const blocks: Block[] = [];
  let progressInfo: PlanProgress | undefined;
  let planTitle: string | undefined;
  let lastStepIndex = -1;
  let lastHeading: string | undefined;
  const push = (block: Block) => {
    if (block.kind === 'heading') {
      if (lastHeading === block.text) {lastStepIndex = -1; return;}
      lastHeading = block.text;
    } else if (block.kind !== 'step') {
      lastHeading = undefined;
    }
    blocks.push(block);
    lastStepIndex = block.kind === 'step' ? blocks.length - 1 : -1;
    if (block.kind === 'plan') planTitle = block.title;
  };
  const updateStep = (fn: (step: Step) => Step) => {
    if (lastStepIndex < 0) return;
    const current = blocks[lastStepIndex] as {readonly kind: 'step'; readonly step: Step};
    blocks[lastStepIndex] = {kind: 'step', step: fn(current.step)};
  };
  for (const raw of result.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    let match: RegExpExecArray | null;
    if ((match = /^Plan \S+ is (\w+): (\d+)\/(\d+) top-level nodes accepted\.$/.exec(line))) {
      progressInfo = formatProgress(match[1]!, Number(match[2]), Number(match[3]));
    } else if ((match = /^Plan \S+ "(.*)" \[(\w+)\] (\d+)\/(\d+) accepted$/.exec(line))) {
      push({kind: 'plan', title: match[1]!});
      progressInfo = formatProgress(match[2]!, Number(match[3]), Number(match[4]));
    } else if ((match = /^Created plan \S+ "(.*?)"(?: with (.*))?\.$/.exec(line))) {
      push({kind: 'plan', title: match[1]!});
      if (match[2]) for (const block of labelSteps(match[2], 'pending')) push(block);
    } else if ((match = /^Added (.*)\.$/.exec(line))) {
      push({kind: 'heading', text: 'Added to the plan'});
      for (const block of labelSteps(match[1]!, 'pending')) push(block);
    } else if ((match = /^Updated (.*)\.$/.exec(line))) {
      push({kind: 'heading', text: 'Updated'});
      for (const block of labelSteps(match[1]!, 'pending')) push(block);
    } else if ((match = /^Removed (.*?)(?: and (\d+) below it)?\.$/.exec(line))) {
      push({kind: 'heading', text: match[2] ? `Removed, with ${match[2]} below it` : 'Removed'});
      for (const block of labelSteps(match[1]!, 'removed')) push(block);
    } else if ((match = /^Accepted (.*)\.$/.exec(line))) {
      push({kind: 'heading', text: 'Accepted'});
      for (const block of labelSteps(match[1]!, 'accepted')) push(block);
    } else if ((match = /^Reopened (.*)\.$/.exec(line))) {
      push({kind: 'heading', text: 'Reopened'});
      for (const block of labelSteps(match[1]!, 'pending')) push(block);
    } else if ((match = /^Abandoned plan \S+ "(.*)"\.$/.exec(line))) {
      planTitle = match[1]!;
      push({kind: 'text', text: `Plan dropped: ${match[1]}`});
    } else if ((match = /^Abandoned (.*)\.$/.exec(line)) && LABEL.test(match[1]!)) {
      push({kind: 'heading', text: 'Dropped'});
      for (const block of labelSteps(match[1]!, 'abandoned')) push(block);
    } else if ((match = NODE.exec(line))) {
      push({kind: 'step', step: {id: match[2]!, title: match[3]!, owner: match[5]!, status: match[4]!, after: match[6] ? match[6].split(',') : [],
        ...(match[7] ? {progress: `${match[7]} of ${match[8]}`} : {}), acceptance: []}});
    } else if ((match = /^\s*- (acceptance|note|accepted by (\S+)): (.*)$/.exec(line)) && lastStepIndex >= 0) {
      if (match[1] === 'acceptance') updateStep(step => ({...step, acceptance: [...step.acceptance, match![3]!]}));
      else if (match[1] === 'note') updateStep(step => ({...step, note: match![3]!}));
      else updateStep(step => ({...step, accepted: {by: match![2]!, evidence: match![3]!}}));
    } else push({kind: 'text', text: line});
  }
  return {blocks, ...(progressInfo ? {progress: progressInfo.text, progressInfo} : {}), ...(planTitle !== undefined ? {planTitle} : {})};
}

/** Resolves an `after` reference (id, exact title, or unique substring) to a display title; returns undefined if unknown. */
function resolveRefTitle(ref: string, selfId: string, titles: ReadonlyMap<string, string>): string | undefined {
  const byId = titles.get(ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const others = [...titles.entries()].filter(([id]) => id !== selfId);
  const exact = others.filter(([, title]) => title.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]![1];
  const partial = others.filter(([, title]) => title.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]![1];
  return undefined;
}

/** One step: glyph, title wrapped under itself, `owner · after … · progress · state`, then at most one faint line each for acceptance, evidence and note. */
function stepRows(step: Step, width: number, titles: ReadonlyMap<string, string>, planId?: string): ToolLine[] {
  const style = statusLook(step.status);
  const indent = '  '.repeat(Math.min(depth(step.id) - 1, 2));
  const waits = [...new Set(step.after.map(ref => resolveRefTitle(ref, step.id, titles)).filter((title): title is string => Boolean(title)))];
  const meta = [ownerName(step.owner), ...(waits.length ? [`after ${waits.map(title => `"${title}"`).join(', ')}`] : []),
    ...(step.progress ? [`${step.progress} done`] : []), ...(style.note ? [style.note] : [])].join(' · ');
  const gutter = indent + '  ';
  const rows = wrapText(step.title, Math.max(12, width - stringWidth(gutter)));
  const struck = step.status === 'abandoned' || step.status === 'removed';
  const out: ToolLine[] = rows.map((row, index): ToolLine => ({segments: index === 0
    ? [{text: indent}, {text: style.glyph + ' ', color: style.color}, {text: row, color: struck ? faintColor() : palette.fg}]
    : [{text: gutter}, {text: row, color: struck ? faintColor() : palette.fg}]}));
  const tail: SceneSegment = {text: meta, color: palette.muted};
  const lastWidth = stringWidth(gutter + rows.at(-1)!);
  if (meta && lastWidth + 3 + stringWidth(meta) <= width) {
    const final = out.pop()!;
    out.push({segments: [...final.segments!, {text: ' · ', color: faintColor()}, tail]});
  } else if (meta) for (const row of wrapText(meta, Math.max(12, width - stringWidth(gutter)))) out.push({segments: [{text: gutter}, {text: row, color: palette.muted}]});
  const detailLead = gutter + '  ';
  if (step.acceptance.length) {
    out.push({segments: [{text: detailLead}, {text: 'Done when: ' + step.acceptance.join('; '), color: faintColor()}]});
  }
  if (step.accepted) {
    out.push({segments: [{text: detailLead}, {text: `Accepted by ${ownerName(step.accepted.by)}: ${step.accepted.evidence}`, color: faintColor()}]});
  }
  if (step.note) {
    out.push({segments: [{text: detailLead}, {text: 'Note: ' + step.note, color: faintColor()}]});
  }
  if (planId === undefined) return out;
  const action = planNodeAction(planId, step.id), target = {foldId: action.foldId!, action};
  return out.map(line => ({...line, target}));
}

interface CallOp {
  readonly op: string;
  readonly raw: Record<string, unknown>;
}

function callOps(args: Record<string, unknown>): CallOp[] {
  const normalized = normalizePlanInput(args);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return [];
  const record = normalized as Record<string, unknown>;
  if (Array.isArray(record.ops)) {
    return record.ops
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      .map(item => ({op: typeof item.op === 'string' ? item.op : '', raw: item}))
      .filter(item => Boolean(item.op));
  }
  return typeof record.op === 'string' ? [{op: record.op, raw: record}] : [];
}

const parsedOps = new WeakMap<Message, CallOp[]>();
/** The ops of a Plan message's call (empty for a read, or when the call cannot be read). */
function messageOps(message: Message): CallOp[] {
  const hit = parsedOps.get(message);
  if (hit) return hit;
  const call = messageToolCall(message);
  const ops = call ? callOps(callArgs(call)) : [];
  if (Object.isFrozen(message)) parsedOps.set(message, ops);
  return ops;
}

/** Whether a call draws in a timeline at all (a failed call always draws its one quiet row, decided by the host): the Director's `create` and any `abandon`. */
export function planCallDrawn(message: Message): boolean {
  const ops = messageOps(message);
  return ops.some(item => item.op === 'abandon' || (item.op === 'create' && isDirector(message.ownerId)));
}

const isCreate = (message: Message): boolean => isDirector(message.ownerId) && messageOps(message).some(item => item.op === 'create');

/** The id a plan outline starts with (`Plan p1 "Title" [active] 0/2 accepted`). */
function outlinePlanId(text: string): string | undefined {
  return /^Plan (\S+) "/m.exec(text)?.[1];
}

/** The human view of a plan outline: the plan title, its steps (companion sub-steps indented) with owner and state, acceptance, evidence and notes; every step of
 * an outline that names its plan is one hover and click target. */
export function planView(outline: string): ToolView {
  const planId = outlinePlanId(outline);
  const {blocks, progress} = planBlocks(outline);
  if (!blocks.length) return {body: {lines: [], empty: 'No plan'}};
  const titles = new Map<string, string>();
  for (const block of blocks) if (block.kind === 'step') titles.set(block.step.id, block.step.title);
  const lines = (width: number): ToolLine[] => blocks.flatMap((block): ToolLine[] => {
    if (block.kind === 'plan') return [{segments: [{text: block.title, color: palette.fg, bold: true}]}];
    if (block.kind === 'heading') return [{segments: [{text: block.text, color: faintColor()}]}];
    if (block.kind === 'text') return wrapText(block.text, width).map(prose => ({segments: [{text: prose, color: palette.muted}]}));
    return stepRows(block.step, width, titles, planId);
  });
  return {
    ...(progress ? {summary: [summaryPiece(progress, progress === 'all done' ? 'success' : 'muted')]} : {}),
    body: {lines, limit: PLAN_BODY_LIMIT},
  };
}

const outlines = new WeakMap<object, string>();
/** The outline the plan card draws: the plan as it stands now (read from the live board by id), else the outline the call returned. */
export function planCardOutline(message: Message): string {
  const recorded = message.step?.planOutline ?? resultText(message);
  const id = outlinePlanId(recorded);
  const live = id ? livePlan(id) : undefined;
  if (!live) return recorded;
  const cached = outlines.get(live);
  if (cached !== undefined) return cached;
  const outline = renderOutline(live);
  outlines.set(live, outline);
  return outline;
}

/**
 * One Plan card per plan: the Director's `create` call. It draws the plan as it stands NOW (title, node tree with owners and states, plan status), not as that
 * call left it, so every later `Plan` call (by the Director or a companion) shows up in this card and draws nothing itself. A refused call keeps one
 * quiet row and an `abandon` one plain line.
 */
function renderPlanCard(context: ToolRenderContext): void {
  const call = context.call ?? messageToolCall(context.message);
  if (!call) return;
  const step = context.message.step;
  const failed = step?.state === 'failed' || step?.state === 'cancelled' || Boolean(step?.disposition);
  if (failed) {
    renderToolCard(context, {title: 'Plan', faultLabel: 'Refused'});
    return;
  }
  const done = step?.state === undefined || step.state === 'completed';
  if (!done) {
    renderToolCard(context, {title: 'Plan'});
    return;
  }
  if (!isCreate(context.message)) {
    renderToolCard(context, {title: 'Plan · abandoned'});
    return;
  }
  const outline = planCardOutline(context.message);
  const title = planBlocks(outline).planTitle;
  renderToolCard({...context, call}, {
    title: title ? `Plan · "${title}"` : 'Plan',
    view: () => planView(outline),
  });
}

export const UI: ToolUI = {
  ...createToolUI(['op', 'title']),
  drawn: planCallDrawn,
  layoutKey: message => isCreate(message) ? planCardOutline(message) : undefined,
  render: renderPlanCard,
};
