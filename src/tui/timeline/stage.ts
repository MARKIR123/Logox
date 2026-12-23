import {RowDocument, type TimelineBlock} from './row-document.js';
import {expanderId, faultFoldId, healedNoticeFoldId, imageFoldId, isCopyTargetFor, isJobFoldFor, jobFoldId,
  noticeFoldId, outageGroupFoldId, replyFoldId, resultId, synopsisFoldId, intentHeadingId, turnHeaderId} from './fold-id.js';
import {activityLineage} from '../../runtime/activities.js';
import {actorAttempts, taskRounds, isFinished, isOpen, isQueuedOrPaused, isUnfinished, isUnsuccessful, isWorking} from '../../runtime/activity-status.js';
import {performance} from 'node:perf_hooks';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import {perf} from '../../runtime/perf.js';
import {changedIndices, messageFrame, type MessageFrame} from '../../runtime/message-frame.js';
import {type Interaction, type Message, type RuntimeSnapshot, type Step} from '../../runtime/contracts.js';
import {hiddenOutageNotices, isOutageWake} from '../../runtime/outage.js';
import type {RetryNotice} from '../../runtime/retry-notice.js';
import {assignmentBlock, assignmentMeta, dispatchTags, dispatchFacts, dispatchTitle} from './actor-dispatch.js';
import {isTimelineMessage, receiptId} from '../../runtime/system-events.js';
import {choiceStyle, type QuestionDraft} from '../interactions/choice-style.js';
import {ownerColor, ownerHeader, type ActorStyles} from '../appearance/actor-style.js';
import {isFailureNotice, pushNoticeRow, systemNoticeLabel} from './notice-row.js';
import {pairShellReceipts, pushShellReceipt, shellReceiptLaunch} from '../../tools/ShellJobTool/receipts.js';
import {pushApproval} from '../interactions/approval-stage.js';
import {palette} from '../appearance/theme.js';
import {formatElapsed, formatFinishTime} from '../appearance/animation.js';
import {cast} from '../../actors/ensemble.js';
import {appendAnamnesisCard, compactParagraphs, createBuilder, toolMark, insetFrame, patchRow, resolveRailColor, type FrameWrap, type RowBuilder, type SceneAction, type SceneRow, type SceneSegment, type TurnActivity} from './scene.js';
import {isCancellableStep, pushExpander, TOOL_BODY_LINES} from './tool-card.js';
import {expandedTint, faintColor, windowAccent} from '../appearance/colors.js';
import wrapAnsi from 'wrap-ansi';
import {getToolUI, isVisibleToolMessage} from '../../tools/ui-registry.js';
import {resultParts} from '../../tools/orchestration/ActorTool/UI.js';
import {pairSendMessages, sendBoundary} from '../../tools/coordination/SendMessageTool/pairing.js';
import {messageToolCall, renderDefaultTool} from './tool-ui.js';
import {clipLine, displayWidth as stringWidth, safeText} from '../terminal/text.js';
import {type ScrollerIndex, type ScrollerRound} from './scroller-geometry.js';
import {inputKind} from '../../runtime/provenance.js';
import {parseEventHeader} from '../../runtime/envelope.js';
import {summaryHeading, thinkingRequests, type ThinkingRequest} from './thinking-groups.js';
import {estimateText} from '../../context/budget.js';
import {stepElapsed} from '../../runtime/steps.js';
import {activeThemeFamily, themeRevision} from '../../config/theme-palette.js';
import {projectExchanges, type ExchangeProjection} from './exchanges.js';
import {drawRoundFooter, pushSynopsis, timelineLook} from './look.js';
import {imageRevision} from '../terminal/image-source.js';
import {pushImageProse} from './image-links.js';
import {pushCornerFault, pushCornerText} from './corner-row.js';
import {pushPeerMessage, pushReplyReferences} from './peer-message.js';
import {reportReceipt} from './report-receipt.js';
import {isDelivery, speakerBlocks} from './speaker-blocks.js';
import {uiSettings} from '../../config/ui-settings.js';
import {userLabelRevision} from '../../config/user-profile.js';
import {groupTimeline, type EditRun, type ToolGroup} from './tool-groups.js';
import {draftingLabel, liveStatus, reconnectLabel, type LiveStatus} from './live-status.js';

import {renderEditRun} from '../../tools/EditTool/UI.js';
import {pushToolGroupCard} from './group-row.js';
import {parseSynopsis, visibleWhileStreaming} from '../../context/synopsis.js';
import type {ActorActivityContext} from '../../tools/orchestration/ActorTool/UI.js';
import {parseAssignmentForDisplay} from '../../tools/orchestration/ActorTool/brief.js';

/** Opens each thought in a thinking body (Claude Code's thinking marker); continuation rows hang under the text. */
const THOUGHT_MARK = '∴ ';
interface ThinkingEntry {readonly item: Message; readonly request: ThinkingRequest}

export interface StageControls {readonly projectRoot?: string; readonly stopping?: ReadonlySet<string>; readonly focusedStop?: string; readonly hoveredStop?: string; readonly focusedQuestionId?: string; readonly activeShortcutsId?: string; /** Pending approvals open as a sheet over the composer; their rows here are one line each. */ readonly approvalsAway?: boolean;
  /** Overrides the `Tool output` setting for this build (the /theme sample always shows its tool rows). */
  readonly toolOutput?: 'concise' | 'verbose'}

const statuses: Record<string, string> = {
  queued: 'Queued', running: 'Running', waiting_input: 'Awaiting answer', completed: 'Completed',
  failed: 'Failed', cancelled: 'Stopped', paused: 'Paused',
};
type ActorActivity = RuntimeSnapshot['activities'][number];
function isTimelineError(message: Message): boolean {
  return message.role === 'system' && !message.activityId && message.systemPresentation === 'timeline' &&
    (message.systemEventKind === 'command_error' || message.systemEventKind === 'model_error');
}
/** The live subtitle of a running card with no temporary state; undefined otherwise. Only a folded card carries it: an open card shows its tool rows, and an actor's own window never summarizes itself. */
function activityLive(activity: RuntimeSnapshot['activities'][number], activityMessages: readonly Message[] | undefined, override: string | undefined, folded: boolean, cwd?: string): LiveStatus | undefined {
  return folded && activity.status === 'running' && !override ? liveStatus(activityMessages ?? [], cwd) : undefined;
}
function activityStatus(activity: RuntimeSnapshot['activities'][number], pendingPermission = false): string {
  if (pendingPermission && isWorking(activity.status)) return 'Awaiting approval';
  if (activity.status === 'queued' && activity.stage.startsWith('Waiting on ')) return activity.stage;
  return activity.status === 'running' && ['Resuming', 'Adjusting'].includes(activity.stage)
    ? activity.stage : activity.stage === 'History' ? 'History' : statuses[activity.status] ?? activity.status;
}
// Runtime messages are immutable; streaming replaces only the changed message.
// Weak ownership releases old streams/history; keep at most two layouts per message on resize.
const messageLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const toolGroupLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const settledActorRows = new WeakMap<ActorActivity, {
  roles: ActorStyles; key: string; rows: readonly SceneRow[];
  attempts: readonly ActorActivity[]; transcripts: readonly (readonly Message[] | undefined)[];
}>();
const actorCardLayouts = new WeakMap<ActorActivity, Map<string, readonly SceneRow[]>>();
const roundHeaderLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const roundFooterLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const inputLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
// Like Claude Code's Messages grouping useMemo, semantic projection depends on
// immutable messages/activity state, never on viewport, hover or fold state.
const projections = new WeakMap<RuntimeSnapshot, Map<string, StageProjection>>();
const lastProjections = new Map<string, {snapshot: RuntimeSnapshot; projection: StageProjection}>();
const MAX_LAST_PROJECTIONS = 16;

interface TailRound {
  readonly index: number;
  readonly startRawIdx: number;
  endRawIdx: number;
  readonly headerMessageId: string;
  readonly prompt: string;
  synopsis?: string;
  synopsisSources?: Message[];
  startAt: number;
  endAt: number;
  footerDurationMs?: number;
  finishedAt?: number;
  stepElapsedMs: number;
  readonly activityIds: Set<string>;
}
interface Round {
  readonly who: string; readonly id: string; readonly firstMessage: Message; readonly since: number;
  readonly thinking: Message[]; readonly messages: Message[]; readonly actors: Map<string, RuntimeSnapshot['activities'][number]>;
}

interface RoundCheckpoint {
  readonly splitIdx: number;
  readonly rows: readonly SceneRow[];
  readonly speaker: ReturnType<ReturnType<typeof speakerBlocks>['checkpoint']>;
  readonly round: Round;
  readonly tail: TailRound;
  readonly lastUserTime: number | undefined;
}

function copyRound(r: Round): Round {
  return {...r, messages: r.messages.slice(), thinking: r.thinking.slice(), actors: new Map(r.actors)};
}

// Collapsed one-line controls reserve their fold mark. Repaint just that row
// on hover or a live card update. Nested controls still need their parent layout.
type LocalCard = {message: Message; group?: ToolGroup};
const localCards = new WeakMap<SceneRow, LocalCard>();
type LiveState = ReadonlyMap<Message, string>;

interface StagePrefixCheckpoint {
  readonly prefixLiveCardState: LiveState;
  readonly prefixHarvestSig: string;
  readonly localRows: ReadonlyMap<string, number>;
  readonly splitIdx: number;
  readonly rows: readonly SceneRow[];
  readonly seen: ReadonlySet<string>;
  readonly emittedFooters: ReadonlySet<string>;
  readonly notesPlaced: number;
  readonly prefixActivities: ReadonlyMap<string, ActorActivity>;
  readonly layoutHoverIds: ReadonlySet<string>;
  readonly foldIds: ReadonlySet<string>;
  readonly settledRounds: readonly ScrollerRound[];
}
const scrollerIndices = new WeakMap<readonly SceneRow[] | RowDocument, ScrollerIndex>();
/** Returns the O(rounds) scroller index built alongside `buildStageRows()` for `rows`, if available. */
export function stageScrollerIndex(rows: readonly SceneRow[] | RowDocument): ScrollerIndex | undefined {
  return scrollerIndices.get(rows);
}
interface StageCacheEntry {
  readonly snapshot: RuntimeSnapshot;
  readonly projection: StageProjection;
  readonly width: number;
  readonly rev: string;
  readonly thinkingDisplay: string;
  readonly roles: ActorStyles;
  readonly folds: Readonly<Record<string, boolean>>;
  readonly hovered: string | null;
  readonly liveCardState: LiveState;
  readonly interactionKey: string;
  readonly continuation?: RoundCheckpoint;
  readonly groupedOutageCount: number;
  readonly notesCount: number;
  readonly rows: readonly SceneRow[];
  readonly layoutHoverIds: ReadonlySet<string>;
  readonly checkpoint?: StagePrefixCheckpoint;
}

// A checkpoint owns a complete prefix. An active frame only indexes its tail.
// Never link checkpoints through previous frames.
function indexRows(rows: readonly SceneRow[], start: number, prefix?: StagePrefixCheckpoint) {
  const layoutHoverIds = new Set(prefix?.layoutHoverIds), foldIds = new Set(prefix?.foldIds);
  const localRows = new Map(prefix?.localRows);
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!;
    const local = row.hover && localCards.has(row) ? row.hover.foldId : undefined;
    if (local) localRows.set(local, i);
    else if (row.hover) layoutHoverIds.add(row.hover.foldId);
    // Fixed step headers still use the hovered message ID for title colour and shimmer.
    else if (row.animation?.step) layoutHoverIds.add(row.messageId);
    if (row.action?.foldId) {
      foldIds.add(row.action.foldId);
    }
    // Several independent controls can share a single line. Ignore inherited
    // click-only tint and keep the same left-to-right order as the hit list.
    if (row.hits) for (const hit of row.hits) {
      if (hit.clickOnly || hit.action.kind !== 'toggle_fold' || !hit.action.foldId) continue;
      if (hit.action.foldId !== local) layoutHoverIds.add(hit.action.foldId);
      foldIds.add(hit.action.foldId);
    }
  }
  return {layoutHoverIds, foldIds, localRows};
}

const foldIndices = new WeakMap<readonly SceneRow[], {prefix?: ReadonlySet<string>; tail: ReadonlySet<string>; ordered?: readonly string[]}>();
/** The exact order of the rendered cards. Only navigation needs a flat list. */
export function stageFoldIds(rows: readonly SceneRow[]): readonly string[] {
  let index = foldIndices.get(rows);
  if (!index) {
    index = {tail: indexRows(rows, 0).foldIds};
    foldIndices.set(rows, index);
  }
  if (!index.ordered) {
    const ids = index.prefix ? [...index.prefix] : [];
    for (const id of index.tail) if (!index.prefix?.has(id)) ids.push(id);
    index.ordered = ids;
  }
  return index.ordered;
}

/** Walk only as far as the next control. Nested cards use the same order as full layouts. */
export function stageFoldAt(rows: readonly SceneRow[] | RowDocument, selected: string | undefined, cursor: number, next = false): string | undefined {
  if (!(rows instanceof RowDocument)) {
    const ids = stageFoldIds(rows);
    const index = selected ? ids.indexOf(selected) : -1;
    return ids[((index < 0 ? cursor : index) + Number(next)) % ids.length];
  }
  const start = selected ? rows.blockFor(selected) : undefined;
  if (start !== undefined && selected) {
    const ids = stageFoldIds(rows.blockRows(start));
    const local = ids.indexOf(selected);
    if (local >= 0) {
      if (!next) return selected;
      if (ids[local + 1]) return ids[local + 1];
      for (let i = start + 1; i < rows.blocks.length; i++) {
        const id = stageFoldIds(rows.blockRows(i))[0];
        if (id) return id;
      }
      cursor = 0;
      next = false;
    }
  }
  const target = cursor + Number(next);
  const ids = new Set<string>();
  for (let i = 0; i < rows.blocks.length; i++) {
    for (const id of stageFoldIds(rows.blockRows(i))) {
      ids.add(id);
      if (ids.size > target) return id;
    }
  }
  return [...ids][target % ids.size];
}

function hoverUnchanged(prevHovered: string | null, nextHovered: string | null, layoutHoverIds: ReadonlySet<string>, prefix?: ReadonlySet<string>): boolean {
  if (prevHovered === nextHovered) return true;
  const outside = (id: string | null) => id === null || (!layoutHoverIds.has(id) && !prefix?.has(id));
  return outside(prevHovered) && outside(nextHovered);
}
const stageCache = new Map<string, StageCacheEntry[]>();
const MAX_STAGE_CACHE_KEYS = 8;
const MAX_STAGE_CACHE_ENTRIES = 4;

function shallowEqualBoolMap(a: Readonly<Record<string, boolean>>, b: Readonly<Record<string, boolean>>): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a), keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (a[k] !== b[k]) return false;
  }
  return true;
}


interface OutageGroupMember {
  readonly activity: ActorActivity;
  readonly attempt?: number;
  readonly max?: number;
  readonly reason?: string;
  readonly waitSeconds?: number;
}
interface OutageGroup {
  readonly id: string;
  readonly provider: string;
  readonly members: readonly OutageGroupMember[];
}

type RetryNoticeMessage = Message & {readonly networkNotice: RetryNotice};
const isRetryNotice = (message: Message): message is RetryNoticeMessage => message.role === 'system' && message.networkNotice?.kind === 'retry';

interface RetryBurst {
  readonly id: string;
  readonly anchorId: string;
  readonly activityId: string;
  readonly entries: readonly ThinkingEntry[];
  readonly notices: readonly RetryNoticeMessage[];
  readonly hasLater: boolean;
  readonly inActorCard: boolean;
}
interface SettledPrefix {
  readonly settledVersion: number;
  readonly raw: number;
  readonly splitIdx: number;
  readonly activityIds: ReadonlySet<string>;
  readonly messageIds: ReadonlySet<string>;
  readonly scriptCalls: ReadonlySet<string>;
  readonly sends: ReturnType<typeof sendBoundary>;
  readonly launches: ReadonlyMap<string, Message>;
  readonly checks: ReadonlySet<string>;
  readonly waits: ReadonlySet<string>;
  readonly roots: ReadonlySet<string>;
  /** Set with `exchanges`: a later message can still change a block or a pair in here. */
  readonly reopens?: (message: Message) => boolean;
  readonly activityTail: readonly ActorActivity[];
  readonly activityPositions: readonly number[];
  readonly liveCards: readonly Message[];
  readonly liveIndex: ReadonlyMap<Message, number>;
}
function pendingInteractions(snapshot: RuntimeSnapshot, sessionId: string, view: string): readonly Interaction[] {
  return snapshot.interactions.filter(request => request.status === 'pending' &&
    request.sessionId === sessionId && (isDirector(view) || request.ownerId === view));
}
function interactionTouchesPrefix(request: Interaction, prefix: SettledPrefix): boolean {
  return prefix.activityIds.has(request.activityId) || prefix.roots.has(request.activityId) ||
    prefix.messageIds.has(request.requestId) ||
    Boolean(request.kind === 'permission' && request.scriptCallId && prefix.scriptCalls.has(request.scriptCallId));
}
function prefixTouchedByInteractions(snapshot: RuntimeSnapshot, prefix: SettledPrefix): boolean {
  return snapshot.interactions.some(request => request.status === 'pending' && interactionTouchesPrefix(request, prefix));
}
let settledVersion = 0;
interface StageProjection {
  readonly settledPrefix?: SettledPrefix;
  /** Absolute index of messages[0]. The initial walk includes the settled rows. */
  readonly offset: number;
  readonly streamLast?: Message;
  /** Set when a card-only patch skipped updating top-level `messages`. */
  readonly staleMessages?: true;
  readonly liveIndex: ReadonlyMap<Message, number>;
  readonly messages: readonly Message[];
  /** A prefix checkpoint needs identity only. Never retain a chain of prior projections. */
  readonly identity: symbol;
  readonly liveCards: readonly Message[];
  readonly shellReceipts: ReadonlyMap<string, readonly Message[]>;
  readonly externalReplies: ReadonlyMap<string, readonly Message[]>;
  readonly staged: ReadonlyMap<string, readonly Message[]>;
  /** Flat overrides for streaming actor transcripts. Never point at an earlier projection. */
  readonly streamed?: ReadonlyMap<string, readonly Message[]>;
  readonly liveActivities: readonly ActorActivity[];
  readonly ungrouped: readonly ActorActivity[];
  readonly activities: ReadonlyMap<string, ActorActivity>;
  readonly actorsByRoot: ReadonlyMap<string, readonly ActorActivity[]>;
  readonly tags: ReadonlyMap<string, string>;
  readonly anamnesisNotes: readonly ActorActivity[];
  /** A companion's finished harvests by the activity they harvested: drawn as a corner under that activity's card (Director timeline only). */
  readonly harvestCorners: ReadonlyMap<string, readonly ActorActivity[]>;
  readonly lastMessage: ReadonlyMap<string, string>;
  readonly waiting: ReadonlySet<string>;
  readonly thinking: ReadonlyMap<string, ThinkingRequest>;
  readonly pairs: ReturnType<typeof pairSendMessages>;
  /** Incoming reply messages drawn under their ask card instead of as chat blocks. */
  readonly underAsk: ReadonlySet<string>;
  readonly retryNotices: ReadonlyMap<string, RetryNoticeMessage>;
  readonly retryBurstAt: ReadonlyMap<string, RetryBurst>;
  readonly absorbedFailures: ReadonlySet<string>;
  readonly supersededFailures: ReadonlySet<string>;
  /** The `◌ Recovered <what> after N retries` row of each closed, successful self-heal episode, by the message of the turn that worked (`Step.recovered`). */
  readonly healRows: ReadonlyMap<string, NonNullable<Step['recovered']>>;
  readonly groupedOutages: readonly OutageGroup[];
  readonly groupAt: ReadonlyMap<string, ToolGroup>;
  readonly absorbed: ReadonlySet<string>;
  readonly editRuns: ReadonlyMap<string, EditRun>;
  readonly editAbsorbed: ReadonlySet<string>;
  /** What each dispatch block says, only for a look that groups by dispatch (`look.ts`). */
  readonly exchanges?: ExchangeProjection;
  /** A false value means that only the inside of the actor card changed. */
  readonly patchedFrom?: {readonly base: symbol; readonly minChangedIndex: number; readonly cards?: ReadonlyMap<string, boolean>};
}
/**
 * Pairs retry notices with the interrupted request attempts they announced, suppresses stale retry notices from
 * terminal or recovered activities, and marks terminal retry failures whose unified `[Network]` row replaces the
 * separate `failure()` card. Unpaired live notices stay visible as their own lines.
 */
function retryAttachments(messages: readonly Message[], activities: ReadonlyMap<string, RuntimeSnapshot['activities'][number]>, view: string) {
  const attached = new Set<string>(), retryNotices = new Map<string, RetryNoticeMessage>(), burstNoticesByAttempt = new Map<string, RetryNoticeMessage[]>(), absorbedFailures = new Set<string>();
  const attemptsByActivity = new Map<string, Message[]>();
  if (!messages.some(message => message.step?.interrupted || isRetryNotice(message))) {
    return {attached, retryNotices, burstNoticesByAttempt, absorbedFailures, attempts: attemptsByActivity};
  }
  const attempts = new Map<string, {message: Message; index: number}[]>();
  const notices = new Map<string, {message: RetryNoticeMessage; index: number}[]>();
  const lastNonRetryIndex = new Map<string, number>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (!message.activityId) continue;
    if (isRetryNotice(message)) {
      const list = notices.get(message.activityId) ?? [];
      list.push({message, index}); notices.set(message.activityId, list);
      continue;
    }
    if (!message.droppedByAttempt && (message.kind === 'thinking' || message.kind === 'tool' || (message.role === 'assistant' && Boolean(message.text.trim())))) {
      lastNonRetryIndex.set(message.activityId, index);
    }
    if (message.kind === 'thinking' && message.step?.groupId !== undefined) {
      const list = attempts.get(message.activityId) ?? [];
      list.push({message, index}); attempts.set(message.activityId, list);
    }
  }
  const activityIds = new Set([...attempts.keys(), ...notices.keys()]);
  for (const activityId of activityIds) {
    const list = attempts.get(activityId) ?? [];
    const actNotices = notices.get(activityId) ?? [];
    const activity = activities.get(activityId);
    const interrupted = list.filter(item => item.message.step?.interrupted);
    if (interrupted.length > 0) {
      // Several notices can share one recorded attempt when earlier failures produced no ledger step.
      for (const {message: notice, index: nIdx} of actNotices) {
        attached.add(notice.id);
        let owner = interrupted.findLast(item => item.index < nIdx) ?? interrupted.find(item => item.index > nIdx) ?? interrupted.at(-1)!;
        // When a notice sits before a later interrupted attempt and after a non-interrupted attempt, bind it to the later interrupted attempt.
        const nextInterrupted = interrupted.find(item => item.index > nIdx);
        if (nextInterrupted && owner.index < nIdx && list.some(item => !item.message.step?.interrupted && item.index > owner.index && item.index < nIdx)) {
          owner = nextInterrupted;
        }
        retryNotices.set(owner.message.id, notice);
        const bucket = burstNoticesByAttempt.get(owner.message.id) ?? [];
        bucket.push(notice);
        burstNoticesByAttempt.set(owner.message.id, bucket);
      }
    } else if (actNotices.length > 0) {
      const terminal = Boolean(activity && isFinished(activity.status));
      const latestWork = lastNonRetryIndex.get(activityId) ?? -1;
      for (const {message: notice, index: nIdx} of actNotices) {
        // Later work and terminal activities hide stale retry notices.
        if (terminal || latestWork > nIdx) attached.add(notice.id);
      }
    }
    if (activity && activity.status === 'failed' && !isOutageWake(activity) &&
        (activity.kind !== 'actor' || !isDirector(view)) && list.at(-1)?.message.step?.interrupted) {
      absorbedFailures.add(activityId);
    }
  }
  for (const [activityId, list] of attempts) attemptsByActivity.set(activityId, list.map(item => item.message));
  return {attached, retryNotices, burstNoticesByAttempt, absorbedFailures, attempts: attemptsByActivity};
}
function indexGroups(items: ReturnType<typeof groupTimeline>, {groupAt, absorbed, editRuns, editAbsorbed}: {
  groupAt: Map<string, ToolGroup>; absorbed: Set<string>; editRuns: Map<string, EditRun>; editAbsorbed: Set<string>;
}) {
  for (const item of items) {
    if (item.type === 'group') {
      const anchor = item.headingMessage ?? item.messages[0]!;
      groupAt.set(anchor.id, item);
      for (const member of item.messages) if (member !== anchor) absorbed.add(member.id);
    } else if (item.type === 'edits') {
      editRuns.set(item.messages[0]!.id, item);
      for (const member of item.messages.slice(1)) editAbsorbed.add(member.id);
    }
  }
}

// Tool receipts can regroup their neighbors. Only reuse the other runs if
// visible prose or a user input separates them, with no actor card crossing.
function regroupTools(prev: StageProjection, messages: readonly Message[], first: number, last: number, verbose: boolean) {
  const boundary = (m: Message) => !m.kind && (m.role === 'user' || m.role === 'assistant');
  let start = first, end = last + 1;
  while (start > 0 && !boundary(messages[start - 1]!)) start--;
  while (end < messages.length && !boundary(messages[end]!)) end++;
  const run = messages.slice(start, end);
  const actor = (m: Message | undefined) => prev.activities.get(m?.activityId ?? '')?.kind === 'actor';
  if (actor(messages[start - 1]) || actor(messages[end]) || run.some(actor)) return;
  const groupAt = new Map(prev.groupAt), absorbed = new Set(prev.absorbed);
  const editRuns = new Map(prev.editRuns), editAbsorbed = new Set(prev.editAbsorbed);
  for (const {id} of run) {
    groupAt.delete(id); absorbed.delete(id);
    editRuns.delete(id); editAbsorbed.delete(id);
  }
  const ended = end < messages.length;
  const status = prev.activities.get(run.at(-1)?.activityId ?? '')?.status;
  const live = !ended && status !== undefined && isUnfinished(status);
  const groups = {groupAt, absorbed, editRuns, editAbsorbed};
  indexGroups(groupTimeline(run, {live, ended, verbose}), groups);
  return {groups, start};
}

/** Step message ids can change on restore. Only a recorded receipt and an explicit reply target identify a request. */
function externalRepliesFor(messages: readonly Message[]): ReadonlyMap<string, readonly Message[]> {
  const sends = new Map<string, string | null>(), replies = new Map<string, Message[]>();
  for (const {id, activityId, step} of messages) {
    if (!activityId || !step?.call || !step.facts?.outbound || !step.facts.pluginReceipt) continue;
    const {source, receipt} = step.facts.pluginReceipt;
    for (const token of [undefined, receiptId(receipt)]) {
      const key = JSON.stringify([source, activityId, step.call.id, token]);
      sends.set(key, sends.has(key) ? null : id);
    }
  }
  if (sends.size) for (const message of messages) {
    const report = message.externalReport;
    if (message.role !== 'system' || !report?.replyTo) continue;
    const id = sends.get(JSON.stringify([report.source, report.replyTo.activityId, report.replyTo.callId, report.replyTo.receiptId]));
    if (!id) continue;
    const list = replies.get(id);
    if (list) list.push(message); else replies.set(id, [message]);
  }
  return replies;
}

/** What shares one card: the attempts of a dispatch, and in a look that keeps a task in one block every later round of it too. */
const roundsOf = (activities: RuntimeSnapshot['activities']) => timelineLook().grouped ? taskRounds(activities) : actorAttempts(activities);

function projectMessages(snapshot: RuntimeSnapshot, sessionId: string, view: string, toolOutput: 'concise' | 'verbose', grouped: boolean, prefix?: SettledPrefix, freeze = !prefix): StageProjection {
  const raw = messageFrame(snapshot);
  const sessionMessages = raw.slice(prefix?.raw).filter(message => message.sessionId === sessionId);
  const sessionActivityList = prefix?.activityTail ?? snapshot.activities.filter(item => item.sessionId === sessionId);
  // A round the person started in an actor's own window (or with `@actor`) is theirs with that actor: the Director timeline draws no card for it.
  const humanRounds = isDirector(view) ? new Set(sessionActivityList.filter(item => item.kind === 'actor' && item.inputKind === 'human').map(item => item.activityId)) : new Set<string>();
  const attempts = roundsOf(snapshot.activities);
  // A failed Director wake can redeliver the same check in another activity. Keep its first position and fold id.
  const checks = new Set<string>();
  const firstCheck = (message: Message) => {
    if (message.notice?.kind !== 'prosoche') return true;
    const id = parseEventHeader(message.text.split('\n', 1)[0]!)?.id;
    if (!id) return true;
    if (checks.has(id) || prefix?.checks.has(id)) return false;
    checks.add(id);
    return true;
  };
  const exchanges = grouped && isDirector(view) ? projectExchanges(sessionMessages, sessionActivityList, attempts, view) : undefined;
  const shownMessages = sessionMessages.filter(message => !exchanges?.sent.has(message.id) && (isDirector(view) || message.ownerId === view) &&
    !(message.activityId && humanRounds.has(message.activityId)) &&
    !(message.role === 'user' && message.activityId && inputKind(message) === 'director' &&
      attempts.has(message.activityId) && attempts.get(message.activityId)![0]!.activityId !== message.activityId) &&
    isTimelineMessage(message) && isVisibleToolMessage(message) && firstCheck(message) &&
    !(message.role === 'system' && message.ownerId === 'anamnesis') &&
    !(isDirector(message.ownerId) && message.role === 'user' && inputKind(message) === 'actor' && !isDelivery(message)));
  const {visible, shellReceipts} = pairShellReceipts(shownMessages);
  const sessionActivities = new Map(sessionActivityList.map(item => [item.activityId, item]));
  const {attached, retryNotices, burstNoticesByAttempt, absorbedFailures, attempts: attemptsByActivity} = retryAttachments(visible, sessionActivities, view);
  // A model-facing self-heal draws nothing while it runs and nothing when it fails; once its episode is over and the work went on, one row at the turn that worked.
  const healRows = new Map<string, NonNullable<Step['recovered']>>();
  {
    const turnsOf = new Map<string, Message[]>();
    for (const message of visible) if (message.kind === 'thinking' && message.step?.groupId !== undefined && message.activityId) {
      const list = turnsOf.get(message.activityId) ?? [];
      list.push(message); turnsOf.set(message.activityId, list);
    }
    for (const [activityId, turns] of turnsOf) {
      const status = sessionActivities.get(activityId)?.status;
      const lastOfEpisode = new Map<number, number>();
      turns.forEach((turn, index) => {if (turn.step?.recovered) lastOfEpisode.set(turn.step.recovered.episode, index);});
      for (const index of lastOfEpisode.values()) {
        const later = index < turns.length - 1;
        if (!later && status !== 'completed') continue;
        healRows.set(turns[index]!.id, turns[index]!.step!.recovered!);
      }
    }
  }
  // Multi-actor concurrent outage grouping in the Director view: 2+ activities retrying on the same provider share one live outage row.
  const groupedOutages: OutageGroup[] = [];
  if (isDirector(view)) {
    const byProvider = new Map<string, OutageGroupMember[]>();
    for (const activity of sessionActivityList) {
      if (activity.status !== 'running' || activity.phase !== 'retry') continue;
      const lastDropped = attemptsByActivity.get(activity.activityId)?.findLast(m => m.step?.interrupted);
      const meta = lastDropped?.step?.retry;
      const paired = lastDropped ? retryNotices.get(lastDropped.id) : undefined;
      const retry = paired?.networkNotice ?? activity.retry;
      const counter = meta ?? retry;
      const reason = meta?.reason || retry?.reason;
      const provider = meta?.provider?.trim() || retry?.provider?.trim() || 'provider';
      const member: OutageGroupMember = {
        activity,
        ...(counter ? {attempt: counter.attempt, max: counter.max} : {}),
        ...(reason ? {reason} : {}),
        ...(meta?.waitMs !== undefined ? {waitSeconds: Math.max(1, Math.ceil(meta.waitMs / 1000))}
          : retry?.waitMs !== undefined ? {waitSeconds: Math.ceil(retry.waitMs / 1000)} : {}),
      };
      const bucket = byProvider.get(provider) ?? [];
      bucket.push(member); byProvider.set(provider, bucket);
    }
    for (const [provider, members] of byProvider) {
      if (members.length < 2) continue;
      groupedOutages.push({id: outageGroupFoldId(provider), provider, members});
    }
  }
  // Provider-outage wait lines are live state: gone once the outage ended (the ledger and events.json keep them).
  const waits = hiddenOutageNotices(sessionMessages);
  const candidates = attached.size || waits.size
    ? visible.filter(message => !attached.has(message.id) && !waits.has(message.id))
    : visible;
  const messages = candidates.filter(message => !(message.role === 'assistant' && !message.kind && !message.text.trim()));
  const activities = sessionActivities;
  const actorsByRoot = new Map<string, ActorActivity[]>();
  const anamnesisNotes: ActorActivity[] = [];
  // A companion's harvest is never a block of the Director timeline: it hangs under the card of the activity it harvested (`harvestCorners`) and is a block of that companion's own window.
  for (const activity of activities.values()) {
    if (activity.kind !== 'anamnesis') continue;
    const owner = activity.harvest?.ownerId;
    if (isDirector(view) ? !owner || isDirector(owner) : owner === view) anamnesisNotes.push(activity);
  }
  if (isDirector(view)) for (const activity of activities.values()) {
    if (activity.kind !== 'actor') continue;
    if (activity.rootActivityId) {
      const rootList = actorsByRoot.get(activity.rootActivityId);
      if (rootList) rootList.push(activity); else actorsByRoot.set(activity.rootActivityId, [activity]);
    }
  }
  const tags = isDirector(view) ? dispatchTags(activities) : new Map<string, string>();
  const harvestCorners = new Map<string, ActorActivity[]>();
  if (isDirector(view)) for (const activity of activities.values()) {
    if (activity.kind !== 'anamnesis' || activity.status !== 'completed' || !activity.harvest || isDirector(activity.harvest.ownerId)) continue;
    const list = harvestCorners.get(activity.harvest.activityId);
    if (list) list.push(activity); else harvestCorners.set(activity.harvest.activityId, [activity]);
  }
  for (const list of harvestCorners.values()) if (list.length > 1) list.sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
  if (anamnesisNotes.length > 1) anamnesisNotes.sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
  // Text-only changes cannot alter membership, waiting state or final message IDs.
  const lastMessage = new Map<string, string>(), waiting = new Set<string>();
  for (const message of messages) if (message.activityId) {
    lastMessage.set(message.activityId, message.id);
    if (message.step?.state === 'waiting') waiting.add(message.activityId);
  }
  const liveActivities = sessionActivityList.filter(item => isWorking(item.status));
  const ungrouped = sessionActivityList.filter(item => item.ownerId === view && item.kind !== 'anamnesis' &&
    !prefix?.activityIds.has(item.activityId) && !lastMessage.has(item.activityId) && (!attempts.has(item.activityId) || attempts.get(item.activityId)!.at(-1) === item));
  const thinking = thinkingRequests(messages);
  const staged = new Map<string, Message[]>();
  for (const message of candidates) if (message.activityId && activities.get(message.activityId)?.kind === 'actor') {
    const group = staged.get(message.activityId) ?? [];
    group.push(message); staged.set(message.activityId, group);
  }
  // Asks and their replies are matched over the whole session: a reply in one actor's window needs the question from another's.
  const pairs = pairSendMessages(sessionMessages, sessionActivityList);
  // A reply that hangs under its ask card (`SendMessageTool/UI.ts`) is not drawn again as a peer chat block; with the ask card absent from this view it stays one.
  const underAsk = new Set<string>();
  {
    const shown = new Set(messages.map(message => message.id));
    for (const [askId, pair] of pairs) if (pair.reply?.incomingId && shown.has(askId)) underAsk.add(pair.reply.incomingId);
  }
  // Runs of collapsible calls (Read/Grep/Glob/Shell/browser reads) fold into one group row.
  // An actor card draws once, at its activity's first message, so only that message splits a run; later ones draw nothing here.
  const groupAt = new Map<string, ToolGroup>();
  const absorbed = new Set<string>();
  const editRuns = new Map<string, EditRun>(); // merged same-file edits, keyed by the first edit's message id
  const editAbsorbed = new Set<string>();
  {
    let run: Message[] = [];
    const drawnCards = new Set<string>();
    // A run is the tool calls between two pieces of text (`groupTimeline`); the tail run is live while its activity is, finished once a card or the end follows it.
    const flushRun = (ended: boolean) => {
      const status = activities.get(run.at(-1)?.activityId ?? '')?.status;
      const live = !ended && status !== undefined && isUnfinished(status);
      indexGroups(groupTimeline(run, {live, ended, verbose: toolOutput === 'verbose'}), {groupAt, absorbed, editRuns, editAbsorbed});
      run = [];
    };
    for (const message of candidates) {
      const activity = message.activityId ? activities.get(message.activityId) : undefined;
      if (activity?.kind !== 'actor' || !isDirector(view)) {run.push(message); continue;}
      const anchor = attempts.get(activity.activityId)?.[0]?.activityId ?? activity.activityId;
      if (drawnCards.has(anchor)) continue;
      drawnCards.add(anchor);
      flushRun(true);
    }
    flushRun(false);
  }
  // Compute retry bursts and superseded failures per speaker round (and per open actor card) so terminal failures render in chronological position and superseded failures leave nothing behind.
  const retryBurstAt = new Map<string, RetryBurst>();
  const supersededFailures = new Set<string>();
  const collectBursts = (scopeMessages: readonly Message[], superseded: ReadonlySet<string>, inActorCard: boolean) => {
    const bursts: {entries: ThinkingEntry[]; endIdx: number; activityId: string}[] = [];
    for (let i = 0; i < scopeMessages.length; i++) {
      const msg = scopeMessages[i]!;
      const req = thinking.get(msg.id);
      if (!req || !req.step.interrupted || !msg.activityId) continue;
      const last = bursts.at(-1);
      const contiguous = last && last.activityId === msg.activityId &&
        !scopeMessages.slice(last.endIdx + 1, i).some(between => between.activityId === msg.activityId &&
          (between.kind === 'tool' || (between.role === 'assistant' && !between.kind && !between.droppedByAttempt && Boolean(between.text.trim())) ||
            (between.kind === 'thinking' && !thinking.get(between.id)?.step.interrupted)));
      if (contiguous) {
        last.entries.push({item: msg, request: req});
        last.endIdx = i;
      } else {
        bursts.push({entries: [{item: msg, request: req}], endIdx: i, activityId: msg.activityId});
      }
    }
    for (const burst of bursts) {
      const aid = burst.activityId;
      const hasLaterInActivity = scopeMessages.slice(burst.endIdx + 1).some(msg => msg.activityId === aid &&
        (msg.kind === 'tool' ||
          (msg.kind === 'thinking' && !thinking.get(msg.id)?.step.interrupted) ||
          (msg.role === 'assistant' && !msg.kind && !msg.droppedByAttempt && Boolean(msg.text.trim()) && activities.get(aid)?.status !== 'failed')));
      const notices: RetryNoticeMessage[] = [];
      const seenNotices = new Set<string>();
      for (const entry of burst.entries) {
        for (const n of burstNoticesByAttempt.get(entry.item.id) ?? []) {
          if (!seenNotices.has(n.id)) {seenNotices.add(n.id); notices.push(n);}
        }
      }
      const first = burst.entries[0]!, last = burst.entries.at(-1)!;
      retryBurstAt.set(last.item.id, {
        id: first.item.id,
        anchorId: last.item.id,
        activityId: aid,
        entries: burst.entries,
        notices,
        hasLater: hasLaterInActivity || superseded.has(aid),
        inActorCard,
      });
    }
  };
  {
    let roundOwner: string | undefined;
    let roundMsgs: Message[] = [];
    const flushRoundScope = () => {
      if (!roundMsgs.length) return;
      const lastIndexByActivity = new Map<string, number>();
      const roundSuperseded = new Set<string>();
      for (let i = 0; i < roundMsgs.length; i++) {
        const msg = roundMsgs[i]!;
        const act = msg.activityId ? activities.get(msg.activityId) : undefined;
        if (!act || act.kind === 'anamnesis' || isOutageWake(act)) continue;
        if (act.ownerId !== roundOwner) continue;
        lastIndexByActivity.set(act.activityId, i);
      }
      for (const [aid, lastIdx] of lastIndexByActivity) {
        const act = activities.get(aid);
        if (!act || act.status !== 'failed') continue;
        const hasLaterActivity = roundMsgs.slice(lastIdx + 1).some(msg => {
          if (!msg.activityId || msg.activityId === aid) return false;
          const other = activities.get(msg.activityId);
          return Boolean(other && other.ownerId === act.ownerId && other.kind !== 'anamnesis' && !isOutageWake(other));
        });
        if (hasLaterActivity) {
          roundSuperseded.add(aid);
          supersededFailures.add(aid);
        }
      }
      collectBursts(roundMsgs, roundSuperseded, false);
      roundMsgs = [];
      roundOwner = undefined;
    };
    for (const message of messages) {
      const activity = message.activityId ? activities.get(message.activityId) : undefined;
      const actor = activity?.kind === 'actor';
      if (actor && isDirector(view)) continue;
      const source = message.role === 'user' ? inputKind(message) : undefined;
      const humanLike = message.role === 'user' && !isDelivery(message);
      const steered = source === 'human' && message.source === 'steered';
      const activitySystem = !message.kind && (message.role === 'system' || message.role === 'notice') &&
        Boolean(activity && isUnsuccessful(activity.status));
      const systemLike = !message.kind && !activitySystem && (message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system')));
      // A system or notice row sits inside the round it appeared in; only a new human message ends one.
      if (systemLike) continue;
      if (humanLike && !steered) {
        flushRoundScope();
        continue;
      }
      if (activitySystem) continue;
      const who = message.ownerId || view;
      if (roundOwner !== undefined && roundOwner !== who) flushRoundScope();
      roundOwner = who;
      roundMsgs.push(message);
    }
    flushRoundScope();
    if (isDirector(view)) {
      for (const activity of activities.values()) {
        if (activity.kind !== 'actor') continue;
        const actorMsgs = staged.get(activity.activityId);
        if (actorMsgs?.length) collectBursts(actorMsgs, new Set(), true);
      }
    }
  }
  const liveCards = messages.filter(message => {
    if (message.kind !== 'tool') return false;
    const name = messageToolCall(message)?.name;
    return name && getToolUI(name).layoutKey?.(message);
  });
  const offset = prefix?.splitIdx ?? 0;
  const liveIndex = new Map<Message, number>();
  if (liveCards.length) {
    const cards = new Set(liveCards);
    messages.forEach((message, index) => {if (cards.has(message)) liveIndex.set(message, offset + index);});
  }
  const settledPrefix = prefix ?? (freeze ? freezeRounds(raw, messages, activities, view, sessionId, liveIndex, snapshot.activities, snapshot.interactions, grouped) : undefined);
  return {messages, offset, ...(settledPrefix && {settledPrefix}), ...(exchanges && {exchanges}), liveIndex, identity: Symbol(), liveCards, shellReceipts, externalReplies: externalRepliesFor(messages), staged, activities, actorsByRoot, tags, anamnesisNotes, harvestCorners, lastMessage, waiting, liveActivities, ungrouped, thinking, pairs, underAsk, retryNotices, retryBurstAt, absorbedFailures, supersededFailures, healRows, groupedOutages, groupAt, absorbed, editRuns, editAbsorbed};
}
// These records can change how an earlier round is drawn. Rebuild on a
// cross-boundary dependency, never infer independence from the last ID alone.
function reachesBack(m: Message, prefix: SettledPrefix) {
  if (m.activityId && prefix.activityIds.has(m.activityId) || prefix.reopens?.(m)) return true;
  if (m.externalReport?.replyTo && prefix.activityIds.has(m.externalReport.replyTo.activityId)) return true;
  if (prefix.sends.crosses(m) || shellReceiptLaunch(m, prefix.launches)) return true;
  const notice = m.role === 'system' && m.networkNotice;
  return notice && (notice.kind === 'outage_ended' && prefix.waits.size > 0 ||
    notice.kind === 'outage_wait' && !m.systemReplay && prefix.waits.has(notice.provider.trim() || 'provider'));
}
function startsRound(m: Message) {
  return m.role === 'user' && m.source !== 'steered' && !isDelivery(m);
}

function freezeRounds(raw: MessageFrame, messages: readonly Message[], activities: StageProjection['activities'],
    view: string, sessionId: string, liveIndex: Map<Message, number>, all: readonly ActorActivity[],
    interactions: readonly Interaction[], grouped: boolean): SettledPrefix | undefined {
  let splitIdx = 0;
  const attempts = roundsOf(all);
  const pending = interactions.filter(request => request.status === 'pending');
  // A report or resumed attempt can span several user turns. Keep that whole activity
  // in the tail by selecting the latest boundary no earlier activity crosses.
  const ends = new Map<string, number>();
  const positions = new Map<Message, number>();
  for (let i = 0; i < raw.length; i++) {
    const m = raw.at(i)!;
    if (m.sessionId !== sessionId) continue;
    if (startsRound(m)) positions.set(m, i);
    if (m.activityId) ends.set(m.activityId, i);
    if (grouped && m.reportOf) ends.set(m.reportOf, i);
  }
  let through = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!, id = m.activityId ?? '';
    const chain = id ? attempts.get(id) : undefined;
    const activity = (isDirector(view) ? chain?.at(-1) : undefined) ?? activities.get(id);
    if ((positions.get(m) ?? -1) > through && !(isDirector(view) && activity?.kind === 'actor')) splitIdx = i;
    if (id) {
      through = Math.max(through, ends.get(id) ?? -1);
      for (const attempt of chain ?? []) through = Math.max(through, ends.get(attempt.activityId) ?? -1);
    }
    const pendingHere = pending.length > 0 && pending.some(request =>
      request.activityId === id || request.requestId === m.id ||
      (chain?.some(attempt => attempt.activityId === request.activityId) ?? false) ||
      Boolean(request.kind === 'permission' && request.scriptCallId && m.step?.script?.some(row => row.call.id === request.scriptCallId)));
    if (activity && !isFinished(activity.status) || m.step?.state === 'waiting' || m.step?.state === 'running' || pendingHere) break;
  }
  if (!splitIdx) return;
  const boundary = messages[splitIdx]!;
  const start = positions.get(boundary)!;
  if (start <= 0) return;
  const activityIds = new Set<string>(), roots = new Set<string>();
  const messageIds = new Set<string>(), scriptCalls = new Set<string>();
  const launches = new Map<string, Message>(), checks = new Set<string>(), waits = new Set<string>();
  for (let i = 0; i < splitIdx; i++) {
    const m = messages[i]!, id = m.activityId;
    messageIds.add(m.id);
    if (m.step?.script) for (const row of m.step.script) scriptCalls.add(row.call.id);
    if (id) {
      activityIds.add(id);
      roots.add(activities.get(id)?.rootActivityId ?? id);
      for (const attempt of attempts.get(id) ?? []) activityIds.add(attempt.activityId);
    }
    if (m.step?.call?.name === 'Shell' && m.step.facts?.command?.jobId) launches.set(m.step.call.id, m);
    if (m.notice?.kind === 'prosoche') {
      const event = parseEventHeader(m.text.split('\n', 1)[0]!)?.id;
      if (event) checks.add(event);
    }
  }
  const history: Message[] = [];
  for (let i = 0; i < start; i++) {
    const m = raw.at(i)!;
    if (m.sessionId !== sessionId) continue;
    const callName = m.step?.call?.name;
    if (m.role === 'user' || callName === 'SendMessage' || callName?.length === 11 && callName.toLowerCase() === 'sendmessage') history.push(m);
    if (m.role !== 'system' || !m.networkNotice) continue;
    if (m.networkNotice.kind === 'outage_ended') waits.clear();
    if (m.networkNotice.kind === 'outage_wait' && !m.systemReplay) waits.add(m.networkNotice.provider.trim() || 'provider');
    if (m.networkNotice.kind === 'retry' && m.activityId) activityIds.add(m.activityId);
  }
  const liveCards = [...liveIndex.keys()].filter(m => liveIndex.get(m)! < splitIdx);
  const activityPositions: number[] = [];
  const activityTail = all.filter((a, index) => {
    if (a.sessionId !== sessionId || a.kind === 'director' && activityIds.has(a.activityId)) return false;
    activityPositions.push(index);
    return true;
  });
  // The pairs as they stand at the boundary, not as the tail has already changed them.
  const frozen = grouped && isDirector(view) ? projectExchanges(history, [...activities.values()], attempts, view) : undefined;
  const reopens = frozen && ((m: Message) => Boolean(m.reportOf && activityIds.has(m.reportOf)) || !m.reportOf && frozen.crosses(m));
  const prefix = Object.freeze({...(reopens && {reopens}), settledVersion: ++settledVersion, raw: start, splitIdx, activityIds, messageIds, scriptCalls,
    activityTail, activityPositions, liveCards, liveIndex, sends: sendBoundary(history), launches, checks, waits, roots});
  if (pending.some(request => interactionTouchesPrefix(request, prefix))) return;
  for (let i = start; i < raw.length; i++) {
    const m = raw.at(i)!;
    if (m.sessionId === sessionId && reachesBack(m, prefix)) return;
  }
  return prefix;
}

/** Actor transcripts are grouped inside their own cards, not in the Director's tool runs.
 * Only live progress may change here; a state transition or new call needs normal projection. */
function actorProgress(a: Message, b: Message, projection: StageProjection, view: string): boolean {
  const before = a.step, after = b.step;
  if (!isDirector(view) || !a.activityId || projection.activities.get(a.activityId)?.kind !== 'actor' ||
      before?.state !== 'running' || after?.state !== 'running' || a.reasoningSource !== b.reasoningSource) return false;
  const field = a.kind === 'thinking' ? 'drafting' : a.kind === 'tool' && before.call?.name === 'Script' && a.text === b.text ? 'script' : undefined;
  if (!field || before[field] === after[field]) return false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof Step>) {
    if (key !== field && before[key] !== after[key]) return false;
  }
  return true;
}

/** Patch text deltas and tool progress that preserve visibility, pairing and activity state. */
function patchProjection(prev: {snapshot: RuntimeSnapshot; projection: StageProjection}, next: RuntimeSnapshot, sessionId: string, view: string, verbose: boolean): StageProjection | undefined {
  const oldMsgs = messageFrame(prev.snapshot), newMsgs = messageFrame(next);
  if (prev.snapshot.activities !== next.activities || oldMsgs.length !== newMsgs.length) return undefined;
  if (oldMsgs === newMsgs) return prev.projection;
  const indices = changedIndices(oldMsgs, newMsgs);
  const prefix = prev.projection.settledPrefix;
  // Streaming a single reply also stays constant-cost in a transcript with
  // no user-turn boundary. Do not copy the visible list for a last-slot edit.
  const last = prev.projection.streamLast ?? prev.projection.messages.at(-1);
  if (indices?.length === 1 && newMsgs.source?.deref() === oldMsgs && newMsgs.appended && last && last.role === 'assistant' && !last.kind &&
      !last.droppedByAttempt && oldMsgs.at(indices[0]!) === last && !prev.projection.staged.has(last.activityId ?? '')) {
    const streamLast = newMsgs.at(indices[0]!)!;
    if (streamLast.id === last.id && streamLast.role === last.role && streamLast.step === last.step && streamLast.text.trim()) {
      return {...prev.projection, streamLast, identity: Symbol(),
        patchedFrom: {base: prev.projection.identity, minChangedIndex: prev.projection.offset + prev.projection.messages.length - 1}};
    }
  }
  if (prefix && indices?.some(i => i < prefix.raw)) return;
  if (prefix && !indices && prev.projection.offset) return;
  const changed: {oldMsg: Message; newMsg: Message; regroup?: boolean}[] = [];
  const count = indices?.length ?? newMsgs.length;
  for (let j = 0; j < count; j++) {
    const i = indices ? indices[j]! : j;
    const a = oldMsgs.at(i)!, b = newMsgs.at(i)!;
    if (a === b) continue;
    if (prefix && i < prefix.raw || changed.length >= 8) return undefined;
    if (a.id !== b.id || a.sessionId !== b.sessionId || a.ownerId !== b.ownerId || a.role !== b.role || a.kind !== b.kind ||
        a.activityId !== b.activityId || a.inputKind !== b.inputKind || a.systemPresentation !== b.systemPresentation ||
        a.droppedByAttempt !== b.droppedByAttempt) return undefined;
    const progress = a.step !== b.step && actorProgress(a, b, prev.projection, view);
    if (a.kind === 'tool' && !progress) {
      for (const m of [a, b]) {
        const name = m.step?.call?.name;
        // A completed job lookup can move under a launch in an earlier round.
        if (!name || name.toLowerCase() === 'sendmessage' || m.step?.facts?.outbound || m.step?.facts?.command?.jobId || m.step?.facts?.launchId ||
            getToolUI(name).layoutKey || m.step?.state === 'waiting' ||
            m.droppedByAttempt || m.notice || !isVisibleToolMessage(m)) return undefined;
      }
      changed.push({oldMsg: a, newMsg: b, regroup: true});
      continue;
    }
    if (!progress && (a.step !== b.step || a.role !== 'assistant' || (a.kind && a.kind !== 'thinking'))) return undefined;
    // In the Director window these live steps are read from the actor
    // transcript, even before the first character or summary heading.
    if (isDirector(view) && a.activityId && prev.projection.staged.has(a.activityId) &&
        (progress || a.kind === 'thinking' && a.step?.state === 'running')) {
      changed.push({oldMsg: a, newMsg: b});
      continue;
    }
    if (Boolean(a.text.trim()) !== Boolean(b.text.trim())) return undefined;
    // A streamed heading can close (or reopen) a tool run without changing the message list.
    if (a.kind === 'thinking' && summaryHeading(a)?.title !== summaryHeading(b)?.title) return undefined;
    changed.push({oldMsg: a, newMsg: b});
  }
  if (!changed.length) return prev.projection;
  const relevant = changed.filter(({newMsg}) => newMsg.sessionId === sessionId && (isDirector(view) || newMsg.ownerId === view));
  if (!relevant.length) return prev.projection;
  // Each list contains the snapshot's original messages at most once. Appends
  // usually touch its tail, so search backward and copy only affected lists.
  let minChangedIndex = Infinity, firstTool = Infinity, lastTool = -1;
  const replaceList = (list: readonly Message[], trackMin = false): readonly Message[] => {
    let copy: Message[] | undefined;
    for (const {oldMsg, newMsg, regroup} of relevant) {
      const i = list.lastIndexOf(oldMsg);
      if (i < 0) continue;
      if (trackMin && i < minChangedIndex) minChangedIndex = i;
      if (trackMin && regroup) {
        firstTool = Math.min(firstTool, i);
        lastTool = Math.max(lastTool, i);
      }
      copy ??= [...list];
      copy[i] = newMsg;
    }
    return copy ?? list;
  };
  if (isDirector(view) && relevant.every(({oldMsg: m, regroup}) => !regroup && m.activityId &&
      prev.projection.staged.has(m.activityId) && ((!m.kind && !m.step) || m.kind && m.step?.state === 'running') && !prev.projection.liveIndex.has(m))) {
    // The top-level entries serve only as actor anchors. Keep their identity
    // and patch the transcript, never clone a cold session's messages or token map.
    const cards = new Map<string, boolean>();
    const streamed = new Map(prev.projection.streamed);
    for (const {oldMsg, newMsg} of relevant) {
      const id = newMsg.activityId!;
      if (!cards.has(id)) {
        const list = streamed.get(id) ?? prev.projection.staged.get(id)!;
        streamed.set(id, replaceList(list));
      }
      cards.set(id, !!cards.get(id) || oldMsg.step !== newMsg.step || summaryHeading(oldMsg)?.title !== summaryHeading(newMsg)?.title);
    }
    return {...prev.projection, streamed, staleMessages: true, identity: Symbol(),
      patchedFrom: {base: prev.projection.identity, minChangedIndex: 0, cards}};
  }
  // Imported arrays have no delta index. Keep their verified full projection
  // so a hover over a settled row can repaint it without replaying history.
  // Store-backed structural edits can instead project only the indexed tail.
  if (prev.projection.streamLast || prev.projection.staleMessages || prefix && indices && !prev.projection.offset) return;
  const messages = replaceList(prev.projection.messages, true);
  const updated = lastTool < 0 ? undefined : regroupTools(prev.projection, messages, firstTool, lastTool, verbose);
  if (lastTool >= 0 && !updated) return undefined;
  if (updated) minChangedIndex = Math.min(minChangedIndex, updated.start);
  let streamed: Map<string, readonly Message[]> | undefined;
  let thinking: Map<string, ThinkingRequest> | undefined;
  for (const {newMsg} of relevant) {
    const id = newMsg.activityId;
    if (id) {
      const list = (streamed ?? prev.projection.streamed)?.get(id) ?? prev.projection.staged.get(id);
      if (list) {
        const patched = replaceList(list);
        if (patched !== list) {
          streamed ??= new Map(prev.projection.streamed);
          streamed.set(id, patched);
        }
      }
    }
    if (newMsg.kind === 'thinking') {
      const existing = prev.projection.thinking.get(newMsg.id);
      if (existing) {
        thinking ??= new Map(prev.projection.thinking);
        thinking.set(newMsg.id, {...existing, step: newMsg.step ?? existing.step, tokens: estimateText(newMsg.text)});
      }
    }
  }
  return {
    ...prev.projection,
    ...updated?.groups,
    messages,
    liveCards: replaceList(prev.projection.liveCards),
    identity: Symbol(),
    ...(streamed && {streamed}),
    thinking: thinking ?? prev.projection.thinking,
    patchedFrom: {base: prev.projection.identity, minChangedIndex: prev.projection.offset + minChangedIndex},
  };
}
function advanceProjection(prev: {snapshot: RuntimeSnapshot; projection: StageProjection}, next: RuntimeSnapshot,
    sessionId: string, view: string, policy: 'concise' | 'verbose', grouped: boolean): StageProjection | undefined {
  let prefix = prev.projection.settledPrefix;
  if (prefix && next.interactions !== prev.snapshot.interactions && prefixTouchedByInteractions(next, prefix)) {
    return undefined;
  }
  const patched = patchProjection(prev, next, sessionId, view, policy === 'verbose');
  if (patched) return patched;
  const before = messageFrame(prev.snapshot), after = messageFrame(next);
  const cards = new Map<string, boolean>();
  if (prev.snapshot.activities !== next.activities) {
    const lineage = activityLineage(next.activities);
    if (!lineage || lineage !== activityLineage(prev.snapshot.activities) ||
        prev.snapshot.activities.length !== next.activities.length) return;
    // Finished Director activities are immutable within this lineage. A
    // companion settling can close an earlier question or a shared footer.
    const activityTail = prefix ? prefix.activityPositions.map(i => next.activities[i]!) : next.activities;
    const prior = prefix?.activityTail ?? prev.snapshot.activities;
    let local = isDirector(view) && before === after && !prev.projection.groupedOutages.length;
    for (const [i, a] of activityTail.entries()) {
      const old = prior[i]!;
      if (a === old || a.sessionId !== sessionId) continue;
      if (prefix && (a.kind === 'anamnesis' || prefix.activityIds.has(a.activityId) ||
          isFinished(a.status) !== isFinished(old.status) && prefix.sends.recipients.has(a.ownerId) ||
          a.rootActivityId && prefix.roots.has(a.rootActivityId) &&
          (a.status !== old.status || a.startedAt !== old.startedAt || a.finishedAt !== old.finishedAt))) return;
      if (a.kind !== 'actor' || a.status !== 'running' || old.status !== a.status || a.createdAt !== old.createdAt ||
          a.startedAt !== old.startedAt || a.finishedAt !== old.finishedAt ||
          a.title !== old.title || a.taskTitle !== old.taskTitle || a.resumeTaskId ||
          !prev.projection.staged.has(a.activityId)) local = false;
      cards.set(a.activityId, true);
    }
    if (prefix) prefix = Object.freeze({...prefix, activityTail});
    // Preserves actorsByRoot, tags, harvestCorners, waiting and attempts from
    // prev.projection, so it requires unchanged status, createdAt, startedAt,
    // finishedAt, title/taskTitle, and !resumeTaskId.
    if (local && cards.size) {
      const projection = prev.projection;
      // Retry groups have their own rows. Re-evaluate grouping if a second
      // actor enters retry, even when the first one's card was folded.
      const activities = new Map<string, ActorActivity>();
      for (const a of activityTail) if (a.sessionId === sessionId) activities.set(a.activityId, a);
      const liveActivities = projection.liveActivities.map(a => activities.get(a.activityId) ?? a);
      if (liveActivities.filter(a => a.phase === 'retry').length < 2) {
        if (prefix && !projection.offset) {
          // Transfer a cold mount to its tail once. The frozen blocks retain
          // their original activity lookup for later reflow or LRU misses.
          return {...projectMessages(next, sessionId, view, policy, grouped, prefix),
            patchedFrom: {base: projection.identity, minChangedIndex: 0, cards}};
        }
        return {...projection, ...(prefix && {settledPrefix: prefix}), activities, liveActivities, identity: Symbol(),
          patchedFrom: {base: projection.identity, minChangedIndex: 0, cards}};
      }
    }
  }
  if (!prefix) return;
  let changes = changedIndices(before, after);
  if (!changes) {
    // Non-store snapshots (e.g. imported arrays) have no ancestry. Verify the
    // prefix by identity once before using the same tail walk.
    if (after.length < prefix.raw) return;
    for (let i = 0; i < prefix.raw; i++) if (before.at(i) !== after.at(i)) return;
    if (after.at(prefix.raw) !== before.at(prefix.raw)) return;
    const edits: number[] = [];
    for (let i = prefix.raw + 1; i < after.length; i++) if (before.at(i) !== after.at(i)) edits.push(i);
    changes = edits;
  }
  for (const index of changes) {
    if (index < prefix.raw) return;
    const m = after.at(index)!;
    if (m.sessionId !== sessionId) continue;
    if (index === prefix.raw || reachesBack(m, prefix)) return;
    // A later user round does not close a companion still working in this
    // suffix. Once the work settles, let a new turn establish a newer split.
    if (startsRound(m) && !prev.projection.liveActivities.some(a => a.kind === 'actor' && prev.projection.staged.has(a.activityId)) &&
        !(isDirector(view) && prev.projection.activities.get(m.activityId ?? '')?.kind === 'actor')) return;
  }
  return projectMessages(next, sessionId, view, policy, grouped, prefix);
}

function messageProjection(snapshot: RuntimeSnapshot, sessionId: string, view: string, toolOutput: 'concise' | 'verbose', grouped: boolean): StageProjection {
  let views = projections.get(snapshot);
  if (!views) {views = new Map(); projections.set(snapshot, views);}
  const key = sessionId + '\0' + view + '\0' + toolOutput + (grouped ? '\0grouped' : '');
  let projection = views.get(key);
  if (!projection) {
    const prev = lastProjections.get(key);
    projection = (prev && advanceProjection(prev, snapshot, sessionId, view, toolOutput, grouped)) ?? projectMessages(snapshot, sessionId, view, toolOutput, grouped);
    views.set(key, projection);
    if (lastProjections.size >= MAX_LAST_PROJECTIONS && !lastProjections.has(key)) {
      lastProjections.delete(lastProjections.keys().next().value!);
    }
    lastProjections.set(key, {snapshot, projection});
  }
  return projection;
}
/** Rows of a finished thought shown by `Thinking display: preview` before the `… N more lines` expander. */
const PREVIEW_THOUGHT_LINES = 3;
function liveScript(message: Message): boolean {
  const step = message.step;
  return !!step?.script && (step.state === 'running' || step.state === 'waiting') &&
    (step.script.length >= 4 || step.script.some(row => row.state === 'failed' || row.state === 'waiting' || row.elapsedMs >= 3000));
}

export function stageFoldOpen(snapshot: RuntimeSnapshot, id: string, folds: Readonly<Record<string, boolean>>, expanded?: boolean): boolean {
  const primaryId = roundsOf(snapshot.activities).get(id)?.at(-1)?.activityId ?? id;
  // A pending approval and the actor card containing it stay unfolded so they are impossible to miss and clicking them never folds the card.
  if (snapshot.interactions.some(request => request.status === 'pending' && request.kind === 'permission' && (request.activityId === primaryId || request.activityId === id || request.requestId === id))) {
    return true;
  }
  if (folds[id] !== undefined) return folds[id];
  // Group defaults are view-dependent (active tail vs. closed history). Use the rendered control.
  if (expanded !== undefined) return expanded;
  const message = messageFrame(snapshot).byId(id);
  return !!message && liveScript(message) || snapshot.interactions.some(request => request.status === 'pending' && (request.activityId === primaryId || request.requestId === id))
    || uiSettings().thinkingDisplay !== 'folded' && message?.kind === 'thinking';
}

function liveCardState(projection: StageProjection, splitIdx = Infinity): LiveState {
  const state = new Map<Message, string>();
  const cards = projection.offset ? [...projection.settledPrefix!.liveCards, ...projection.liveCards] : projection.liveCards;
  for (const message of cards) {
    if (splitIdx !== Infinity && (projection.liveIndex.get(message) ?? projection.settledPrefix?.liveIndex.get(message) ?? Infinity) >= splitIdx) continue;
    const name = messageToolCall(message)?.name;
    if (name) state.set(message, getToolUI(name).layoutKey?.(message) ?? '');
  }
  return state;
}

function harvestSignature(projection: StageProjection, ids: ReadonlyMap<string, ActorActivity>): string {
  let sig = '';
  for (const [id, notes] of projection.harvestCorners) {
    if (ids.has(id)) for (const note of notes) sig += id + ':' + note.activityId + ':' + note.version + '|';
  }
  return sig;
}

// Pairing is projected afresh on a structural change. A later reply may move
// an incoming message under an earlier ask without replacing the ask itself.
function sameMessages(a: StageProjection, b: StageProjection, start: number, end: number): boolean {
  if (a.offset + a.messages.length < end) return false;
  if (a === b) return true;
  if (a.patchedFrom?.base === b.identity) return a.patchedFrom.minChangedIndex >= end;
  if (start < a.offset || start < b.offset) return false;
  for (let i = start; i < end; i++) {
    const message = i === a.offset + a.messages.length - 1 && a.streamLast ? a.streamLast : a.messages[i - a.offset]!;
    const previous = i === b.offset + b.messages.length - 1 && b.streamLast ? b.streamLast : b.messages[i - b.offset];
    if (message !== previous) return false;
    const id = message.id;
    if (message.role === 'user' && a.underAsk.has(id) !== b.underAsk.has(id)) return false;
    if (a.exchanges !== b.exchanges && (a.exchanges?.versions.get(message.activityId ?? '') !== b.exchanges?.versions.get(message.activityId ?? '') ||
        a.exchanges?.arrivals.has(id) !== b.exchanges?.arrivals.has(id))) return false;
    if (message.step?.facts?.outbound) {
      const x = a.externalReplies.get(id), y = b.externalReplies.get(id);
      if (x?.length !== y?.length || x?.some((reply, i) => reply !== y?.[i])) return false;
    }
    if (message.step?.call?.name.toLowerCase() !== 'sendmessage') continue;
    const x = a.pairs.get(id), y = b.pairs.get(id);
    if (x !== y && (!x || !y || x.answered !== y.answered || x.ended !== y.ended || x.withdrawn !== y.withdrawn ||
        x.question !== y.question || x.answer !== y.answer || x.reply?.from !== y.reply?.from || x.reply?.incomingId !== y.reply?.incomingId)) return false;
  }
  return true;
}

function samePrefix(cp: StagePrefixCheckpoint, entry: StageCacheEntry, projection: StageProjection, snapshot: RuntimeSnapshot): boolean {
  const prev = entry.projection;
  const frozen = projection.settledPrefix;
  if (frozen && frozen.settledVersion === prev.settledPrefix?.settledVersion && cp.splitIdx === frozen.splitIdx) return true;
  if (!sameMessages(projection, prev, 0, cp.splitIdx)) return false;
  if (prev === projection || projection.patchedFrom?.base === prev.identity) return true;
  for (let n = 0; n < cp.notesPlaced; n++) {
    if (projection.anamnesisNotes[n] !== prev.anamnesisNotes[n]) return false;
  }
  const attempts = roundsOf(snapshot.activities), previous = roundsOf(entry.snapshot.activities);
  for (const [id, act] of cp.prefixActivities) {
    if (projection.activities.get(id) !== act || attempts.get(id)?.at(-1) !== previous.get(id)?.at(-1) ||
        projection.actorsByRoot.get(id)?.length !== prev.actorsByRoot.get(id)?.length) return false;
  }
  return harvestSignature(projection, cp.prefixActivities) === cp.prefixHarvestSig;
}
/** Uses the demo's row builder but reads only real messages and activities. */
type Responses = Readonly<Record<string, QuestionDraft & {readonly answers?: Readonly<Record<string, import('../../runtime/contracts.js').Answer>>}>>;
type StageArgs = [snapshot: RuntimeSnapshot, sessionId: string, view: string, width: number,
  folds: Readonly<Record<string, boolean>>, hovered: string | null, responses?: Responses, roles?: ActorStyles, controls?: StageControls];

export function buildStageRows(...args: [...StageArgs, streamedRows?: readonly SceneRow[]]): readonly SceneRow[] {
  return renderStage(undefined, ...args);
}

interface PlanPrefix {
  readonly version: number;
  readonly blocks: number;
  readonly rounds: number;
  readonly notes: number;
  readonly seen: ReadonlySet<string>;
  readonly footers: ReadonlySet<string>;
  readonly refresh: (hovered: string | null) => void;
}
interface StagePlan {
  prefix?: PlanPrefix;
  reuse?: RowDocument;
  document?: RowDocument;
  refresh?: (hovered: string | null) => void;
  refreshCards?: (projection: StageProjection) => void;
  refreshInteractions?: (responses: Responses, controls: StageControls) => void;
  tail?: {message: Message; round: TailRound};
  fixed?: boolean;
}
interface StageState {
  snapshot: RuntimeSnapshot;
  projection: StageProjection;
  prefixKey: string;
  key: string;
  activeShortcutsId: string;
  responseKeys?: ReadonlyMap<string, string> | undefined;
  roles: ActorStyles;
  rev: number;
  width: number;
  hovered: string | null;
  folds: Readonly<Record<string, boolean>>;
  live: LiveState;
  plan: StagePlan;
}
const stages = new WeakMap<RowDocument, StageState>();

/** The caller owns one document per mounted timeline. Never put it in the full-layout caches. */
export function buildStageDocument(...args: [...StageArgs, previous?: RowDocument, streamed?: RowDocument]): RowDocument {
  const started = perf.active ? performance.now() : 0;
  const [snapshot, sessionId, view, width, folds, hovered, responses, roles = cast, controls = {}, previous, streamed] = args;
  const finish = (doc: RowDocument) => {
    if (perf.active) perf.recordRender('stage_rows', performance.now() - started,
      {messages: messageFrame(snapshot).length, rows: doc.length, reusedStream: doc === streamed});
    return doc;
  };
  const ui = uiSettings();
  const policy = controls.toolOutput ?? ui.toolOutput;
  const projection = messageProjection(snapshot, sessionId, view, policy, timelineLook().grouped);
  const live = liveCardState(projection);
  const pendingList = pendingInteractions(snapshot, sessionId, view);
  const hasPending = pendingList.length > 0;
  const activeShortcutsId = controls.activeShortcutsId ?? '';
  let responseKeys: Map<string, string> | undefined;
  if (hasPending) {
    responseKeys = new Map();
    for (const req of pendingList) {
      if (req.requestId === controls.focusedQuestionId) continue;
      responseKeys.set(req.requestId, JSON.stringify(responses?.[req.requestId] ?? null));
    }
  }
  const prefixKey = JSON.stringify([sessionId, view, activeThemeFamily(), controls.projectRoot, policy, ui.thinkingDisplay, ui.diffLayout,
    userLabelRevision(), imageRevision(), controls.focusedStop, controls.hoveredStop, [...controls.stopping ?? []]]);
  const key = JSON.stringify([prefixKey, controls.focusedQuestionId, controls.approvalsAway === true]);
  const old = previous && stages.get(previous);
  const rev = themeRevision();
  if (previous && old && key === old.key && roles === old.roles && shallowEqualBoolMap(old.folds, folds) &&
      snapshot.interactions === old.snapshot.interactions && old.live.size === live.size &&
      [...live].every(([m, value]) => old.live.get(m) === value)) {
    const tail = old.plan.tail;
    const last = projection.streamLast ?? projection.messages.at(-1);
    const stream = tail && last && last.id === tail.message.id && projection.patchedFrom?.base === old.projection.identity &&
      projection.patchedFrom.minChangedIndex === projection.offset + projection.messages.length - 1;
    const changed = old.rev !== rev || old.width !== width || old.hovered !== hovered;
    const changedInteractions = hasPending ? pendingList.filter(req =>
      req.requestId !== controls.focusedQuestionId &&
      (old.responseKeys?.get(req.requestId) !== responseKeys?.get(req.requestId) ||
        (old.activeShortcutsId !== activeShortcutsId &&
          (req.requestId === old.activeShortcutsId || req.requestId === activeShortcutsId)))) : [];
    const interactionChanged = changedInteractions.length > 0;
    const patchedCards = projection.patchedFrom?.base === old.projection.identity && !old.plan.fixed
      ? projection.patchedFrom.cards : undefined;
    const cards = patchedCards && !pendingList.some(request =>
      request.kind === 'permission' && request.scriptCallId && patchedCards.has(request.activityId))
      ? patchedCards : undefined;
    if ((projection === old.projection || stream || cards) && !((changed || interactionChanged) && old.plan.fixed)) {
      if (cards) {
        old.plan.refreshCards!(projection);
        for (const [id, subtitle] of cards) {
          const anchor = roundsOf(snapshot.activities).get(id)?.[0]?.activityId ?? id;
          if (!subtitle && !(hasPending ? stageFoldOpen(snapshot, anchor, folds) : folds[anchor])) continue;
          const index = previous.blockFor(anchor);
          if (index !== undefined) previous.invalidate(index, true);
        }
      }
      if (stream && tail && last) {
        tail.message = last;
        const sources = tail.round.synopsisSources!;
        sources[sources.length - 1] = last;
        delete tail.round.synopsis;
        previous.invalidate(previous.blockByMessageId.get(last.id)!, true);
      }
      if (interactionChanged) {
        old.plan.refreshInteractions?.(responses ?? {}, controls);
        const attempts = roundsOf(snapshot.activities);
        const invalidated = new Set<number>();
        for (const req of changedInteractions) {
          const direct = previous.blockFor(req.requestId);
          if (direct !== undefined && !invalidated.has(direct)) {
            invalidated.add(direct);
            previous.invalidate(direct);
          }
          if (req.activityId) {
            const ownerAnchor = attempts.get(req.activityId)?.[0]?.activityId ?? req.activityId;
            const host = previous.blockFor(ownerAnchor);
            if (host !== undefined && !invalidated.has(host)) {
              invalidated.add(host);
              previous.invalidate(host);
            }
          }
        }
        if (!invalidated.size) previous.revision++;
      }
      if (changed) {
        old.plan.prefix?.refresh(hovered);
        old.plan.refresh?.(hovered);
        if (old.width !== width) previous.rescaleForWidth(width);
        else if (old.rev !== rev) previous.invalidateAppearance();
        else if (old.hovered !== hovered) {
          for (const id of [old.hovered, hovered]) {
            if (!id) continue;
            const index = previous.blockFor(id);
            if (index !== undefined) previous.invalidateBlockAppearance(index);
          }
        }
      }
      Object.assign(old, {snapshot, projection, width, rev, hovered, activeShortcutsId, responseKeys});
      return finish(previous);
    }
  }
  const plan: StagePlan = {};
  const prefix = old?.plan.prefix;
  if (previous && old && prefix && prefix.version === projection.settledPrefix?.settledVersion &&
      old.prefixKey === prefixKey && roles === old.roles && old.rev === rev && old.width === width &&
      !old.plan.fixed && shallowEqualBoolMap(old.folds, folds) &&
      !projection.groupedOutages.length &&
      !prefixTouchedByInteractions(snapshot, projection.settledPrefix) &&
      !prefixTouchedByInteractions(old.snapshot, projection.settledPrefix) &&
      [...projection.settledPrefix.liveCards].every(m => old.live.get(m) === live.get(m))) {
    if (old.hovered !== hovered) {
      prefix.refresh(hovered);
      for (const id of [old.hovered, hovered]) {
        if (!id) continue;
        const index = previous.blockFor(id);
        if (index !== undefined && index < prefix.blocks) previous.invalidateBlockAppearance(index);
      }
    }
    plan.prefix = prefix;
    plan.reuse = previous;
  }
  renderStage(plan, snapshot, sessionId, view, width, folds, hovered, responses, roles, controls);
  const doc = plan.document!;
  if (previous && doc !== previous && old?.prefixKey === prefixKey) doc.inheritAnchors(previous);
  stages.set(doc, {snapshot, projection, prefixKey, key, activeShortcutsId, responseKeys, roles, rev, width, hovered, folds: {...folds}, live, plan});
  return finish(doc);
}

interface PlannedRow extends SceneRow {readonly block?: TimelineBlock}

function renderStage(plan: StagePlan | undefined, snapshot: RuntimeSnapshot, sessionId: string, view: string, width: number,
  folds: Readonly<Record<string, boolean>>, hovered: string | null, responses: Responses = {}, roles: ActorStyles = cast, controls: StageControls = {},
  streamedRows?: readonly SceneRow[], full?: StageProjection): readonly SceneRow[] {
  const perfStart = perf.active ? performance.now() : 0;
  let viewColor = windowAccent(view, ownerColor(view, roles));
  let builder = createBuilder(width, hovered, roles, viewColor);
  let look = timelineLook();
  const {projectRoot} = controls;
  const attempts = roundsOf(snapshot.activities);
  const projection = full ?? messageProjection(snapshot, sessionId, view, controls.toolOutput ?? uiSettings().toolOutput, look.grouped);
  let cards = projection;
  if (plan) {
    plan.refreshCards = next => {cards = next;};
    plan.refreshInteractions = (nextResponses, nextControls) => {
      responses = nextResponses;
      controls = nextControls;
    };
  }
  const transcriptFor = (id: string) => cards.streamed?.get(id) ?? cards.staged.get(id) ?? projection.staged.get(id);
  const {messages, activities, actorsByRoot, tags, anamnesisNotes: notes, harvestCorners, lastMessage, waiting, ungrouped, thinking, pairs, underAsk, retryNotices, retryBurstAt, absorbedFailures, supersededFailures, healRows, groupedOutages, groupAt, absorbed, editRuns, editAbsorbed} = projection;
  const ui = uiSettings();
  // A decode invalidates the stage and its prefix, not every settled text, heading and collapsed group.
  const computeLayoutRev = () => (projectRoot ?? '') + ':' + activeThemeFamily() + ':' + themeRevision() + ':' + userLabelRevision() + ':' + ui.diffLayout + ':' + (controls.toolOutput ?? ui.toolOutput);
  let layoutRev = computeLayoutRev();
  let rev = layoutRev + ':' + imageRevision();
  const liveKeys = liveCardState(projection);
  const thinkingDisplay = ui.thinkingDisplay;
  const hasAnyPending = snapshot.interactions.some(request => request.status === 'pending');
  const pending = hasAnyPending ? snapshot.interactions.filter(request => request.sessionId === sessionId && request.status === 'pending' && (isDirector(view) || request.ownerId === view)) : [];
  const interactionKey = JSON.stringify([controls.focusedQuestionId, controls.activeShortcutsId, controls.approvalsAway === true,
    pending.map(request => responses[request.requestId])]);
  const cacheable = !plan && !controls.focusedStop && !controls.hoveredStop && !controls.stopping?.size &&
    (pending.length > 0 || !controls.focusedQuestionId && !controls.activeShortcutsId);
  const stageCacheKey = sessionId + '\0' + view;
  const cachedEntries = stageCache.get(stageCacheKey);
  let activeCheckpoint: StagePrefixCheckpoint | undefined;
  let continuation: RoundCheckpoint | undefined;
  const repaint = new Set<string>();
  if (cachedEntries && cacheable) {
    const entry = cachedEntries.find(item => item.width === width);
    if (entry && entry.rev === rev && entry.thinkingDisplay === thinkingDisplay && entry.roles === roles && shallowEqualBoolMap(entry.folds, folds)) {
      const cp = entry.checkpoint;
      const sameHover = hoverUnchanged(entry.hovered, hovered, entry.layoutHoverIds, cp?.layoutHoverIds);
      if (cp && entry.hovered !== hovered) {
        for (const id of [entry.hovered, hovered]) if (id && cp.localRows.has(id)) repaint.add(id);
      }
      const sameLive = liveKeys.size === entry.liveCardState.size && [...liveKeys].every(([m, key]) => entry.liveCardState.get(m) === key);
      if (entry.snapshot === snapshot && entry.interactionKey === interactionKey && sameLive && sameHover && !repaint.size) {
        if (perf.active) perf.recordRender('stage_rows', performance.now() - perfStart, {messages: messageFrame(snapshot).length, rows: entry.rows.length, reusedStream: entry.rows === streamedRows});
        return entry.rows;
      }
      if (!groupedOutages.length && !entry.groupedOutageCount && entry.notesCount === notes.length) {
        if (cp && hoverUnchanged(entry.hovered, hovered, cp.layoutHoverIds) &&
            !pending.some(request => cp.prefixActivities.has(request.activityId) || cp.foldIds.has(request.requestId)) &&
            samePrefix(cp, entry, projection, snapshot)) {
          activeCheckpoint = cp;
          for (const [message, key] of cp.prefixLiveCardState) {
            if (liveKeys.get(message) === key) continue;
            if (!cp.localRows.has(message.id)) {activeCheckpoint = undefined; break;}
            repaint.add(message.id);
          }
        }
        const saved = entry.continuation;
        if (saved && activeCheckpoint === cp && !pending.length && sameHover && sameLive &&
            (projection === entry.projection || projection.patchedFrom?.base === entry.projection.identity) &&
            sameMessages(projection, entry.projection, cp?.splitIdx ?? 0, saved.splitIdx)) continuation = saved;
      }
    }
  }
  // A new layout (fold policy, changed prefix control, different mount)
  // needs all descriptors. The usual update starts at the exact saved turn.
  if (projection.offset && !plan?.reuse && (activeCheckpoint?.splitIdx !== projection.offset || repaint.size)) {
    return renderStage(plan, snapshot, sessionId, view, width, folds, hovered, responses, roles, controls, streamedRows,
      {...projectMessages(snapshot, sessionId, view, controls.toolOutput ?? ui.toolOutput, look.grouped, undefined, false), settledPrefix: projection.settledPrefix!});
  }
  const pendingPermissions = pending.filter(request => request.kind === 'permission');
  const renderedRequests = new Set<string>();
  const requests = new Map<string, Interaction[]>();
  for (const request of pending) {
    const group = requests.get(request.activityId) ?? [];
    group.push(request); requests.set(request.activityId, group);
  }
  const animated = (activity: RuntimeSnapshot['activities'][number]) => activity.status === 'running' &&
    !['approval', 'question', 'retry'].includes(activity.phase ?? '') && !requests.has(activity.activityId) &&
    !waiting.has(activity.activityId);
  /** A temporary state that replaces the stage text while it holds: pending answer/approval, provider retry, compaction. */
  const temporaryState = (ownerId: string, activityId?: string): {label: string; clockStart?: number} | undefined => {
    const asked = pending.find(request => activityId ? request.activityId === activityId : request.ownerId === ownerId);
    if (asked) return {label: asked.kind === 'permission' ? 'Awaiting approval' : 'Awaiting your answer'};
    if (!cards.liveActivities.length) return undefined;
    const mine = cards.liveActivities.filter(item => activityId ? item.activityId === activityId : item.ownerId === ownerId);
    const compacting = mine.find(item => item.phase === 'compacting' || item.stage === 'Compacting context');
    if (compacting) return {label: 'Compacting context'};
    const retrying = mine.find(item => item.phase === 'retry');
    if (retrying) return {label: reconnectLabel(retrying.retry), ...(retrying.retrySince !== undefined ? {clockStart: retrying.retrySince} : {})};
    return undefined;
  };
  /** A card's temporary state and live subtitle. `Reconnecting (n/m)` is drawn as the live part of a folded card so its clock runs; any other card names it as text. */
  const cardState = (activity: RuntimeSnapshot['activities'][number], folded: boolean): {override: string | undefined; live: LiveStatus | undefined} => {
    const temporary = temporaryState(activity.ownerId, activity.activityId);
    if (temporary?.clockStart !== undefined && folded && activity.status === 'running') return {override: undefined, live: {activity: temporary.label, clockStart: temporary.clockStart}};
    return {override: temporary?.label, live: activityLive(activity, transcriptFor(activity.activityId), temporary?.label, folded, projectRoot)};
  };
  const seen = new Set<string>();
  type Frame = Parameters<typeof insetFrame>[0];
  const defaultFolds = !hasAnyPending && thinkingDisplay === 'folded' && !Object.keys(folds).length;
  const groupExpanded = (group: ToolGroup) => folds[group.id] ?? !!group.live;
  const open = (id: string) => hasAnyPending
    ? stageFoldOpen(snapshot, id, folds)
    : !defaultFolds && (folds[id] ?? (thinkingDisplay !== 'folded' && thinking.has(id)));
  // Tool-owned nested folds (swarm jobs) change a message layout without changing the message.
  const nestedKey = (message: Message): string => {
    // A tool body's `… N more lines` expander is a fold of its own (`<id>-more`) that also changes the layout.
    const faultFold = faultFoldId(message.id);
    const bodyFold = expanderId(message.id);
    const more = (open(bodyFold) ? 'm' : '') + (hovered === bodyFold ? 'h' : '') + (hovered === imageFoldId(message.id) ? 'i' : '')
      + (open(faultFold) ? 'f' : '') + (open(expanderId(faultFold)) ? 'F' : '') + (hovered === faultFold ? 'g' : hovered === expanderId(faultFold) ? 'G' : '')
      + (() => {const burstFold = retryBurstAt.get(message.id) && faultFoldId(retryBurstAt.get(message.id)!.id); return burstFold ? (open(burstFold) ? 'b' : '') + (open(expanderId(burstFold)) ? 'B' : '') + (hovered === burstFold ? 'c' : hovered === expanderId(burstFold) ? 'C' : '') : '';})();
    // Script owns its code, output, groups and native cards (including their
    // images, faults and expanders) under the same nested id prefix.
    if (message.step?.script || message.step?.call?.name === 'Script') {
      if (defaultFolds && !hovered) return more;
      const opened = Object.keys(folds).filter(id => folds[id] && isJobFoldFor(id, message.id));
      return more + JSON.stringify([opened, hovered && isJobFoldFor(hovered, message.id) ? hovered : null]);
    }
    const jobs = message.step?.swarm?.jobs;
    if (!jobs) return more;
    const jobState = jobs.map((_, index) => {
      const id = jobFoldId(message.id, index), fault = faultFoldId(id);
      return (open(id) ? '1' : '0') + (open(expanderId(id)) ? 'm' : '') + (open(fault) ? 'f' : '') + (open(expanderId(fault)) ? 'F' : '');
    }).join('');
    return more + jobState + '|' + (hovered !== null && isJobFoldFor(hovered, message.id) ? hovered : '');
  };
  // Only the last heading names the following work. Earlier headings remain ordinary prose.
  const drawHeading = (message: Message, frame?: Frame, grouped = false) => {
    const heading = summaryHeading(message);
    if (!heading) return;
    const titles = grouped ? heading.titles.slice(0, -1) : heading.titles;
    if (!titles.length) return;
    const rail = resolveRailColor(viewColor, 'surface', Boolean(frame?.nested || frame?.leftCols));
    builder.pushProse(intentHeadingId(message.id), titles.join('\n'), rail, 'header', frame, undefined, palette.fg);
  };
  const body = (message: Message, frame?: Frame, runArg?: readonly Message[]) => {
    const activity = message.activityId ? activities.get(message.activityId) : undefined;
    if (thinking.has(message.id)) {
      drawHeading(message, frame);
      const burst = retryBurstAt.get(message.id);
      if (burst) retryBurstRow(builder, burst, frame, message.ownerId);
      const healed = healRows.get(message.id);
      if (healed) {
        const healId = healedNoticeFoldId(message.id), count = healed.retries === 1 ? '1 retry' : `${healed.retries} retries`;
        pushNoticeRow(builder, {id: healId, label: `Recovered ${healed.what}` + (healed.retries > 0 ? ` after ${count}` : ''),
          text: (healed.details ?? []).map((detail, index) => `${index + 1}. ${detail}`).join('\n'), expanded: open(noticeFoldId(healId)), bodyExpanded: open(expanderId(healId)),
          rail: resolveRailColor(viewColor, 'surface', Boolean(frame?.nested || frame?.leftCols)), frame});
      }
      return;
    }
    // The runtime's own words (a context note, a failed save, a plan file problem) are one dim row wherever they fall; a timeline error card is the one exception.
    if (!message.kind && (message.role === 'notice' || (message.role === 'system' && !isTimelineError(message)))) {
      pushNoticeRow(builder, {id: message.id, label: systemNoticeLabel(message.text), text: message.text, expanded: open(noticeFoldId(message.id)), bodyExpanded: open(expanderId(message.id)),
        rail: resolveRailColor(viewColor, message.role === 'system' || !message.ownerId || message.ownerId === 'system' ? 'system' : 'surface', Boolean(frame?.nested || frame?.leftCols)), frame,
        ...(isFailureNotice(message.text) ? {tone: 'error' as const} : {})});
      return;
    }
    const isUser = message.role === 'user' && inputKind(message) !== 'director' && inputKind(message) !== 'collaboration';
    const isSystem = message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system'));
    // Text accents follow who wrote the text, not the surface: an actor's report keeps its colour in the Director window; briefs keep their author's.
    const author = message.role === 'assistant' ? message.ownerId : inputKind(message) === 'collaboration' && message.source ? message.source.toLowerCase() : DIRECTOR_ID;
    const rail = resolveRailColor(viewColor, isUser ? 'user' : isSystem ? 'system' : 'surface', Boolean(frame?.nested || frame?.leftCols));
    const accent = isUser || isSystem ? rail : ownerColor(author, roles);
    const systemError = isTimelineError(message);

    const frameKey = (frame ? frame.innerWidth + ':' + (frame.bg ?? '') : '') + '|' + (frame?.surfaceColor ?? viewColor);
    // A running, stoppable tool draws its `■ Stop` state (stopping, focused, hovered) into the row.
    const stoppable = isCancellableStep(message.step);
    const stop = {disabled: controls.stopping?.has(message.id) ?? false, focused: controls.focusedStop === message.id, hovered: controls.hoveredStop === message.id};
    const run = runArg ?? editRuns.get(message.id)?.messages;
    const runKey = run ? run.map(item => item.id + ':' + (item.step?.state ?? '') + ':' + (item.step?.elapsedMs ?? 0) + ':' + item.text.length).join('|') : null;
    const synopsisId = synopsisFoldId(message.id);
    const isCardOpen = liveScript(message) && folds[message.id] === undefined || Boolean((message.kind || systemError) && open(message.id));
    const pair = pairs.get(message.id);
    const replyId = replyFoldId(message.id), replyKey = pair?.reply ? `${pair.reply.from}:${open(expanderId(replyId)) ? 1 : 0}${hovered === expanderId(replyId) ? 1 : 0}` : '';
    const pairKey = pair ? `${pair.answered ? 1 : 0}:${pair.ended ? 1 : 0}:${pair.withdrawn ? 1 : 0}:${pair.question ?? ''}:${pair.answer ?? ''}:${replyKey}` : '';
    const stopKey = stoppable ? `${stop.disabled ? 1 : 0}${stop.focused ? 1 : 0}${stop.hovered ? 1 : 0}` : '';
    const synOpen = message.role === 'assistant' && open(synopsisId);
    const settledReply = message.role === 'assistant' && !message.kind && !message.droppedByAttempt && activity && isFinished(activity.status);
    const messageRev = message.kind === 'tool' && isCardOpen ? rev : layoutRev;
    const key = plan ? '' : `${messageRev}|${liveKeys.get(message) ?? ''}|${width}|${frameKey}|${rail}|${accent}|${isCardOpen ? 1 : 0}|${hovered === message.id ? 1 : 0}|${nestedKey(message)}|${pairKey}|${stopKey}|${runKey ?? ''}|${settledReply ? 1 : 0}|${synOpen ? 1 : 0}|${hovered === synopsisId ? 1 : 0}|${hovered !== null && isCopyTargetFor(hovered, message.id) ? hovered : ''}`;
    let layouts = plan ? undefined : messageLayouts.get(message);
    if (!layouts && !plan) {layouts = new Map(); messageLayouts.set(message, layouts);}
    const approvals = message.step?.script && pendingPermissions.filter(item =>
      item.kind === 'permission' && message.step!.script!.some(row => row.call.id === item.scriptCallId));
    let rows = approvals?.length ? undefined : layouts?.get(key);
    if (!rows) {
      const chunk = createBuilder(width, hovered, roles, viewColor);
      if (systemError) {
        // The title row names what failed; the reason is drawn once, as the `⎿ Error` corner under it.
        const innerWidth = Math.max(1, (frame?.innerWidth ?? chunk.contentWidth) - 4);
        const lines = message.text.trim().split(/\r?\n/).filter(line => line.trim());
        const firstLine = lines[0]?.trim() || 'Request failed';
        const title = message.systemTitle?.trim() || 'Error';
        const hasOwnTitle = title.toLowerCase() !== 'error' && title !== firstLine;
        chunk.pushOrdinaryCard({
          id: message.id, kind: 'Tool',
          title: clipLine(hasOwnTitle ? title : message.systemEventKind === 'model_error' ? 'Model request' : 'Command', innerWidth),
          markColor: palette.error,
          bodyLines: [], open: false, fixed: true, railColor: rail,
          ...(frame ? {parentFrame: frame} : {}),
          afterHeader: inner => pushCornerFault(chunk, {id: message.id, fault: {label: 'Error', tone: 'error', lines: lines.length ? lines : [firstLine]},
            expanded: open(faultFoldId(message.id)), bodyExpanded: open(expanderId(faultFoldId(message.id))), frame: inner}),
        });
      } else if (run && run.length > 1) {
        renderEditRun({builder: chunk, message, cwd: projectRoot, ...(frame ? {frame} : {}), open: open(message.id), isOpen: open, accent: rail}, run);
      } else if (message.kind === 'tool') {
        const call = messageToolCall(message);
        const ui = getToolUI(call?.name ?? '');
        // The `auto` approval model decided this call: one dim corner row says so under the tool row (rule and human decisions leave no mark).
        // It hangs first: the decision came before the result, so it sits above any `⎿ Error` corner of the same row.
        const auto = message.step?.auto;
        if (auto) chunk.leadCorner(inner => pushCornerText(chunk, message.id + '-auto', [auto.decision === 'approved' ? 'Auto-approved' : 'Auto-denied', auto.reason], inner));
        (ui.render ?? renderDefaultTool)({builder: chunk, message, cwd: projectRoot, ...(call ? {call} : {}),
          ...(approvals?.length ? {renderApproval: (callId: string, parent: Frame) => {
            for (const request of approvals) if (request.kind === 'permission' && request.scriptCallId === callId) interaction(request, parent, chunk);
          }} : {}),
          ...(frame ? {frame} : {}), open: !!approvals?.length || isCardOpen, isOpen: open, accent: rail, ownerSymbol: isDirector(message.ownerId) ? '◈' : roles[message.ownerId]?.symbol ?? '◇',
          ...(stoppable ? {stop} : {}), ...(pairs.has(message.id) ? {pairing: pairs.get(message.id)!} : {})});
        chunk.takeLeadCorner()?.(frame as FrameWrap);
      } else if (message.kind) chunk.pushOrdinaryCard({id: message.id, ownerId: message.ownerId, kind: 'Thinking',
        title: message.step?.title ?? 'Thinking', bodyLines: [compactParagraphs(message.text)],
        ...(message.step ? {step: message.step} : {}),
        open: open(message.id), railColor: rail, ...(frame ? {parentFrame: frame} : {})});
      else if (message.role === 'assistant') {
        // A synopsis ending the reply is round memory: it folds into one row under the text, and while streaming not a character of it shows.
        // Once settled, release any held prefix that did not become a real block.
        const parsed = parseSynopsis(message.text);
        const prose = settledReply ? parsed.answer.trimEnd() : visibleWhileStreaming(message.text);
        if (look.speech && !frame) {if (prose.trim()) look.speech.owner(chunk, {id: message.id, text: prose, clock: message.time ? formatFinishTime(message.time, message.time) : '', owner: message.ownerId}, roles);}
        else chunk.pushMarkdown(message.id, prose, rail, frame, accent);
        // Keep the original row IDs and source offsets. Only the boundary after the last received word is new.
        if (message.droppedByAttempt && prose.trim()) {
          chunk.pushProse(message.id + '-interrupted', '◌ Reply interrupted', rail, 'body', frame, undefined, palette.warning);
        }
        const synopsis = !message.droppedByAttempt && parsed.synopsis;
        if (synopsis) pushSynopsis(chunk, synopsisId, synopsis, open(synopsisId), rail, frame);
      }
      else {
        if (isUser && message.attachments?.length) pushImageProse(chunk, message.id, message.text, message.attachments, rail, frame);
        else chunk.pushProse(message.id, message.text, rail, 'body', frame, undefined, isSystem ? palette.system : undefined);
      }
      rows = chunk.rows;
      if (layouts && !approvals?.length) {
        if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
        layouts.set(key, rows);
      }
    }
    if (!frame && rows.length === 1 && message.kind === 'tool' && !isCardOpen && rows[0]!.hover?.foldId === message.id) {
      localCards.set(rows[0]!, {message});
    }
    for (const row of rows) builder.rows.push(row);
    const replies = projection.externalReplies.get(message.id);
    if (replies) pushReplyReferences(builder, replies, frame);
    const receipts = projection.shellReceipts.get(message.id);
    if (receipts) for (const receipt of receipts) pushShellReceipt(builder, receipt, rail, frame, open);
  };
  const activeStop = (activityId: string) => ({disabled: controls.stopping?.has(activityId) ?? false,
    focused: controls.focusedStop === activityId, hovered: controls.hoveredStop === activityId});
  const closedGroup = (message: Message, group: ToolGroup, rail: string) => {
    if (plan) {
      pushToolGroupCard(builder, group, {ownerId: message.ownerId, verbs: roles[message.ownerId]?.activityVerbs,
        open: false, railColor: rail, renderChild: (child, inner) => body(child, inner)});
      return;
    }
    const anchorMsg = group.headingMessage ?? group.messages[0]!;
    const key = `${layoutRev}|${width}|${viewColor}|${rail}|${hovered === group.id ? 1 : 0}|${group.id}|${group.sig ?? ''}|${group.messages.length}|${group.messages.at(-1)?.id ?? ''}|${group.elapsedMs}|${group.targets.join(',')}|${group.live ? 1 : 0}`;
    let layouts = toolGroupLayouts.get(anchorMsg);
    if (!layouts) {layouts = new Map(); toolGroupLayouts.set(anchorMsg, layouts);}
    let rows = layouts.get(key);
    if (!rows) {
      const chunk = createBuilder(width, hovered, roles, viewColor);
      pushToolGroupCard(chunk, group, {ownerId: message.ownerId, verbs: roles[message.ownerId]?.activityVerbs, open: false, railColor: rail,
        renderChild: (child, inner) => body(child, inner)});
      rows = chunk.rows;
      if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
      layouts.set(key, rows);
    }
    if (rows.length === 1 && rows[0]!.hover?.foldId === group.id) localCards.set(rows[0]!, {message, group});
    for (const row of rows) builder.rows.push(row);
  };

  if (activeCheckpoint && repaint.size) {
    const cp = activeCheckpoint;
    const rows = cp.rows.slice();
    for (const id of repaint) {
      const index = cp.localRows.get(id)!;
      const {message, group} = localCards.get(rows[index]!)!;
      if (group) closedGroup(message, group, resolveRailColor(viewColor, 'surface', false));
      else body(message);
      const row = builder.rows[0];
      const valid = builder.rows.length === 1 && row?.hover?.foldId === id && localCards.has(row);
      builder.rows.length = 0;
      if (!valid || !row) {activeCheckpoint = undefined; continuation = undefined; break;}
      rows[index] = row;
    }
    if (activeCheckpoint) activeCheckpoint = {...cp, rows, prefixLiveCardState: liveCardState(projection, cp.splitIdx)};
  }
  const settledRounds = activeCheckpoint?.settledRounds ?? [];
  const roundBase = plan?.prefix?.rounds ?? settledRounds.length;
  const tailRounds: TailRound[] = [];
  let activeTailRound: TailRound | undefined;
  const openTailRound = (startRawIdx: number, headerMessageId: string, prompt: string, startAt = 0): TailRound => {
    if (activeTailRound) activeTailRound.endRawIdx = Math.max(activeTailRound.startRawIdx, startRawIdx - 1);
    const created: TailRound = {
      index: roundBase + tailRounds.length,
      startRawIdx,
      endRawIdx: startRawIdx,
      headerMessageId,
      prompt,
      startAt,
      endAt: 0,
      stepElapsedMs: 0,
      activityIds: new Set(),
    };
    tailRounds.push(created);
    activeTailRound = created;
    return created;
  };
  const touchRoundActivity = (target: TailRound, act: ActorActivity | undefined) => {
    if (!act || act.kind === 'anamnesis' || isOutageWake(act) || target.activityIds.has(act.activityId)) return;
    target.activityIds.add(act.activityId);
    if (act.startedAt && act.startedAt > 0) target.startAt = target.startAt > 0 ? Math.min(target.startAt, act.startedAt) : act.startedAt;
    if (act.finishedAt && act.finishedAt > 0) target.endAt = Math.max(target.endAt, act.finishedAt);
    if (isDirector(view) && actorsByRoot.size > 0) {
      const siblings = actorsByRoot.get(act.rootActivityId ?? act.activityId);
      if (siblings) for (const sib of siblings) touchRoundActivity(target, sib);
    }
  };
  /** Where the last block or arrival row of a dispatch ended: news right below its own block needs no mark. */
  let lastDispatch: {anchor: string; rows: number} | undefined;
  /** A grouped dispatch is a block of its own: the tool rows that follow keep their distance, as words do. */
  const afterDispatch = () => lastDispatch?.rows === builder.rows.length ? 'prose' : undefined;
  /** A message that sits in its dispatch block leaves at most one row where it arrived; a run of them for one dispatch leaves one. */
  const received = (id: string, message: Message): boolean => {
    const arrival = projection.exchanges?.arrivals.get(id);
    if (!arrival) return false;
    const {anchor, exchangeId: target, from} = arrival, activity = activities.get(anchor);
    if (!activity) return false;
    if (lastDispatch?.anchor === anchor && lastDispatch.rows === builder.rows.length) return true;
    const mark = id + '-received';
    stage.place(() => defer(mark, chunk => look.received(chunk, {id: mark, from, title: dispatchTitle(activity, undefined, roles), time: message.time, target, openFold: anchor}, roles)));
    lastDispatch = {anchor, rows: builder.rows.length};
    return true;
  };
  const failure = (activityId: string) => {
    const activity = activities.get(activityId);
    if (!activity || (attempts.has(activityId) && attempts.get(activityId)!.at(-1) !== activity) || !isUnsuccessful(activity.status) || isOutageWake(activity) || absorbedFailures.has(activityId) || supersededFailures.has(activityId)) return;
    if (round !== null && builder.rows.at(-1)?.tone !== 'spacer') {
      defer('spacer-' + activityId, () => builder.pushBlank(activity.status === 'failed' ? palette.error : palette.muted), 1);
    }
    defer(activityId, () => drawFailure(activity), 1, {foldId: activityId});
  };
  const drawFailure = (activity: ActorActivity) => {
    const activityId = activity.activityId;
    if (activity.status === 'cancelled') {
      const detail = activity.detail.trim();
      const byDirector = activity.stopReason === 'cancelled_by_director' ||
        (!activity.stopReason && /director/i.test(detail));
      const label = byDirector ? 'Stopped by Director' : 'Stopped by user';
      const hideDetail = !detail || /^(?:Stopped|Cancelled)(?:\s+by\s+.*)?\.?$/i.test(detail) ||
        (activity.summary?.report !== undefined && detail === activity.summary.report.trim());
      const extra = hideDetail ? [] : [detail];
      builder.pushOrdinaryCard({id: activityId, kind: 'Tool', title: label, markColor: palette.muted, bodyLines: extra, open: extra.length > 0 && open(activityId), fixed: extra.length === 0, railColor: palette.muted});
      return;
    }
    const rawLines = activity.detail.split('\n').map(line => line.trim()).filter(Boolean);
    const firstClean = (rawLines[0] ?? '').replace(/^Failure reason:\s*/i, '').trim() || 'Request failed';
    const stageKind = activity.stage && !/^(?:Failed|Error)$/i.test(activity.stage.trim()) ? activity.stage.trim() : 'Request failed';
    builder.pushOrdinaryCard({
      id: activityId, kind: 'Tool', title: stageKind,
      markColor: palette.error,
      bodyLines: [], open: false, fixed: true, railColor: palette.error,
      afterHeader: inner => pushCornerFault(builder, {id: activityId, fault: {label: 'Error', tone: 'error', lines: [firstClean, ...rawLines.slice(1)]},
        expanded: open(faultFoldId(activityId)), bodyExpanded: open(expanderId(faultFoldId(activityId))), frame: inner}),
    });
  };
  const interaction = (request: Interaction, parent?: Frame, target = builder) => {
    renderedRequests.add(request.requestId);
    // The focused question is rendered in the dedicated panel above the composer.
    if (request.requestId === controls.focusedQuestionId) return;
    const rail = resolveRailColor(viewColor, 'surface', Boolean(parent?.nested || parent?.leftCols));
    const draft = responses[request.requestId] ?? {questionIndex: 0, selected: 0, text: '', error: ''};
    if (request.kind === 'question') {
      getToolUI('AskUserQuestion').interaction?.render({builder: target, request, draft, answers: responses[request.requestId]?.answers ?? {},
        ...(parent ? {frame: parent} : {}), open: open(request.requestId), accent: rail});
      return;
    }
    const actorName = ownerHeader(request.ownerId, roles).replace(/^\S+\s+/, '');
    const accent = ownerColor(request.ownerId, roles);
    const multi = pendingPermissions.length > 1 ? {index: Math.max(0, pendingPermissions.findIndex(item => item.requestId === request.requestId)), total: pendingPermissions.length} : undefined;
    pushApproval(target, request, draft, {actorName, accent, rail, parent, multi, owner: request.ownerId, roles, shortcuts: controls.activeShortcutsId === request.requestId, away: controls.approvalsAway});
  };
  const scriptApprovalsFor = (message: Message): readonly Interaction[] => {
    if (!pendingPermissions.length || message.kind !== 'tool' || !message.step?.script?.length) return [];
    if (messageToolCall(message)?.name !== 'Script') return [];
    return pendingPermissions.filter(item =>
      item.kind === 'permission' && message.step!.script!.some(row => row.call.id === item.scriptCallId));
  };
  const claimScriptApprovals = (message: Message) => {
    for (const req of scriptApprovalsFor(message)) renderedRequests.add(req.requestId);
  };
  const claimActorRequests = (primary: ActorActivity, chain: readonly ActorActivity[] | undefined) => {
    const pendingList = requests.get(primary.activityId) ?? [];
    for (const req of pendingList) {
      if (req.kind !== 'permission' || !req.scriptCallId) renderedRequests.add(req.requestId);
    }
    if (!pendingPermissions.some(item => item.kind === 'permission' && item.scriptCallId)) return;
    const transcript = chain ? chain.flatMap(item => transcriptFor(item.activityId) ?? []) : transcriptFor(primary.activityId) ?? [];
    const cardMessages = transcript.filter(m => !underAsk.has(m.id));
    if (!cardMessages.some(m => m.kind === 'tool' && m.step?.script?.length)) return;
    const renderableItems = groupTimeline(cardMessages.filter(m => {
      if (isDelivery(m)) return true;
      if (m.droppedByAttempt) return false;
      if (m.role === 'user' && m.inputKind === 'human' && m.source === 'steered') return true;
      if (m.role === 'user' || (m.role === 'system' && isUnsuccessful(primary.status))) return false;
      if ((m.role as string) === 'context') return false;
      return !(m.role === 'assistant' && !m.kind && (!m.text || !m.text.trim()));
    }), {live: isUnfinished(primary.status), verbose: uiSettings().toolOutput === 'verbose'});
    for (const item of renderableItems) {
      if (item.type === 'message') claimScriptApprovals(item.message);
      else if (item.type === 'group' && groupExpanded(item)) {
        for (const child of item.messages) claimScriptApprovals(child);
      }
    }
  };
  // --- Speaker rounds: one header per speaker turn, with the thinking of the round folded into one row under it. ---
  // Speaker ordering (including deferred round openings) only needs one slot per
  // draw. A slot carries no laid-out text. The identical draw runs immediately
  // for full-array callers or against a fresh, width-specific builder on demand.
  const mayEndWithSpacer = new Set<TimelineBlock>();
  const defer = (id: string, draw: (target: RowBuilder) => void, estimate = 1,
      flags: Partial<Pick<TimelineBlock, 'turnStart' | 'foldId' | 'speaker' | 'live' | 'contains'>> & {trailingSpacer?: boolean} = {}) => {
    if (!plan) return draw(builder);
    const {trailingSpacer, ...blockFlags} = flags;
    const block: TimelineBlock = {
      id, messageId: id, roundIndex: activeTailRound?.index ?? 0, estimatedHeight: estimate, ...blockFlags,
      materialize(columns) {
        const outer = builder;
        width = columns;
        builder = createBuilder(width, hovered, roles, viewColor);
        try {
          draw(builder);
          const last = builder.rows.at(-1);
          const gapKind = blockGaps.get(block);
          if (gapKind && last && last.tone !== 'spacer') {
            if (gapKind === 'separate') builder.pushBlank('');
            else if (gapKind === 'prose' || last.bg || last.band?.rail || !last.action) builder.pushBlank(viewColor);
          }
          return builder.rows;
        } finally {
          builder = outer;
        }
      },
    };
    if (trailingSpacer) mayEndWithSpacer.add(block);
    const slot: PlannedRow = {messageId: id, line: 0, text: '', railColor: '', gutterCols: 0, softWrap: false,
      noSelect: true, tone: 'body', block};
    builder.rows.push(slot);
  };
  const blockGaps = new Map<TimelineBlock, 'card' | 'prose' | 'separate'>();
  if (plan) plan.refresh = nextHover => {
    hovered = nextHover;
    look = timelineLook();
    viewColor = windowAccent(view, ownerColor(view, roles));
    layoutRev = computeLayoutRev();
    rev = layoutRev + ':' + imageRevision();
  };
  const stage = speakerBlocks(builder, {roles, ...(plan && {defer, blockGap(previous: number, kind: 'card' | 'prose' | 'separate') {
    const block = (builder.rows[previous] as PlannedRow)?.block;
    if (!block || (kind !== 'card' && !mayEndWithSpacer.has(block))) return undefined;
    return () => {blockGaps.set(block, kind);};
  }})});
  let round: Round | null = null;
  let lastUserTime: number | undefined;
  // 'UpdateTaskProgress' stays for ledgers saved before the tool was removed.
  const hiddenSteps = ['LoadTools', '_GitStatus', 'UpdateTaskProgress', 'Actor'];
  let finalRound = false;
  const describeRound = (r: Round): TurnActivity | undefined => {
    const thinkingNow = r.messages.some(m => m.kind === 'thinking' && m.step?.state === 'running');
    const tool = r.messages.findLast(m => m.kind === 'tool' && m.step && ['running', 'waiting'].includes(m.step.state) && !hiddenSteps.includes(m.step.call?.name ?? ''));
    const waiting = [...r.actors.values()].filter(item => isOpen(item.status));
    // The activity-level check covers the gaps between steps (context compaction, a pending model call) but only for the newest round.
    const live = thinkingNow || !!tool || waiting.length > 0 || r.messages.some(m => m.step && ['running', 'waiting'].includes(m.step.state)) ||
      (finalRound && r.messages.some(m => {
        const activity = m.activityId ? activities.get(m.activityId) : undefined;
        return activity && isWorking(activity.status) && (activity.kind !== 'actor' || !isDirector(view));
      }));
    if (!live) return undefined;
    const temporary = temporaryState(r.who);
    if (temporary) return {label: temporary.label};
    if (!thinkingNow && !tool && waiting.length) {
      const names = [...new Set(waiting.map(item => roles[item.ownerId]?.name ?? item.ownerId))];
      // One task open: name it too, so two tasks of one actor never read alike (`Waiting on Techne · Rebuild the page`).
      const only = waiting.length === 1 ? (attempts.get(waiting[0]!.activityId)?.[0] ?? waiting[0]!).taskTitle : undefined;
      return {label: 'Waiting on ' + (names.length > 2 ? names.slice(0, 2).join(', ') + ` +${names.length - 2}` : names.join(', ')) + (only ? ' · ' + only : '')};
    }
    return undefined;
  };
  const formatDuration = (ms: number): string => formatElapsed(ms, 'spaced');
  const renderOutageGroup = (group: OutageGroup) => {
    const id = group.id;
    if (plan?.reuse || activeCheckpoint || builder.rows.some(r => r.tone !== 'spacer')) {
      defer('spacer-' + id, () => builder.pushBlank(palette.warning), 1);
    }
    defer(id, () => {
      const isCardOpen = folds[id] ?? false;
      const providerLabel = group.provider === 'provider' ? 'Provider' : group.provider;
      const names = group.members.map(member => {
        const label = roles[member.activity.ownerId]?.name ?? member.activity.ownerId;
        const counter = member.attempt !== undefined ? ` ${member.attempt}${member.max !== undefined ? '/' + member.max : ''}` : '';
        return label + counter;
      });
      const listed = names.length <= 3 ? names.join(', ') : names.slice(0, 3).join(', ') + ` +${names.length - 3}`;
      const waits = group.members.flatMap(member => member.waitSeconds !== undefined ? [member.waitSeconds] : []);
      const waitText = waits.length ? ` · retry in ${Math.max(...waits)}s` : '';
      const foldedText = `↻ [Network] ${providerLabel} unreachable · ${group.members.length} actors reconnecting (${listed})${waitText}`;
      const expandedText = `↻ [Network] ${providerLabel} unreachable · ${group.members.length} actors reconnecting`;
      const header = isCardOpen ? expandedText : foldedText;
      builder.pushOrdinaryCard({
        id, ownerId: DIRECTOR_ID, kind: 'Tool', title: header,
        titleSegments: [{text: header, color: palette.warning, selectionKey: id + ':title', selectionOffset: 0}],
        expandable: true, bodyLines: [], open: isCardOpen, railColor: palette.warning,
        renderBody(inner) {
          group.members.forEach((member, index) => {
            const name = roles[member.activity.ownerId]?.name ?? member.activity.ownerId;
            const counter = member.attempt !== undefined ? `retry ${member.attempt}${member.max !== undefined ? '/' + member.max : ''}` : 'reconnecting';
            const parts = [name, counter, ...(member.reason ? [member.reason] : []), ...(member.waitSeconds !== undefined ? [`retry in ${member.waitSeconds}s`] : [])];
            builder.pushProse(`${id}-m-${index}`, parts.join(' · '), palette.warning, 'body', inner, undefined, palette.muted);
          });
        },
      });
    }, 1, {foldId: id});
  };
  /** One live/collapsed row for a contiguous burst of interrupted attempts belonging to one activity, rendered in chronological position. */
  const retryBurstRow = (target: RowBuilder, burst: RetryBurst, frame?: FrameWrap, ownerId?: string) => {
    const entries = burst.entries;
    const first = entries[0]!, last = entries.at(-1)!, id = burst.id;
    const activity = cards.activities.get(burst.activityId) ?? activities.get(burst.activityId);
    // Live retries belong to the round header and actor card. Only a final failed burst draws a row here.
    if (burst.hasLater || activity?.status !== 'failed') return;
    const lastNotice = retryNotices.get(last.item.id) ?? burst.notices.at(-1);
    const now = Date.now();
    const stepSumMs = entries.reduce((sum, entry) => sum + stepElapsed(entry.request.step, now), 0);
    const stepPlusWaitMs = entries.reduce((sum, entry, idx) =>
      sum + stepElapsed(entry.request.step, now) + (idx < entries.length - 1 ? (entry.request.step.retry?.waitMs ?? 0) : 0), 0);
    const meta = last.request.step.retry;
    const explicitStart = entries.find(entry => entry.request.step.retry?.startedAt)?.request.step.retry?.startedAt;
    const explicitEnd = meta?.endedAt;
    let wallMs = 0;
    if (explicitStart !== undefined && explicitEnd !== undefined && explicitEnd > explicitStart) {
      wallMs = explicitEnd - explicitStart;
    } else {
      const startTimes: number[] = [];
      if (explicitStart !== undefined) startTimes.push(explicitStart);
      for (const n of burst.notices) if (n.time && n.time > 0) startTimes.push(n.time);
      if (entries.length > 1 && first.item.time && first.item.time > 0) startTimes.push(first.item.time);
      const endTimes: number[] = [];
      if (explicitEnd !== undefined) endTimes.push(explicitEnd);
      if (last.item.time && last.item.time > 0) endTimes.push(last.item.time);
      if (activity.finishedAt && activity.finishedAt > 0) endTimes.push(activity.finishedAt);
      const wallStart = startTimes.length ? Math.min(...startTimes) : undefined;
      const wallEnd = endTimes.length ? Math.max(...endTimes) : undefined;
      if (wallStart !== undefined && wallEnd !== undefined && wallEnd > wallStart) wallMs = wallEnd - wallStart;
    }
    const totalMs = Math.max(stepSumMs, stepPlusWaitMs, wallMs);
    const retry = lastNotice?.networkNotice ?? (activity.phase === 'retry' ? activity.retry : undefined);
    const reason = meta?.reason ?? retry?.reason;
    const count = Math.max(entries.length, meta?.attempt ?? 0, burst.notices.length);
    const retryWord = count === 1 ? '1 retry' : `${count} retries`;
    const isOpen = folds[id] ?? false;
    const dur = formatDuration(totalMs);
    const topFinalFailure = !frame;

    let headerText: string;
    let titleSegments: readonly SceneSegment[];
    let finalReason = '';
    let rail = viewColor;
    if (topFinalFailure) {
      const provider = meta?.provider || retry?.provider;
      const model = meta?.model || retry?.model;
      const stableTitle = provider && model ? `[Network] ${provider} / ${model}` : provider ? `[Network] ${provider}` : '[Network] Request failed';
      const shortReason = (reason || last.request.step.retryFailureReason || 'Connection failed').replace(/\.$/, '');
      // The title row names the request; the reason lives only in the `⎿ Error` corner under it.
      finalReason = `${shortReason} after ${retryWord}`;
      headerText = `${toolMark()} ${stableTitle} · ${dur}`;
      titleSegments = [
        {text: `${toolMark()} ${stableTitle}`, color: palette.error, selectionKey: id + ':title', selectionOffset: 0},
        {text: ' · ', color: palette.muted, separator: true},
        {text: dur, color: palette.muted},
      ];
      rail = palette.error;
    } else {
      const failures = count === 1 ? '1 failed request' : `${count} failed requests`;
      headerText = `[Network] ${failures} · ${dur}`;
      titleSegments = [{text: headerText, color: palette.muted, italic: true, selectionKey: id + ':title', selectionOffset: 0}];
    }

    target.pushOrdinaryCard({
      id, ownerId: ownerId ?? DIRECTOR_ID, kind: 'Tool', title: headerText, expandable: true, bodyLines: [], open: isOpen,
      railColor: rail, ...(frame ? {parentFrame: frame} : {}), titleSegments,
      ...(topFinalFailure ? {afterHeader: (inner: FrameWrap) => {
        // The failure reason is drawn once, as the corner under the title row; the request's diagnostics line expands from it.
        const detailLines = activity.detail.split('\n').map(line => line.trim()).filter(Boolean);
        pushCornerFault(target, {id, fault: {label: 'Error', tone: 'error', lines: [finalReason, ...detailLines.slice(1)]}, expanded: open(faultFoldId(id)), bodyExpanded: open(expanderId(faultFoldId(id))), frame: inner});
      }} : {}),
      renderBody(inner) {
        if (entries.length === 1 && burst.notices.length > 0 && count > 1) {
          burst.notices.forEach((notice, index) => {
            const r = notice.networkNotice.reason ?? reason ?? 'connection interrupted';
            target.pushProse(`${id}-n-${index}`, `${index + 1}. ${r}`, rail, 'body', inner, undefined, palette.muted);
          });
          const finalEntry = entries[0]!;
          const r = meta?.reason ?? reason ?? 'connection interrupted';
          const attemptDur = formatDuration(stepElapsed(finalEntry.request.step, now));
          target.pushProse(`${id}-a-final`, `${burst.notices.length + 1}. ${attemptDur} · ${r}`, rail, 'body', inner, undefined, palette.muted);
        } else {
          entries.forEach((entry, index) => {
            const m = entry.request.step.retry;
            const paired = retryNotices.get(entry.item.id);
            const r = m?.reason ?? paired?.networkNotice.reason ?? 'connection interrupted';
            const attemptDur = formatDuration(stepElapsed(entry.request.step, now));
            target.pushProse(`${id}-a-${index}`, `${index + 1}. ${attemptDur} · ${r}`, rail, 'body', inner, undefined, palette.muted);
          });
        }
        if (topFinalFailure) {
          target.pushProse(id + '-next', 'Send a message to retry, or switch models with /model.', rail, 'body', inner, undefined, palette.muted);
        }
      },
    });
  };
  /** One expandable row for all non-interrupted thinking of a round or card: `Thought 6 times · 1m 18s · 1,032 tokens`. */
  const pushThinking = (target: RowBuilder, items: readonly Message[], frame?: FrameWrap, ownerId?: string) => {
    const requests = frame ? thinkingRequests(items) : thinking;
    const rest = items.flatMap((item): ThinkingEntry[] => {
      const request = requests.get(item.id);
      if (!request || request.step.interrupted) return [];
      const live = request.step.state === 'running';
      return live || item.text.trim() || request.tokens > 0 ? [{item, request}] : [];
    });
    if (rest.length) thinkingRow(target, rest, frame, ownerId);
  };
  const thinkingRow = (target: RowBuilder, requests: readonly ThinkingEntry[], frame?: FrameWrap, ownerId?: string) => {
    const id = requests[0]!.item.id;
    const now = Date.now();
    const active = requests.findLast(entry => entry.request.step.state === 'running');
    const live = !!active;
    const drafting = requests.findLast(entry => entry.request.step.state === 'running' && entry.request.step.drafting)?.request.step.drafting;
    const parts = requests.map(({item}) => summaryHeading(item)?.body ?? item.text);
    const fixed = !parts.some(body => body.trim());
    if (!live && fixed) return;
    const totalMs = requests.reduce((sum, entry) => sum + stepElapsed(entry.request.step, now), 0);
    const tokens = requests.reduce((sum, entry) => sum + entry.request.tokens, 0);
    // A running thought stays folded unless the reader opened it; finished ones follow `Thinking display`.
    const isOpen = !fixed && (live ? folds[id] ?? false : open(id));
    const bodyCap = uiSettings().thinkingDisplay === 'preview' ? PREVIEW_THOUGHT_LINES : TOOL_BODY_LINES;
    const tokenText = tokens > 0 ? tokens.toLocaleString('en-US') + ' tokens' : '';
    const count = requests.length;
    const label = live ? 'Thinking' : count === 1 ? 'Thought for ' + formatDuration(totalMs) : `Thought ${count} times · ${formatDuration(totalMs)}`;
    const text = label + (!live && tokenText ? ' · ' + tokenText : '');
    const runningStep = live ? (() => {
      const running = requests.filter(entry => entry.request.step.state === 'running').map(entry => entry.request.step);
      const since = Math.min(...running.map(step => step.runningSince ?? now));
      // The live clock is the current request only; completed thoughts stay in the finished `Thought N times` total.
      const current = running.reduce((sum, step) => sum + step.elapsedMs, 0);
      return {title: text, state: 'running', elapsedMs: current, runningSince: since} as Step;
    })() : undefined;
    // A finished row is an italic summary (`Thought 6 times · …`); a running one keeps the actor's own thinking glyph, `Thinking` with the shimmer and the live clock.
    const summary: readonly SceneSegment[] = [{text, color: isOpen ? palette.fg : palette.muted, italic: true, selectionKey: id + ':title', selectionOffset: 0}];
    const liveLabel = drafting ? draftingLabel(drafting) : 'Thinking';
    const liveSegments: readonly SceneSegment[] = [{text: liveLabel, italic: true, selectionKey: id + ':title', selectionOffset: 0}];
    target.pushOrdinaryCard({id, ownerId: ownerId ?? DIRECTOR_ID, kind: live ? 'Thinking' : 'Tool', title: live ? liveLabel : text, expandable: !live, fixed, bodyLines: [], open: isOpen,
      railColor: viewColor, ...(frame ? {parentFrame: frame} : {}), ...(runningStep ? {step: runningStep} : {}),
      titleSegments: live ? liveSegments : summary,
      renderBody(inner) {
        const faint = faintColor();
        // One body for all the thoughts: rows are counted across them and share the single `… N more lines` expander.
        // Each thought opens with a faint `∴ ` and wraps under a hanging indent; a blank row separates one thought from the next.

        const rows: {id: string; weight: number; segments?: SceneSegment[]; blank?: true}[] = [];
        const textWidth = Math.max(1, inner.innerWidth - THOUGHT_MARK.length);
        let first = true;
        for (const [index, content] of parts.entries()) {
          if (!content.trim()) continue;
          if (!first) rows.push({id: `${id}-gap${index}`, weight: 1, blank: true});
          first = false;
          let lineIndex = 0;
          for (const paragraph of compactParagraphs(content).split('\n')) for (const line of wrapAnsi(paragraph, textWidth, {hard: true, trim: false}).split('\n')) {
            rows.push({id: `${id}-t${index}-${lineIndex}`, weight: 1, segments: [
              {text: lineIndex === 0 ? THOUGHT_MARK : ' '.repeat(THOUGHT_MARK.length), color: faint},
              {text: line, color: palette.muted, italic: true}]});
            lineIndex++;
          }
        }
        const expanded = open(expanderId(id));
        const total = rows.reduce((sum, row) => sum + row.weight, 0);
        const collapsible = total > bodyCap;
        let used = 0, shown = 0;
        for (const row of rows) {
          if (collapsible && !expanded && shown > 0 && used + row.weight > bodyCap) break;
          used += row.weight; shown++;
          if (row.blank) target.pushBlank(viewColor, inner);
          else target.pushFramedLine(row.id, viewColor, row.segments ?? [], inner);
        }
        if (collapsible) pushExpander(target, id, viewColor, inner, total - used, expanded ? 'less' : 'lines');
      }});
  };
  const renderThinking = (items: readonly Message[], frame: FrameWrap, _activityId: string, ownerId: string) =>
    pushThinking(builder, items, frame, ownerId);
  const pushInput = (message: Message, sender: string, state: string, draw: (chunk: RowBuilder) => void) => {
    if (plan) return draw(builder);
    const role = roles[sender];
    const key = `${layoutRev}|${width}|${view}|${viewColor}|${sender}|${role?.name ?? ''}|${role?.symbol ?? ''}|${role?.color ?? ''}|${state}`;
    let layouts = inputLayouts.get(message);
    if (!layouts) {layouts = new Map(); inputLayouts.set(message, layouts);}
    let rows = layouts.get(key);
    if (!rows) {
      const chunk = createBuilder(width, hovered, roles, viewColor);
      draw(chunk);
      rows = chunk.rows;
      if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
      layouts.set(key, rows);
    }
    for (const row of rows) builder.rows.push(row);
  };
  const assignment = (message: Message, activity?: ActorActivity) => {
    const body = parseAssignmentForDisplay(message.text);
    return {id: message.id, from: DIRECTOR_ID, tags: [], body, summary: activity ? dispatchTitle(activity, body, roles) : undefined,
      expanded: open(expanderId(message.id)), roles};
  };
  const exchangesOf = (anchor: string) => cards.exchanges?.blocks.get(anchor) ?? [];
  const actorDetails = (activity: ActorActivity, openCard: boolean): ActorActivityContext => {
    const {override, live} = cardState(activity, !openCard);
    const pendingList = requests.get(activity.activityId) ?? [];
    const chain = attempts.get(activity.activityId);
    const origin = chain?.[0] ?? activity;
    const transcript = chain ? chain.flatMap(item => transcriptFor(item.activityId) ?? []) : transcriptFor(activity.activityId) ?? [];
    const messages = transcript.filter(message => !underAsk.has(message.id));
    const input = messages.find(message => {
      if (message.role !== 'user' || message.notice || !message.text.trim() || message.source === 'steered') return false;
      const kind = inputKind(message);
      return kind === 'director' || kind === 'unknown' && !origin.inputKind;
    });
    const sent = input && assignment(input, origin);
    const brief = sent && assignmentBlock(sent, assignmentMeta(origin, sent.from, activities, roles), roles);
    const mainTitle = sent?.summary ?? dispatchTitle(origin, undefined, roles);
    const title = override && override !== mainTitle && (isWorking(activity.status) || activity.status === 'paused')
      ? mainTitle + ' · ' + override : mainTitle;
    const dispatch = look.grouped ? {title: mainTitle, from: sent?.from ?? DIRECTOR_ID, brief: sent?.body ?? '', briefTime: input?.time ?? origin.createdAt, exchanges: exchangesOf(origin.activityId),
      facts: dispatchFacts(origin, activities), state: override, live: openCard ? cardState(activity, true).live : live} : undefined;
    return {builder, activity, ...(dispatch && {dispatch}), ...(chain ? {attempts: chain} : {}), roles, railColor: viewColor, title, brief, tag: tags.get(origin.activityId), ...(live ? {live} : {}), status: activityStatus(activity, pendingList.some(item => item.kind === 'permission')),
      active: animated(activity), open: openCard, isOpen: open, groupExpanded, renderEarlierHeadings: (message, frame) => drawHeading(message, frame, true), stop: activeStop(activity.activityId),
      messages, pending: pendingList.filter(item => item.kind !== 'permission' || !item.scriptCallId), renderThinking,
      thinking, renderMessage: body, renderInteraction: interaction};
  };
  const emittedFooters = new Set<string>();
  const hasFooter = (id: string) => emittedFooters.has(id) || plan?.prefix?.footers.has(id) || activeCheckpoint?.emittedFooters.has(id);
  const pushRoundFooter = (id: string, who: string, status: 'completed' | 'cancelled' | 'failed', startAt: number, endAt: number, cacheKeyMsg?: Message) => {
    const rail = resolveRailColor(viewColor, 'surface', false);
    if (cacheKeyMsg && !plan) {
      const fKey = `${layoutRev}|${width}|${viewColor}|${rail}|${id}|${status}|${startAt}|${endAt}`;
      let layouts = roundFooterLayouts.get(cacheKeyMsg);
      if (!layouts) {layouts = new Map(); roundFooterLayouts.set(cacheKeyMsg, layouts);}
      let rows = layouts.get(fKey);
      if (!rows) {
        const chunk = createBuilder(width, hovered, roles, viewColor);
        drawRoundFooter(chunk, id, status, Math.max(0, endAt - startAt), endAt, rail);
        rows = chunk.rows;
        if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
        layouts.set(fKey, rows);
      }
      for (const row of rows) builder.rows.push(row);
      return;
    }
    drawRoundFooter(builder, id, status, Math.max(0, endAt - startAt), endAt, rail);
  };
  const emitRoundFooter = (r: Round) => {
    const roundActivities: ActorActivity[] = [];
    const seenActs = new Set<string>();
    const addAct = (act: ActorActivity | undefined) => {
      if (!act || act.kind === 'anamnesis' || isOutageWake(act) || seenActs.has(act.activityId)) return;
      seenActs.add(act.activityId);
      roundActivities.push(act);
    };
    for (const m of r.messages) if (m.activityId) addAct(activities.get(m.activityId));
    for (const a of r.actors.values()) addAct(a);
    if (!roundActivities.length) return;
    // Include any sibling companion activities sharing the same root so the footer waits for and covers their work too.
    if (isDirector(view) && isDirector(r.who) && actorsByRoot.size > 0) {
      const roots = new Set<string>();
      for (const a of roundActivities) roots.add(a.rootActivityId ?? a.activityId);
      for (const root of roots) {
        const siblings = actorsByRoot.get(root);
        if (siblings) for (const act of siblings) addAct(act);
      }
    }
    if (roundActivities.some(act => !isFinished(act.status))) return;
    const footerKey = roundActivities.map(act => act.activityId).sort().join(',');
    if (hasFooter(footerKey)) return;
    const finishedTimes = roundActivities.map(act => act.finishedAt).filter((t): t is number => typeof t === 'number' && t > 0);
    if (!finishedTimes.length) return;
    const endAt = Math.max(...finishedTimes);
    const startCandidates = [
      ...(r.since && r.since > 0 ? [r.since] : []),
      ...roundActivities.map(act => act.startedAt).filter((t): t is number => typeof t === 'number' && t > 0),
      ...r.messages.map(m => m.time).filter((t): t is number => typeof t === 'number' && t > 0),
    ];
    if (!startCandidates.length) return;
    const startAt = r.since && r.since > 0 ? r.since : Math.min(...startCandidates);
    const ownerActs = roundActivities.filter(act => act.ownerId === r.who);
    const terminalOwner = ownerActs.at(-1);
    const outcome: 'completed' | 'cancelled' | 'failed' = terminalOwner
      ? (terminalOwner.status as 'completed' | 'cancelled' | 'failed')
      : roundActivities.every(act => act.status === 'failed') ? 'failed'
      : roundActivities.some(act => act.status === 'cancelled') ? 'cancelled' : 'completed';
    emittedFooters.add(footerKey);
    if (activeTailRound) {
      activeTailRound.footerDurationMs = Math.max(0, endAt - startAt);
      activeTailRound.finishedAt = endAt;
    }
    const replies = r.messages.filter(m => m.role === 'assistant' && !m.kind && !m.notice && !m.droppedByAttempt && m.text.trim())
      .map(({id, text}) => ({id, text}));
    defer(r.id + '-footer', () => {
      const start = builder.rows.length;
      pushRoundFooter(r.id, r.who, outcome, startAt, endAt, r.firstMessage);
      if (replies.length && builder.rows.length > start) {
        const i = builder.rows.length - 1;
        builder.rows[i] = patchRow(builder.rows[i]!, {marginTarget: {kind: 'reply', id: r.id, replies, owner: r.who, time: endAt}});
      }
    });
  };
  const roundHeader = (r: Round): readonly SceneRow[] => {
    const state = describeRound(r);
    const hasLiveThinking = r.thinking.some(m => {
      const req = thinking.get(m.id);
      if (req?.step.state === 'running') return true;
      const act = m.activityId ? activities.get(m.activityId) : undefined;
      return Boolean(req?.step.interrupted && (act?.phase === 'retry' || act?.status === 'running'));
    });
    const render = () => {
      const chunk = createBuilder(width, hovered, roles, viewColor);
      if (!look.speech) chunk.pushTurnHeader(turnHeaderId(r.id), r.who, undefined, undefined, state);
      pushThinking(chunk, r.thinking, undefined, r.who);
      return chunk.rows;
    };
    if (plan || state || hasLiveThinking) return render();
    const role = roles[r.who];
    const thinkingSig = r.thinking.map(m => {
      const req = thinking.get(m.id);
      const id = m.id;
      const act = m.activityId ? activities.get(m.activityId) : undefined;
      return `${id}:${m.text.length}:${summaryHeading(m)?.titles.join('\n') ?? ''}:${req?.tokens ?? 0}:${req?.step.elapsedMs ?? 0}:${req?.step.interrupted ? 1 : 0}:${retryNotices.get(id)?.text ?? ''}:${act?.status ?? ''}:${act?.phase ?? ''}:${act?.detail ?? ''}:${folds[id] ? 1 : 0}:${open(id) ? 1 : 0}:${open(expanderId(id)) ? 1 : 0}:${hovered === id ? 1 : 0}:${hovered === expanderId(id) ? 1 : 0}`;
    }).join('|');
    const key = `${layoutRev}|${width}|${viewColor}|${r.who}|${role?.name ?? ''}|${role?.symbol ?? ''}|${role?.color ?? ''}|${thinkingDisplay}|${thinkingSig}`;
    let layouts = roundHeaderLayouts.get(r.firstMessage);
    if (!layouts) {layouts = new Map(); roundHeaderLayouts.set(r.firstMessage, layouts);}
    let rows = layouts.get(key);
    if (!rows) {
      rows = render();
      if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
      layouts.set(key, rows);
    }
    return rows;
  };
  const flushRound = () => {
    if (!round) return;
    const current = round;
    round = null;
    const final = finalRound;
    stage.finish(() => defer(turnHeaderId(current.id), target => {
      finalRound = final;
      const header = roundHeader(current);
      for (const row of header) target.rows.push(row);
    }, current.thinking.length ? 2 : 1, {speaker: true}));
    const waiting = look.speech && final ? describeRound(current)?.label : undefined;
    if (waiting) defer(current.id + '-waiting', target => look.speech?.waiting(target, current.id + '-waiting', waiting), 2);
    emitRoundFooter(current);
  };
  const ensureRound = (who: string, message: Message): Round => {
    if (round?.who === who) return round;
    flushRound();
    stage.begin(who);
    round = {who, id: message.id, firstMessage: message, since: lastUserTime ?? message.time ?? Date.now(), thinking: [], messages: [], actors: new Map()};
    return round;
  };
  let notesPlaced = plan?.prefix?.notes ?? activeCheckpoint?.notesPlaced ?? 0;
  const placeNote = (activity: (typeof notes)[number]) => {
    flushRound();
    builder.pushBlank();
    defer(activity.activityId, () => {
      const isCardOpen = open(activity.activityId);
      const isFailed = activity.status === 'failed';
      const baseStage = isFailed ? activity.stage.replace(/\s+failed$/i, '').trim() || activity.stage : activity.stage;
      appendAnamnesisCard(builder, {id: activity.activityId, title: baseStage,
        status: statuses[activity.status] ?? activity.status, bodyLines: [activity.detail], suggestedTitle: activity.suggestedTitle,
        open: isCardOpen, railColor: viewColor, ...(isFailed ? {toneColor: palette.error} : {})});
    }, 1, {foldId: activity.activityId});
  };
  let prefixSettled = true;
  let latestBoundary: {
    readonly splitIdx: number;
    readonly rowsLen: number;
    readonly seenSize: number;
    readonly emittedFootersSize: number;
    readonly notesPlaced: number;
    readonly tailRoundsCount: number;
  } | undefined;
  const startIdx = plan?.reuse ? projection.settledPrefix!.splitIdx : activeCheckpoint?.splitIdx ?? 0;
  const count = projection.offset + messages.length;
  // A round has no final header until its last message. Keep the pre-header
  // rows and speaker state separate from the fully settled user turns.
  if (continuation) {
    for (const row of continuation.rows) builder.rows.push(row);
    stage.resume(continuation.speaker);
    round = copyRound(continuation.round);
    activeTailRound = {...continuation.tail, activityIds: new Set(continuation.tail.activityIds)};
    tailRounds.push(activeTailRound);
    lastUserTime = continuation.lastUserTime;
    prefixSettled = false;
  }
  let nextContinuation = continuation;
  // Keep an unfinished step in the suffix even when assistant text follows it.
  let saveAt = count - 1;
  while (saveAt > startIdx && messages[saveAt - 1 - projection.offset]!.step?.state === 'running') saveAt--;
  const saveRound = (current: Round | null, tail: TailRound | undefined) => {
    const offset = latestBoundary?.rowsLen ?? 0;
    if (!current || !tail || tail.startRawIdx < offset || current.actors.size ||
        tailRounds.length !== (latestBoundary?.tailRoundsCount ?? 0) + 1 ||
        seen.size !== (latestBoundary?.seenSize ?? 0) || notesPlaced !== (latestBoundary?.notesPlaced ?? activeCheckpoint?.notesPlaced ?? 0) ||
        current.messages.some(m => m.step?.state === 'running' || m.step?.state === 'waiting' || retryBurstAt.has(m.id))) return;
    const speaker = stage.checkpoint();
    if (!speaker.opening || speaker.opening.at < offset) return;
    speaker.opening.at -= offset;
    nextContinuation = {
      splitIdx: saveAt, speaker, rows: builder.rows.slice(offset), round: copyRound(current), lastUserTime,
      tail: {...tail, activityIds: new Set(tail.activityIds), startRawIdx: tail.startRawIdx - offset, endRawIdx: tail.endRawIdx - offset},
    };
  };
  for (let msgIndex = continuation?.splitIdx ?? startIdx; msgIndex < count; msgIndex++) {
    const message = msgIndex === count - 1 && projection.streamLast ? projection.streamLast : messages[msgIndex - projection.offset]!;
    const settledBefore = prefixSettled;
    if (msgIndex === saveAt && !continuation && !pending.length && cacheable && !groupedOutages.length &&
        (message.role === 'assistant' || message.kind === 'tool') && msgIndex > startIdx + 1) saveRound(round, activeTailRound);
    if (message.step?.state === 'running' || message.step?.state === 'waiting') prefixSettled = false;
    const burstHere = retryBurstAt.get(message.id);
    if (burstHere && !burstHere.hasLater) {
      const bAct = activities.get(burstHere.activityId);
      if (bAct && !isFinished(bAct.status)) prefixSettled = false;
    }
    while (notesPlaced < notes.length && message.time !== undefined && notes[notesPlaced]!.createdAt !== undefined && notes[notesPlaced]!.createdAt! <= message.time) placeNote(notes[notesPlaced++]!);
    const chain = message.activityId ? attempts.get(message.activityId) : undefined;
    const activity = (isDirector(view) ? chain?.at(-1) : undefined) ?? (message.activityId ? activities.get(message.activityId) : undefined);
    const anchor = chain?.[0]?.activityId ?? activity?.activityId;
    if (activity && !isFinished(activity.status) || pending.some(request =>
        request.activityId === message.activityId || request.requestId === message.id || request.activityId === anchor ||
        Boolean(request.kind === 'permission' && request.scriptCallId && message.step?.script?.some(row => row.call.id === request.scriptCallId)))) prefixSettled = false;
    const actor = activity?.kind === 'actor';
    if (isDirector(view) && actor && anchor && (seen.has(anchor) || plan?.prefix?.seen.has(anchor) || activeCheckpoint?.seen.has(anchor))) continue;
    const source = message.role === 'user' ? inputKind(message) : undefined;
    const delivery = isDelivery(message);
    if (underAsk.has(message.id) && !(isDirector(view) && actor)) {
      if (activity && lastMessage.get(activity.activityId) === message.id) failure(activity.activityId);
      continue;
    }
    const humanLike = message.role === 'user' && !delivery && !(isDirector(view) && actor);
    const systemLike = !message.kind && (message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system')));
    // The speaker of this message's rows: in the Director window an actor's work is the Director's act (its card).
    const who = actor && isDirector(view) ? DIRECTOR_ID : message.ownerId || view;
    if (!humanLike && !systemLike && !message.notice) {
      const current = ensureRound(who, message);
      if (actor && activity && isDirector(view)) {
        current.actors.set(anchor ?? activity.activityId, activity);
      }
      else {
        current.messages.push(message);
        if (message.kind === 'thinking') current.thinking.push(message);
      }
    }
    if (editAbsorbed.has(message.id)) continue;
    if ((!actor || !isDirector(view)) && (absorbed.has(message.id) || groupAt.has(message.id))) {
      const group = groupAt.get(message.id);
      if (group) {
        if (plan && groupExpanded(group)) {
          for (const child of group.messages) claimScriptApprovals(child);
        }
        stage.speak(who, message.id, () => defer(group.id, () => {
        const rail = resolveRailColor(viewColor, 'surface', false);
        if (group.headingMessage) drawHeading(group.headingMessage, undefined, true);
        const groupOpen = groupExpanded(group);
        if (!group.running && !groupOpen) {
          closedGroup(message, group, rail);
        } else {
          pushToolGroupCard(builder, group, {ownerId: message.ownerId, verbs: roles[message.ownerId]?.activityVerbs, open: groupOpen, railColor: rail,
            renderChild: (child, inner) => body(child, inner), isOpen: open, renderEdits: (edits, inner) => body(edits[0]!, inner, edits)});
        }
      }, 1, {foldId: group.id, live: !!group.running}), afterDispatch());
      }
      if (activity && lastMessage.get(activity.activityId) === message.id) failure(activity.activityId);
      continue;
    }
    if (message.role === 'system' && message.externalReport) {
      const {sender, source} = message.externalReport, foldId = expanderId(message.id);
      stage.incoming(() => defer(message.id, target => pushPeerMessage(target, {
        id: message.id, from: source, tags: [], fold: true, fitSender: true, expanded: open(foldId),
        speaker: {name: sender, glyph: '◇', color: viewColor}, summary: message.systemTitle, body: message.text,
      }), 1, {foldId, speaker: true}));
      continue;
    }
    if (!message.kind && (message.role === 'system' || message.role === 'notice') && activity && isUnsuccessful(activity.status) && (!actor || !isDirector(view))) {
      if (lastMessage.get(activity.activityId) === message.id) failure(activity.activityId);
      continue;
    }
    if (isDirector(view) && actor && activity && anchor) {
      // A resume moves the live controls, never the original card or its fold.
      const primary = activity;
      seen.add(anchor);
      const cardRawIdx = builder.rows.length;
      const roundTarget = activeTailRound ?? openTailRound(cardRawIdx, '', '', primary.startedAt ?? message.time ?? 0);
      touchRoundActivity(roundTarget, primary);
      const drawActor = () => {
        const primary = cards.activities.get(activity.activityId) ?? activity;
        const isOpenCard = open(anchor);
        const harvested = (chain ?? [primary]).flatMap(item => harvestCorners.get(item.activityId) ?? [])
          .sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
        const corners = harvested.map(note => {
          const prefix = (roles[note.harvest!.ownerId]?.name ?? note.harvest!.ownerId) + ': ';
          return {id: note.activityId, kind: note.harvest!.kind, stage: note.stage.startsWith(prefix) ? note.stage.slice(prefix.length) : note.stage, detail: note.detail};
        });
        const cornerSig = corners.map((note, i) => note.id + ':' + harvested[i]!.version + (open(faultFoldId(note.id)) ? 'o' : '') + (open(expanderId(faultFoldId(note.id))) ? 'm' : '') +
          (hovered === faultFoldId(note.id) || hovered === expanderId(faultFoldId(note.id)) ? 'h' : '')).join(',');
        const anyHoveredInside = hovered === anchor;
        const history = chain ?? [primary];
        const settledKey = !plan && isFinished(primary.status) && !isOpenCard && !requests.has(primary.activityId) && !controls.hoveredStop &&
          !controls.focusedStop && !controls.stopping?.size && !hovered && !Object.keys(folds).length
          ? [rev, width, viewColor, anchor, tags.get(anchor), cornerSig, cards.exchanges?.versions.get(anchor)].join('|') : undefined;
        if (settledKey) {
          const cached = settledActorRows.get(primary);
          if (cached?.roles === roles && cached.key === settledKey && cached.attempts.length === history.length &&
              history.every((item, i) => {
                const list = transcriptFor(item.activityId), old = cached.transcripts[i];
                return item === cached.attempts[i] && (list === old || list?.length === old?.length && list?.every((m, j) => m === old?.[j]));
              })) {
            for (const row of cached.rows) builder.rows.push(row);
            return;
          }
        }
        const primaryDetail = {...actorDetails(primary, isOpenCard), ...(corners.length ? {anamnesis: corners} : {})};
        if (!plan && !isOpenCard && !requests.has(primary.activityId)) {
          const role = roles[primary.ownerId];
          const stop = primaryDetail.stop;
          const resultFold = faultFoldId(resultId(primary.activityId));
          const live = primaryDetail.live;
          const key = `${layoutRev}|${width}|${viewColor}|${anchor}|${cards.exchanges?.versions.get(anchor) ?? ''}|${primary.activityId}|${role?.name ?? ''}|${role?.symbol ?? ''}|${role?.color ?? ''}|${primaryDetail.title}|${primaryDetail.status}|${live?.heading ?? ''}|${live?.derived ?? ''}|${live?.activity ?? ''}|${live?.clockStart ?? ''}|${primaryDetail.active ? 1 : 0}|${anyHoveredInside ? hovered : ''}|${stop.disabled ? 1 : 0}${stop.focused ? 1 : 0}${stop.hovered ? 1 : 0}|${primaryDetail.tag ?? ''}|${primary.status}:${primary.finishedAt ?? ''}:${isFinished(primary.status) ? resultParts(primaryDetail)?.join('/') ?? '' : ''}|${cornerSig}|${primary.status === 'failed' ? primary.detail.length + (open(resultFold) ? 'o' : '') + (open(expanderId(resultFold)) ? 'm' : '') + (hovered === resultFold || hovered === expanderId(resultFold) ? 'h' : '') : ''}`;
          let layouts = actorCardLayouts.get(primary);
          if (!layouts) {layouts = new Map(); actorCardLayouts.set(primary, layouts);}
          let rows = layouts.get(key);
          if (!rows) {
            const chunk = createBuilder(width, hovered, roles, viewColor);
            look.dispatch({...primaryDetail, builder: chunk});
            rows = chunk.rows;
            if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
            layouts.set(key, rows);
          }
          if (settledKey) settledActorRows.set(primary, {roles, key: settledKey, rows, attempts: history,
            transcripts: history.map(item => transcriptFor(item.activityId))});
          for (const row of rows) builder.rows.push(row);
        } else {
          look.dispatch(primaryDetail);
        }
      };
      const hasPendingCard = requests.has(primary.activityId);
      if (plan && open(anchor)) claimActorRequests(primary, chain);
      stage.speak(DIRECTOR_ID, anchor, () =>
        defer(anchor, drawActor, 1, {foldId: anchor, ...(look.grouped && {contains: exchangesOf(anchor).map(item => item.id)}), live: !isFinished(primary.status) || hasPendingCard, trailingSpacer: hasPendingCard}), look.grouped ? 'prose' : 'card');
      if (look.grouped) lastDispatch = {anchor, rows: builder.rows.length};
      continue;
    }
    // An actor's own window never wraps its tasks in an Actor card: its rounds, tool rows, failure row and footer are the task.
    if (message.role === 'user') {
      if (delivery) {
        const reportOf = message.reportOf;
        stage.deliver(message, {rail: resolveRailColor(viewColor, 'surface', false), open, claim: id => received(id, message),
          receipt: body => reportOf ? reportReceipt(activities.get(reportOf), messageFrame(snapshot), body, attempts.get(reportOf)) : undefined});
        continue;
      }
      // A steered message arrived inside a running round: it stays a row of that round instead of closing it.
      const steered = source === 'human' && message.source === 'steered';
      if (!steered) {
        flushRound();
        if (settledBefore && msgIndex > startIdx && groupedOutages.length === 0 && (cacheable || plan && projection.settledPrefix?.splitIdx === msgIndex)) {
          latestBoundary = {
            splitIdx: msgIndex,
            rowsLen: builder.rows.length,
            seenSize: seen.size,
            emittedFootersSize: emittedFooters.size,
            notesPlaced,
            tailRoundsCount: tailRounds.length,
          };
        }
        lastUserTime = message.time;
      }
      stage.incoming(() => {
        const userRawIdx = builder.rows.length;
        const brief = source === 'director' ? assignment(message, activity) : undefined;
        if (!steered) {
          const promptPreview = brief?.body ?? message.text;
          const created = openTailRound(
            userRawIdx,
            // Echoes and the scroll ruler must target a rendered row, not the lazy block key.
            brief || look.speech ? message.id : turnHeaderId(message.id),
            plan ? promptPreview : safeText(promptPreview).replace(/\s+/g, ' ').trim(),
            message.time ?? 0,
          );
          if (activity) touchRoundActivity(created, activity);
        } else if (activeTailRound && activity) {
          touchRoundActivity(activeTailRound, activity);
        }
        if (brief) {
          const state = `${brief.expanded}|${hovered === expanderId(message.id)}|${hovered && isCopyTargetFor(hovered, message.id) ? hovered : ''}|${brief.summary ?? ''}`;
          return defer(message.id, () => pushInput(message, DIRECTOR_ID, state, chunk => {
            pushPeerMessage(chunk, brief);
            chunk.rows[0] = patchRow(chunk.rows[0]!, {turnStart: true});
          }), 1, {turnStart: true});
        }
        const queued = source === 'human' && activity && isQueuedOrPaused(activity.status);
        const origin = steered ? 'steered' : queued ? 'Queued' : undefined;
        const speech = look.speech;
        if (speech) {
          const clock = origin ?? (message.time && message.time > 0 ? formatFinishTime(message.time, message.time) : '');
          return defer(turnHeaderId(message.id), () => pushInput(message, 'user', clock, chunk => {
            speech.person(chunk, {id: message.id, text: message.text, clock, attachments: message.attachments}, roles);
            if (source === 'human' && chunk.rows.length) chunk.rows[0] = patchRow(chunk.rows[0]!, {marginTarget: {kind: 'user', id: message.id,
              text: message.text, time: message.time, rewindable: !steered && !!message.activityId}});
          }), Math.max(1, Math.ceil(message.text.length / width)), {turnStart: true, contains: [message.id]});
        }
        defer(turnHeaderId(message.id), () => pushInput(message, 'user', origin ?? '', chunk => {
          const clock = !steered && message.time && message.time > 0 ? formatFinishTime(message.time, message.time) : undefined;
          chunk.pushTurnHeader(turnHeaderId(message.id), 'user', origin, clock, undefined, true);
          if (source === 'human') {
            const i = chunk.rows.length - 1;
            chunk.rows[i] = patchRow(chunk.rows[i]!, {marginTarget: {kind: 'user', id: message.id,
              text: message.text, time: message.time, rewindable: !steered && !!message.activityId}});
          }
        }), 1, {turnStart: true});
        defer(message.id, () => body(message), Math.max(1, Math.ceil(message.text.length / width)));
      }, !steered);
    } else {
      if (systemLike && !isTimelineError(message)) {
        // A runtime notice is one dim row inside the round it appeared in: it never ends the round, so no footer or new header comes of it.
        stage.place(() => defer(message.id, () => body(message)));
      } else {
        const msgRawIdx = builder.rows.length;
        const roundTarget = activeTailRound ?? (!systemLike ? openTailRound(msgRawIdx, message.id, '', message.time ?? 0) : undefined);
        const tail = plan && msgIndex === count - 1 && roundTarget &&
          message.role === 'assistant' && !message.kind && !message.droppedByAttempt
          ? plan.tail = {message, round: roundTarget} : undefined;
        if (roundTarget) {
          if (activity) touchRoundActivity(roundTarget, activity);
          if (message.step) roundTarget.stepElapsedMs += stepElapsed(message.step, Date.now());
          if (message.role === 'assistant' && !message.kind && !message.droppedByAttempt && (!actor || !isDirector(view))) {
            if (plan) {
              // Only a preview needs this summary. Preserve the last complete one during a stream.
              if (tail || message.text.includes('<synopsis')) (roundTarget.synopsisSources ??= []).push(message);
            } else {
              const parsedSyn = parseSynopsis(message.text).synopsis;
              if (parsedSyn?.summary) roundTarget.synopsis = parsedSyn.summary;
            }
          }
        }
        stage.speak(who, message.id, () => {
          // Invisible thinking and active approvals affect speaker state or pending placement now.
          if (thinking.has(message.id)) {
            const burst = retryBurstAt.get(message.id);
            const failedBurst = burst && !burst.hasLater && (cards.activities.get(burst.activityId) ?? activities.get(burst.activityId))?.status === 'failed';
            if (summaryHeading(message) || healRows.has(message.id) || failedBurst) {
              return defer(message.id, () => body(message), 1, failedBurst ? {foldId: burst.id} : {});
            }
            return body(message);
          }
          const scriptApprovals = plan ? scriptApprovalsFor(message) : [];
          if (scriptApprovals.length) {
            for (const req of scriptApprovals) renderedRequests.add(req.requestId);
          }
          defer(message.id, () => body(tail?.message ?? message),
            message.kind ? 1 : Math.max(1, Math.ceil(message.text.length / width)),
            message.kind ? {foldId: message.id, live: isCancellableStep(message.step) || scriptApprovals.length > 0} : {});
        }, !message.kind || summaryHeading(message) ? 'prose' : afterDispatch());
      }
    }
    if (activity && (!actor || !isDirector(view)) && lastMessage.get(activity.activityId) === message.id) failure(activity.activityId);
  }
  finalRound = true;
  flushRound();
  finalRound = false;
  for (const group of groupedOutages) renderOutageGroup(group);
  for (const request of pending) {
    if (renderedRequests.has(request.requestId)) continue;
    if (request.requestId === controls.focusedQuestionId) {renderedRequests.add(request.requestId); continue;}
    defer(request.requestId, target => interaction(request, undefined, target), 6, {foldId: request.requestId, live: true, trailingSpacer: true});
  }
  while (notesPlaced < notes.length) placeNote(notes[notesPlaced++]!);
  for (const activity of ungrouped) {
    failure(activity.activityId);
    if (isUnsuccessful(activity.status) && !isOutageWake(activity) && activity.finishedAt && !hasFooter(activity.activityId)) {
      const startAt = lastUserTime && lastUserTime > 0 ? lastUserTime : activity.startedAt ?? activity.finishedAt;
      emittedFooters.add(activity.activityId);
      if (activeTailRound) {
        activeTailRound.footerDurationMs = Math.max(0, activity.finishedAt - startAt);
        activeTailRound.finishedAt = activity.finishedAt;
      }
      const finishedAt = activity.finishedAt;
      defer(activity.activityId + '-footer', () => pushRoundFooter(activity.activityId, activity.ownerId, activity.status as 'failed' | 'cancelled', startAt, finishedAt));
    }
  }
  const assembled = builder.rows;
  if (plan) {
    let lead = 0;
    while (!plan.reuse && assembled[lead]?.tone === 'spacer') lead++;
    const blocks: TimelineBlock[] = [];
    for (let i = lead; i < assembled.length; i++) {
      const row = assembled[i] as PlannedRow;
      if (row.block) {blocks.push(row.block); continue;}
      if (row.tone === 'spacer' && !row.action && !row.bg && !row.segments && !row.hits && !row.controls &&
          (!row.railColor || row.railColor === viewColor)) {
        const surface = !!row.railColor;
        const id = row.messageId;
        blocks.push({id, messageId: id, roundIndex: blocks.at(-1)?.roundIndex ?? 0, estimatedHeight: 1,
          materialize: columns => [{messageId: id, line: 0, text: '', railColor: surface ? viewColor : '',
            gutterCols: surface && columns >= 6 ? 2 : 0, softWrap: false, noSelect: true, tone: 'spacer'}]});
      } else {
        // Pending interactions have already registered their hit targets during the walk.
        plan.fixed = true;
        blocks.push({id: row.messageId, messageId: row.messageId, roundIndex: blocks.at(-1)?.roundIndex ?? 0,
          estimatedHeight: 1, live: !!row.controls?.length, materialize: () => [row]});
      }
    }
    assembled.length = 0;
    const base = plan.prefix?.blocks ?? 0;
    const doc = plan.document = plan.reuse ?? new RowDocument(blocks, width);
    if (plan.reuse) doc.replaceTail(base, blocks);
    if (!plan.reuse && latestBoundary && projection.settledPrefix && !plan.fixed) {
      plan.prefix = {version: projection.settledPrefix.settledVersion, blocks: latestBoundary.rowsLen - lead,
        rounds: latestBoundary.tailRoundsCount, notes: latestBoundary.notesPlaced, refresh: plan.refresh!,
        seen: new Set([...seen].slice(0, latestBoundary.seenSize)),
        footers: new Set([...emittedFooters].slice(0, latestBoundary.emittedFootersSize))};
    }
    const rounds = tailRounds.map((r, i): ScrollerRound => {
      const at = base + Math.max(0, r.startRawIdx - lead);
      const next = tailRounds[i + 1];
      const finishedAt = r.finishedAt ?? (r.endAt > 0 ? r.endAt : undefined);
      return {
        index: r.index, headerMessageId: r.headerMessageId,
        get prompt() {return safeText(r.prompt).replace(/\s+/g, ' ').trim();},
        get startRow() {return doc.bit.prefixSum(at);},
        get endRow() {return Math.max(this.startRow, (next ? doc.bit.prefixSum(base + next.startRawIdx - lead) : doc.length) - 1);},
        get synopsis() {
          if (!r.synopsis && r.synopsisSources) {
            for (let j = r.synopsisSources.length - 1; j >= 0; j--) {
              const summary = parseSynopsis(r.synopsisSources[j]!.text).synopsis?.summary;
              if (summary) {r.synopsis = summary; break;}
            }
          }
          return r.synopsis;
        },
        durationMs: r.footerDurationMs ?? (r.endAt > r.startAt && r.startAt > 0 ? r.endAt - r.startAt : r.stepElapsedMs),
        ...(finishedAt ? {finishedAt} : {}),
      };
    });
    if (plan.reuse) {
      const prior = scrollerIndices.get(doc)!.rounds as ScrollerRound[];
      prior.length = roundBase;
      for (const round of rounds) prior.push(round);
      return [];
    }
    scrollerIndices.set(doc, {get revision() {return doc.revision;}, get totalRows() {return doc.length;}, rounds});
    return [];
  }
  let result: SceneRow[];
  let lead = 0;
  if (activeCheckpoint) {
    result = activeCheckpoint.rows.concat(assembled);
  } else {
    // The timeline never opens with spacer rows (a gap only separates content).
    while (lead < assembled.length && assembled[lead]!.tone === 'spacer') lead++;
    result = lead ? assembled.slice(lead) : assembled;
  }
  const prefixBase = activeCheckpoint ? activeCheckpoint.rows.length : 0;
  // A resumed builder numbers its gaps from zero. Use final timeline positions
  // for generated spacers, without changing cached rows or named separators.
  for (let i = prefixBase; i < result.length; i++) {
    const row = result[i]!;
    if (row.tone === 'spacer' && /^spacer-\d+$/.test(row.messageId) && row.messageId !== 'spacer-' + i) {
      result[i] = patchRow(row, {messageId: 'spacer-' + i});
    }
  }
  const mapRawIdx = (rawIdx: number): number => {
    return Math.max(0, Math.min(Math.max(0, result.length - 1), prefixBase + rawIdx - lead));
  };
  const finalizedTailRounds: ScrollerRound[] = tailRounds.map((r, idx) => {
    const startRow = mapRawIdx(r.startRawIdx);
    const endRow = idx === tailRounds.length - 1
      ? Math.max(startRow, result.length - 1)
      : Math.max(startRow, mapRawIdx(r.endRawIdx));
    const durationMs = r.footerDurationMs ?? (r.endAt > r.startAt && r.startAt > 0 ? r.endAt - r.startAt : r.stepElapsedMs);
    const finishedAt = r.finishedAt ?? (r.endAt > 0 ? r.endAt : undefined);
    return {
      index: r.index,
      startRow,
      endRow,
      headerMessageId: r.headerMessageId,
      prompt: r.prompt,
      ...(r.synopsis ? {synopsis: r.synopsis} : {}),
      durationMs,
      ...(finishedAt ? {finishedAt} : {}),
    };
  });
  const scrollerIndex: ScrollerIndex = {
    totalRows: result.length,
    rounds: settledRounds.length ? settledRounds.concat(finalizedTailRounds) : finalizedTailRounds,
  };
  scrollerIndices.set(result, scrollerIndex);
  let nextCheckpoint: StagePrefixCheckpoint | undefined = activeCheckpoint;
  if (latestBoundary) {
    const prefixEnd = prefixBase + latestBoundary.rowsLen - lead;
    if (prefixEnd > 0 && prefixEnd <= result.length) {
      const prefixActivities = new Map<string, ActorActivity>(activeCheckpoint?.prefixActivities);
      for (let m = startIdx; m < latestBoundary.splitIdx; m++) {
        const aid = messages[m - projection.offset]!.activityId;
        if (!aid) continue;
        const act = activities.get(aid);
        if (act) {
          prefixActivities.set(aid, act);
          const root = act.rootActivityId ?? act.activityId;
          const siblings = actorsByRoot.get(root);
          if (siblings) for (const sib of siblings) prefixActivities.set(sib.activityId, sib);
        }
      }
      const cpRows = result.slice(0, prefixEnd);
      const cpRounds = scrollerIndex.rounds.slice(0, settledRounds.length + latestBoundary.tailRoundsCount);
      nextCheckpoint = {
        splitIdx: latestBoundary.splitIdx,
        rows: cpRows,
        seen: new Set([...(activeCheckpoint?.seen ?? []), ...[...seen].slice(0, latestBoundary.seenSize)]),
        emittedFooters: new Set([...(activeCheckpoint?.emittedFooters ?? []), ...[...emittedFooters].slice(0, latestBoundary.emittedFootersSize)]),
        notesPlaced: latestBoundary.notesPlaced,
        prefixActivities,
        prefixLiveCardState: liveCardState(projection, latestBoundary.splitIdx),
        prefixHarvestSig: harvestSignature(projection, prefixActivities),
        ...indexRows(cpRows, activeCheckpoint?.rows.length ?? 0, activeCheckpoint),
        settledRounds: cpRounds,
      };
    }
  }
  if (cacheable) {
    let entries = stageCache.get(stageCacheKey);
    if (!entries) {
      if (stageCache.size >= MAX_STAGE_CACHE_KEYS) stageCache.delete(stageCache.keys().next().value!);
      entries = [];
      stageCache.set(stageCacheKey, entries);
    }
    const existingIdx = entries.findIndex(item => item.width === width);
    if (existingIdx >= 0) entries.splice(existingIdx, 1);
    else if (entries.length >= MAX_STAGE_CACHE_ENTRIES) entries.shift();
    const {layoutHoverIds, foldIds, localRows} = indexRows(result, nextCheckpoint?.rows.length ?? 0);
    for (const id of localRows.keys()) layoutHoverIds.add(id);
    foldIndices.set(result, {tail: foldIds, ...(nextCheckpoint && {prefix: nextCheckpoint.foldIds})});
    entries.push({
      snapshot, projection, width, rev, thinkingDisplay, roles,
      folds: {...folds}, hovered, interactionKey, liveCardState: liveKeys,
      ...(nextContinuation && {continuation: nextContinuation}),
      groupedOutageCount: groupedOutages.length, notesCount: notes.length,
      rows: result, layoutHoverIds, ...(nextCheckpoint ? {checkpoint: nextCheckpoint} : {}),
    });
  }
  if (perf.active) perf.recordRender('stage_rows', performance.now() - perfStart, {messages: messageFrame(snapshot).length, rows: result.length});
  return result;
}
