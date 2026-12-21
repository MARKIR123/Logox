/** Stable keys shared by timeline rows, interactions and layout caches. */
const MORE = '-more';
const INTENT = '-intent';
const FAULT = '-fault';
const IMAGE = '-image';
const TURN_HEADER = '-who';
const JOB = '-job-';
const COPY = ':copy:';
const PEER_BODY = '-body';
const MESSAGE_HEADER = ':header';

export const intentHeadingId = (id: string): string => id + INTENT;
export const expanderId = (id: string): string => id + MORE;
/** The fault corner's body expander is expanderId(faultFoldId(id)). */
export const faultFoldId = (id: string): string => id + FAULT;
export const imageFoldId = (id: string): string => id + IMAGE;
export const synopsisFoldId = (id: string): string => id + '-synopsis';
export const replyFoldId = (id: string): string => id + '-reply';
export const resultId = (id: string): string => id + '-result';
export const healedNoticeFoldId = (id: string): string => id + '-heal';
export const outageGroupFoldId = (provider: string): string => 'outage-group-' + provider;
export const toolGroupFoldId = (id: string): string => id + '-group';
export const toolRunFoldId = (id: string): string => id + '-run';
export const turnHeaderId = (id: string): string => id + TURN_HEADER;
export const speakerHeaderId = (id: string): string => id + '-speaker';
export const peerBodyId = (id: string): string => id + PEER_BODY;
export const messageHeaderId = (id: string): string => id + MESSAGE_HEADER;
export const jobFoldId = (id: string, index: number): string => id + JOB + index;
export const scriptCodeId = (id: string): string => jobFoldId(id, 0);
export const scriptOutputId = (id: string): string => resultId(scriptCodeId(id));
export const scriptChildId = (id: string, index: number): string => jobFoldId(id, index + 1);
/** Only a child's own header is addressable, not a group, a code section or a worker. */
export function scriptChildAt(id: string): {messageId: string; index: number} | undefined {
  const messageId = activityLookupId(id);
  if (messageId === id) return;
  const index = Number(id.slice(messageId.length + JOB.length)) - 1;
  if (index >= 0 && Number.isSafeInteger(index) && scriptChildId(messageId, index) === id) return {messageId, index};
}
export const peerBlockId = (id: string, index: number, count: number): string => count > 1 ? id + ':' + index : id;
export const copyTargetId = (id: string, offset: number): string => id + COPY + offset;
export const interactionOptionId = (id: string, index: number): string => id + '-option-' + index;
export const cardRowId = (id: string, part: 'top' | 'bottom' | 'status' | 'task'): string => id + '-' + part;

/** A notice uses its own row ID as the fold key. */
export const noticeFoldId = (id: string): string => id;

export const demoActorFoldId = (owner: string): string => 'main-' + owner;
export const demoQuestionFoldId = (owner: string): string => 'history-' + owner + '-question';
export const demoAnsweredFoldId = (id: string, kind: 'permission' | 'question'): string => kind + '-done-' + id;
export const demoDispatchFoldId = (id: string | number): string => 'dispatch-' + id;
export const demoEditFoldId = (id: string | number): string => 'techne-edit-' + id;
export const demoReadFoldId = (index: number): string => 'aletheia-read-' + index;
export const demoSampleFoldIds = {
  thinking: 'main-thinking',
  tool: 'main-tool',
  aletheiaReads: 'main-aletheia-reads',
  memory: 'main-memory',
} as const;

export const isFaultFold = (id: string): boolean => id.endsWith(FAULT);
export const isJobFoldFor = (foldId: string, id: string): boolean => foldId.startsWith(id + JOB);
export const isCopyTargetFor = (targetId: string, id: string): boolean => targetId.startsWith(id + COPY);
export const isFoldRow = (rowId: string, id: string): boolean => rowId.startsWith(id);

export function turnMessageId(id: string): string {
  return id.endsWith(TURN_HEADER) ? id.slice(0, -TURN_HEADER.length) : id;
}

/** Remove one nested suffix before looking up the owning activity or message. */
export function activityLookupId(id: string): string {
  const job = /-job-\d+(?:-|$)/.exec(id);
  if (job) return id.slice(0, job.index);
  const suffix = [MORE, IMAGE, INTENT].find(part => id.endsWith(part));
  return suffix ? id.slice(0, -suffix.length) : id;
}

/** Deduplicate the known row variants when counting unseen messages. */
export function unseenMessageId(id: string): string {
  const suffix = [TURN_HEADER, PEER_BODY, MORE, MESSAGE_HEADER, INTENT].find(part => id.endsWith(part));
  return suffix ? id.slice(0, -suffix.length) : id;
}
