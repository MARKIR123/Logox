import {parseSynopsis, type Synopsis} from '../../context/synopsis.js';
import type {Message} from '../../runtime/contracts.js';
import {inputKind} from '../../runtime/provenance.js';
import {parseAssignmentForDisplay} from '../../tools/orchestration/ActorTool/brief.js';
import {turnMessageId} from '../timeline/fold-id.js';
import type {ScrollerRound} from '../timeline/scroller-geometry.js';
import {isDelivery} from '../timeline/speaker-blocks.js';
import type {EchoesEntry} from './echoes-types.js';

interface MatchedRound {
  readonly round: ScrollerRound;
  readonly startIdx: number;
}

function isUserAnchor(message: Message): boolean {
  if (message.role !== 'user' || message.notice || isDelivery(message)) return false;
  const kind = inputKind(message);
  if (kind === 'actor' || kind === 'collaboration' || kind === 'collaboration_interrupt') return false;
  return !(kind === 'human' && message.source === 'steered');
}

function isVisibleAssistant(message: Message): boolean {
  return message.role === 'assistant' && !message.kind && !message.notice;
}

function isEligibleAnchor(message: Message): boolean {
  return isUserAnchor(message) || isVisibleAssistant(message);
}

function promptText(anchor: Message): string {
  if (!isUserAnchor(anchor)) return '';
  if (inputKind(anchor) === 'director') return parseAssignmentForDisplay(anchor.text);
  return anchor.text.trimEnd();
}

function fallbackTitle(text: string): string {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/\s+/gu, ' ').trim();
    if (line) return line;
  }
  return '';
}

/**
 * Build the read-only, newest-first Echoes diary from the current window's
 * `ScrollerRound` anchors and `visibleMessages.list()` without materializing
 * timeline rows. Only visible messages owned by `owner` are surfaced.
 */
export function echoesHistory(
  rounds: readonly ScrollerRound[],
  messages: readonly Message[],
  owner: string,
  displayName = owner,
): EchoesEntry[] {
  if (rounds.length === 0 || messages.length === 0) return [];

  const anchorIndex = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.ownerId !== owner || !isEligibleAnchor(message)) continue;
    if (!anchorIndex.has(message.id)) anchorIndex.set(message.id, i);
  }

  const matched: MatchedRound[] = [];
  let inOrder = true;
  let lastStart = -1;
  for (const round of rounds) {
    const id = turnMessageId(round.headerMessageId);
    const startIdx = anchorIndex.get(id);
    if (startIdx === undefined) continue;
    if (startIdx < lastStart) inOrder = false;
    lastStart = startIdx;
    matched.push({round, startIdx});
  }
  if (matched.length === 0) return [];
  if (!inOrder) matched.sort((a, b) => a.startIdx - b.startIdx);

  const entries: EchoesEntry[] = [];
  for (let i = 0; i < matched.length; i++) {
    const current = matched[i]!;
    const endIdx = i + 1 < matched.length ? matched[i + 1]!.startIdx : messages.length;
    const anchor = messages[current.startIdx]!;

    const replies: string[] = [];
    let interrupted = false;
    let synopsis: Synopsis | undefined;

    for (let j = current.startIdx; j < endIdx; j++) {
      const message = messages[j]!;
      if (message.ownerId !== owner || !isVisibleAssistant(message)) continue;
      if (message.droppedByAttempt) {
        interrupted = true;
        continue;
      }
      const parsed = parseSynopsis(message.text);
      const visible = parsed.answer.trimEnd();
      if (visible) {replies.push(visible); interrupted = false;}
      if (parsed.synopsis) synopsis = parsed.synopsis;
    }

    const prompt = promptText(anchor);
    const summary = synopsis?.summary ?? '';
    const title = synopsis?.title.trim() || fallbackTitle(prompt);
    const time = anchor.time !== undefined && anchor.time > 0 ? anchor.time : undefined;
    const answer = replies.join('\n\n');

    entries.push({
      headerId: current.round.headerMessageId,
      number: current.round.index + 1,
      ...(inputKind(anchor) === 'director' ? {assignment: true} : {}),
      ...(time !== undefined ? {time} : {}),
      title,
      prompt,
      answer,
      owner: displayName,
      summary,
      ...(interrupted ? {interrupted: true} : {}),
    });
  }

  entries.reverse();
  return entries;
}
