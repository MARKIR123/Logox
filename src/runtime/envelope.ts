const peerLabels = {message: 'Message', reply: 'Reply', broadcast: 'Broadcast', interrupt: 'Interrupt', report: 'Report'} as const;
type PeerKind = Exclude<keyof typeof peerLabels, 'report'>;
const PEER_START = /^\[(Message|Reply|Broadcast|Interrupt|Report) from /i;
const EVENT_START = '[Event ';
const QUESTION_START = '[Question for you';

/** A heading field is one line without `]`, so every heading closes at its own bracket. */
function headingField(text: string | undefined): string {
  return (text ?? '').replace(/[\]\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** [Message|Reply|Broadcast|Interrupt from <sender>[ · <summary>]] followed by LF and the verbatim body. */
export function formatPeerEnvelope(input: {kind: PeerKind; from: string; summary?: string | undefined}, body: string): string {
  const summary = headingField(input.summary);
  return '[' + peerLabels[input.kind] + ' from ' + input.from + (summary ? ' · ' + summary : '') + ']\n' + body;
}

/** The optional [Question for you. …] instruction line preceding the body of an ask. */
export function formatQuestionEnvelope(from: string, body: string): string {
  return QUESTION_START + '. Answer with SendMessage type "reply" to ' + from + ' once you can, and before you finish.]\n' + body;
}

/** Tool recovery can leave orphan XML in the final answer. Keep examples in code fences and the raw ledger intact. */
export function reportText(text: string): string {
  if (!/<\/?(?:parameter|invoke|function_calls|tool_call)\b/i.test(text)) return text;
  let fence = '';
  const cleaned = text.split(/\r?\n/).filter(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      return true;
    }
    return fence || !/^\s*(?:<\/?(?:parameter|invoke|function_calls|tool_call)(?:\s+name=["'][^"']+["'])?\s*>\s*)+$/i.test(line);
  }).join('\n');
  return cleaned.trimEnd() || 'No report text was provided.';
}

/** [Report from <sender>[ · <task title>]] followed by LF and the verbatim report. */
export function formatReportEnvelope(input: {from: string; title: string; body: string}): string {
  const title = headingField(input.title);
  return '[Report from ' + input.from + (title ? ' · ' + title : '') + ']\n' + input.body;
}

interface EventHeader {
  readonly id: string;
  readonly kind: string;
  readonly source: string;
  readonly sourceActivityId?: string | undefined;
  readonly rootActivityId?: string | undefined;
}

/** [Event <id>; <kind>; source <sender>; activity <id>; root <id>] with unspecified missing IDs. */
export function formatEventHeader(event: EventHeader): string {
  return EVENT_START + event.id + '; ' + event.kind + '; source ' + event.source +
    '; activity ' + (event.sourceActivityId ?? 'unspecified') + '; root ' + (event.rootActivityId ?? 'unspecified') + ']';
}

function peerStart(text: string, ignoreCase = false) {
  const match = PEER_START.exec(text);
  if (!match) return undefined;
  const kind = match[1]!.toLowerCase() as keyof typeof peerLabels;
  return ignoreCase || match[0] === '[' + peerLabels[kind] + ' from ' ? {kind, end: match[0].length} : undefined;
}

function peerHeader(text: string) {
  const prefix = peerStart(text);
  if (!prefix) return undefined;
  const fields = /^([^\]·]+?)(?:(\s·\s)([^\]]*))?\]/u.exec(text.slice(prefix.end));
  if (!fields || fields[2] !== undefined && fields[2] !== ' · ') return undefined;
  return {kind: prefix.kind, end: prefix.end + fields[0].length, from: fields[1]!.trim().toLowerCase(), summary: fields[3]};
}

/** Recognizes the raw marker even if the rest of the wake cannot be split into events. */
export function isWakeBatch(text: string): boolean {
  return text.startsWith(EVENT_START);
}

function eventFrame(text: string) {
  if (!isWakeBatch(text)) return undefined;
  const frame = /^([^\]\n]*)\]/u.exec(text.slice(EVENT_START.length));
  return frame ? {fields: frame[1]!, end: EVENT_START.length + frame[0].length} : undefined;
}

/** A whole event line has id and kind fields and a nonblank source token. Activity and root are optional. */
export function parseEventHeader(line: string): EventHeader | undefined {
  const frame = eventFrame(line);
  if (!frame || line.slice(frame.end).trim()) return undefined;
  const fields = /^([^;]*);\s*([^;]*);\s*source\s+([^;\s]+)([\s\S]*)$/u.exec(frame.fields);
  if (!fields) return undefined;
  const context = /^; activity ([^;]*); root ([^;]*)$/u.exec(fields[4]!);
  return {id: fields[1]!, kind: fields[2]!.trim(), source: fields[3]!,
    ...(context && context[1] !== 'unspecified' ? {sourceActivityId: context[1]} : {}),
    ...(context && context[2] !== 'unspecified' ? {rootActivityId: context[2]} : {})};
}

/** Splits at whole event lines and drops the runtime lead-in before the first event. */
export function splitEvents(text: string): string[] {
  const events: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (parseEventHeader(line)) events.push(line);
    else if (events.length) events[events.length - 1] += '\n' + line;
  }
  return events.map(event => event.trim());
}

function afterHeadingLine(text: string, end: number): string | undefined {
  const tail = text.slice(end);
  const boundary = /^[ \t]*(?:\r?\n|$)/u.exec(tail);
  return boundary ? tail.slice(boundary[0].length) : undefined;
}

/** Strips a leading bracketed event line even if its fields are not a batch event. */
export function stripEventHeader(text: string): string {
  const frame = eventFrame(text);
  return frame ? afterHeadingLine(text, frame.end) ?? text : text;
}

/** The `[Question for you. …]` line `formatQuestionEnvelope()` writes; every reader recognizes exactly this form. */
function questionHeading(text: string) {
  if (!text.startsWith(QUESTION_START + '.')) return undefined;
  const fields = /^[^\]\n]*\]/u.exec(text.slice(QUESTION_START.length));
  return fields ? {end: QUESTION_START.length + fields[0].length} : undefined;
}

export interface PeerEnvelope {
  readonly from?: string;
  readonly summary?: string;
  readonly broadcast: boolean;
  readonly ask: boolean;
  readonly reply?: true;
  readonly interrupt: boolean;
  readonly report: boolean;
  readonly body: string;
}

/** The transcript accepts whole peer and report headings, and one question line. */
export function parsePeerEnvelope(text: string): PeerEnvelope {
  let rest = stripEventHeader(text.trimStart());
  const candidate = peerHeader(rest);
  const afterPeer = candidate ? afterHeadingLine(rest, candidate.end) : undefined;
  const header = afterPeer === undefined ? undefined : candidate;
  rest = afterPeer ?? rest;
  const question = header?.kind === 'reply' ? undefined : questionHeading(rest);
  const afterQuestion = question ? afterHeadingLine(rest, question.end) : undefined;
  rest = afterQuestion ?? rest;
  const report = header?.kind === 'report';
  const summary = header?.summary?.trim();
  const body = rest.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  return {
    ...(header?.from ? {from: header.from} : {}), ...(summary ? {summary} : {}),
    ...(header?.kind === 'reply' ? {reply: true} : {}),
    broadcast: header?.kind === 'broadcast', ask: afterQuestion !== undefined, interrupt: header?.kind === 'interrupt',
    report, body: report ? reportText(body) : body,
  };
}

/** The team feed reads Message, Reply, Broadcast and Interrupt lines. A help event without a peer heading can start with a title. */
export function parseTeamEnvelope(text: string): {from?: string; title?: string; body: string} {
  const lines = text.split('\n');
  const event = parseEventHeader(lines[0] ?? '');
  if (event) lines.shift();
  let from = event?.source.toLowerCase(), title: string | undefined;
  const line = lines[0] ?? '';
  const header = peerHeader(line);
  const hasPeer = header !== undefined && header.kind !== 'report' && !line.slice(header.end).trim();
  if (hasPeer) {lines.shift(); from = header.from; title = header.summary?.trim() || undefined;}
  while (lines.length && !(hasPeer && header.kind === 'reply')) {
    const first = lines[0]!.trim(), question = questionHeading(first);
    if (!question || first.slice(question.end)) break;
    lines.shift();
  }
  if (event?.kind === 'help' && !hasPeer && lines.length > 1) title = lines.shift()!.trim() || undefined;
  return {...(from ? {from} : {}), ...(title ? {title} : {}), body: lines.join('\n').trim()};
}

/** A reply can quote a question. Other wakes use the team feed and can carry a question after a title. */
export function parseWakeEnvelope(text: string): PeerEnvelope {
  const peer = parsePeerEnvelope(text);
  if (peer.reply) return peer;
  const {from, title, body} = parseTeamEnvelope(text);
  return {...(from ? {from} : {}), ...(title ? {summary: title} : {}), broadcast: false, interrupt: false,
    report: false, ask: text.split('\n').some(line => questionHeading(line.trim()) !== undefined), body};
}

/** A passive inform's heading can share its line with the body. Reports are handled separately. */
export function parseInformEnvelope(text: string): {from?: string; title?: string; body: string} {
  const rest = text.trimStart(), candidate = peerHeader(rest);
  const header = candidate?.kind === 'report' ? undefined : candidate;
  const body = header ? rest.slice(header.end).replace(/^[ \t]*\r?\n?/u, '') : rest;
  const question = header?.kind === 'reply' ? undefined : questionHeading(body), title = header?.summary?.trim();
  return {...(header ? {from: header.from} : {}), ...(title ? {title} : {}), body: (question ? body.slice(question.end) : body).trim()};
}

/** Titles come from a Message, Reply or Broadcast heading at the exact start of the input. */
export function peerEnvelopeSummary(text: string): string | undefined {
  const header = peerHeader(text);
  return header?.kind === 'message' || header?.kind === 'reply' || header?.kind === 'broadcast' ? header.summary?.trim() || undefined : undefined;
}

/** The team feed skips any input starting with the report marker, even an incomplete heading. */
export function isReportEnvelope(text: string): boolean {
  return peerStart(text)?.kind === 'report';
}

/** Result candidates can echo a Goal line or a case-insensitive Message or Interrupt prefix. */
export function isEchoedEnvelope(text: string): boolean {
  if (/^\s*Goal:\s/.test(text)) return true;
  const kind = peerStart(text.trimStart().replace(/^Goal:\s*/i, ''), true)?.kind;
  return kind === 'message' || kind === 'reply' || kind === 'interrupt';
}
