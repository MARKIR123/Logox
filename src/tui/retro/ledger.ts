/**
 * The ledger of a task: what a card says under its title, one row a turn, in the order it happened. A round of work ends in one row
 * (`Worked for 4m 12s · 10:18 · <title of its report>`), sent-back work opens the next round (`Logox · 10:21 · <what it says>`), and the last row is what is going on now.
 * A folded card shows the turns alone, without the talk in between; an open one shows every row with its text below it.
 * A fact nobody recorded is left out: no duration without both times (a restored task can hold one time twice), no link without a message.
 */
import {isFinished} from '../../runtime/activity-status.js';
import type {Activity} from '../../runtime/contracts.js';
import {formatElapsed, formatFinishTime} from '../appearance/animation.js';
import type {ExchangeKind, RecordedExchange} from '../timeline/exchanges.js';

export type LedgerTone = 'attention' | 'warning' | 'error';
export interface LedgerRow {
  /** The message it came from, so a `Received` row or a link can lead to it. */
  readonly id: string;
  /** An actor id, or a name from outside the ensemble. */
  readonly who: string;
  /** What happened and when; empty for a message without a time. The card puts the name in front when somebody else than its member speaks. */
  readonly label: string;
  /** A turn of the task: hangs on a corner and shows in the folded card too. */
  readonly turn: boolean;
  /** The end of the row: the report's title, or one line of the text. With a `body` it is a link that opens the card at this row. */
  readonly gist?: string;
  /** The gist is a title of its own, so the open row keeps it; an excerpt would only repeat the text below. */
  readonly titled?: boolean;
  readonly body?: string;
  readonly tone?: LedgerTone;
  /** Being worked on right now: the light passes over it. */
  readonly live?: boolean;
  /** What was handed over: the one text of a round with a background. */
  readonly result?: boolean;
  /** When it happened, to put the work done in between in its place. */
  readonly at?: number;
}
export type Round = Pick<Activity, 'activityId' | 'status' | 'startedAt' | 'finishedAt'> & {readonly detail?: string | undefined};
export interface LedgerFacts {
  /** Who does the work. */
  readonly with: string;
  /** The task's own name: a report that only repeats it is called by its first sentence. */
  readonly title?: string;
  readonly rounds: readonly Round[];
  readonly exchanges: readonly RecordedExchange[];
  /** What is going on now, unless the last round has ended. */
  readonly now?: {readonly label: string; readonly gist?: string; readonly tone?: LedgerTone; readonly live?: boolean};
  /** Replies are what was asked for: a question sent outside has no rounds of its own. */
  readonly outside?: boolean;
}

/** `10:14`; a message from another day keeps only the time, a card has no room for the date. */
export const clock = (time: number | undefined): string => time ? formatFinishTime(time).slice(-5) : '';
const joined = (...parts: readonly string[]): string => parts.filter(Boolean).join(' · ');
const SAID: Readonly<Record<ExchangeKind, string>> = {ask: 'Question', reply: 'Reply', inform: '', report: 'Report', rework: 'Sent again', failure: 'Failed'};
export const failureReason = (detail: string | undefined): string => (detail ?? '').replace(/^Failure reason:\s*/i, '').trim();
/** Markdown marks at the start of a line say nothing in a row of plain text. */
const firstLine = (text: string): string => (text.split('\n').find(line => /[\p{L}\p{N}]/u.test(line)) ?? text).replace(/^[\s#>*-]+/, '').replace(/\*\*|`/g, '').trim();
const titleOf = (report: RecordedExchange, task: string | undefined): Pick<LedgerRow, 'gist' | 'titled'> =>
  report.title && report.title !== task ? {gist: report.title, titled: true} : {gist: firstLine(report.text)};

function outcome(round: Round, facts: LedgerFacts, report: RecordedExchange | undefined): LedgerRow {
  const {startedAt, finishedAt, status} = round, time = startedAt !== undefined && finishedAt !== undefined && finishedAt > startedAt ? formatElapsed(finishedAt - startedAt, 'spaced') : '';
  const what = status === 'failed' ? time ? 'Failed after ' + time : 'Failed' : status === 'cancelled' ? time ? 'Stopped after ' + time : 'Stopped' : time ? 'Worked for ' + time : 'Done';
  const reason = status === 'failed' ? failureReason(round.detail) : '', body = report?.text ?? reason;
  return {id: report?.id ?? round.activityId + '-outcome', who: facts.with, turn: true, label: joined(what, clock(finishedAt)),
    ...(report ? titleOf(report, facts.title) : reason ? {gist: firstLine(reason)} : {}), ...(body ? {body} : {}), ...(report ? {result: true} : {}), ...(finishedAt ?? report?.time ? {at: (finishedAt ?? report?.time)!} : {}), ...(status === 'failed' ? {tone: 'error' as const} : {})};
}

export function taskLedger(facts: LedgerFacts): LedgerRow[] {
  const {rounds, exchanges, now} = facts, rows: LedgerRow[] = [], reports = new Map<string, RecordedExchange>();
  for (const item of exchanges) if (item.kind === 'report' && item.task && !reports.has(item.task)) reports.set(item.task, item);
  let settled = 0;
  /** The ends of the rounds before `until`, each once and in order. */
  const settle = (until: number) => {
    for (; settled < until; settled++) {
      const round = rounds[settled]!;
      if (isFinished(round.status)) rows.push(outcome(round, facts, reports.get(round.activityId)));
    }
  };
  for (const item of exchanges) {
    const round = item.task ? rounds.findIndex(entry => entry.activityId === item.task) : -1;
    if (item.kind === 'report' && round >= 0 && reports.get(item.task!) === item) {settle(round + 1); continue;}
    if (item.kind === 'rework' && round >= 0) settle(round);
    const turn = item.kind === 'rework' || item.kind === 'report' || item.kind === 'failure' || item.open === true || facts.outside === true && item.kind === 'reply';
    // Somebody else is named in front, which says enough; the member's own words need their kind.
    const kind = item.kind === 'inform' || item.from !== facts.with && item.kind !== 'ask' && item.kind !== 'failure' ? '' : SAID[item.kind];
    rows.push({id: item.id, who: item.from, turn, label: joined(kind, clock(item.time)), body: item.text, ...(item.kind === 'report' ? titleOf(item, facts.title) : {gist: firstLine(item.text)}),
      ...(item.kind === 'report' || facts.outside && item.kind === 'reply' ? {result: true} : {}), ...(item.time ? {at: item.time} : {}), ...(item.kind === 'failure' ? {tone: 'error' as const} : {})});
  }
  settle(rounds.length);
  const last = rounds.at(-1);
  if (now) rows.push({id: (last?.activityId ?? facts.with) + '-now', who: facts.with, turn: true, ...now});
  return rows;
}
