import type {TaskSpec} from './ActorTool.js';

/** Static labels of the brief block appended to the actor's assignment. */
export const BRIEF_LABELS = {
  owns: 'You own (may change)',
  acceptance: 'Acceptance',
} as const;
export const BRIEF_HEADER = 'Brief';

const list = (items: readonly string[]) => items.map(item => '- ' + item.replace(/\s+/g, ' ')).join('\n');

/** Renders the ownership and acceptance fields of a task as a compact labelled block; empty when none are set. */
export function renderBrief(task: Pick<TaskSpec, 'owns' | 'acceptance'>): string {
  const sections = [
    task.owns?.length ? `${BRIEF_LABELS.owns}:\n${list([...new Set(task.owns)])}` : '',
    task.acceptance?.length ? `${BRIEF_LABELS.acceptance}:\n${list(task.acceptance)}` : '',
  ].filter(Boolean);
  return sections.length ? `${BRIEF_HEADER}\n${sections.join('\n')}` : '';
}

export interface ParsedAssignment {
  readonly body: string;
  readonly metadata: string;
  readonly owns: readonly string[];
  readonly planNode: string | undefined;
  readonly teammates: readonly string[];
  readonly resumed: boolean;
}

const RESUME_INTERRUPTED_HEAD = '[Resuming interrupted Actor task]';
const RESUME_CONTINUATION_MARK = '\nContinuation request: ';
const RESUME_TAIL_MARK = '\nFirst check your own history summary';
const RESUME_PAUSED_MARK = '\n\n[Director instructions for resuming this paused task]\n';
const TEAMMATES_BLOCK_RE = /\n*\[Teammates on this task right now;[^\]]*\][\r\n]+([\s\S]*?)(?:\r?\nUse ListActors for the current state\.|$)/g;
const PLAN_CONTEXT_RE = /(?:^|\n\n)Plan context:\n((?:[^\n]+(?:\n|$))*)/g;
const BRIEF_BLOCK_RE = /(?:^|\n\n)Brief\n((?:(?:You own \(may change\):|Acceptance:|- [^\n]+)(?:\n|$))+)/g;

function extractPlanNodeTitle(block: string): string | undefined {
  const lines = block.split('\n').map(line => line.trim()).filter(Boolean);
  const target = lines.find(line => /<-\s*your task\s*$/i.test(line)) ?? lines[0];
  if (!target) return undefined;
  return target
    .replace(/^\d+(?:\.\d+)*\s+/, '')
    .replace(/\s*<-\s*your task\s*$/i, '')
    .replace(/\s+\[[^\]]+\][\s\S]*$/, '')
    .trim() || undefined;
}

function stripScaffolding(source: string, roles?: Record<string, {readonly name: string}>): {body: string; owns: string[]; planNode: string | undefined; teammates: string[]} {
  let text = source;
  const teammates: string[] = [];
  let planNode: string | undefined;
  const owns: string[] = [];

  text = text.replace(TEAMMATES_BLOCK_RE, (_match, inner: string) => {
    for (const line of inner.split('\n')) {
      const m = /^\s*[-•]\s+([^:\s]+):/.exec(line);
      if (!m) continue;
      const id = m[1]!.trim();
      const label = roles?.[id]?.name ?? id;
      if (!teammates.includes(label)) teammates.push(label);
    }
    return '';
  });

  text = text.replace(PLAN_CONTEXT_RE, (_match, inner: string) => {
    const title = extractPlanNodeTitle(inner);
    if (title) planNode = title;
    return '';
  });

  text = text.replace(BRIEF_BLOCK_RE, (_match, inner: string) => {
    let section: 'owns' | 'acceptance' | '' = '';
    const acceptance: string[] = [];
    for (const rawLine of inner.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === `${BRIEF_LABELS.owns}:`) {section = 'owns'; continue;}
      if (line === `${BRIEF_LABELS.acceptance}:`) {section = 'acceptance'; continue;}
      const item = line.replace(/^[-•]\s+/, '').trim();
      if (!item) continue;
      if (section === 'owns' && !owns.includes(item)) owns.push(item);
      else if (section === 'acceptance') acceptance.push(`- ${item}`);
    }
    return acceptance.length ? `\n\n${BRIEF_LABELS.acceptance}:\n${acceptance.join('\n')}` : '';
  });

  return {body: text.trim(), owns, planNode, teammates};
}

/**
 * Strips model-only prompt plumbing and raw scaffolding from a Director assignment for human timeline display,
 * leaving the brief (or continuation request on resume) plus one compact metadata line (`owns · plan · teammates`).
 * Model request text is never modified.
 */
export function parseAssignmentForDisplay(raw: string, roles?: Record<string, {readonly name: string}>): ParsedAssignment {
  const text = raw.replace(/\r\n/g, '\n').trim();
  let body = text;
  let owns: string[] = [];
  let planNode: string | undefined;
  let teammates: string[] = [];
  let resumed = false;

  if (text.startsWith(RESUME_INTERRUPTED_HEAD)) {
    resumed = true;
    const tailIdx = text.lastIndexOf(RESUME_TAIL_MARK);
    const headPart = tailIdx >= 0 ? text.slice(0, tailIdx) : text;
    const afterTail = tailIdx >= 0 ? text.slice(tailIdx) : '';
    // Strip the static resume guidance sentence, then parse any trailing scaffolding appended to the resumed dispatch.
    const trailingRaw = afterTail.replace(/^\nFirst check your own history summary[^\n]*(?:\n|$)/, '').trim();
    const trailing = stripScaffolding(trailingRaw, roles);

    const contIdx = headPart.lastIndexOf(RESUME_CONTINUATION_MARK);
    const beforeCont = contIdx >= 0 ? headPart.slice(0, contIdx) : '';
    const contRaw = contIdx >= 0 ? headPart.slice(contIdx + RESUME_CONTINUATION_MARK.length) : headPart;
    const contParsed = stripScaffolding(contRaw, roles);
    const origParsed = stripScaffolding(beforeCont, roles);

    body = [contParsed.body, trailing.body].filter(Boolean).join('\n\n').trim();
    owns = trailing.owns.length ? trailing.owns : contParsed.owns.length ? contParsed.owns : origParsed.owns;
    planNode = trailing.planNode ?? contParsed.planNode ?? origParsed.planNode;
    // Prefer teammates from the resumed dispatch; do not resurrect stale teammates from the original goal.
    teammates = trailing.teammates.length ? trailing.teammates : contParsed.teammates;
  } else if (text.includes(RESUME_PAUSED_MARK)) {
    resumed = true;
    const idx = text.lastIndexOf(RESUME_PAUSED_MARK);
    const before = stripScaffolding(text.slice(0, idx), roles);
    const after = stripScaffolding(text.slice(idx + RESUME_PAUSED_MARK.length), roles);
    body = after.body || before.body;
    owns = after.owns.length ? after.owns : before.owns;
    planNode = after.planNode ?? before.planNode;
    teammates = after.teammates.length ? after.teammates : before.teammates;
  } else {
    const parsed = stripScaffolding(text, roles);
    body = parsed.body;
    owns = parsed.owns;
    planNode = parsed.planNode;
    teammates = parsed.teammates;
  }

  const parts: string[] = [];
  if (owns.length) parts.push(`owns: ${owns.join(', ')}`);
  if (planNode) parts.push(`plan: ${planNode}`);
  if (teammates.length) parts.push(`teammates: ${teammates.join(', ')}`);
  return {body, metadata: parts.join(' · '), owns, planNode, teammates, resumed};
}
