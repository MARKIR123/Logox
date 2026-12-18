import type {Message} from '../../runtime/contracts.js';
import {expanderId} from '../../tui/timeline/fold-id.js';
import {isFailureNotice, pushNoticeRow} from '../../tui/timeline/notice-row.js';
import type {FrameWrap, RowBuilder} from '../../tui/timeline/scene.js';
import {resultText} from '../../tui/timeline/tool-card.js';
import {shellJobStatus} from './UI.js';

// A late result changes an earlier row, even across a settled round boundary. Give that
// launch a new projection identity only when its ordered observations actually change.
const projected = new WeakMap<Message, {row: Message; receipts: readonly Message[]}>();

export function shellReceiptLaunch(message: Message, launches: ReadonlyMap<string, Message>) {
  const {step, notice} = message;
  const event = notice?.kind === 'shell' ? notice : undefined;
  const query = step?.call?.name === 'ShellJob' && step.state === 'completed';
  const key = event?.launchId ?? (query ? step?.facts?.launchId : undefined);
  const launch = key ? launches.get(key) : undefined;
  if (launch && launch.ownerId === message.ownerId && launch.sessionId === message.sessionId &&
      launch.step?.facts?.command?.jobId === (event?.jobId ?? step?.facts?.command?.jobId)) return launch;
}

/** Only move completed observations to a visible launch. A job number alone is reused after restart.
 * Never hide one actor's delivery behind a different actor's folded card. */
export function pairShellReceipts(messages: Message[]) {
  const launches = new Map<string, Message>();
  const shellReceipts = new Map<string, Message[]>();
  const attached = new Set<Message>();
  for (const message of messages) {
    const {step} = message;
    const job = step?.facts?.command?.jobId;
    if (step?.call?.name === 'Shell' && job) {
      launches.set(step.call.id, message);
      continue;
    }
    const launch = shellReceiptLaunch(message, launches);
    if (!launch) continue;
    const list = shellReceipts.get(launch.id) ?? [];
    list.push(message);
    shellReceipts.set(launch.id, list);
    attached.add(message);
  }
  if (!attached.size) return {visible: messages, shellReceipts};
  const visible = messages.filter(message => !attached.has(message)).map(message => {
    const receipts = shellReceipts.get(message.id);
    if (!receipts) return message;
    const prior = projected.get(message);
    if (prior && prior.receipts.length === receipts.length && receipts.every((item, index) => item === prior.receipts[index])) return prior.row;
    const row = {...message};
    projected.set(message, {row, receipts});
    return row;
  });
  return {visible, shellReceipts};
}

export function pushShellReceipt(builder: RowBuilder, message: Message, rail: string, frame: FrameWrap | undefined, open: (id: string) => boolean) {
  const {notice, id} = message;
  const fact = message.step?.facts?.command;
  const label = notice ? notice.label.replace(/^Shell · /, '') : fact?.jobId + ' · ' + shellJobStatus(fact).text;
  const failed = notice ? isFailureNotice(label) : fact?.state === 'exited' && Boolean(fact.exitCode);
  pushNoticeRow(builder, {id, label, rail, frame, shell: true, attached: true, text: notice ? message.text : resultText(message),
    expanded: open(id), bodyExpanded: open(expanderId(id)), tone: failed ? 'error' : undefined});
}
