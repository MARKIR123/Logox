import {performance} from 'node:perf_hooks';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import {perf} from '../../runtime/perf.js';
import {type Interaction, type Message, type RuntimeSnapshot, type Step} from '../../runtime/contracts.js';
import {hiddenOutageNotices, isOutageWake} from '../../runtime/outage.js';
import {cardGroups, type CardGroup} from '../../runtime/card-groups.js';
import {isTimelineMessage} from '../../runtime/system-events.js';
import {choiceStyle, type QuestionDraft} from '../interactions/choice-style.js';
import {ownerColor, ownerHeader, type ActorStyles} from '../appearance/actor-style.js';
import {pushNoticeRow} from './notice-row.js';
import {approvalHint, approvalModel, approvalStatus, noteSegments, optionLabelWidth, optionSegments, purposeSegments, riskSegments, targetSegments} from '../interactions/approval-view.js';
import {palette} from '../appearance/theme.js';
import {formatElapsed, roundFooterText} from '../appearance/animation.js';
import {cast} from '../../actors/ensemble.js';
import {appendAnamnesisCard, compactParagraphs, createBuilder, insetFrame, patchRow, resolveRailColor, type FrameWrap, type RowBuilder, type SceneAction, type SceneRow, type SceneSegment, type TurnActivity} from './scene.js';
import {expanderId, isCancellableStep, pushExpander, TOOL_BODY_LINES} from './tool-card.js';
import {expandedTint, faintColor, windowAccent} from '../appearance/colors.js';
import wrapAnsi from 'wrap-ansi';
import {getToolUI, isVisibleToolMessage} from '../../tools/ui-registry.js';
import {resultParts} from '../../tools/orchestration/ActorTool/UI.js';
import {hiddenFromView, pairSendMessages} from '../../tools/coordination/SendMessageTool/pairing.js';
import {messageToolCall, renderDefaultTool} from './tool-ui.js';
import {clipLine, displayWidth as stringWidth, safeText} from '../terminal/text.js';
import {type ScrollerIndex, type ScrollerRound} from './scroller.js';
import {inputKind} from '../../runtime/provenance.js';
import {splitEvents} from '../../runtime/team-events.js';
import {thinkingRequests, type ThinkingRequest} from './thinking-groups.js';
import {estimateText} from '../../context/budget.js';
import {stepElapsed} from '../../runtime/steps.js';
import {themeRevision} from '../../config/theme-palette.js';
import {imageRevision} from '../terminal/image-source.js';
import {imageFoldId, pastedImageLines} from './image-thumb.js';
import {pushToolBody} from './tool-card.js';
import {faultFoldId, pushCornerFault, pushCornerText} from './corner-row.js';
import {parsePeerMessage, peerTags, pushPeerMessage, pushSpeakerHeader, REPORT_COLLAPSED_LINES, wakeEnvelope} from './peer-message.js';
import {pastedImageDir} from '../../kernel/scratchpad.js';
import {uiSettings} from '../../config/ui-settings.js';
import {userLabelRevision} from '../../config/user-profile.js';
import {extractNarration, stripNarration} from '../../runtime/narration.js';
import {activityRunning, groupTimeline, type EditRun, type ToolGroup} from './tool-groups.js';
import {draftingLabel, liveStatus, parseRetryDetail, reconnectLabel, type LiveStatus} from './live-status.js';
import {TEXT_TOOL_CALL_NOTE} from '../../prompts/runtime/recovery.js';
import {renderEditRun} from '../../tools/EditTool/UI.js';
import {pushToolGroupCard} from './group-row.js';
import {parseSynopsis, visibleWhileStreaming, type Synopsis} from '../../context/synopsis.js';
import type {ActorActivityContext} from '../../tools/orchestration/ActorTool/UI.js';
import {parseAssignmentForDisplay} from '../../tools/orchestration/ActorTool/brief.js';

/** Opens each thought in a thinking body (Claude Code's thinking marker); continuation rows hang under the text. */
const THOUGHT_MARK = '∴ ';
interface ThinkingEntry {readonly item: Message; readonly request: ThinkingRequest}

export interface StageControls {readonly stopping?: ReadonlySet<string>; readonly focusedStop?: string; readonly hoveredStop?: string; readonly focusedQuestionId?: string; readonly activeShortcutsId?: string;
  /** Overrides the `Tool output` setting for this build (the /theme sample always shows its tool rows). */
  readonly toolOutput?: 'concise' | 'verbose'}

const statuses: Record<string, string> = {
  queued: 'Queued', running: 'Running', waiting_input: 'Awaiting answer', completed: 'Completed',
  failed: 'Failed', cancelled: 'Stopped', paused: 'Paused',
};
type ActorActivity = RuntimeSnapshot['activities'][number];
const runningActor = (activity: ActorActivity): boolean => activity.status === 'running' || activity.status === 'waiting_input';
const actorGroupKey = (activity: ActorActivity): string => activity.batchId ? JSON.stringify([activity.batchId, activity.ownerId]) : activity.activityId;
const currentActorTask = (tasks: readonly ActorActivity[]): ActorActivity => tasks.find(runningActor) ??
  tasks.find(activity => activity.status === 'queued') ?? tasks.find(activity => activity.status === 'paused') ?? tasks.at(-1)!;
function isTimelineError(message: Message): boolean {
  return message.role === 'system' && !message.activityId && message.systemPresentation === 'timeline' &&
    (message.systemEventKind === 'command_error' || message.systemEventKind === 'model_error');
}
/**
 * `<main title> · <subtitle>` for the card's static part. While the activity holds a temporary state (`override`: awaiting approval, retry, compaction)
 * that state is the subtitle; otherwise the live subtitle (`liveStatus`: the current reply's `⏵` line and what is running) is drawn after it by the card itself.
 * A finished card shows its main title only: a status line belongs to the reply that wrote it and never outlives it.
 */
function activityTitle(activity: RuntimeSnapshot['activities'][number], override?: string): string {
  const mainTitle = activity.taskTitle?.trim();
  if (activity.status === 'failed') {
    return mainTitle || activity.summary?.title || activity.title;
  }
  const running = ['running', 'waiting_input', 'paused'].includes(activity.status);
  const subTitle = running ? override : undefined;
  if (mainTitle && subTitle && subTitle !== mainTitle) return `${mainTitle} · ${subTitle}`;
  return mainTitle || subTitle || activity.summary?.title || activity.title;
}
/** The live subtitle of a running card with no temporary state; undefined otherwise. Only a folded card carries it: an open card shows its tool rows, and an actor's own window never summarizes itself. */
function activityLive(activity: RuntimeSnapshot['activities'][number], activityMessages: readonly Message[] | undefined, override: string | undefined, folded: boolean): LiveStatus | undefined {
  return folded && activity.status === 'running' && !override ? liveStatus(activityMessages ?? []) : undefined;
}
function activityStatus(activity: RuntimeSnapshot['activities'][number], pendingPermission = false): string {
  if (pendingPermission && ['running', 'waiting_input'].includes(activity.status)) return 'Awaiting approval';
  if (activity.status === 'queued' && activity.stage.startsWith('Waiting on ')) return activity.stage;
  return activity.status === 'running' && ['Resuming', 'Adjusting'].includes(activity.stage)
    ? activity.stage : activity.stage === 'History' ? 'History' : statuses[activity.status] ?? activity.status;
}
// Runtime messages are immutable; streaming replaces only the changed message.
// Weak ownership releases old streams/history; keep at most two layouts per message on resize.
const messageLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const toolGroupLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const verbIds = new WeakMap<object, number>();
let nextVerbId = 1;
const verbIdOf = (verbs: object | undefined): number => {
  if (!verbs) return 0;
  let id = verbIds.get(verbs);
  if (id === undefined) {id = nextVerbId++; verbIds.set(verbs, id);}
  return id;
};
const actorCardLayouts = new WeakMap<ActorActivity, Map<string, readonly SceneRow[]>>();
const roundHeaderLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const roundFooterLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
const userHeaderLayouts = new WeakMap<Message, Map<string, readonly SceneRow[]>>();
// Like Claude Code's Messages grouping useMemo, semantic projection depends on
// immutable messages/activity state, never on viewport, hover or fold state.
const projections = new WeakMap<RuntimeSnapshot, Map<string, StageProjection>>();
const lastProjections = new Map<string, {snapshot: RuntimeSnapshot; projection: StageProjection}>();
const MAX_LAST_PROJECTIONS = 16;

interface StagePrefixCheckpoint {
  readonly splitIdx: number;
  readonly rows: readonly SceneRow[];
  readonly seen: readonly string[];
  readonly emittedFooters: readonly string[];
  readonly notesPlaced: number;
  readonly prefixActivities: ReadonlyMap<string, ActorActivity>;
  /** How many attempts the card group of each prefix activity had (0: none); a new attempt turns an earlier drawn card into a pointer line, so the prefix is stale. */
  readonly prefixGroups: ReadonlyMap<string, number>;
  readonly hoverIds: ReadonlySet<string>;
  readonly settledRounds: readonly ScrollerRound[];
}
const scrollerIndices = new WeakMap<readonly SceneRow[], ScrollerIndex>();
/** Returns the O(rounds) scroller index built alongside `buildStageRows()` for `rows`, if available. */
export function stageScrollerIndex(rows: readonly SceneRow[]): ScrollerIndex | undefined {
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
  readonly hasLive: boolean;
  readonly pendingCount: number;
  readonly groupedOutageCount: number;
  readonly notesCount: number;
  readonly controlsEmpty: boolean;
  readonly rows: readonly SceneRow[];
  readonly hoverIds: ReadonlySet<string>;
  readonly checkpoint?: StagePrefixCheckpoint;
}

function collectHoverIds(rows: readonly SceneRow[], into = new Set<string>()): Set<string> {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.hover) into.add(row.hover.foldId);
    if (row.action?.foldId) into.add(row.action.foldId);
    if (row.tone !== 'spacer') into.add(row.messageId);
  }
  return into;
}

function hoverUnchanged(prevHovered: string | null, nextHovered: string | null, hoverIds: ReadonlySet<string>): boolean {
  if (prevHovered === nextHovered) return true;
  return (prevHovered === null || !hoverIds.has(prevHovered)) && (nextHovered === null || !hoverIds.has(nextHovered));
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

function isControlsEmpty(controls: StageControls): boolean {
  return !controls.focusedStop && !controls.hoveredStop && !controls.focusedQuestionId && !controls.activeShortcutsId && (!controls.stopping || controls.stopping.size === 0);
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

interface RetryBurst {
  readonly id: string;
  readonly anchorId: string;
  readonly activityId: string;
  readonly entries: readonly ThinkingEntry[];
  readonly notices: readonly Message[];
  readonly hasLater: boolean;
  readonly inActorCard: boolean;
}
interface StageProjection {
  readonly messages: readonly Message[];
  readonly candidates: readonly Message[];
  readonly staged: ReadonlyMap<string, readonly Message[]>;
  readonly activities: ReadonlyMap<string, ActorActivity>;
  readonly actorGroups: ReadonlyMap<string, readonly ActorActivity[]>;
  readonly actorsByRoot: ReadonlyMap<string, readonly ActorActivity[]>;
  /** The card group of every activity that shares a card with another attempt (`src/runtime/card-groups.ts`); empty outside the Director timeline. */
  readonly cardGroupOf: ReadonlyMap<string, CardGroup>;
  readonly anamnesisNotes: readonly ActorActivity[];
  /** A companion's finished harvests by the activity they harvested: drawn as a corner under that activity's card (Director timeline only). */
  readonly harvestCorners: ReadonlyMap<string, readonly ActorActivity[]>;
  readonly grouped: ReadonlyMap<string, readonly Message[]>;
  readonly thinking: ReadonlyMap<string, ThinkingRequest>;
  readonly pairs: ReturnType<typeof pairSendMessages>;
  /** Incoming reply messages drawn under their ask card instead of as chat blocks. */
  readonly underAsk: ReadonlySet<string>;
  readonly retryNotices: ReadonlyMap<string, Message>;
  readonly retryBurstAt: ReadonlyMap<string, RetryBurst>;
  readonly droppedPartials: ReadonlyMap<string, readonly Message[]>;
  readonly absorbedFailures: ReadonlySet<string>;
  readonly supersededFailures: ReadonlySet<string>;
  readonly outputRuns: ReadonlyMap<string, readonly Message[]>;
  readonly outputAbsorbed: ReadonlySet<string>;
  readonly groupedOutages: readonly OutageGroup[];
  readonly groupedOutageActivities: ReadonlySet<string>;
  readonly groupAt: ReadonlyMap<string, ToolGroup>;
  readonly absorbed: ReadonlySet<string>;
  readonly editRuns: ReadonlyMap<string, EditRun>;
  readonly editAbsorbed: ReadonlySet<string>;
  readonly patchedFrom?: {readonly base: StageProjection; readonly minChangedIndex: number};
}
const RETRY_NOTICE = /^\[Network\] (?:Connection interrupted|Service unavailable)(?: \([^)]*\))?(?:\.| ·) Retrying/i;
/**
 * Pairs retry notices with the interrupted request attempts they announced, suppresses stale retry notices from
 * terminal or recovered activities, and marks terminal retry failures whose unified `[Network]` row replaces the
 * separate `failure()` card. Unpaired live notices stay visible as their own lines.
 */
function retryAttachments(messages: readonly Message[], activities: ReadonlyMap<string, RuntimeSnapshot['activities'][number]>, view: string) {
  const attempts = new Map<string, {message: Message; index: number}[]>();
  const notices = new Map<string, {message: Message; index: number}[]>();
  const lastNonRetryIndex = new Map<string, number>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (!message.activityId) continue;
    const isRetryNotice = message.role === 'system' && RETRY_NOTICE.test(message.text);
    if (isRetryNotice) {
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
  const attached = new Set<string>(), retryNotices = new Map<string, Message>(), burstNoticesByAttempt = new Map<string, Message[]>(), absorbedFailures = new Set<string>();
  const activityIds = new Set([...attempts.keys(), ...notices.keys()]);
  for (const activityId of activityIds) {
    const list = attempts.get(activityId) ?? [];
    const actNotices = notices.get(activityId) ?? [];
    const activity = activities.get(activityId);
    const interrupted = list.filter(item => item.message.step?.interrupted);
    if (interrupted.length > 0) {
      // Attach every retry notice of this activity to the nearest interrupted attempt (handles both live 1:1 pairing and restored logs where earlier failed attempts were not persisted to the ledger).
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
      const terminal = Boolean(activity && ['completed', 'failed', 'cancelled'].includes(activity.status));
      const latestWork = lastNonRetryIndex.get(activityId) ?? -1;
      for (const {message: notice, index: nIdx} of actNotices) {
        // Successful retries (later work exists) or terminal activities never leave stale `Retrying (n/m)` notices behind.
        if (terminal || latestWork > nIdx) attached.add(notice.id);
      }
    }
    if (activity && activity.status === 'failed' && !isOutageWake(activity) &&
        (activity.kind !== 'actor' || !isDirector(view)) && list.at(-1)?.message.step?.interrupted) {
      absorbedFailures.add(activityId);
    }
  }
  const attemptsByActivity = new Map<string, Message[]>();
  for (const [activityId, list] of attempts) attemptsByActivity.set(activityId, list.map(item => item.message));
  return {attached, retryNotices, burstNoticesByAttempt, absorbedFailures, attempts: attemptsByActivity};
}
function projectMessages(snapshot: RuntimeSnapshot, sessionId: string, view: string, toolOutput: 'concise' | 'verbose'): StageProjection {
  const sessionMessages = snapshot.messages.filter(message => message.sessionId === sessionId);
  const sessionActivityList = snapshot.activities.filter(item => item.sessionId === sessionId);
  // A round the person started in an actor's own window (or with `@actor`) is theirs with that actor: the Director timeline draws no card for it.
  const humanRounds = isDirector(view) ? new Set(sessionActivityList.filter(item => item.kind === 'actor' && item.inputKind === 'human').map(item => item.activityId)) : new Set<string>();
  const visible = sessionMessages.filter(message => (isDirector(view) || message.ownerId === view) &&
    !(message.activityId && humanRounds.has(message.activityId)) &&
    isTimelineMessage(message) && isVisibleToolMessage(message) && !hiddenFromView(message, view) &&
    !(message.role === 'system' && message.ownerId === 'anamnesis') &&
    !(isDirector(message.ownerId) && message.role === 'user' && inputKind(message) === 'actor'));
  const sessionActivities = new Map(sessionActivityList.map(item => [item.activityId, item]));
  const droppedPartials = new Map<string, Message[]>();
  for (const message of visible) {
    if (!message.droppedByAttempt) continue;
    const list = droppedPartials.get(message.droppedByAttempt) ?? [];
    list.push(message); droppedPartials.set(message.droppedByAttempt, list);
  }
  const {attached, retryNotices, burstNoticesByAttempt, absorbedFailures, attempts: attemptsByActivity} = retryAttachments(visible, sessionActivities, view);
  // Fold `[Output]` retry notices per activity and suppress duplicate `TEXT_TOOL_CALL_NOTE` system notices when a notice message carries the same text.
  const outputRuns = new Map<string, Message[]>();
  const outputAbsorbed = new Set<string>();
  const textToolNoticeActivities = new Set<string>();
  for (const message of visible) {
    if (message.activityId && message.role === 'notice' && message.text === TEXT_TOOL_CALL_NOTE) textToolNoticeActivities.add(message.activityId);
  }
  const outputByActivity = new Map<string, Message[]>();
  for (const message of visible) {
    if (!message.activityId || message.role !== 'system' || message.systemEventKind !== 'task_notice') continue;
    if (message.text === TEXT_TOOL_CALL_NOTE && textToolNoticeActivities.has(message.activityId)) {outputAbsorbed.add(message.id); continue;}
    if (!message.text.startsWith('[Output] ')) continue;
    const list = outputByActivity.get(message.activityId) ?? [];
    list.push(message); outputByActivity.set(message.activityId, list);
  }
  for (const list of outputByActivity.values()) {
    const anchor = list[0]!;
    outputRuns.set(anchor.id, list);
    for (const extra of list.slice(1)) outputAbsorbed.add(extra.id);
  }
  // Multi-actor concurrent outage grouping in the Director view: 2+ activities retrying on the same provider share one live outage row.
  const groupedOutages: OutageGroup[] = [];
  const groupedOutageActivities = new Set<string>();
  if (isDirector(view)) {
    const byProvider = new Map<string, OutageGroupMember[]>();
    for (const activity of sessionActivityList) {
      if (activity.status !== 'running' || activity.phase !== 'retry') continue;
      const lastDropped = attemptsByActivity.get(activity.activityId)?.findLast(m => m.step?.interrupted);
      const meta = lastDropped?.step?.retry;
      const paired = lastDropped ? retryNotices.get(lastDropped.id) : undefined;
      const parsed = parseRetryDetail(paired?.text || activity.detail || '');
      const waitFromDetail = /^\[Network\] Waiting for ([^·\n]+)/.exec(activity.detail)?.[1]?.trim();
      const provider = meta?.provider?.trim() || waitFromDetail || 'provider';
      const member: OutageGroupMember = {
        activity,
        ...(meta?.attempt !== undefined ? {attempt: meta.attempt} : parsed.attempt !== undefined ? {attempt: parsed.attempt} : {}),
        ...(meta?.max !== undefined ? {max: meta.max} : parsed.max !== undefined ? {max: parsed.max} : {}),
        ...(meta?.reason ? {reason: meta.reason} : parsed.reason ? {reason: parsed.reason} : {}),
        ...(meta?.waitMs !== undefined ? {waitSeconds: Math.max(1, Math.ceil(meta.waitMs / 1000))} : parsed.waitSeconds !== undefined ? {waitSeconds: parsed.waitSeconds} : {}),
      };
      const bucket = byProvider.get(provider) ?? [];
      bucket.push(member); byProvider.set(provider, bucket);
    }
    for (const [provider, members] of byProvider) {
      if (members.length < 2) continue;
      groupedOutages.push({id: 'outage-group-' + provider, provider, members});
      for (const member of members) groupedOutageActivities.add(member.activity.activityId);
    }
  }
  // Provider-outage wait lines are live state: gone once the outage ended (the ledger and events.json keep them).
  const waits = hiddenOutageNotices(sessionMessages);
  const candidates = attached.size || waits.size || droppedPartials.size || outputAbsorbed.size
    ? visible.filter(message => !attached.has(message.id) && !waits.has(message.id) && !message.droppedByAttempt && !outputAbsorbed.has(message.id))
    : visible;
  // Empty assistant messages are never drawn; a message that is only the model's `⏵` line is (as a step heading).
  const messages = candidates.filter(message => !(message.role === 'assistant' && !message.kind && !message.text.trim()));
  const activities = sessionActivities;
  const actorGroups = new Map<string, ActorActivity[]>();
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
    const key = actorGroupKey(activity), group = actorGroups.get(key);
    if (group) group.push(activity); else actorGroups.set(key, [activity]);
    if (activity.rootActivityId) {
      const rootList = actorsByRoot.get(activity.rootActivityId);
      if (rootList) rootList.push(activity); else actorsByRoot.set(activity.rootActivityId, [activity]);
    }
  }
  const cardGroupOf: ReadonlyMap<string, CardGroup> = isDirector(view) ? cardGroups([...activities.values()]) : new Map();
  const harvestCorners = new Map<string, ActorActivity[]>();
  if (isDirector(view)) for (const activity of activities.values()) {
    if (activity.kind !== 'anamnesis' || activity.status !== 'completed' || !activity.harvest || isDirector(activity.harvest.ownerId)) continue;
    const list = harvestCorners.get(activity.harvest.activityId);
    if (list) list.push(activity); else harvestCorners.set(activity.harvest.activityId, [activity]);
  }
  for (const list of harvestCorners.values()) if (list.length > 1) list.sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
  if (anamnesisNotes.length > 1) anamnesisNotes.sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
  const grouped = new Map<string, Message[]>();
  for (const message of messages) if (message.activityId) {
    const group = grouped.get(message.activityId) ?? [];
    group.push(message); grouped.set(message.activityId, group);
  }
  const thinking = thinkingRequests(messages);
  // Actor cards also receive narration-only messages: the card reads the current reply's status line from them.
  const staged = new Map<string, Message[]>();
  for (const message of candidates) if (message.activityId) {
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
      const last = run.at(-1);
      const live = !ended && activityRunning(last?.activityId ? activities.get(last.activityId)?.status : undefined);
      for (const item of groupTimeline(run, {live, ended, verbose: toolOutput === 'verbose'})) {
        if (item.type === 'group') {
          groupAt.set(item.messages[0]!.id, item);
          for (const member of item.messages.slice(1)) absorbed.add(member.id);
        } else if (item.type === 'edits') {
          editRuns.set(item.messages[0]!.id, item);
          for (const member of item.messages.slice(1)) editAbsorbed.add(member.id);
        }
      }
      run = [];
    };
    for (const message of candidates) {
      const activity = message.activityId ? activities.get(message.activityId) : undefined;
      if (activity?.kind !== 'actor' || !isDirector(view)) { run.push(message); continue; }
      const key = actorGroupKey(activity);
      if (drawnCards.has(key)) continue;
      drawnCards.add(key);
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
          (between.kind === 'tool' || (between.role === 'assistant' && !between.kind && Boolean(between.text.trim())) ||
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
          (msg.role === 'assistant' && !msg.kind && Boolean(msg.text.trim()) && activities.get(aid)?.status !== 'failed')));
      const notices: Message[] = [];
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
      const collaboration = source === 'collaboration' || source === 'collaboration_interrupt';
      const humanLike = message.role === 'user' && !collaboration;
      const steered = source === 'human' && message.source === 'steered';
      const activitySystem = !message.kind && (message.role === 'system' || message.role === 'notice') &&
        Boolean(activity && ['failed', 'cancelled'].includes(activity.status));
      const systemLike = !message.kind && !activitySystem && (message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system')));
      if ((humanLike && !steered) || systemLike) {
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
  return {messages, candidates, staged, activities, actorGroups, actorsByRoot, cardGroupOf, anamnesisNotes, harvestCorners, grouped, thinking, pairs, underAsk, retryNotices, retryBurstAt, droppedPartials, absorbedFailures, supersededFailures, outputRuns, outputAbsorbed, groupedOutages, groupedOutageActivities, groupAt, absorbed, editRuns, editAbsorbed};
}
/**
 * Fast incremental patch for text-only streaming appends: when only 1..8 existing assistant/thinking messages grew
 * without crossing the empty/non-empty boundary and activities did not change, reuse tool groups, pairings and retry maps.
 */
function patchProjection(prev: {snapshot: RuntimeSnapshot; projection: StageProjection}, next: RuntimeSnapshot, sessionId: string, view: string): StageProjection | undefined {
  if (prev.snapshot.activities !== next.activities || prev.snapshot.messages.length !== next.messages.length) return undefined;
  const oldMsgs = prev.snapshot.messages, newMsgs = next.messages;
  const changed: {oldMsg: Message; newMsg: Message}[] = [];
  for (let i = 0; i < newMsgs.length; i++) {
    const a = oldMsgs[i]!, b = newMsgs[i]!;
    if (a === b) continue;
    if (changed.length >= 8) return undefined;
    if (a.id !== b.id || a.sessionId !== b.sessionId || a.ownerId !== b.ownerId || a.role !== b.role || a.kind !== b.kind ||
        a.activityId !== b.activityId || a.step !== b.step || a.inputKind !== b.inputKind || a.systemPresentation !== b.systemPresentation ||
        a.droppedByAttempt !== b.droppedByAttempt) return undefined;
    if (a.role !== 'assistant') return undefined;
    if (Boolean(a.text.trim()) !== Boolean(b.text.trim())) return undefined;
    changed.push({oldMsg: a, newMsg: b});
  }
  if (!changed.length) return prev.projection;
  const relevant = changed.filter(({newMsg}) => newMsg.sessionId === sessionId && (isDirector(view) || newMsg.ownerId === view));
  if (!relevant.length) return prev.projection;
  const replacements = new Map(relevant.map(({oldMsg, newMsg}) => [oldMsg.id, newMsg]));
  let minChangedIndex = Infinity;
  const replaceList = (list: readonly Message[], trackMin = false): Message[] => {
    let copy: Message[] | undefined;
    for (let i = 0; i < list.length; i++) {
      const replacement = replacements.get(list[i]!.id);
      if (replacement) {
        if (trackMin && i < minChangedIndex) minChangedIndex = i;
        copy ??= [...list];
        copy[i] = replacement;
      }
    }
    return copy ?? (list as Message[]);
  };
  const messages = replaceList(prev.projection.messages, true);
  const candidates = replaceList(prev.projection.candidates);
  let grouped: Map<string, readonly Message[]> | undefined;
  let staged: Map<string, readonly Message[]> | undefined;
  let thinking: Map<string, ThinkingRequest> | undefined;
  for (const {newMsg} of relevant) {
    if (newMsg.activityId) {
      const gList = (grouped ?? prev.projection.grouped).get(newMsg.activityId);
      if (gList) {
        const nextList = replaceList(gList);
        if (nextList !== gList) {
          grouped ??= new Map(prev.projection.grouped);
          grouped.set(newMsg.activityId, nextList);
        }
      }
      const sList = (staged ?? prev.projection.staged).get(newMsg.activityId);
      if (sList) {
        const nextList = replaceList(sList);
        if (nextList !== sList) {
          staged ??= new Map(prev.projection.staged);
          staged.set(newMsg.activityId, nextList);
        }
      }
    }
    if (newMsg.kind === 'thinking') {
      const existing = prev.projection.thinking.get(newMsg.id);
      if (existing) {
        thinking ??= new Map(prev.projection.thinking);
        thinking.set(newMsg.id, {...existing, tokens: estimateText(newMsg.text)});
      }
    }
  }
  return {
    ...prev.projection,
    messages,
    candidates,
    grouped: grouped ?? prev.projection.grouped,
    staged: staged ?? prev.projection.staged,
    thinking: thinking ?? prev.projection.thinking,
    patchedFrom: {base: prev.projection, minChangedIndex},
  };
}
function messageProjection(snapshot: RuntimeSnapshot, sessionId: string, view: string, toolOutput: 'concise' | 'verbose'): StageProjection {
  let views = projections.get(snapshot);
  if (!views) {views = new Map(); projections.set(snapshot, views);}
  const key = sessionId + '\0' + view + '\0' + toolOutput;
  let projection = views.get(key);
  if (!projection) {
    const prev = lastProjections.get(key);
    projection = (prev && patchProjection(prev, snapshot, sessionId, view)) ?? projectMessages(snapshot, sessionId, view, toolOutput);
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
const thinkingIds = new WeakMap<RuntimeSnapshot, ReadonlySet<string>>();
/** True when `id` is a thought message; `Thinking display` preview and full open those cards by default. */
function isThinkingId(snapshot: RuntimeSnapshot, id: string): boolean {
  let ids = thinkingIds.get(snapshot);
  if (!ids) {ids = new Set(snapshot.messages.filter(message => message.kind === 'thinking').map(message => message.id)); thinkingIds.set(snapshot, ids);}
  return ids.has(id);
}
/** The fold id of the synopsis row under an assistant reply. */
export const synopsisFoldId = (messageId: string): string => messageId + '-synopsis';

/** One expandable row for a synopsis, `▸ Synopsis · <title>`, folded by default; open, it shows the summary. */
function pushSynopsis(target: RowBuilder, id: string, synopsis: Synopsis, isOpen: boolean, rail: string, frame?: FrameWrap): void {
  const text = (isOpen ? '▾ ' : '▸ ') + 'Synopsis' + (synopsis.title ? ' · ' + synopsis.title : '');
  target.pushOrdinaryCard({id, kind: 'Tool', title: text, expandable: true, bodyLines: [synopsis.summary], open: isOpen, railColor: rail,
    titleSegments: [{text, color: isOpen ? palette.fg : palette.muted, italic: true, selectionKey: id + ':title', selectionOffset: 0}],
    ...(frame ? {parentFrame: frame} : {})});
}

export function stageFoldOpen(snapshot: RuntimeSnapshot, id: string, folds: Readonly<Record<string, boolean>>): boolean {
  const anchor = snapshot.interactions.some(request => request.status === 'pending')
    ? snapshot.activities.find(activity => activity.activityId === id && activity.kind === 'actor' && activity.batchId) : undefined;
  const primaryId = anchor ? currentActorTask(snapshot.activities.filter(activity => activity.sessionId === anchor.sessionId &&
    activity.batchId === anchor.batchId && activity.ownerId === anchor.ownerId)).activityId : id;
  // A pending approval and the actor card containing it stay unfolded so they are impossible to miss and clicking them never folds the card.
  if (snapshot.interactions.some(request => request.status === 'pending' && request.kind === 'permission' && (request.activityId === primaryId || request.activityId === id || request.requestId === id))) {
    return true;
  }
  if (folds[id] !== undefined) return folds[id];
  return snapshot.interactions.some(request => request.status === 'pending' && (request.activityId === primaryId || request.requestId === id))
    || uiSettings().thinkingDisplay !== 'folded' && isThinkingId(snapshot, id);
}

/** What the live tool cards of the visible messages draw from (a Plan card: the plan as it stands now). Part of the cache key of every row, so a card refreshes exactly when that state changes; empty when no card is live (a short hash, since it joins every key). */
function liveCardState(messages: readonly Message[]): string {
  let state = '';
  for (const message of messages) {
    if (message.kind !== 'tool') continue;
    const name = messageToolCall(message)?.name;
    const key = name ? getToolUI(name).layoutKey?.(message) : undefined;
    if (key) state += message.id + '|' + key + '|';
  }
  if (!state) return '';
  let hash = 2166136261;
  for (let i = 0; i < state.length; i++) hash = Math.imul(hash ^ state.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36) + state.length.toString(36);
}
/** Uses the demo's row builder but reads only real messages and activities. */
export function buildStageRows(snapshot: RuntimeSnapshot, sessionId: string, view: string, width: number,
  folds: Readonly<Record<string, boolean>>, hovered: string | null,
  responses: Readonly<Record<string, QuestionDraft & {readonly answers?: Readonly<Record<string, import('../../runtime/contracts.js').Answer>>}>> = {}, roles: ActorStyles = cast, controls: StageControls = {}): readonly SceneRow[] {
  const perfStart = perf.active ? performance.now() : 0;
  const viewColor = windowAccent(view, ownerColor(view, roles));
  const builder = createBuilder(width, hovered, roles, viewColor);
  const pastedImages = pastedImageDir(process.cwd(), sessionId);
  const projection = messageProjection(snapshot, sessionId, view, controls.toolOutput ?? uiSettings().toolOutput);
  const {messages, staged, activities, actorGroups, actorsByRoot, cardGroupOf, anamnesisNotes: notes, harvestCorners, grouped, thinking, pairs, underAsk, retryNotices, retryBurstAt, droppedPartials, absorbedFailures, supersededFailures, outputRuns, groupedOutages, groupedOutageActivities, groupAt, absorbed, editRuns, editAbsorbed} = projection;
  const ui = uiSettings();
  const rev = themeRevision() + ':' + imageRevision() + ':' + userLabelRevision() + ':' + ui.diffLayout + ':' + (controls.toolOutput ?? ui.toolOutput) + ':' + liveCardState(messages) + ':' + [...harvestCorners.values()].flat().map(note => note.activityId + note.version).join(',');
  const thinkingDisplay = ui.thinkingDisplay;
  const hasAnyPending = snapshot.interactions.some(request => request.status === 'pending');
  const pending = hasAnyPending ? snapshot.interactions.filter(request => request.sessionId === sessionId && request.status === 'pending' && (isDirector(view) || request.ownerId === view)) : [];
  const controlsEmpty = isControlsEmpty(controls);
  const stageCacheKey = sessionId + '\0' + view;
  const cachedEntries = stageCache.get(stageCacheKey);
  let activeCheckpoint: StagePrefixCheckpoint | undefined;
  if (cachedEntries) {
    if (pending.length === 0 && controlsEmpty) {
      for (let i = cachedEntries.length - 1; i >= 0; i--) {
        const entry = cachedEntries[i]!;
        if (!entry.hasLive && entry.snapshot === snapshot && entry.width === width && entry.rev === rev &&
            entry.thinkingDisplay === thinkingDisplay && entry.roles === roles &&
            hoverUnchanged(entry.hovered, hovered, entry.hoverIds) &&
            entry.pendingCount === 0 && entry.controlsEmpty && shallowEqualBoolMap(entry.folds, folds)) {
          if (perf.active) perf.recordRender('stage_rows', performance.now() - perfStart, {messages: snapshot.messages.length, rows: entry.rows.length});
          return entry.rows;
        }
      }
      if (groupedOutages.length === 0) {
        for (let i = cachedEntries.length - 1; i >= 0; i--) {
          const entry = cachedEntries[i]!;
          const cp = entry.checkpoint;
          if (!cp || cp.splitIdx <= 0 || entry.width !== width || entry.rev !== rev ||
              entry.thinkingDisplay !== thinkingDisplay || entry.roles !== roles ||
              !hoverUnchanged(entry.hovered, hovered, cp.hoverIds) ||
              entry.pendingCount !== 0 || entry.groupedOutageCount !== 0 || entry.notesCount !== notes.length ||
              !entry.controlsEmpty || !shallowEqualBoolMap(entry.folds, folds)) continue;
          if ([...cp.prefixGroups].some(([aid, size]) => (cardGroupOf.get(aid)?.attempts.length ?? 0) !== size)) continue;
          if (projection.patchedFrom?.base === entry.projection && projection.patchedFrom.minChangedIndex >= cp.splitIdx) {
            activeCheckpoint = cp;
            break;
          }
          if (messages.length >= cp.splitIdx && (pairs === entry.projection.pairs || (pairs.size === 0 && entry.projection.pairs.size === 0))) {
            let ok = true;
            for (let m = 0; m < cp.splitIdx; m++) {
              if (messages[m] !== entry.projection.messages[m]) {ok = false; break;}
            }
            if (ok) {
              for (let n = 0; n < cp.notesPlaced; n++) {
                if (notes[n] !== entry.projection.anamnesisNotes[n]) {ok = false; break;}
              }
            }
            if (ok) {
              for (const [aid, act] of cp.prefixActivities) {
                if (activities.get(aid) !== act) {ok = false; break;}
                const curRoot = actorsByRoot.get(aid), prevRoot = entry.projection.actorsByRoot.get(aid);
                if ((curRoot?.length ?? 0) !== (prevRoot?.length ?? 0)) {ok = false; break;}
              }
            }
            if (ok) {activeCheckpoint = cp; break;}
          }
        }
      }
    }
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
    !(grouped.get(activity.activityId) ?? []).some(message => message.step?.state === 'waiting');
  /** A temporary state that replaces the stage text while it holds: pending answer/approval, provider retry, compaction. */
  const liveActivities = [...activities.values()].filter(item => item.status === 'running' || item.status === 'waiting_input');
  const temporaryState = (ownerId: string, activityId?: string): {label: string; clockStart?: number} | undefined => {
    const asked = pending.find(request => activityId ? request.activityId === activityId : request.ownerId === ownerId);
    if (asked) return {label: asked.kind === 'permission' ? 'Awaiting approval' : 'Awaiting your answer'};
    if (!liveActivities.length) return undefined;
    const mine = liveActivities.filter(item => activityId ? item.activityId === activityId : item.ownerId === ownerId);
    const compacting = mine.find(item => item.phase === 'compacting' || item.stage === 'Compacting context');
    if (compacting) return {label: 'Compacting context'};
    const retrying = mine.find(item => item.phase === 'retry');
    if (retrying) return {label: reconnectLabel(retrying.detail), ...(retrying.retrySince !== undefined ? {clockStart: retrying.retrySince} : {})};
    return undefined;
  };
  /** A card's temporary state and live subtitle. `Reconnecting (n/m)` is drawn as the live part of a folded card so its clock runs; any other card names it as text. */
  const cardState = (activity: RuntimeSnapshot['activities'][number], folded: boolean): {override: string | undefined; live: LiveStatus | undefined} => {
    const temporary = temporaryState(activity.ownerId, activity.activityId);
    if (temporary?.clockStart !== undefined && folded && activity.status === 'running') return {override: undefined, live: {activity: temporary.label, clockStart: temporary.clockStart}};
    return {override: temporary?.label, live: activityLive(activity, staged.get(activity.activityId), temporary?.label, folded)};
  };
  const seen = new Set<string>(activeCheckpoint?.seen);
  type Frame = Parameters<typeof insetFrame>[0];
  const open = (id: string) => hasAnyPending
    ? stageFoldOpen(snapshot, id, folds)
    : folds[id] !== undefined ? folds[id]! : thinkingDisplay !== 'folded' && thinking.has(id);
  // Tool-owned nested folds (swarm jobs) change a message layout without changing the message.
  const nestedKey = (message: Message): string => {
    // A tool body's `… N more lines` expander is a fold of its own (`<id>-more`) that also changes the layout.
    const faultFold = faultFoldId(message.id);
    const more = (open(message.id + '-more') ? 'm' : '') + (hovered === message.id + '-more' ? 'h' : '') + (hovered === imageFoldId(message.id) ? 'i' : '')
      + (open(faultFold) ? 'f' : '') + (open(faultFold + '-more') ? 'F' : '') + (hovered === faultFold ? 'g' : hovered === faultFold + '-more' ? 'G' : '')
      + (() => {const burstFold = retryBurstAt.get(message.id) && faultFoldId(retryBurstAt.get(message.id)!.id); return burstFold ? (open(burstFold) ? 'b' : '') + (open(burstFold + '-more') ? 'B' : '') + (hovered === burstFold ? 'c' : hovered === burstFold + '-more' ? 'C' : '') : '';})();
    const jobs = message.step?.swarm?.jobs;
    if (!jobs) return more;
    const prefix = message.id + '-job-';
    return more + jobs.map((_, index) => (open(prefix + index) ? '1' : '0') + (open(prefix + index + '-more') ? 'm' : '') + (open(prefix + index + '-fault') ? 'f' : '') + (open(prefix + index + '-fault-more') ? 'F' : '')).join('') + '|' + (hovered?.startsWith(prefix) ? hovered : '');
  };
  const body = (message: Message, frame?: Frame, runArg?: readonly Message[]) => {
    const activity = message.activityId ? activities.get(message.activityId) : undefined;
    // Non-interrupted thinking folds into one row under its header; retry bursts render in chronological position at their last interrupted attempt.
    if (thinking.has(message.id)) {
      const burst = retryBurstAt.get(message.id);
      if (burst) retryBurstRow(builder, burst, frame, message.ownerId);
      return;
    }
    const isUser = message.role === 'user' && inputKind(message) !== 'director' && inputKind(message) !== 'collaboration';
    const isSystem = message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system'));
    const rail = resolveRailColor(viewColor, isUser ? 'user' : isSystem ? 'system' : 'surface', Boolean(frame?.nested || frame?.leftCols));
    // Text accents follow who wrote the text, not the surface: an actor's report keeps its colour in the Director window; briefs keep their author's.
    const author = message.role === 'assistant' ? message.ownerId : inputKind(message) === 'collaboration' && message.source ? message.source.toLowerCase() : DIRECTOR_ID;
    const accent = isUser || isSystem ? rail : ownerColor(author, roles);
    const systemError = isTimelineError(message);
    const outputRun = outputRuns.get(message.id);
    const isOutageWait = message.role === 'system' && /^\[Network\] Waiting for /i.test(message.text);
    const frameKey = (frame ? frame.innerWidth + ':' + (frame.bg ?? '') : '') + '|' + (frame?.surfaceColor ?? viewColor);
    // A running, stoppable tool draws its `■ Stop` state (stopping, focused, hovered) into the row.
    const stoppable = isCancellableStep(message.step);
    const stop = {disabled: controls.stopping?.has(message.id) ?? false, focused: controls.focusedStop === message.id, hovered: controls.hoveredStop === message.id};
    const run = runArg ?? editRuns.get(message.id)?.messages;
    const runKey = run ? run.map(item => item.id + ':' + (item.step?.state ?? '') + ':' + (item.step?.elapsedMs ?? 0) + ':' + item.text.length).join('|')
      : outputRun ? 'output:' + outputRun.length + ':' + (activity?.status ?? '') + ':' + (outputRun.at(-1)?.text ?? '') : null;
    const synopsisId = synopsisFoldId(message.id);
    const isCardOpen = Boolean((message.kind || systemError || outputRun) && open(message.id));
    const pair = pairs.get(message.id);
    const replyId = message.id + '-reply', replyKey = pair?.reply ? `${pair.reply.from}:${open(expanderId(replyId)) ? 1 : 0}${hovered === expanderId(replyId) ? 1 : 0}` : '';
    const pairKey = pair ? `${pair.answered ? 1 : 0}:${pair.ended ? 1 : 0}:${pair.withdrawn ? 1 : 0}:${pair.question ?? ''}:${pair.answer ?? ''}:${replyKey}` : '';
    const stopKey = stoppable ? `${stop.disabled ? 1 : 0}${stop.focused ? 1 : 0}${stop.hovered ? 1 : 0}` : '';
    const synOpen = message.role === 'assistant' && open(synopsisId);
    const key = `${rev}|${width}|${frameKey}|${rail}|${accent}|${isCardOpen ? 1 : 0}|${hovered === message.id ? 1 : 0}|${nestedKey(message)}|${pairKey}|${stopKey}|${runKey ?? ''}|${synOpen ? 1 : 0}|${hovered === synopsisId ? 1 : 0}`;
    let layouts = messageLayouts.get(message);
    if (!layouts) {layouts = new Map(); messageLayouts.set(message, layouts);}
    let rows = layouts.get(key);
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
            expanded: open(faultFoldId(message.id)), bodyExpanded: open(faultFoldId(message.id) + '-more'), frame: inner}),
        });
      } else if (outputRun && outputRun.length > 0) {
        const last = outputRun.at(-1)!;
        const count = outputRun.length;
        const stillRetrying = activity?.status === 'running' && /Retrying/i.test(last.text);
        const failedOutput = /still hit the output limit/i.test(last.text) || activity?.status === 'failed';
        const cleanOutput = (raw: string) => raw.replace(/^\[Output\]\s*/i, '').replace(/\.{3}$/, '').trim();
        const isCardOpen = open(message.id);
        const retryWord = count === 1 ? '1 retry' : `${count} retries`;
        const lead = isCardOpen ? '▾ ' : stillRetrying ? '↻ ' : failedOutput ? '▮ ' : '▸ ';
        const color = stillRetrying ? palette.warning : failedOutput ? palette.error : palette.muted;
        const headerText = isCardOpen
          ? (stillRetrying ? `${lead}[Output] Recovering output` : failedOutput ? `${lead}[Output] Output limit · Error` : `${lead}[Output] Recovered · ${retryWord}`)
          : (stillRetrying ? `${lead}[Output] ${cleanOutput(last.text)}` : failedOutput ? `${lead}[Output] Output limit reached after ${retryWord}` : `${lead}[Output] Recovered after ${retryWord}`);
        chunk.pushOrdinaryCard({
          id: message.id, ownerId: message.ownerId, kind: 'Tool', title: headerText,
          titleSegments: [{text: headerText, color, selectionKey: message.id + ':title', selectionOffset: 0}],
          expandable: true, bodyLines: [], open: isCardOpen, railColor: rail,
          ...(frame ? {parentFrame: frame} : {}),
          renderBody(inner) {
            outputRun.forEach((entry, index) => {
              const lineColor = failedOutput && index === outputRun.length - 1 ? palette.error : palette.muted;
              chunk.pushProse(`${message.id}-out-${index}`, `${index + 1}. ${cleanOutput(entry.text)}`, rail, 'body', inner, undefined, lineColor);
            });
          },
        });
      } else if (isOutageWait) {
        const clean = message.text.trim();
        chunk.pushProse(message.id, '↻ ' + clean, palette.warning, 'body', frame, undefined, palette.warning);
      } else if (run && run.length > 1) {
        renderEditRun({builder: chunk, message, ...(frame ? {frame} : {}), open: open(message.id), isOpen: open, accent: rail}, run);
      } else if (message.kind === 'tool' || (message.role as string) === 'tool') {
        const call = messageToolCall(message);
        const ui = getToolUI(call?.name ?? '');
        // The `auto` approval model decided this call: one dim corner row says so under the tool row (rule and human decisions leave no mark).
        // It hangs first: the decision came before the result, so it sits above any `⎿ Error` corner of the same row.
        const auto = message.step?.auto;
        if (auto) chunk.leadCorner(inner => pushCornerText(chunk, message.id + '-auto', [auto.decision === 'approved' ? 'Auto-approved' : 'Auto-denied', auto.reason], inner));
        (ui.render ?? renderDefaultTool)({builder: chunk, message, ...(call ? {call} : {}),
          ...(frame ? {frame} : {}), open: open(message.id), isOpen: open, accent: rail, ownerSymbol: isDirector(message.ownerId) ? '◈' : roles[message.ownerId]?.symbol ?? '◇',
          ...(stoppable ? {stop} : {}), ...(pairs.has(message.id) ? {pairing: pairs.get(message.id)!} : {})});
        chunk.takeLeadCorner()?.(frame as FrameWrap);
      } else if (message.kind) chunk.pushOrdinaryCard({id: message.id, ownerId: message.ownerId, kind: 'Thinking',
        title: message.step?.title ?? 'Thinking', bodyLines: [compactParagraphs(message.text)],
        ...(message.step ? {step: message.step} : {}),
        open: open(message.id), railColor: rail, ...(frame ? {parentFrame: frame} : {})});
      else if (message.role === 'user' && inputKind(message) === 'director') {
        const parsed = parseAssignmentForDisplay(message.text, roles);
        if (parsed.body) chunk.pushMarkdown(message.id, parsed.body, rail, frame, accent);
        if (parsed.metadata) chunk.pushProse(message.id + '-meta', parsed.metadata, rail, 'body', frame, undefined, palette.muted);
      } else if (message.role === 'user' && message.notice) {
        pushNoticeRow(chunk, {id: message.id, label: message.notice.label, text: message.text, expanded: open(message.id), bodyExpanded: open(expanderId(message.id)), rail, frame});
      } else if (message.role === 'user' && inputKind(message) === 'collaboration' && !message.text.startsWith('[Event ')) {
        // A peer message inside an actor card reads like a chat message, with the same anatomy as in the recipient's own window.
        const peer = parsePeerMessage(message.text);
        pushPeerMessage(chunk, {id: message.id, from: (peer.from ?? message.source ?? 'peer').toLowerCase(),
          tags: [...(peer.broadcast ? ['broadcast'] : peer.ask ? ['ask'] : []), ...(peer.interrupt ? ['interrupt'] : [])],
          summary: peer.summary, body: peer.body, expanded: open(expanderId(message.id)), frame, roles});
      } else if (message.role === 'assistant' || (message.role === 'user' && inputKind(message) === 'collaboration')) {
        // The model's own intent line is a faint one-line heading above that reply's text and tools; the runtime's fallback label never reaches here.
        const intent = message.role === 'assistant' ? extractNarration(message.text)?.narration : undefined;
        if (intent) chunk.pushStageLine(message.id + '-stage', intent, rail, frame);
        // A synopsis ending the reply is round memory: it folds into one row under the text, and while streaming not a character of it shows.
        const text = stripNarration(message.text);
        chunk.pushMarkdown(message.id, message.role === 'assistant' ? visibleWhileStreaming(text) : text, rail, frame, accent);
        const synopsis = message.role === 'assistant' ? parseSynopsis(text).synopsis : undefined;
        if (synopsis) pushSynopsis(chunk, synopsisId, synopsis, open(synopsisId), rail, frame);
      }
      else {
        chunk.pushProse(message.id, stripNarration(message.text), rail, 'body', frame, undefined, isSystem ? palette.system : undefined);
        // Pasted or dropped images (`[Image #N]`) show as clickable thumbnails under the human message, like an image a tool read.
        if (isUser && message.text.includes('[Image #')) pushToolBody(chunk, message.id + '-images', rail,
          frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: chunk.contentWidth, surfaceColor: viewColor},
          {head: inner => pastedImageLines(message.text, pastedImages, message.id, inner), lines: []}, false);
      }
      rows = chunk.rows;
      if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
      layouts.set(key, rows);
    }
    for (const row of rows) builder.rows.push(row);
  };
  const activeStop = (activityId: string) => ({disabled: controls.stopping?.has(activityId) ?? false,
    focused: controls.focusedStop === activityId, hovered: controls.hoveredStop === activityId});
  const actorGoal = (activity: RuntimeSnapshot['activities'][number]): string => {
    let original = activity;
    const visited = new Set<string>([activity.activityId]);
    while (original.resumeTaskId && !visited.has(original.resumeTaskId)) {
      const previous = activities.get(original.resumeTaskId);
      if (!previous || previous.ownerId !== activity.ownerId) break;
      visited.add(previous.activityId); original = previous;
    }
    return grouped.get(original.activityId)?.find(message => message.role === 'user' && message.text.trim())?.text ?? original.title;
  };
  interface TailRound {
    readonly index: number;
    readonly startRawIdx: number;
    endRawIdx: number;
    readonly headerMessageId: string;
    readonly prompt: string;
    synopsis?: string;
    startAt: number;
    endAt: number;
    footerDurationMs?: number;
    finishedAt?: number;
    stepElapsedMs: number;
    readonly activityIds: Set<string>;
  }
  const settledRounds = activeCheckpoint?.settledRounds ?? [];
  const tailRounds: TailRound[] = [];
  let activeTailRound: TailRound | undefined;
  const openTailRound = (startRawIdx: number, headerMessageId: string, prompt: string, startAt = 0): TailRound => {
    if (activeTailRound) activeTailRound.endRawIdx = Math.max(activeTailRound.startRawIdx, startRawIdx - 1);
    const created: TailRound = {
      index: settledRounds.length + tailRounds.length,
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
  const failure = (activityId: string) => {
    const activity = activities.get(activityId);
    if (!activity || !['failed', 'cancelled'].includes(activity.status) || isOutageWake(activity) || absorbedFailures.has(activityId) || supersededFailures.has(activityId)) return;
    if (round !== null && builder.rows.length > round.insertAt && builder.rows.at(-1)?.tone !== 'spacer') {
      builder.pushBlank(activity.status === 'failed' ? palette.error : palette.muted);
    }
    if (activity.status === 'cancelled') {
      const detail = activity.detail.trim();
      const byDirector = activity.stopReason === 'cancelled_by_director' || activity.stopReason === 'director_cancel' ||
        (!activity.stopReason && /director/i.test(detail));
      const label = byDirector ? 'Stopped by Director' : 'Stopped by user';
      const hideDetail = !detail || /^(?:Stopped|Cancelled)(?:\s+by\s+.*)?\.?$/i.test(detail) ||
        detail === 'Loaded checkpoint from a previous session' || detail === 'Historical session record' ||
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
        expanded: open(faultFoldId(activityId)), bodyExpanded: open(faultFoldId(activityId) + '-more'), frame: inner}),
    });
  };
  const interaction = (request: Interaction, parent?: Frame) => {
    renderedRequests.add(request.requestId);
    // The focused question is rendered in the dedicated panel above the composer.
    if (request.requestId === controls.focusedQuestionId) return;
    const rail = resolveRailColor(viewColor, 'surface', Boolean(parent?.nested || parent?.leftCols));
    const draft = responses[request.requestId] ?? {questionIndex: 0, selected: 0, text: '', error: ''};
    if (request.kind === 'question') {
      getToolUI('AskUserQuestion').interaction?.render({builder, request, draft, answers: responses[request.requestId]?.answers ?? {},
        ...(parent ? {frame: parent} : {}), open: open(request.requestId), accent: rail});
      return;
    }
    const actorName = ownerHeader(request.ownerId, roles).replace(/^\S+\s+/, ''), model = approvalModel(request, actorName);
    const accent = ownerColor(request.ownerId, roles);
    const multi = pendingPermissions.length > 1 ? {index: Math.max(0, pendingPermissions.findIndex(item => item.requestId === request.requestId)), total: pendingPermissions.length} : undefined;
    const focusAction: SceneAction = {kind: 'focus_interaction', requestId: request.requestId};
    const startRow = builder.rows.length;
    builder.pushOrdinaryCard({id: request.requestId, kind: 'Approval', title: actorName + ' wants to run · ' + model.tool, status: approvalStatus(multi), bodyLines: [], open: true, fixed: true, railColor: rail,
      ...(parent ? {parentFrame: parent} : {})});
    const frame = insetFrame(parent ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth}, parent?.bg);
    const segments = (parts: ReturnType<typeof targetSegments>): SceneSegment[] => parts.map(part => ({text: part.text, color: part.color, ...part.bold ? {bold: true} : {}, ...part.italic ? {italic: true} : {}}));
    builder.pushBlank(rail, frame, focusAction);
    // The plain purpose leads; the raw command wraps below it in full (capped by the model), then the reason and mode on their own line.
    builder.pushProse(request.requestId + '-purpose', model.purpose, rail, 'body', frame, focusAction, palette.fg);
    builder.pushProse(request.requestId + '-target', (model.target.kind === 'shell' ? '$ ' : '') + model.target.text, rail, 'body', frame, focusAction, palette.muted);
    builder.pushFramedLine(request.requestId + '-risk', rail, segments(riskSegments(model)), frame, focusAction);
    const labelWidth = optionLabelWidth(model);
    for (const [index, option] of model.options.entries()) {
      const action: SceneAction = {kind: 'select_answer', requestId: request.requestId, value: String(index)};
      const hoverId = request.requestId + '-option-' + index;
      const isHovered = builder.hoveredFoldId === hoverId;
      const lineBg = isHovered ? expandedTint(accent, (frame.depth ?? 1) + 1) : undefined;
      builder.pushBlank(rail, frame, focusAction);
      const optStart = builder.rows.length;
      builder.pushFramedLine(hoverId, rail, segments(optionSegments(option, index === draft.selected, labelWidth, accent, isHovered)), frame, action, lineBg);
      for (let i = optStart; i < builder.rows.length; i++) {
        const row = builder.rows[i]!;
        builder.rows[i] = patchRow(row, {hover: {foldId: hoverId, startCol: row.gutterCols, endCol: builder.width}, hoverColor: accent,
          hits: [{startCol: row.gutterCols, endCol: builder.width, action}]});
      }
      if (option.id === 'deny' && draft.noting) {
        builder.pushFramedLine(request.requestId + '-note', rail, segments([{text: '    ', color: palette.muted}, ...noteSegments(actorName, draft.text)]), frame, focusAction);
      }
    }
    builder.pushBlank(rail, frame, focusAction);
    if (draft.error) builder.pushProse(request.requestId + '-error', draft.error, rail, 'body', frame, focusAction, palette.error);
    const shortcutsLive = controls.activeShortcutsId === request.requestId;
    if (multi) {
      const prevText = '‹ Prev', countText = ` ${multi.index + 1}/${multi.total} `, nextText = 'Next ›', sep = ' · ';
      const hintRowAt = builder.rows.length;
      builder.pushFramedLine(request.requestId + '-confirm', rail, [
        {text: prevText, color: accent, bold: true},
        {text: countText, color: palette.muted},
        {text: nextText, color: accent, bold: true},
        {text: sep, color: faintColor()},
        {text: approvalHint(draft.noting === true, model.options, multi, shortcutsLive), color: faintColor()},
      ], frame, focusAction);
      const row = builder.rows[hintRowAt];
      if (row) {
        const prevStart = row.gutterCols, prevEnd = prevStart + stringWidth(prevText);
        const nextStart = prevEnd + stringWidth(countText), nextEnd = nextStart + stringWidth(nextText);
        builder.rows[hintRowAt] = patchRow(row, {hits: [
          {startCol: prevStart, endCol: prevEnd, action: {kind: 'cycle_approval', requestId: request.requestId, value: '-1'}},
          {startCol: nextStart, endCol: nextEnd, action: {kind: 'cycle_approval', requestId: request.requestId, value: '1'}},
          {startCol: row.gutterCols, endCol: builder.width, action: focusAction},
        ]});
      }
    } else {
      builder.pushProse(request.requestId + '-confirm', approvalHint(draft.noting === true, model.options, undefined, shortcutsLive), rail, 'body', frame, focusAction, faintColor());
    }
    builder.pushBlank(rail, frame, focusAction);
    // Every non-option row on a pending approval card focuses it and never folds the card or its parent actor card.
    for (let i = startRow; i < builder.rows.length; i++) {
      const row = builder.rows[i]!;
      if (!row.hits) builder.rows[i] = patchRow(row, {action: focusAction, hits: [{startCol: row.gutterCols, endCol: builder.width, action: focusAction}]});
    }
  };
  // --- Speaker rounds: one header per speaker turn, with the thinking of the round folded into one row under it. ---
  interface Round {
    readonly who: string; readonly id: string; readonly firstMessage: Message; readonly insertAt: number; readonly since: number;
    readonly thinking: Message[]; readonly messages: Message[]; readonly actors: Map<string, RuntimeSnapshot['activities'][number]>;
  }
  const headerSlots: {readonly insertAt: number; readonly rows: readonly SceneRow[]}[] = [];
  let round: Round | null = null;
  let lastUserTime: number | undefined;
  // 'UpdateTaskProgress' stays for ledgers saved before the tool was removed.
  const hiddenSteps = ['LoadTools', '_FinishRound', '_GitStatus', 'UpdateTaskProgress', 'Actor'];
  let finalRound = false;
  const describeRound = (r: Round): TurnActivity | undefined => {
    const thinkingNow = r.messages.some(m => m.kind === 'thinking' && m.step?.state === 'running');
    const tool = r.messages.findLast(m => m.kind === 'tool' && m.step && ['running', 'waiting'].includes(m.step.state) && !hiddenSteps.includes(m.step.call?.name ?? ''));
    const waiting = [...r.actors.values()].filter(item => ['running', 'waiting_input', 'queued'].includes(item.status));
    // The activity-level check covers the gaps between steps (context compaction, a pending model call) but only for the newest round.
    const live = thinkingNow || !!tool || waiting.length > 0 || r.messages.some(m => m.step && ['running', 'waiting'].includes(m.step.state)) ||
      (finalRound && r.messages.some(m => m.activityId && ['running', 'waiting_input'].includes(activities.get(m.activityId)?.status ?? '') &&
        (activities.get(m.activityId)?.kind !== 'actor' || !isDirector(view))));
    // The `⏵` stage is never part of a speaker header: the window's own tool rows say what it does. Only a wait state is named.
    if (!live) return undefined;
    const temporary = temporaryState(r.who);
    if (temporary) return {label: temporary.label};
    if (!thinkingNow && !tool && waiting.length) {
      const names = [...new Set(waiting.map(item => roles[item.ownerId]?.name ?? item.ownerId))];
      return {label: 'Waiting on ' + (names.length > 2 ? names.slice(0, 2).join(', ') + ` +${names.length - 2}` : names.join(', '))};
    }
    return undefined;
  };
  const formatDuration = (ms: number): string => formatElapsed(ms, 'spaced');
  const renderOutageGroup = (group: OutageGroup) => {
    const id = group.id;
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
    const expandedText = `▾ [Network] ${providerLabel} unreachable · ${group.members.length} actors reconnecting`;
    const header = isCardOpen ? expandedText : foldedText;
    builder.pushBlank(palette.warning);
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
  };
  /** One live/collapsed row for a contiguous burst of interrupted attempts belonging to one activity, rendered in chronological position. */
  const retryBurstRow = (target: RowBuilder, burst: RetryBurst, frame?: FrameWrap, ownerId?: string) => {
    const entries = burst.entries;
    const first = entries[0]!, last = entries.at(-1)!, id = burst.id;
    const activityId = burst.activityId;
    const activity = activityId ? activities.get(activityId) : undefined;
    const status = activity?.status;
    const ended = status === 'completed' || status === 'failed' || status === 'cancelled';
    const lastNotice = retryNotices.get(last.item.id) ?? burst.notices.at(-1);
    const isLive = !burst.hasLater && !ended && (activity?.phase === 'retry' || Boolean(lastNotice));
    if (isLive && !frame && activityId && groupedOutageActivities.has(activityId)) return;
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
      if (activity?.finishedAt && activity.finishedAt > 0) endTimes.push(activity.finishedAt);
      const wallStart = startTimes.length ? Math.min(...startTimes) : undefined;
      const wallEnd = endTimes.length ? Math.max(...endTimes) : undefined;
      if (wallStart !== undefined && wallEnd !== undefined && wallEnd > wallStart) wallMs = wallEnd - wallStart;
    }
    const totalMs = Math.max(stepSumMs, stepPlusWaitMs, wallMs);
    const parsed = lastNotice ? parseRetryDetail(lastNotice.text) : activity?.phase === 'retry' && activity.detail ? parseRetryDetail(activity.detail) : undefined;
    const attemptNum = meta?.attempt ?? parsed?.attempt ?? entries.length;
    const maxNum = meta?.max ?? parsed?.max;
    const reason = meta?.reason ?? parsed?.reason;
    const waitSec = meta?.waitMs !== undefined ? Math.max(1, Math.ceil(meta.waitMs / 1000)) : parsed?.waitSeconds;
    const count = Math.max(entries.length, meta?.attempt ?? 0, burst.notices.length);
    const retryWord = count === 1 ? '1 retry' : `${count} retries`;
    const isOpen = folds[id] ?? false;
    const dur = formatDuration(totalMs);
    const topFinalFailure = !isLive && !burst.hasLater && status === 'failed' && !frame;
    const insideCardFailure = !isLive && !burst.hasLater && status === 'failed' && Boolean(frame);

    // A retry that succeeded, was superseded by a later activity in the same round, or was stopped by user leaves nothing in the timeline; the ledger keeps everything.
    if (!isLive && !topFinalFailure && !insideCardFailure) return;

    let headerText: string;
    let titleSegments: readonly SceneSegment[];
    let finalReason = '';
    let rail = viewColor;
    if (isLive) {
      const counter = maxNum !== undefined ? ` (${attemptNum}/${maxNum})` : attemptNum ? ` (${attemptNum})` : '';
      headerText = isOpen
        ? `▾ [Network] Reconnecting${counter}`
        : `↻ [Network] Reconnecting${counter}${reason ? ' · ' + reason : ''}${waitSec ? ` · retry in ${waitSec}s` : ''}`;
      titleSegments = [{text: headerText, color: palette.warning, selectionKey: id + ':title', selectionOffset: 0}];
      rail = palette.warning;
    } else if (topFinalFailure) {
      const detailLines = activity?.detail.split('\n').map(line => line.trim()).filter(Boolean) ?? [];
      const firstDetail = detailLines[0]?.replace(/^\[Network\]\s*/i, '').replace(/^Failure reason:\s*/i, '').trim() ?? '';
      // Extract stable provider/model title from step.retry metadata or the diagnostic line (`provider · model · HTTP ...`), ignoring transport codes and attempt counts.
      const isMetaToken = (part: string) => /^(?:HTTP\b|request\s+\S+|\d+\s+attempts?$|UND_ERR_|ERR_|E[A-Z0-9_]{3,})/i.test(part);
      const diagParts = (detailLines[1]?.split(' · ').map(part => part.trim()) ?? []).filter(part => part && !isMetaToken(part));
      const parsedProvider = diagParts.length >= 2 ? diagParts[0] : undefined;
      const parsedModel = diagParts.length >= 2 ? diagParts[1] : undefined;
      const provider = meta?.provider || parsedProvider;
      const model = meta?.model || parsedModel;
      const stableTitle = provider && model ? `[Network] ${provider} / ${model}` : provider ? `[Network] ${provider}` : '[Network] Request failed';
      const shortReason = (reason || firstDetail || 'Connection failed').replace(/\.$/, '');
      // The title row names the request; the reason lives only in the `⎿ Error` corner under it.
      finalReason = `${shortReason} after ${retryWord}`;
      headerText = `${isOpen ? '▾' : '▮'} ${stableTitle} · ${dur}`;
      titleSegments = [
        {text: `${isOpen ? '▾' : '▮'} ${stableTitle}`, color: isOpen ? palette.fg : palette.error, selectionKey: id + ':title', selectionOffset: 0},
        {text: ' · ', color: palette.muted, separator: true},
        {text: dur, color: palette.muted},
      ];
      rail = palette.error;
    } else {
      const attemptWord = count === 1 ? '1 failed attempt' : `${count} failed attempts`;
      headerText = `${isOpen ? '▾ ' : '▸ '}[Network] ${attemptWord} · ${dur}`;
      titleSegments = [{text: headerText, color: palette.muted, italic: true, selectionKey: id + ':title', selectionOffset: 0}];
    }

    target.pushOrdinaryCard({
      id, ownerId: ownerId ?? DIRECTOR_ID, kind: 'Tool', title: headerText, expandable: true, bodyLines: [], open: isOpen,
      railColor: rail, ...(frame ? {parentFrame: frame} : {}), titleSegments,
      ...(topFinalFailure ? {afterHeader: (inner: FrameWrap) => {
        // The failure reason is drawn once, as the corner under the title row; the request's diagnostics line expands from it.
        const detailLines = activity?.detail.split('\n').map(line => line.trim()).filter(Boolean) ?? [];
        pushCornerFault(target, {id, fault: {label: 'Error', tone: 'error', lines: [finalReason, ...detailLines.slice(1)]}, expanded: open(faultFoldId(id)), bodyExpanded: open(faultFoldId(id) + '-more'), frame: inner});
      }} : {}),
      renderBody(inner) {
        if (entries.length === 1 && burst.notices.length > 0 && count > 1) {
          burst.notices.forEach((notice, index) => {
            const p = parseRetryDetail(notice.text);
            const r = p.reason ?? reason ?? 'connection interrupted';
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
            const p = paired ? parseRetryDetail(paired.text) : undefined;
            const r = m?.reason ?? p?.reason ?? 'connection interrupted';
            const attemptDur = formatDuration(stepElapsed(entry.request.step, now));
            target.pushProse(`${id}-a-${index}`, `${index + 1}. ${attemptDur} · ${r}`, rail, 'body', inner, undefined, palette.muted);
            const partials = droppedPartials.get(entry.item.id);
            if (partials?.length) {
              const combined = partials.map(item => item.text).join('').trim();
              const chars = m?.partialChars ?? combined.length;
              const snippet = combined.replace(/\s+/g, ' ').slice(0, 72);
              const preview = snippet ? `: "${snippet}${combined.length > 72 ? '…' : ''}"` : '';
              target.pushProse(`${id}-p-${index}`, `   discarded ${chars} chars partial reply${preview}`, rail, 'body', inner, undefined, faintColor());
            }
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
    const rest = items.flatMap((item): ThinkingEntry[] => {
      const request = thinking.get(item.id);
      if (!request || request.step.interrupted) return [];
      const live = request.step.state === 'running';
      return live || item.text.trim() || request.tokens > 0 || request.step.note ? [{item, request}] : [];
    });
    if (rest.length) thinkingRow(target, rest, frame, ownerId);
  };
  const thinkingRow = (target: RowBuilder, requests: readonly ThinkingEntry[], frame?: FrameWrap, ownerId?: string) => {
    const id = requests[0]!.item.id; // the fold id is the first thought's message id, so the row maps back to its activity
    const now = Date.now();
    const live = requests.some(entry => entry.request.step.state === 'running');
    const totalMs = requests.reduce((sum, entry) => sum + stepElapsed(entry.request.step, now), 0);
    const tokens = requests.reduce((sum, entry) => sum + entry.request.tokens, 0);
    // A running thought stays folded unless the reader opened it; finished ones follow `Thinking display`.
    const isOpen = live ? folds[id] ?? false : open(id);
    const bodyCap = uiSettings().thinkingDisplay === 'preview' ? PREVIEW_THOUGHT_LINES : TOOL_BODY_LINES;
    const lead = isOpen ? '▾ ' : '▸ ';
    const tokenText = tokens > 0 ? tokens.toLocaleString('en-US') + ' tokens' : '';
    const count = requests.length;
    const label = live ? 'Thinking' : count === 1 ? 'Thought for ' + formatDuration(totalMs) : `Thought ${count} times · ${formatDuration(totalMs)}`;
    const text = lead + label + (!live && tokenText ? ' · ' + tokenText : '');
    const runningStep = live ? (() => {
      const running = requests.filter(entry => entry.request.step.state === 'running').map(entry => entry.request.step);
      const since = Math.min(...running.map(step => step.runningSince ?? now));
      // The live clock is the current request only; completed thoughts stay in the finished `Thought N times` total.
      const current = running.reduce((sum, step) => sum + step.elapsedMs, 0);
      return {title: text, state: 'running', elapsedMs: current, runningSince: since} as Step;
    })() : undefined;
    // A finished row is an italic summary (`Thought 6 times · …`); a running one keeps the actor's own thinking glyph, `Thinking` with the shimmer and the live clock.
    const summary: readonly SceneSegment[] = [{text, color: isOpen ? palette.fg : palette.muted, italic: true, selectionKey: id + ':title', selectionOffset: 0}];
    const drafting = requests.findLast(entry => entry.request.step.state === 'running' && entry.request.step.drafting)?.request.step.drafting;
    const liveLabel = drafting ? draftingLabel(drafting) : 'Thinking';
    const liveSegments: readonly SceneSegment[] = [{text: liveLabel, italic: true, selectionKey: id + ':title', selectionOffset: 0}];
    target.pushOrdinaryCard({id, ownerId: ownerId ?? DIRECTOR_ID, kind: live ? 'Thinking' : 'Tool', title: live ? liveLabel : text, expandable: !live, bodyLines: [], open: isOpen,
      railColor: viewColor, ...(frame ? {parentFrame: frame} : {}), ...(runningStep ? {step: runningStep} : {}),
      titleSegments: live ? liveSegments : summary,
      renderBody(inner) {
        const faint = faintColor();
        // One body for all the thoughts: rows are counted across them and share the single `… N more lines` expander.
        // Each thought opens with a faint `∴ ` and wraps under a hanging indent; a blank row separates one thought from the next.
        // A recovery note stays one selectable prose block counted as its wrapped lines.
        const rows: {id: string; weight: number; segments?: SceneSegment[]; prose?: string; blank?: true}[] = [];
        const textWidth = Math.max(1, inner.innerWidth - THOUGHT_MARK.length);
        let first = true;
        for (const [index, entry] of requests.entries()) {
          const note = entry.request.step.note?.trim() ? compactParagraphs(entry.request.step.note) : '';
          if (!entry.item.text.trim() && !note) continue;
          if (!first) rows.push({id: `${id}-gap${index}`, weight: 1, blank: true});
          first = false;
          if (note) rows.push({id: entry.item.id + '-note', weight: wrapAnsi(note, inner.innerWidth, {hard: true, trim: false}).split('\n').length, prose: note});
          if (!entry.item.text.trim()) continue;
          let lineIndex = 0;
          for (const paragraph of compactParagraphs(entry.item.text).split('\n')) for (const line of wrapAnsi(paragraph, textWidth, {hard: true, trim: false}).split('\n')) {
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
          else if (row.prose !== undefined) target.pushProse(row.id, row.prose, viewColor, 'body', inner, undefined, palette.muted);
          else target.pushFramedLine(row.id, viewColor, row.segments ?? [], inner);
        }
        if (collapsible) pushExpander(target, id, viewColor, inner, total - used, expanded ? 'less' : 'lines');
      }});
  };
  const renderThinking = (items: readonly Message[], frame: FrameWrap, _activityId: string, ownerId: string) =>
    pushThinking(builder, items, frame, ownerId);
  const actorDetails = (activity: ActorActivity, openCard: boolean): ActorActivityContext => {
    const {override, live} = cardState(activity, !openCard);
    const pendingList = requests.get(activity.activityId) ?? [];
    const needsGoal = openCard || open(activity.activityId + '-task-detail');
    return {builder, activity, roles, railColor: viewColor, title: activityTitle(activity, override), ...(live ? {live} : {}), status: activityStatus(activity, pendingList.some(item => item.kind === 'permission')),
      active: animated(activity), open: openCard, isOpen: open, stop: activeStop(activity.activityId),
      messages: (staged.get(activity.activityId) ?? []).filter(message => !underAsk.has(message.id)), pending: pendingList, renderThinking,
      thinking, originalPrompt: needsGoal ? actorGoal(activity) : '', renderMessage: body, renderInteraction: interaction};
  };
  const emittedFooters = new Set<string>(activeCheckpoint?.emittedFooters);
  const pushRoundFooter = (id: string, who: string, status: 'completed' | 'cancelled' | 'failed', startAt: number, endAt: number, cacheKeyMsg?: Message) => {
    const tone = status === 'failed' ? palette.error : palette.muted;
    const rail = resolveRailColor(viewColor, 'surface', false);
    if (cacheKeyMsg) {
      const fKey = `${rev}|${width}|${viewColor}|${rail}|${tone}|${id}|${status}|${startAt}|${endAt}`;
      let layouts = roundFooterLayouts.get(cacheKeyMsg);
      if (!layouts) {layouts = new Map(); roundFooterLayouts.set(cacheKeyMsg, layouts);}
      let rows = layouts.get(fKey);
      if (!rows) {
        const chunk = createBuilder(width, hovered, roles, viewColor);
        chunk.pushProse(id + '-footer', roundFooterText(status, Math.max(0, endAt - startAt), endAt), rail, 'body', undefined, undefined, tone);
        rows = chunk.rows;
        if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
        layouts.set(fKey, rows);
      }
      for (const row of rows) builder.rows.push(row);
      return;
    }
    builder.pushProse(id + '-footer', roundFooterText(status, Math.max(0, endAt - startAt), endAt), rail, 'body', undefined, undefined, tone);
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
    if (roundActivities.some(act => !['completed', 'failed', 'cancelled'].includes(act.status))) return;
    const footerKey = roundActivities.map(act => act.activityId).sort().join(',');
    if (emittedFooters.has(footerKey)) return;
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
    pushRoundFooter(r.id, r.who, outcome, startAt, endAt, r.firstMessage);
  };
  const flushRound = () => {
    if (!round) return;
    const r: Round = round; round = null;
    const state = describeRound(r);
    const hasLiveThinking = r.thinking.some(m => {
      const req = thinking.get(m.id);
      if (req?.step.state === 'running') return true;
      const act = m.activityId ? activities.get(m.activityId) : undefined;
      return Boolean(req?.step.interrupted && (act?.phase === 'retry' || act?.status === 'running'));
    });
    const canCache = !state && !hasLiveThinking;
    if (canCache) {
      const role = roles[r.who];
      const thinkingSig = r.thinking.map(m => {
        const req = thinking.get(m.id);
        const id = m.id;
        const act = m.activityId ? activities.get(m.activityId) : undefined;
        return `${id}:${m.text.length}:${req?.tokens ?? 0}:${req?.step.elapsedMs ?? 0}:${req?.step.interrupted ? 1 : 0}:${req?.step.note ?? ''}:${retryNotices.get(id)?.text ?? ''}:${droppedPartials.get(id)?.length ?? 0}:${act?.status ?? ''}:${act?.phase ?? ''}:${act?.detail ?? ''}:${folds[id] ? 1 : 0}:${open(id) ? 1 : 0}:${open(expanderId(id)) ? 1 : 0}:${hovered === id ? 1 : 0}:${hovered === expanderId(id) ? 1 : 0}`;
      }).join('|');
      const key = `${rev}|${width}|${viewColor}|${r.who}|${role?.name ?? ''}|${role?.symbol ?? ''}|${role?.color ?? ''}|${thinkingDisplay}|${thinkingSig}`;
      let layouts = roundHeaderLayouts.get(r.firstMessage);
      if (!layouts) {layouts = new Map(); roundHeaderLayouts.set(r.firstMessage, layouts);}
      let rows = layouts.get(key);
      if (!rows) {
        const chunk = createBuilder(width, hovered, roles, viewColor);
        chunk.pushTurnHeader(r.id + '-who', r.who, undefined, undefined, state);
        pushThinking(chunk, r.thinking, undefined, r.who);
        rows = chunk.rows;
        if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
        layouts.set(key, rows);
      }
      headerSlots.push({insertAt: r.insertAt, rows});
      emitRoundFooter(r);
      return;
    }
    const chunk = createBuilder(width, hovered, roles, viewColor);
    chunk.pushTurnHeader(r.id + '-who', r.who, undefined, undefined, state);
    pushThinking(chunk, r.thinking, undefined, r.who);
    headerSlots.push({insertAt: r.insertAt, rows: chunk.rows});
    emitRoundFooter(r);
  };
  /** The actor whose speaker header is due before its next row: set when an incoming block (a peer message, the person's steered words) ends in its own window; a new round opens with its header anyway. */
  let speakerDue: string | undefined;
  const speaking = (message: Message, draw: () => void): void => {
    if (!speakerDue || speakerDue !== message.ownerId) {draw(); return;}
    const at = builder.rows.length;
    if (gapBefore(false)) builder.pushBlank(viewColor);
    pushSpeakerHeader(builder, {id: message.id + '-speaker', who: message.ownerId, roles});
    const after = builder.rows.length;
    draw();
    if (builder.rows.length === after) builder.rows.length = at; else speakerDue = undefined;
  };
  const ensureRound = (who: string, message: Message): Round => {
    if (round?.who === who) return round;
    speakerDue = undefined;
    flushRound();
    builder.pushBlank(); // between rounds: no rail, no speaker owns it
    round = {who, id: message.id, firstMessage: message, insertAt: builder.rows.length, since: lastUserTime ?? message.time ?? Date.now(), thinking: [], messages: [], actors: new Map()};
    return round;
  };
  /** Blank row between prose and a card; consecutive folded cards and tool rows stack tightly. */
  const gapBefore = (card: boolean): boolean => {
    const last = builder.rows.at(-1);
    const current: Round | null = round;
    if (!last || last.tone === 'spacer' || (current && builder.rows.length === current.insertAt)) return false;
    if (last.bg) return true;
    if (last.action?.owner) return !card;
    return !last.action;
  };
  let notesPlaced = activeCheckpoint?.notesPlaced ?? 0;
  const placeNote = (activity: (typeof notes)[number]) => {
    flushRound();
    builder.pushBlank();
    const isCardOpen = open(activity.activityId);
    const isFailed = activity.status === 'failed';
    const baseStage = isFailed ? activity.stage.replace(/\s+failed$/i, '').trim() || activity.stage : activity.stage;
    appendAnamnesisCard(builder, {id: activity.activityId, title: baseStage,
      status: statuses[activity.status] ?? activity.status, bodyLines: [activity.detail],
      open: isCardOpen, railColor: viewColor, ...(isFailed ? {toneColor: palette.error} : {})});
  };
  let hasLive = liveActivities.length > 0 || pending.length > 0;
  let prefixSettled = true;
  let latestBoundary: {
    readonly splitIdx: number;
    readonly rowsLen: number;
    readonly slotsLen: number;
    readonly seenSize: number;
    readonly emittedFootersSize: number;
    readonly notesPlaced: number;
    readonly tailRoundsCount: number;
  } | undefined;
  const startIdx = activeCheckpoint?.splitIdx ?? 0;
  for (let msgIndex = startIdx; msgIndex < messages.length; msgIndex++) {
    const message = messages[msgIndex]!;
    if (message.step?.state === 'running') {hasLive = true; prefixSettled = false;}
    const burstHere = retryBurstAt.get(message.id);
    if (burstHere && !burstHere.hasLater) {
      const bAct = activities.get(burstHere.activityId);
      if (bAct && !['completed', 'failed', 'cancelled'].includes(bAct.status)) {hasLive = true; prefixSettled = false;}
    }
    while (notesPlaced < notes.length && message.time !== undefined && notes[notesPlaced]!.createdAt !== undefined && notes[notesPlaced]!.createdAt! <= message.time) placeNote(notes[notesPlaced++]!);
    const activity = message.activityId ? activities.get(message.activityId) : undefined;
    if (activity && !['completed', 'failed', 'cancelled'].includes(activity.status)) prefixSettled = false;
    const actor = activity?.kind === 'actor';
    if (isDirector(view) && actor && activity && seen.has(activity.activityId)) continue;
    const source = message.role === 'user' ? inputKind(message) : undefined;
    // A wake batch (`[Event ...]` headers) is peer or Director traffic, never the human's, whatever kind the batch was stored under.
    const wake = message.role === 'user' && (source === 'actor' || source === 'collaboration') && message.text.startsWith('[Event ');
    const collaboration = source === 'collaboration' || source === 'collaboration_interrupt' || wake;
    if (underAsk.has(message.id) && !(isDirector(view) && actor)) {
      if (activity && grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
      continue;
    }
    const humanLike = message.role === 'user' && !collaboration && !(isDirector(view) && actor);
    const systemLike = !message.kind && (message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system')));
    if (!humanLike && !systemLike && !message.notice) {
      const who = actor && isDirector(view) ? DIRECTOR_ID : message.ownerId || view;
      const current = ensureRound(who, message);
      if (actor && activity && isDirector(view)) {
        for (const task of actorGroups.get(actorGroupKey(activity)) ?? [activity]) current.actors.set(task.activityId, task);
      }
      else {
        current.messages.push(message);
        if (message.kind === 'thinking') current.thinking.push(message);
      }
    }
    if (editAbsorbed.has(message.id)) continue;
    if ((!actor || !isDirector(view)) && (absorbed.has(message.id) || groupAt.has(message.id))) {
      const group = groupAt.get(message.id);
      if (group) speaking(message, () => {
        const rail = resolveRailColor(viewColor, 'surface', false);
        const groupOpen = open(group.id);
        if (!group.running && !groupOpen) {
          const anchorMsg = group.messages[0]!;
          const key = `${rev}|${width}|${viewColor}|${rail}|${hovered === group.id ? 1 : 0}|${group.id}|${group.sig ?? ''}|${group.messages.length}|${group.messages.at(-1)?.id ?? ''}|${group.elapsedMs}|${group.targets.join(',')}|${verbIdOf(roles[message.ownerId]?.activityVerbs)}`;
          let layouts = toolGroupLayouts.get(anchorMsg);
          if (!layouts) {layouts = new Map(); toolGroupLayouts.set(anchorMsg, layouts);}
          let rows = layouts.get(key);
          if (!rows) {
            const chunk = createBuilder(width, hovered, roles, viewColor);
            pushToolGroupCard(chunk, group, {ownerId: message.ownerId, open: false, railColor: rail, verbs: roles[message.ownerId]?.activityVerbs,
              renderChild: (child, inner) => body(child, inner)});
            rows = chunk.rows;
            if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
            layouts.set(key, rows);
          }
          for (const row of rows) builder.rows.push(row);
        } else {
          pushToolGroupCard(builder, group, {ownerId: message.ownerId, open: groupOpen, railColor: rail, verbs: roles[message.ownerId]?.activityVerbs,
            renderChild: (child, inner) => body(child, inner), isOpen: open, renderEdits: (edits, inner) => body(edits[0]!, inner, edits)});
        }
      });
      if (activity && grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
      continue;
    }
    if (!message.kind && (message.role === 'system' || message.role === 'notice') && activity && ['failed', 'cancelled'].includes(activity.status) && (!actor || !isDirector(view))) {
      if (grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
      continue;
    }
    if (isDirector(view) && actor && activity) {
      const tasks = actorGroups.get(actorGroupKey(activity)) ?? [activity];
      const anchor = tasks[0]!.activityId;
      if (seen.has(anchor)) continue;
      for (const task of tasks) seen.add(task.activityId);
      // Attempts of one plan node share one card, drawn at the newest attempt; an earlier attempt draws nothing at its own position.
      const liveTasks = tasks.filter(task => cardGroupOf.get(task.activityId)?.latest !== false);
      const primary = currentActorTask(liveTasks.length ? liveTasks : tasks);
      const cardRawIdx = builder.rows.length;
      const roundTarget = activeTailRound ?? openTailRound(cardRawIdx, '', '', primary.startedAt ?? message.time ?? 0);
      for (const task of tasks) touchRoundActivity(roundTarget, task);
      if (!liveTasks.length) continue;
      if (gapBefore(true)) builder.pushBlank(viewColor);
      const group = cardGroupOf.get(primary.activityId);
      const afterFailure = (id: string): boolean => {
        const at = group?.attempts.indexOf(id) ?? -1;
        return at > 0 && activities.get(group!.attempts[at - 1]!)?.status === 'failed';
      };
      const attempt = group?.latest ? {n: group.attempt, kind: group.kind, afterFailure: afterFailure(primary.activityId)} : undefined;
      const earlier = group?.latest ? group.attempts.slice(0, -1).flatMap(id => {
        const task = activities.get(id);
        if (!task || tasks.includes(task)) return [];
        const detail = actorDetails(task, false);
        const g = cardGroupOf.get(id);
        return [{detail: {...detail, status: statuses[task.status] ?? detail.status, originalPrompt: actorGoal(task), isOpen: open}, n: g?.attempt ?? 0, kind: g?.kind ?? 'first' as const, afterFailure: afterFailure(id)}];
      }) : [];
      const isOpenCard = open(anchor);
      const otherTasks = tasks.filter(task => task !== primary).map(task => {
        const waiting = task.status === 'queued' || task.status === 'paused';
        const owners = [...new Set(task.after?.flatMap(id => {
          const prerequisite = activities.get(id);
          return prerequisite && ['queued', 'paused', 'running', 'waiting_input'].includes(prerequisite.status)
            ? [roles[prerequisite.ownerId]?.name ?? prerequisite.ownerId] : [];
        }) ?? [])];
        const title = task.taskTitle ?? task.title;
        const detail = actorDetails(task, false);
        return {detail: {...detail, status: statuses[task.status] ?? detail.status}, label: waiting ? `Next: ${title}${owners.length ? ` (after ${owners.join(', ')})` : ''}` : title};
      });
      const harvested = [...new Set([...tasks.map(task => task.activityId), ...(group?.attempts ?? [])])].flatMap(id => harvestCorners.get(id) ?? [])
        .sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity));
      const corners = harvested.map(note => {
        const prefix = (roles[note.harvest!.ownerId]?.name ?? note.harvest!.ownerId) + ': ';
        return {id: note.activityId, kind: note.harvest!.kind, stage: note.stage.startsWith(prefix) ? note.stage.slice(prefix.length) : note.stage, detail: note.detail};
      });
      const primaryDetail = {...actorDetails(primary, isOpenCard), ...(attempt ? {attempt, earlier} : {}), ...(corners.length ? {anamnesis: corners} : {})};
      const cornerSig = corners.map(note => note.id + (open(faultFoldId(note.id)) ? 'o' : '') + (open(faultFoldId(note.id) + '-more') ? 'm' : '') +
        (hovered === faultFoldId(note.id) || hovered === faultFoldId(note.id) + '-more' ? 'h' : '')).join(',');
      const anyOtherOpen = otherTasks.some(item => open(item.detail.activity.activityId + '-task-detail'));
      const anyHoveredInside = hovered !== null && (hovered === anchor || otherTasks.some(item => hovered === item.detail.activity.activityId + '-task-detail'));
      if (!isOpenCard && !anyOtherOpen && !requests.has(primary.activityId)) {
        const role = roles[primary.ownerId];
        const stop = primaryDetail.stop;
        const resultFold = faultFoldId(primary.activityId + '-result');
        const otherSig = otherTasks.map(item => `${item.detail.activity.activityId}:${item.label}:${item.detail.status}`).join('|');
        const live = primaryDetail.live;
        const key = `${rev}|${width}|${viewColor}|${anchor}|${primary.activityId}|${role?.name ?? ''}|${role?.symbol ?? ''}|${role?.color ?? ''}|${primaryDetail.title}|${primaryDetail.status}|${live?.narration ?? ''}|${live?.derived ?? ''}|${live?.activity ?? ''}|${live?.clockStart ?? ''}|${primaryDetail.active ? 1 : 0}|${anyHoveredInside ? hovered : ''}|${stop.disabled ? 1 : 0}${stop.focused ? 1 : 0}${stop.hovered ? 1 : 0}|${otherSig}|${attempt ? attempt.n + attempt.kind : ''}|${primary.status}:${primary.finishedAt ?? ''}:${['completed', 'failed', 'cancelled'].includes(primary.status) ? resultParts(primaryDetail)?.join('/') ?? '' : ''}|${cornerSig}|${primary.status === 'failed' ? primary.detail.length + (open(resultFold) ? 'o' : '') + (open(resultFold + '-more') ? 'm' : '') + (hovered === resultFold || hovered === resultFold + '-more' ? 'h' : '') : ''}`;
        let layouts = actorCardLayouts.get(primary);
        if (!layouts) {layouts = new Map(); actorCardLayouts.set(primary, layouts);}
        let rows = layouts.get(key);
        if (!rows) {
          const chunk = createBuilder(width, hovered, roles, viewColor);
          getToolUI('Actor').renderActivity?.({...primaryDetail, builder: chunk, cardId: anchor, otherTasks: otherTasks.map(item => ({...item, detail: {...item.detail, builder: chunk}}))});
          rows = chunk.rows;
          if (layouts.size >= 4) layouts.delete(layouts.keys().next().value!);
          layouts.set(key, rows);
        }
        for (const row of rows) builder.rows.push(row);
      } else {
        getToolUI('Actor').renderActivity?.({...primaryDetail, cardId: anchor, otherTasks});
      }
      continue;
    }
    // An actor's own window never wraps its tasks in an Actor card: its rounds, tool rows, failure row and footer are the task.
    if (message.role === 'user') {
      // A runtime notice is its own dim row in this window, never a peer block from the actor it is about.
      if (message.notice) {
        if (gapBefore(true)) builder.pushBlank(viewColor);
        pushNoticeRow(builder, {id: message.id, label: message.notice.label, text: message.text, expanded: open(message.id), bodyExpanded: open(expanderId(message.id)), rail: resolveRailColor(viewColor, 'surface', false)});
        continue;
      }
      if (collaboration) {
        const isInterrupt = source === 'collaboration_interrupt';
        const envelopes = wake ? splitEvents(message.text) : [message.text];
        envelopes.forEach((envelope, index) => {
          const cardId = envelopes.length > 1 ? message.id + ':' + index : message.id;
          const peer = wake ? wakeEnvelope(envelope) : parsePeerMessage(envelope);
          const from = (peer.from ?? message.source ?? 'peer').toLowerCase();
          if (gapBefore(true)) builder.pushBlank(viewColor);
          pushPeerMessage(builder, {
            id: cardId, from,
            tags: peerTags(peer, isInterrupt),
            summary: peer.summary, body: peer.body, expanded: open(expanderId(cardId)), roles, ...(peer.report ? {collapsedLines: REPORT_COLLAPSED_LINES} : {}),
          });
        });
        if (!isDirector(view)) speakerDue = view;
        continue;
      }
      // A steered message arrived inside a running round: it stays a row of that round instead of closing it.
      const steered = source === 'human' && message.source === 'steered';
      speakerDue = steered && !isDirector(view) ? view : undefined;
      if (!steered) {
        flushRound();
        if (prefixSettled && msgIndex > startIdx && pending.length === 0 && groupedOutages.length === 0 && controlsEmpty) {
          latestBoundary = {
            splitIdx: msgIndex,
            rowsLen: builder.rows.length,
            slotsLen: headerSlots.length,
            seenSize: seen.size,
            emittedFootersSize: emittedFooters.size,
            notesPlaced,
            tailRoundsCount: tailRounds.length,
          };
        }
        lastUserTime = message.time;
      }
      builder.pushBlank();
      const userRawIdx = builder.rows.length;
      if (!steered) {
        const promptPreview = source === 'director' ? parseAssignmentForDisplay(message.text, roles).body : stripNarration(message.text);
        const created = openTailRound(
          userRawIdx,
          message.id + '-who',
          safeText(promptPreview).replace(/\s+/g, ' ').trim(),
          message.time ?? 0,
        );
        if (activity) touchRoundActivity(created, activity);
      } else if (activeTailRound && activity) {
        touchRoundActivity(activeTailRound, activity);
      }
      const queued = source === 'human' && activity && ['queued', 'paused'].includes(activity.status);
      const whoUser = source === 'director' ? message.source ?? message.ownerId : 'user';
      const originUser = steered ? 'steered' : queued ? 'Queued' : source === 'director' ? 'Assignment' : undefined;
      const roleUser = roles[whoUser];
      const uKey = `${rev}|${width}|${viewColor}|${whoUser}|${originUser ?? ''}|${roleUser?.name ?? ''}|${roleUser?.symbol ?? ''}|${roleUser?.color ?? ''}`;
      let uLayouts = userHeaderLayouts.get(message);
      if (!uLayouts) {uLayouts = new Map(); userHeaderLayouts.set(message, uLayouts);}
      let uRows = uLayouts.get(uKey);
      if (!uRows) {
        const chunk = createBuilder(width, hovered, roles, viewColor);
        chunk.pushTurnHeader(message.id + '-who', whoUser, originUser, undefined, undefined, true);
        uRows = chunk.rows;
        if (uLayouts.size >= 4) uLayouts.delete(uLayouts.keys().next().value!);
        uLayouts.set(uKey, uRows);
      }
      for (const row of uRows) builder.rows.push(row);
      body(message);
    } else {
      if (systemLike) {
        flushRound();
        builder.pushBlank();
      } else if (!message.kind && !(isDirector(view) && actor) && gapBefore(false)) builder.pushBlank(viewColor);
      const msgRawIdx = builder.rows.length;
      const roundTarget = activeTailRound ?? (!systemLike ? openTailRound(msgRawIdx, message.id, '', message.time ?? 0) : undefined);
      if (roundTarget) {
        if (activity) touchRoundActivity(roundTarget, activity);
        if (message.step) roundTarget.stepElapsedMs += stepElapsed(message.step, Date.now());
        if (message.role === 'assistant' && !message.kind && (!actor || !isDirector(view))) {
          const parsedSyn = parseSynopsis(stripNarration(message.text)).synopsis;
          if (parsedSyn?.summary) roundTarget.synopsis = parsedSyn.summary;
        }
      }
      speaking(message, () => body(message));
    }
    if (activity && (!actor || !isDirector(view)) && grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
  }
  finalRound = true;
  flushRound();
  finalRound = false;
  for (const group of groupedOutages) renderOutageGroup(group);
  for (const request of pending.filter(item => !renderedRequests.has(item.requestId))) interaction(request);
  while (notesPlaced < notes.length) placeNote(notes[notesPlaced++]!);
  for (const activity of activities.values()) {
    if (!isDirector(view) && activity.ownerId !== view) continue;
    if (activity.kind !== 'anamnesis' && !grouped.has(activity.activityId) && activity.ownerId === view) {
      failure(activity.activityId);
      if (['failed', 'cancelled'].includes(activity.status) && !isOutageWake(activity) && activity.finishedAt && !emittedFooters.has(activity.activityId)) {
        const startAt = lastUserTime && lastUserTime > 0 ? lastUserTime : activity.startedAt ?? activity.finishedAt;
        emittedFooters.add(activity.activityId);
        if (activeTailRound) {
          activeTailRound.footerDurationMs = Math.max(0, activity.finishedAt - startAt);
          activeTailRound.finishedAt = activity.finishedAt;
        }
        pushRoundFooter(activity.activityId, activity.ownerId, activity.status as 'failed' | 'cancelled', startAt, activity.finishedAt);
      }
    }
  }
  // Merge deferred round headers into the row list in one linear pass (no O(N^2) mid-array splicing).
  let assembled: SceneRow[];
  if (headerSlots.length) {
    assembled = [];
    let cursor = 0;
    for (const slot of headerSlots) {
      while (cursor < slot.insertAt) assembled.push(builder.rows[cursor++]!);
      for (const row of slot.rows) assembled.push(row);
    }
    while (cursor < builder.rows.length) assembled.push(builder.rows[cursor++]!);
  } else {
    assembled = builder.rows;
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
  const mapRawIdx = (rawIdx: number): number => {
    let extra = 0;
    for (let s = 0; s < headerSlots.length; s++) {
      if (headerSlots[s]!.insertAt <= rawIdx) extra += headerSlots[s]!.rows.length;
      else break;
    }
    return Math.max(0, Math.min(Math.max(0, result.length - 1), prefixBase + rawIdx + extra - lead));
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
    let prefixSlotRows = 0;
    for (let s = 0; s < latestBoundary.slotsLen; s++) prefixSlotRows += headerSlots[s]!.rows.length;
    const prefixEnd = (activeCheckpoint ? activeCheckpoint.rows.length : 0) + latestBoundary.rowsLen + prefixSlotRows - lead;
    if (prefixEnd > 0 && prefixEnd <= result.length) {
      const prefixActivities = new Map<string, ActorActivity>(activeCheckpoint?.prefixActivities);
      for (let m = startIdx; m < latestBoundary.splitIdx; m++) {
        const aid = messages[m]!.activityId;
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
        seen: [...seen].slice(0, latestBoundary.seenSize),
        emittedFooters: [...emittedFooters].slice(0, latestBoundary.emittedFootersSize),
        notesPlaced: latestBoundary.notesPlaced,
        prefixActivities,
        prefixGroups: new Map([...prefixActivities.keys()].map(aid => [aid, cardGroupOf.get(aid)?.attempts.length ?? 0] as const)),
        hoverIds: activeCheckpoint
          ? collectHoverIds(cpRows.slice(activeCheckpoint.rows.length), new Set(activeCheckpoint.hoverIds))
          : collectHoverIds(cpRows),
        settledRounds: cpRounds,
      };
    }
  }
  if (pending.length === 0 && controlsEmpty) {
    let entries = stageCache.get(stageCacheKey);
    if (!entries) {
      if (stageCache.size >= MAX_STAGE_CACHE_KEYS) stageCache.delete(stageCache.keys().next().value!);
      entries = [];
      stageCache.set(stageCacheKey, entries);
    }
    const existingIdx = entries.findIndex(item => item.width === width);
    if (existingIdx >= 0) entries.splice(existingIdx, 1);
    else if (entries.length >= MAX_STAGE_CACHE_ENTRIES) entries.shift();
    const hoverIds = nextCheckpoint
      ? collectHoverIds(result.slice(nextCheckpoint.rows.length), new Set(nextCheckpoint.hoverIds))
      : collectHoverIds(result);
    entries.push({
      snapshot, projection, width, rev, thinkingDisplay, roles,
      folds: {...folds}, hovered, hasLive, pendingCount: pending.length,
      groupedOutageCount: groupedOutages.length, notesCount: notes.length,
      controlsEmpty, rows: result, hoverIds, ...(nextCheckpoint ? {checkpoint: nextCheckpoint} : {}),
    });
  }
  if (perf.active) perf.recordRender('stage_rows', performance.now() - perfStart, {messages: snapshot.messages.length, rows: result.length});
  return result;
}
