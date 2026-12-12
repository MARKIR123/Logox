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

const RESUME_INTERRUPTED_HEAD = '[Resuming interrupted Actor task]';
const RESUME_CONTINUATION_MARK = '\nContinuation request: ';
const RESUME_TAIL_MARK = '\nFirst check your own history summary';
const RESUME_PAUSED_MARK = '\n\n[Director instructions for resuming this paused task]\n';
const TEAMMATES_BLOCK_RE = /\n*\[Teammates on this task right now;[^\]]*\][\r\n]+([\s\S]*?)(?:\r?\nUse ListActors for the current state\.|$)/g;
const PLAN_CONTEXT_RE = /(?:^|\n\n)Plan context:\n((?:[^\n]+(?:\n|$))*)/g;
const BRIEF_BLOCK_RE = /(?:^|\n\n)Brief\n((?:(?:You own \(may change\):|Acceptance:|- [^\n]+)(?:\n|$))+)/g;

function stripScaffolding(source: string): string {
  return source.replace(TEAMMATES_BLOCK_RE, '').replace(PLAN_CONTEXT_RE, '')
    .replace(BRIEF_BLOCK_RE, (_match, inner: string) => {
      const acceptance = inner.split(BRIEF_LABELS.acceptance + ':').at(1);
      return acceptance?.trim() ? '\n\n' + BRIEF_LABELS.acceptance + ':\n' + acceptance.trim() : '';
    }).trim();
}

/** Display only this dispatch's instructions and acceptance criteria. */
export function parseAssignmentForDisplay(raw: string): string {
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (text.startsWith(RESUME_INTERRUPTED_HEAD)) {
    const tail = text.lastIndexOf(RESUME_TAIL_MARK);
    const head = tail < 0 ? text : text.slice(0, tail);
    const continuation = head.lastIndexOf(RESUME_CONTINUATION_MARK);
    const instruction = continuation < 0 ? head : head.slice(continuation + RESUME_CONTINUATION_MARK.length);
    const trailing = tail < 0 ? '' : text.slice(tail).replace(/^\nFirst check your own history summary[^\n]*/, '');
    return [instruction, trailing].map(stripScaffolding).filter(Boolean).join('\n\n');
  }
  const paused = text.lastIndexOf(RESUME_PAUSED_MARK);
  if (paused >= 0) return stripScaffolding(text.slice(paused + RESUME_PAUSED_MARK.length)) || stripScaffolding(text.slice(0, paused));
  return stripScaffolding(text);
}
