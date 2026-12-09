import stringWidth from 'string-width';
import type {Message} from '../../../runtime/contracts.js';
import type {ToolRenderContext, ToolUI} from '../../ui-types.js';
import {callArgs} from '../../ui-format.js';
import {createToolUI, messageToolCall} from '../../../tui/timeline/tool-ui.js';
import {expanderId, failureView, pushToolBody, renderToolCard, resultText, summaryPiece, wrapText, type ToolLine, type ToolView} from '../../../tui/timeline/tool-card.js';
import {normalizePlanInput} from './PlanTool.js';
import type {SceneSegment} from '../../../tui/timeline/scene.js';
import {palette} from '../../../tui/appearance/theme.js';
import {faintColor} from '../../../tui/appearance/colors.js';

/**
 * Plan card: the model reads the compact runtime answer (`PlanTool.ts:executePlan`); the person reads a single-line story when collapsed
 * (`Plan · created "<title>" · 3 steps`, `Plan · added 3 steps (A → B → C)`, `Plan · accepted 6 steps · all done`, `Plan · viewed`) and,
 * when expanded, the whole plan as it stood after that call (`step.planOutline`, falling back to the result text). Internal ids (`p2`, `1.1`)
 * never appear: they only order and indent the steps, and resolve `after` references to titles.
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

const GLYPH: Readonly<Record<string, {glyph: string; color: () => string; note?: string}>> = {
  pending: {glyph: '○', color: () => palette.muted},
  ready: {glyph: '○', color: () => palette.fg},
  running: {glyph: '●', color: () => palette.accent, note: 'working'},
  waiting: {glyph: '◌', color: () => palette.muted, note: 'waiting for a teammate'},
  done: {glyph: '✓', color: () => palette.success, note: 'finished, awaiting acceptance'},
  accepted: {glyph: '✓', color: () => palette.success},
  failed: {glyph: '✗', color: () => palette.error, note: 'failed'},
  interrupted: {glyph: '◐', color: () => palette.warning, note: 'interrupted'},
  abandoned: {glyph: '–', color: () => faintColor(), note: 'dropped'},
  removed: {glyph: '–', color: () => faintColor(), note: 'removed'},
};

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

/** `after` references the call named, by the title or id they were written under. */
function afterFromCall(args: Record<string, unknown>): {byTitle: Map<string, string[]>; byId: Map<string, string[]>} {
  const byTitle = new Map<string, string[]>(), byId = new Map<string, string[]>();
  const normalized = normalizePlanInput(args);
  const record = normalized && typeof normalized === 'object' && !Array.isArray(normalized) ? normalized as Record<string, unknown> : args;
  const refs = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];
  const walk = (nodes: unknown) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const item = node as Record<string, unknown>;
      if (typeof item.title === 'string' && refs(item.after).length) byTitle.set(item.title.trim(), refs(item.after));
      walk(item.nodes);
    }
  };
  const ops = Array.isArray(record.ops) ? record.ops as Record<string, unknown>[] : [record];
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    walk(op.nodes);
    if (typeof op.id === 'string' && refs(op.after).length) byId.set(op.id, refs(op.after));
  }
  return {byTitle, byId};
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
function stepRows(step: Step, width: number, titles: ReadonlyMap<string, string>): ToolLine[] {
  const style = GLYPH[step.status] ?? GLYPH.pending!;
  const indent = '  '.repeat(Math.min(depth(step.id) - 1, 2));
  const waits = [...new Set(step.after.map(ref => resolveRefTitle(ref, step.id, titles)).filter((title): title is string => Boolean(title)))];
  const meta = [ownerName(step.owner), ...(waits.length ? [`after ${waits.map(title => `"${title}"`).join(', ')}`] : []),
    ...(step.progress ? [`${step.progress} done`] : []), ...(style.note && !(step.status === 'pending') ? [style.note] : [])].join(' · ');
  const gutter = indent + '  ';
  const rows = wrapText(step.title, Math.max(12, width - stringWidth(gutter)));
  const struck = step.status === 'abandoned' || step.status === 'removed';
  const out: ToolLine[] = rows.map((row, index): ToolLine => ({segments: index === 0
    ? [{text: indent}, {text: style.glyph + ' ', color: style.color()}, {text: row, color: struck ? faintColor() : palette.fg}]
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
  return out;
}

/** Strips any Markdown/Error prefix to one clean error text for folded retry rows. */
function retryErrorText(raw: string): string {
  const lines = raw.replace(/\s+$/, '').split('\n');
  while (lines.length && (!lines[0]!.trim() || /^#{1,6}\s*Error\s*$/i.test(lines[0]!.trim()))) lines.shift();
  if (lines[0]) lines[0] = lines[0].replace(/^(?:Error:\s*)+/i, '');
  return lines.map(line => line.trim()).filter(Boolean).join(' ');
}

function retryLines(retries: readonly Message[], width: number): ToolLine[] {
  if (!retries.length) return [];
  const label = retries.length === 1 ? '1 retry' : `${retries.length} retries`;
  const lines: ToolLine[] = [{segments: [{text: ''}]}, {segments: [{text: `Retried (${label}):`, color: faintColor()}]}];
  for (const retry of retries) {
    const text = retryErrorText(resultText(retry)) || 'Plan call failed';
    const wrapped = wrapText(text, Math.max(12, width - 4));
    wrapped.forEach((row, index) => {
      lines.push({segments: index === 0
        ? [{text: '  ✗ ', color: palette.error}, {text: row, color: palette.error}]
        : [{text: '    '}, {text: row, color: palette.error}]});
    });
  }
  return lines;
}

function retrySuffix(count: number): {readonly text: string; readonly color: string} | undefined {
  if (count <= 0) return undefined;
  return {text: count === 1 ? '(1 retry)' : `(${count} retries)`, color: faintColor()};
}

/** Checks whether `steps` form a single dependency chain; if so returns their titles in chain order, else undefined. */
function dependencyChain(steps: readonly {readonly id?: string; readonly title: string; readonly after: readonly string[]}[]): string[] | undefined {
  const n = steps.length;
  if (n < 2) return undefined;
  const resolveIndex = (ref: string, self: number): number | undefined => {
    const byId = steps.findIndex((step, index) => index !== self && step.id === ref);
    if (byId >= 0) return byId;
    const lower = ref.toLowerCase();
    const exact = steps.flatMap((step, index) => index !== self && step.title.toLowerCase() === lower ? [index] : []);
    if (exact.length === 1) return exact[0]!;
    const partial = steps.flatMap((step, index) => index !== self && step.title.toLowerCase().includes(lower) ? [index] : []);
    return partial.length === 1 ? partial[0]! : undefined;
  };
  const deps = steps.map(() => new Set<number>());
  const out = steps.map(() => [] as number[]);
  const indeg = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (const ref of steps[i]!.after) {
      const target = resolveIndex(ref, i);
      if (target !== undefined && !deps[i]!.has(target)) {
        deps[i]!.add(target);
        out[target]!.push(i);
        indeg[i]!++;
      }
    }
  }
  const order: number[] = [];
  const ready: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
  while (ready.length) {
    const next = ready.shift()!;
    order.push(next);
    for (const child of out[next]!) {
      indeg[child]!--;
      if (indeg[child] === 0) ready.push(child);
    }
  }
  if (order.length !== n) return undefined;
  for (let i = 1; i < n; i++) if (!deps[order[i]!]!.has(order[i - 1]!)) return undefined;
  return order.map(index => steps[index]!.title);
}

interface CallOpInfo {
  readonly op: string;
  readonly raw: Record<string, unknown>;
}

function normalizedOps(args: Record<string, unknown>): CallOpInfo[] {
  const normalized = normalizePlanInput(args);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return [];
  const record = normalized as Record<string, unknown>;
  if (Array.isArray(record.ops)) {
    return record.ops
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      .map(item => ({op: typeof item.op === 'string' ? item.op : '', raw: item}))
      .filter(item => Boolean(item.op));
  }
  if (typeof record.op === 'string') return [{op: record.op, raw: record}];
  return [];
}

function collectCallNodes(nodes: unknown, out: {title: string; after: string[]}[] = []): {title: string; after: string[]}[] {
  if (!Array.isArray(nodes)) return out;
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.title === 'string' && rec.title.trim()) {
      const after = Array.isArray(rec.after) ? rec.after.map(String) : [];
      out.push({title: rec.title.trim(), after});
    }
    collectCallNodes(rec.nodes, out);
  }
  return out;
}

const stepWord = (n: number) => `${n} ${n === 1 ? 'step' : 'steps'}`;

/** Builds the single-line header story (`title` and `summary`) for any successful Plan call. */
export function planStory(
  args: Record<string, unknown>,
  result: string,
  outlineText?: string,
  retryCount = 0,
): {readonly title: string; readonly summary: readonly SceneSegment[]} {
  const parsedResult = planBlocks(result);
  const parsedOutline = outlineText && outlineText !== result ? planBlocks(outlineText) : parsedResult;
  const progressInfo = parsedOutline.progressInfo ?? parsedResult.progressInfo;
  const outlineSteps = parsedOutline.blocks.flatMap(block => block.kind === 'step' ? [block.step] : []);
  const outlineById = new Map(outlineSteps.map(step => [step.id, step] as const));
  const resultSteps = parsedResult.blocks.flatMap(block => block.kind === 'step' ? [block.step] : []);
  const ops = normalizedOps(args);
  const callAfter = afterFromCall(args);
  const retrySeg = retrySuffix(retryCount);

  const withRetry = (base: SceneSegment[]): SceneSegment[] => {
    if (!retrySeg) return base;
    return base.length ? [...base, {text: ' ' + retrySeg.text, color: retrySeg.color}] : [retrySeg];
  };
  const progressSegments = (): SceneSegment[] =>
    progressInfo ? [summaryPiece(progressInfo.text, progressInfo.text === 'all done' ? 'success' : 'muted')] : [];

  const distinctOps = [...new Set(ops.map(item => item.op))];

  // Single op kind (including a batch of several ops of the same kind, such as 6 `accept`s or 3 `add`s)
  if (distinctOps.length === 1) {
    const kind = distinctOps[0]!;
    if (kind === 'create') {
      const planTitle = parsedOutline.planTitle ?? parsedResult.planTitle ?? (typeof ops[0]!.raw.title === 'string' ? ops[0]!.raw.title.trim() : '');
      const count = outlineSteps.length || resultSteps.length || collectCallNodes(ops[0]!.raw.nodes).length;
      const title = planTitle ? `Plan · created "${planTitle}"` : 'Plan · created';
      const summary: SceneSegment[] = count > 0 ? [summaryPiece(stepWord(count), 'muted')] : [];
      if (progressInfo && progressInfo.accepted > 0) summary.push({text: ' · ', color: palette.muted, separator: true}, ...progressSegments());
      return {title, summary: withRetry(summary)};
    }
    if (kind === 'add') {
      const addedFromResult = parsedResult.blocks.flatMap(block => block.kind === 'step' ? [block.step] : []);
      const added: {id?: string; title: string; after: string[]}[] = addedFromResult.length
        ? addedFromResult.map(step => {
          const fromOutline = outlineById.get(step.id)?.after ?? [];
          const fromArgs = callAfter.byId.get(step.id) ?? callAfter.byTitle.get(step.title) ?? [];
          return {id: step.id, title: step.title, after: [...new Set([...fromOutline, ...fromArgs])]};
        })
        : ops.flatMap(item => collectCallNodes(item.raw.nodes));
      const chain = dependencyChain(added);
      const list = chain ? chain.join(' → ') : added.map(step => step.title).join(', ');
      const title = added.length === 0
        ? 'Plan · added'
        : `Plan · added ${stepWord(added.length)} (${list})`;
      return {title, summary: withRetry(progressSegments())};
    }
    if (kind === 'accept') {
      const acceptedTitles = resultSteps.length
        ? resultSteps.map(step => step.title)
        : ops.map(item => {
          const id = typeof item.raw.id === 'string' ? item.raw.id : '';
          return outlineById.get(id)?.title ?? '';
        }).filter(Boolean);
      const title = acceptedTitles.length === 1
        ? `Plan · accepted ${acceptedTitles[0]}`
        : acceptedTitles.length > 1
          ? `Plan · accepted ${stepWord(acceptedTitles.length)}`
          : 'Plan · accepted';
      return {title, summary: withRetry(progressSegments())};
    }
    if (kind === 'update') {
      const updatedTitles = ops.map(item => {
        const id = typeof item.raw.id === 'string' ? item.raw.id : '';
        return outlineById.get(id)?.title ?? (typeof item.raw.title === 'string' ? item.raw.title.trim() : '');
      }).filter(Boolean);
      const unique = [...new Set(updatedTitles)];
      const title = unique.length === 1
        ? `Plan · updated ${unique[0]}`
        : unique.length > 1
          ? `Plan · updated ${stepWord(unique.length)}`
          : 'Plan · updated';
      return {title, summary: withRetry(progressSegments())};
    }
    if (kind === 'remove') {
      const removed = resultSteps.map(step => step.title);
      const title = removed.length === 1
        ? `Plan · removed ${removed[0]}`
        : removed.length > 1
          ? `Plan · removed ${stepWord(removed.length)}`
          : 'Plan · removed';
      return {title, summary: withRetry(progressSegments())};
    }
    if (kind === 'reopen') {
      const reopened = resultSteps.map(step => step.title);
      const title = reopened.length === 1
        ? `Plan · reopened ${reopened[0]}`
        : reopened.length > 1
          ? `Plan · reopened ${stepWord(reopened.length)}`
          : 'Plan · reopened';
      return {title, summary: withRetry(progressSegments())};
    }
    if (kind === 'close') {
      const planTitle = parsedOutline.planTitle ?? parsedResult.planTitle ?? '';
      return {title: planTitle ? `Plan · closed "${planTitle}"` : 'Plan · closed', summary: withRetry([])};
    }
    if (kind === 'abandon') {
      const whole = ops.some(item => !item.raw.id);
      if (whole) {
        const planTitle = parsedOutline.planTitle ?? parsedResult.planTitle ?? '';
        return {title: planTitle ? `Plan · abandoned "${planTitle}"` : 'Plan · abandoned', summary: withRetry([])};
      }
      const dropped = resultSteps.map(step => step.title);
      const title = dropped.length === 1
        ? `Plan · dropped ${dropped[0]}`
        : dropped.length > 1
          ? `Plan · dropped ${stepWord(dropped.length)}`
          : 'Plan · dropped';
      return {title, summary: withRetry(progressSegments())};
    }
  }

  // Mixed ops in one call
  if (distinctOps.length > 1) {
    const verb: Record<string, string> = {create: 'created', add: 'added', update: 'updated', remove: 'removed', accept: 'accepted', reopen: 'reopened', abandon: 'dropped', close: 'closed'};
    const phrase = distinctOps.map(op => verb[op] ?? op).join(', ');
    return {title: `Plan · ${phrase}`, summary: withRetry(progressSegments())};
  }

  return {title: 'Plan', summary: withRetry(progressSegments())};
}

/** The human view of a Plan result (or full outline); `args` supplies `after` only if the text lacks it, and `retries` append below the outline. */
export function planView(result: string, args: Record<string, unknown> = {}, retries: readonly Message[] = []): ToolView {
  const {blocks, progress} = planBlocks(result);
  if (!blocks.length && !retries.length) return {body: {lines: [], empty: 'No plan'}};
  const call = afterFromCall(args);
  const resolved = blocks.map((block): Block => {
    if (block.kind !== 'step' || block.step.after.length) return block;
    const refs = call.byId.get(block.step.id) ?? call.byTitle.get(block.step.title);
    return refs ? {kind: 'step', step: {...block.step, after: refs}} : block;
  });
  const titles = new Map<string, string>();
  for (const block of resolved) if (block.kind === 'step') titles.set(block.step.id, block.step.title);
  const lines = (width: number): ToolLine[] => [
    ...resolved.flatMap((block): ToolLine[] => {
      if (block.kind === 'plan') return [{segments: [{text: block.title, color: palette.fg, bold: true}]}];
      if (block.kind === 'heading') return [{segments: [{text: block.text, color: faintColor()}]}];
      if (block.kind === 'text') return wrapText(block.text, width).map(prose => ({segments: [{text: prose, color: palette.muted}]}));
      return stepRows(block.step, width, titles);
    }),
    ...retryLines(retries, width),
  ];
  return {
    ...(progress ? {summary: [summaryPiece(progress, progress === 'all done' ? 'success' : 'muted')]} : {}),
    body: {lines, limit: PLAN_BODY_LIMIT},
  };
}

/** True when the call is a no-argument read of the current plan (no `op`, no `ops`, no other non-empty fields). */
export function isPlanRead(args: Record<string, unknown>): boolean {
  const normalized = normalizePlanInput(args);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return false;
  const record = normalized as Record<string, unknown>;
  return !record.op && !record.ops && Object.keys(record).length === 0;
}

function renderPlanCard(context: ToolRenderContext, retries: readonly Message[]): void {
  const call = context.call ?? messageToolCall(context.message);
  if (!call) return;
  const args = callArgs(call);
  const step = context.message.step;
  const failed = step?.state === 'failed' || step?.state === 'cancelled' || Boolean(step?.disposition);
  const done = step?.state === undefined || step.state === 'completed';

  if (failed) {
    renderToolCard(context, {
      title: 'Plan',
      view: result => failureView(result, {state: step?.state, disposition: step?.disposition}),
      handlesFailure: true,
    });
    return;
  }

  const rawResult = resultText(context.message);
  const outlineText = step?.planOutline ?? rawResult;

  if (isPlanRead(args)) {
    const {builder, message, frame, open, accent} = context;
    const view = done ? planView(outlineText, args, retries) : undefined;
    const expanded = context.isOpen?.(expanderId(message.id)) ?? false;
    const title = (open ? '▾ ' : '▸ ') + 'Plan · viewed';
    const retrySeg = retrySuffix(retries.length);
    const summarySegments: SceneSegment[] | undefined = open
      ? [...(view?.summary ?? []), ...(retrySeg ? (view?.summary?.length ? [{text: ' ' + retrySeg.text, color: retrySeg.color}] : [retrySeg]) : [])]
      : (retrySeg ? [retrySeg] : undefined);
    builder.pushOrdinaryCard({
      id: message.id, ownerId: message.ownerId, kind: 'Tool', title,
      titleSegments: [{text: title, color: open ? palette.fg : palette.muted, italic: true, selectionKey: message.id + ':title', selectionOffset: 0}],
      ...(summarySegments?.length ? {summarySegments} : {}),
      bodyLines: [], open, expandable: true, railColor: accent,
      ...(step ? {step} : {}),
      ...(frame ? {parentFrame: frame} : {}),
      renderBody: inner => {if (view?.body) pushToolBody(builder, message.id, accent, inner, view.body, expanded);},
    });
    return;
  }

  if (!done) {
    renderToolCard(context, {title: 'Plan'});
    return;
  }

  const story = planStory(args, rawResult, outlineText, retries.length);
  const elapsedMs = retries.length && step
    ? step.elapsedMs + retries.reduce((sum, item) => sum + (item.step?.elapsedMs ?? 0), 0)
    : undefined;
  const message: Message = elapsedMs !== undefined && step ? {...context.message, step: {...step, elapsedMs}} : context.message;
  renderToolCard({...context, message, call}, {
    title: story.title,
    view: () => {
      const bodyView = planView(outlineText, args, retries);
      return {
        ...(story.summary.length ? {summary: story.summary} : {}),
        ...(bodyView.body ? {body: bodyView.body} : {}),
      };
    },
  });
}

/** Renders a successful Plan call with its preceding failed retries folded into one line (`(N retries)`). */
export function renderPlanRun(context: Omit<ToolRenderContext, 'call'>, message: Message, retries: readonly Message[]): void {
  const call = messageToolCall(message);
  if (!call) return;
  renderPlanCard({...context, message, call}, retries);
}

export const UI: ToolUI = {
  ...createToolUI(['op', 'title']),
  render(context) {
    renderPlanCard(context, []);
  },
};
