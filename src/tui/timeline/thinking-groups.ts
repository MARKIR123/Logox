import type {Message, Step} from '../../runtime/contracts.js';
import {estimateText} from '../../context/budget.js';

export interface ThinkingRequest {
  readonly id: string;
  readonly step: Step;
  readonly tokens: number;
}

const tokenCache = new WeakMap<Message, number>();

interface SummaryHeading {
  readonly title: string;
  /** Clean text in source order, with and without the heading promoted to the row. */
  readonly full: string;
  readonly body: string;
}
const headings = new WeakMap<Message, SummaryHeading | null>();

/** Only provider summaries opt in. Never infer a title from prose or an unfinished ATX line. */
export function summaryHeading(message: Message): SummaryHeading | undefined {
  if (message.kind !== 'thinking' || message.reasoningSource !== 'summary' || message.step?.interrupted) return;
  const cached = headings.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const lines = message.text.split(/\r?\n/);
  let fence = '', last = -1;
  for (const [i, line] of lines.entries()) {
    if (fence) {
      const close = line.trim();
      if (close.startsWith(fence) && [...close].every(c => c === fence[0])) fence = '';
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {fence = marker[1]!; continue;}
    if (line.length > 150) continue;
    const complete = i < lines.length - 1 || message.step?.state !== 'running';
    const bold = /^ {0,3}\*\*([^*]+)\*\* *$/.exec(line)?.[1];
    const atx = complete ? /^ {0,3}#{1,6} +(.+)$/.exec(line)?.[1]?.replace(/ +#+ *$/, '') : undefined;
    const title = bold ?? atx?.trim();
    if (!title || title !== title.trim() || title.length > 120 || /[`*\p{Cc}\u2028\u2029]/u.test(title) || !/[\p{L}\p{N}]/u.test(title)) continue;
    lines[i] = title;
    last = i;
  }
  const heading = last < 0 ? null : {title: lines[last]!, full: lines.join('\n'), body: lines.filter((_, i) => i !== last).join('\n').trim()};
  headings.set(message, heading);
  return heading ?? undefined;
}

/** One request owns one clock and one readable card, with WeakMap memoization to eliminate render-loop token estimation overhead. */
export function thinkingRequests(messages: readonly Message[]): ReadonlyMap<string, ThinkingRequest> {
  const result = new Map<string, ThinkingRequest>();
  for (const message of messages) {
    if (message.kind !== 'thinking') continue;
    let tokens = tokenCache.get(message);
    if (tokens === undefined) {
      tokens = estimateText(message.text);
      tokenCache.set(message, tokens);
    }
    result.set(message.id, {
      id: message.id,
      step: message.step ?? {title: 'Thinking', state: 'completed', elapsedMs: 0},
      tokens,
    });
  }
  return result;
}
