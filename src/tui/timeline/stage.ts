import {performance} from 'node:perf_hooks';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import {perf} from '../../runtime/perf.js';
import {type Interaction, type Message, type RuntimeSnapshot, type Step} from '../../runtime/contracts.js';
import {hiddenOutageNotices, isOutageWake} from '../../runtime/outage.js';
import {isTimelineMessage} from '../../runtime/system-events.js';
import {choiceStyle, type QuestionDraft} from '../interactions/choice-style.js';
import {ownerColor, ownerHeader, type ActorStyles} from '../appearance/actor-style.js';
import {approvalHint, approvalModel, approvalStatus, noteSegments, optionLabelWidth, optionSegments, riskSegments, targetSegments} from '../interactions/approval-view.js';
import {palette} from '../appearance/theme.js';
import {cast} from '../../actors/ensemble.js';
import {appendAnamnesisCard, compactParagraphs, createBuilder, insetFrame, type FrameWrap, type RowBuilder, type SceneAction, type SceneRow, type SceneSegment, type TurnActivity} from './scene.js';
import {expanderId, isCancellableStep, pushExpander, TOOL_BODY_LINES} from './tool-card.js';
import {expandedTint, faintColor, windowAccent} from '../appearance/colors.js';
import wrapAnsi from 'wrap-ansi';
import {getToolUI, isVisibleToolMessage} from '../../tools/ui-registry.js';
import {hiddenFromView, pairSendMessages} from '../../tools/coordination/SendMessageTool/pairing.js';
import {messageToolCall, renderDefaultTool} from './tool-ui.js';
import {clipLine} from '../terminal/text.js';
import stringWidth from 'string-width';
import {inputKind} from '../../runtime/provenance.js';
import {thinkingRequests, type ThinkingRequest} from './thinking-groups.js';
import {estimateText} from '../../context/budget.js';
import {stepElapsed} from '../../runtime/steps.js';
import {themeRevision} from '../../config/theme-palette.js';
import {imageRevision} from '../terminal/image-source.js';
import {imageFoldId, pastedImageLines} from './image-thumb.js';
import {pushToolBody} from './tool-card.js';
import {pastedImageDir} from '../../kernel/scratchpad.js';
import {uiSettings} from '../../config/ui-settings.js';
import {userLabelRevision} from '../../config/user-profile.js';
import {extractNarration, stripNarration} from '../../runtime/narration.js';
import {groupToolMessages, type EditRun, type PlanRun, type ToolGroup} from './tool-groups.js';
import {draftingLabel, liveStatus, reconnectLabel, type LiveStatus} from './live-status.js';
import {renderEditRun} from '../../tools/EditTool/UI.js';
import {renderPlanRun} from '../../tools/coordination/PlanTool/UI.js';
import {pushToolGroupCard} from './group-row.js';
import {parseSynopsis, visibleWhileStreaming, type Synopsis} from '../../context/synopsis.js';
import type {ActorActivityContext} from '../../tools/orchestration/ActorTool/UI.js';

/** Opens each thought in a thinking body (Claude Code's thinking marker); continuation rows hang under the text. */
const THOUGHT_MARK = '∴ ';
interface ThinkingEntry {readonly item: Message; readonly request: ThinkingRequest}

export interface StageControls {readonly stopping?: ReadonlySet<string>; readonly focusedStop?: string; readonly hoveredStop?: string; readonly focusedQuestionId?: string; readonly activeShortcutsId?: string}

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
  const reason = activity.status === 'failed' ? activity.detail.split('\n')[0]?.replace(/^Failure reason: /, '').trim() : '';
  if (reason) return reason;
  const running = ['running', 'waiting_input', 'paused'].includes(activity.status);
  const mainTitle = activity.taskTitle?.trim();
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
// Like Claude Code's Messages grouping useMemo, semantic projection depends on
// immutable messages/activity state, never on viewport, hover or fold state.
const projections = new WeakMap<RuntimeSnapshot, Map<string, StageProjection>>();
const lastProjections = new Map<string, {snapshot: RuntimeSnapshot; projection: StageProjection}>();
const MAX_LAST_PROJECTIONS = 16;

interface StageProjection {
  readonly messages: readonly Message[];
  readonly candidates: readonly Message[];
  readonly staged: ReadonlyMap<string, readonly Message[]>;
  readonly activities: ReadonlyMap<string, ActorActivity>;
  readonly actorGroups: ReadonlyMap<string, readonly ActorActivity[]>;
  readonly grouped: ReadonlyMap<string, readonly Message[]>;
  readonly thinking: ReadonlyMap<string, ThinkingRequest>;
  readonly pairs: ReturnType<typeof pairSendMessages>;
  readonly attempts: ReadonlyMap<string, string>;
  readonly groupAt: ReadonlyMap<string, ToolGroup>;
  readonly absorbed: ReadonlySet<string>;
  readonly editRuns: ReadonlyMap<string, EditRun>;
  readonly editAbsorbed: ReadonlySet<string>;
  readonly planRuns: ReadonlyMap<string, PlanRun>;
  readonly planAbsorbed: ReadonlySet<string>;
}
const RETRY_NOTICE = /^\[Network\] Connection interrupted\. Retrying/;
/**
 * A retry notice belongs to the attempt it announced: the k-th notice of an activity pairs with its k-th interrupted request attempt, and the pair is drawn as one row
 * (`Thinking · interrupted after 2m 35s · reconnecting (1/3)`, then `· reconnected` once a later attempt exists, `· gave up` when the activity ended without one).
 * Returns the notices that pair (hidden as separate lines) and the suffix of each interrupted row. The events stay in system history untouched.
 */
function retryAttachments(messages: readonly Message[], activities: ReadonlyMap<string, RuntimeSnapshot['activities'][number]>) {
  const attempts = new Map<string, Message[]>(), notices = new Map<string, Message[]>();
  for (const message of messages) {
    if (!message.activityId) continue;
    const target = message.kind === 'thinking' && message.step?.groupId !== undefined ? attempts : message.role === 'system' && RETRY_NOTICE.test(message.text) ? notices : undefined;
    if (!target) continue;
    const list = target.get(message.activityId) ?? [];
    list.push(message); target.set(message.activityId, list);
  }
  const attached = new Set<string>(), labels = new Map<string, string>();
  for (const [activityId, list] of attempts) {
    const status = activities.get(activityId)?.status, ended = status === 'completed' || status === 'failed' || status === 'cancelled';
    let dropped = 0;
    for (const [index, attempt] of list.entries()) {
      if (!attempt.step?.interrupted) continue;
      const notice = notices.get(activityId)?.[dropped++];
      if (notice) attached.add(notice.id);
      const counter = notice ? /\((\d+\/\d+)\)/.exec(notice.text)?.[1] : undefined;
      const label = index < list.length - 1 ? 'reconnected' : ended ? (status === 'cancelled' ? 'stopped' : 'gave up') : notice ? 'reconnecting' + (counter ? ` (${counter})` : '') : '';
      if (label) labels.set(attempt.id, label);
    }
  }
  return {attached, labels};
}
function projectMessages(snapshot: RuntimeSnapshot, sessionId: string, view: string): StageProjection {
  const sessionMessages = snapshot.messages.filter(message => message.sessionId === sessionId);
  const sessionActivityList = snapshot.activities.filter(item => item.sessionId === sessionId);
  const visible = sessionMessages.filter(message => (isDirector(view) || message.ownerId === view) &&
    isTimelineMessage(message) && isVisibleToolMessage(message) && !hiddenFromView(message, view) && !(isDirector(message.ownerId) && message.role === 'user' && inputKind(message) === 'actor'));
  const sessionActivities = new Map(sessionActivityList.map(item => [item.activityId, item]));
  const {attached, labels: attempts} = retryAttachments(visible, sessionActivities);
  // Provider-outage wait lines are live state: gone once the outage ended (the ledger and events.json keep them).
  const waits = hiddenOutageNotices(sessionMessages);
  const candidates = attached.size || waits.size ? visible.filter(message => !attached.has(message.id) && !waits.has(message.id)) : visible;
  // Empty assistant messages are never drawn; a message that is only the model's `⏵` line is (as a step heading).
  const messages = candidates.filter(message => !(message.role === 'assistant' && !message.kind && !message.text.trim()));
  const activities = sessionActivities;
  const actorGroups = new Map<string, ActorActivity[]>();
  if (isDirector(view)) for (const activity of activities.values()) {
    if (activity.kind !== 'actor') continue;
    const key = actorGroupKey(activity), group = actorGroups.get(key);
    if (group) group.push(activity); else actorGroups.set(key, [activity]);
  }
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
  // Runs of collapsible calls (Read/Grep/Glob/Shell/browser reads) fold into one group row.
  // An actor card draws once, at its activity's first message, so only that message splits a run; later ones draw nothing here.
  const groupAt = new Map<string, ToolGroup>();
  const absorbed = new Set<string>();
  const editRuns = new Map<string, EditRun>(); // merged same-file edits, keyed by the first edit's message id
  const editAbsorbed = new Set<string>();
  const planRuns = new Map<string, PlanRun>(); // folded Plan retries, keyed by the successful Plan message id
  const planAbsorbed = new Set<string>();
  {
    let run: Message[] = [];
    const drawnCards = new Set<string>();
    const flushRun = () => {
      for (const item of groupToolMessages(run)) {
        if (item.type === 'group') {
          groupAt.set(item.messages[0]!.id, item);
          for (const member of item.messages.slice(1)) absorbed.add(member.id);
        } else if (item.type === 'edits') {
          editRuns.set(item.messages[0]!.id, item);
          for (const member of item.messages.slice(1)) editAbsorbed.add(member.id);
        } else if (item.type === 'plan') {
          planRuns.set(item.message.id, item);
          for (const retry of item.retries) planAbsorbed.add(retry.id);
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
      flushRun();
    }
    flushRun();
  }
  return {messages, candidates, staged, activities, actorGroups, grouped, thinking, pairs, attempts, groupAt, absorbed, editRuns, editAbsorbed, planRuns, planAbsorbed};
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
        a.activityId !== b.activityId || a.step !== b.step || a.inputKind !== b.inputKind || a.systemPresentation !== b.systemPresentation) return undefined;
    if (a.role !== 'assistant') return undefined;
    if (Boolean(a.text.trim()) !== Boolean(b.text.trim())) return undefined;
    changed.push({oldMsg: a, newMsg: b});
  }
  if (!changed.length) return prev.projection;
  const relevant = changed.filter(({newMsg}) => newMsg.sessionId === sessionId && (isDirector(view) || newMsg.ownerId === view));
  if (!relevant.length) return prev.projection;
  const replacements = new Map(relevant.map(({oldMsg, newMsg}) => [oldMsg.id, newMsg]));
  const replaceList = (list: readonly Message[]): Message[] => {
    let copy: Message[] | undefined;
    for (let i = 0; i < list.length; i++) {
      const replacement = replacements.get(list[i]!.id);
      if (replacement) {
        copy ??= [...list];
        copy[i] = replacement;
      }
    }
    return copy ?? (list as Message[]);
  };
  const messages = replaceList(prev.projection.messages);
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
  };
}
function messageProjection(snapshot: RuntimeSnapshot, sessionId: string, view: string): StageProjection {
  let views = projections.get(snapshot);
  if (!views) {views = new Map(); projections.set(snapshot, views);}
  const key = sessionId + '\0' + view;
  let projection = views.get(key);
  if (!projection) {
    const prev = lastProjections.get(key);
    projection = (prev && patchProjection(prev, snapshot, sessionId, view)) ?? projectMessages(snapshot, sessionId, view);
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
/** Uses the demo's row builder but reads only real messages and activities. */
export function buildStageRows(snapshot: RuntimeSnapshot, sessionId: string, view: string, width: number,
  folds: Readonly<Record<string, boolean>>, hovered: string | null,
  responses: Readonly<Record<string, QuestionDraft>> = {}, roles: ActorStyles = cast, controls: StageControls = {}): readonly SceneRow[] {
  const perfStart = perf.active ? performance.now() : 0;
  const viewColor = windowAccent(view, ownerColor(view, roles));
  const builder = createBuilder(width, hovered, roles, viewColor);
  const pastedImages = pastedImageDir(process.cwd(), sessionId);
  const {messages, staged, activities, actorGroups, grouped, thinking, pairs, attempts, groupAt, absorbed, editRuns, editAbsorbed, planRuns, planAbsorbed} = messageProjection(snapshot, sessionId, view);
  const rev = themeRevision() + ':' + imageRevision() + ':' + userLabelRevision();
  const thinkingDisplay = uiSettings().thinkingDisplay;
  const hasAnyPending = snapshot.interactions.some(request => request.status === 'pending');
  const pending = hasAnyPending ? snapshot.interactions.filter(request => request.sessionId === sessionId && request.status === 'pending' && (isDirector(view) || request.ownerId === view)) : [];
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
  const seen = new Set<string>();
  type Frame = Parameters<typeof insetFrame>[0];
  const open = (id: string) => hasAnyPending
    ? stageFoldOpen(snapshot, id, folds)
    : folds[id] !== undefined ? folds[id]! : thinkingDisplay !== 'folded' && thinking.has(id);
  // The rail belongs to the surface, not the subagent: everything shown in the
  // Director's timeline is orchestrated by the Director, so it carries the
  // Director accent. An actor's own window keeps that actor's color.
  const railFor = (ownerId: string) => ownerId === 'anamnesis' ? palette.anamnesis : viewColor;
  // Tool-owned nested folds (swarm jobs) change a message layout without changing the message.
  const nestedKey = (message: Message): string => {
    // A tool body's `… N more lines` expander is a fold of its own (`<id>-more`) that also changes the layout.
    const more = (open(message.id + '-more') ? 'm' : '') + (hovered === message.id + '-more' ? 'h' : '') + (hovered === imageFoldId(message.id) ? 'i' : '');
    const jobs = message.step?.swarm?.jobs;
    if (!jobs) return more;
    const prefix = message.id + '-job-';
    return more + jobs.map((_, index) => (open(prefix + index) ? '1' : '0') + (open(prefix + index + '-more') ? 'm' : '')).join('') + '|' + (hovered?.startsWith(prefix) ? hovered : '');
  };
  const body = (message: Message, frame?: Frame, runArg?: readonly Message[]) => {
    const activity = message.activityId ? activities.get(message.activityId) : undefined;
    // Thinking never draws between tools: each round (and each open actor card) folds it into one row under its header.
    if (thinking.has(message.id)) return;
    const isUser = message.role === 'user' && inputKind(message) !== 'director' && inputKind(message) !== 'collaboration';
    const isSystem = message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system'));
    const actorColor = railFor(message.ownerId);
    const rail = isUser ? palette.user : isSystem ? palette.system : actorColor;
    // Text accents follow who wrote the text, not the surface: an actor's report keeps its colour in the Director window; briefs keep their author's.
    const author = message.role === 'assistant' ? message.ownerId : inputKind(message) === 'collaboration' && message.source ? message.source.toLowerCase() : DIRECTOR_ID;
    const accent = isUser || isSystem ? rail : ownerColor(author, roles);
    const systemError = isTimelineError(message);
    const frameKey = (frame ? frame.innerWidth + ':' + (frame.bg ?? '') : '') + '|' + (frame?.surfaceColor ?? viewColor);
    // A running, stoppable tool draws its `■ Stop` state (stopping, focused, hovered) into the row.
    const stoppable = isCancellableStep(message.step);
    const stop = {disabled: controls.stopping?.has(message.id) ?? false, focused: controls.focusedStop === message.id, hovered: controls.hoveredStop === message.id};
    const planRetries = runArg && runArg.length > 1 && messageToolCall(message)?.name.toLowerCase() === 'plan'
      ? runArg.slice(0, -1)
      : planRuns.get(message.id)?.retries;
    const run = planRetries ? undefined : (runArg ?? editRuns.get(message.id)?.messages);
    const runKey = planRetries
      ? 'plan:' + planRetries.map(item => item.id + ':' + (item.step?.state ?? '') + ':' + (item.step?.elapsedMs ?? 0) + ':' + item.text.length).join('|')
      : run ? run.map(item => item.id + ':' + (item.step?.state ?? '') + ':' + (item.step?.elapsedMs ?? 0) + ':' + item.text.length).join('|') : null;
    const synopsisId = synopsisFoldId(message.id);
    const key = JSON.stringify([themeRevision(), imageRevision(), userLabelRevision(), width, frameKey, rail, accent, Boolean((message.kind || systemError) && open(message.id)), hovered === message.id, nestedKey(message), pairs.get(message.id) ?? null, stoppable ? stop : null, runKey,
      message.role === 'assistant' && open(synopsisId), hovered === synopsisId]);
    let layouts = messageLayouts.get(message);
    if (!layouts) {layouts = new Map(); messageLayouts.set(message, layouts);}
    let rows = layouts.get(key);
    if (!rows) {
      const chunk = createBuilder(width, hovered, roles, viewColor);
      if (systemError) {
        const innerWidth = Math.max(1, (frame?.innerWidth ?? chunk.contentWidth) - 4);
        const kind = clipLine('Error', innerWidth);
        const summary = (message.systemTitle || message.text).split(/\r?\n/).find(line => line.trim())?.trim() || 'Request failed';
        chunk.pushOrdinaryCard({id: message.id, kind,
          title: clipLine(summary, Math.max(0, innerWidth - stringWidth(kind) - 3)), bodyLines: [],
          open: open(message.id), railColor: rail, toneColor: palette.error, ...(frame ? {parentFrame: frame} : {}),
          renderBody(inner) {chunk.pushProse(message.id, message.text, rail, 'body', inner, undefined, palette.error);}});
      } else if (planRetries && planRetries.length > 0) {
        renderPlanRun({builder: chunk, message, ...(frame ? {frame} : {}), open: open(message.id), isOpen: open, accent: rail}, message, planRetries);
      } else if (run && run.length > 1) {
        renderEditRun({builder: chunk, message, ...(frame ? {frame} : {}), open: open(message.id), isOpen: open, accent: rail}, run);
      } else if (message.kind === 'tool' || (message.role as string) === 'tool') {
        const call = messageToolCall(message);
        const ui = getToolUI(call?.name ?? '');
        (ui.render ?? renderDefaultTool)({builder: chunk, message, ...(call ? {call} : {}),
          ...(frame ? {frame} : {}), open: open(message.id), isOpen: open, accent: rail, ownerSymbol: isDirector(message.ownerId) ? '◈' : roles[message.ownerId]?.symbol ?? '◇',
          ...(stoppable ? {stop} : {}), ...(pairs.has(message.id) ? {pairing: pairs.get(message.id)!} : {})});
      } else if (message.kind) chunk.pushOrdinaryCard({id: message.id, ownerId: message.ownerId, kind: 'Thinking',
        title: message.step?.title ?? 'Thinking', bodyLines: [compactParagraphs(message.text)],
        ...(message.step ? {step: message.step} : {}),
        open: open(message.id), railColor: rail, ...(frame ? {parentFrame: frame} : {})});
      else if (message.role === 'assistant' || (message.role === 'user' && (inputKind(message) === 'director' || inputKind(message) === 'collaboration'))) {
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
  const failure = (activityId: string) => {
    const activity = activities.get(activityId);
    if (!activity || !['failed', 'cancelled'].includes(activity.status) || isOutageWake(activity)) return;
    builder.pushBlank(palette.muted);
    const kind = statuses[activity.status] ?? activity.status;
    const room = Math.max(1, builder.contentWidth - 4 - stringWidth(kind) - 3);
    const title = clipLine(activityTitle(activity), room);
    // The first detail line is the title; the body shows the diagnostic lines (provider, model, HTTP status, excerpt) and repeats the title only when it was clipped.
    const [first = '', ...rest] = activity.detail.split('\n');
    const bodyLines = [...title === first.replace(/^Failure reason: /, '').trim() ? [] : [first], ...rest].filter(line => line.trim());
    builder.pushOrdinaryCard({id: activityId, kind, title, bodyLines, open: open(activityId), railColor: palette.muted, toneColor: palette.muted});
  };
  const interaction = (request: Interaction, parent?: Frame) => {
    renderedRequests.add(request.requestId);
    // The focused question is rendered in the dedicated panel above the composer.
    if (request.requestId === controls.focusedQuestionId) return;
    const rail = railFor(request.ownerId);
    const draft = responses[request.requestId] ?? {questionIndex: 0, selected: 0, text: '', error: ''};
    if (request.kind === 'question') {
      getToolUI('AskUserQuestion').interaction?.render({builder, request, draft, answers: {},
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
    // The command wraps in full (capped by the model); the reason and mode follow on their own line.
    builder.pushProse(request.requestId + '-target', (model.target.kind === 'shell' ? '$ ' : '') + model.target.text, rail, 'body', frame, focusAction, palette.path);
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
        builder.rows[i] = {...row, hover: {foldId: hoverId, startCol: row.gutterCols, endCol: builder.width}, hoverColor: accent,
          hits: [{startCol: row.gutterCols, endCol: builder.width, action}]};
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
        builder.rows[hintRowAt] = {...row, hits: [
          {startCol: prevStart, endCol: prevEnd, action: {kind: 'cycle_approval', requestId: request.requestId, value: '-1'}},
          {startCol: nextStart, endCol: nextEnd, action: {kind: 'cycle_approval', requestId: request.requestId, value: '1'}},
          {startCol: row.gutterCols, endCol: builder.width, action: focusAction},
        ]};
      }
    } else {
      builder.pushProse(request.requestId + '-confirm', approvalHint(draft.noting === true, model.options, undefined, shortcutsLive), rail, 'body', frame, focusAction, faintColor());
    }
    builder.pushBlank(rail, frame, focusAction);
    // Every non-option row on a pending approval card focuses it and never folds the card or its parent actor card.
    for (let i = startRow; i < builder.rows.length; i++) {
      const row = builder.rows[i]!;
      if (!row.hits) builder.rows[i] = {...row, action: focusAction, hits: [{startCol: row.gutterCols, endCol: builder.width, action: focusAction}]};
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
  /** One expandable row for all the thinking of a round or card: `Thought 6 times · 1m 18s · 1,032 tokens`. */
  const pushThinking = (target: RowBuilder, items: readonly Message[], frame?: FrameWrap, ownerId?: string) => {
    const requests = items.flatMap((item): ThinkingEntry[] => {
      const request = thinking.get(item.id);
      if (!request) return [];
      const live = request.step.state === 'running';
      return live || item.text.trim() || request.tokens > 0 || request.step.note || request.step.interrupted ? [{item, request}] : [];
    });
    // An attempt the connection dropped on keeps its own finished row, in place and before the rest; the live (or finished) request row comes last.
    for (const entry of requests) if (entry.request.step.interrupted) thinkingRow(target, [entry], frame, ownerId);
    const rest = requests.filter(entry => !entry.request.step.interrupted);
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
    const duration = (ms: number) => { const total = Math.round(ms / 1000); return total < 60 ? total + 's' : Math.floor(total / 60) + 'm ' + String(total % 60).padStart(2, '0') + 's'; };
    const tokenText = tokens > 0 ? tokens.toLocaleString('en-US') + ' tokens' : '';
    const count = requests.length;
    // An attempt the connection dropped on never reads as a live or completed thought: it says it was interrupted, after how long, and what its retry did.
    const dropped = requests[0]!.request.step.interrupted ? requests[0]! : undefined;
    const retry = dropped ? attempts.get(dropped.item.id) : undefined;
    const label = dropped ? 'Thinking · interrupted after ' + duration(stepElapsed(dropped.request.step, now)) + (retry ? ' · ' + retry : '')
      : live ? 'Thinking' : count === 1 ? 'Thought for ' + duration(totalMs) : `Thought ${count} times · ${duration(totalMs)}`;
    const text = lead + label + (!live && !dropped && tokenText ? ' · ' + tokenText : '');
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
      messages: staged.get(activity.activityId) ?? [], pending: pendingList, renderThinking,
      thinking, originalPrompt: needsGoal ? actorGoal(activity) : '', detailed: true, renderMessage: body, renderInteraction: interaction};
  };
  const flushRound = () => {
    if (!round) return;
    const r: Round = round; round = null;
    const state = describeRound(r);
    const hasLiveThinking = r.thinking.some(m => thinking.get(m.id)?.step.state === 'running');
    const canCache = !state && !hasLiveThinking;
    if (canCache) {
      const role = roles[r.who];
      const thinkingSig = r.thinking.map(m => {
        const req = thinking.get(m.id);
        const id = m.id;
        return `${id}:${m.text.length}:${req?.tokens ?? 0}:${req?.step.elapsedMs ?? 0}:${req?.step.interrupted ? 1 : 0}:${req?.step.note ?? ''}:${attempts.get(id) ?? ''}:${open(id) ? 1 : 0}:${open(expanderId(id)) ? 1 : 0}:${hovered === id ? 1 : 0}:${hovered === expanderId(id) ? 1 : 0}`;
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
      return;
    }
    const chunk = createBuilder(width, hovered, roles, viewColor);
    chunk.pushTurnHeader(r.id + '-who', r.who, undefined, undefined, state);
    pushThinking(chunk, r.thinking, undefined, r.who);
    headerSlots.push({insertAt: r.insertAt, rows: chunk.rows});
  };
  const ensureRound = (who: string, message: Message): Round => {
    if (round?.who === who) return round;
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
  // An Anamnesis card sits where it began among the messages (by `createdAt`, on the same wall clock as `message.time`); one without a time goes last.
  const notes = isDirector(view) ? snapshot.activities.filter(item => item.sessionId === sessionId && item.kind === 'anamnesis')
    .sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity)) : [];
  let notesPlaced = 0;
  const placeNote = (activity: (typeof notes)[number]) => {
    flushRound();
    builder.pushBlank();
    appendAnamnesisCard(builder, {id: activity.activityId, title: activity.stage,
      status: statuses[activity.status] ?? activity.status, bodyLines: [activity.detail],
      open: open(activity.activityId), railColor: viewColor});
  };
  for (const message of messages) {
    while (notesPlaced < notes.length && message.time !== undefined && notes[notesPlaced]!.createdAt !== undefined && notes[notesPlaced]!.createdAt! <= message.time) placeNote(notes[notesPlaced++]!);
    const activity = message.activityId ? activities.get(message.activityId) : undefined;
    const actor = activity?.kind === 'actor';
    if (isDirector(view) && actor && activity && seen.has(activity.activityId)) continue;
    const source = message.role === 'user' ? inputKind(message) : undefined;
    const collaboration = source === 'collaboration' || source === 'collaboration_interrupt';
    const humanLike = message.role === 'user' && !collaboration && !(isDirector(view) && actor);
    const systemLike = !message.kind && (message.role === 'system' || (message.role === 'notice' && (!message.ownerId || message.ownerId === 'system')));
    if (!humanLike && !systemLike) {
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
    if (editAbsorbed.has(message.id) || planAbsorbed.has(message.id)) continue;
    if ((!actor || !isDirector(view)) && (absorbed.has(message.id) || groupAt.has(message.id))) {
      const group = groupAt.get(message.id);
      if (group) {
        const rail = railFor(message.ownerId);
        const groupOpen = open(group.id);
        if (!group.running && !groupOpen) {
          const anchorMsg = group.messages[0]!;
          const key = `${rev}|${width}|${viewColor}|${rail}|${hovered === group.id ? 1 : 0}|${group.id}|${group.messages.length}|${group.messages.at(-1)?.id ?? ''}|${group.elapsedMs}|${group.targets.join(',')}|${verbIdOf(roles[message.ownerId]?.activityVerbs)}`;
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
            renderChild: (child, inner) => body(child, inner)});
        }
      }
      if (activity && grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
      continue;
    }
    if (!message.kind && (message.role === 'system' || message.role === 'notice') && activity && ['failed', 'cancelled'].includes(activity.status) && !actor) {
      if (grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
      continue;
    }
    if (isDirector(view) && actor && activity) {
      const tasks = actorGroups.get(actorGroupKey(activity)) ?? [activity];
      const anchor = tasks[0]!.activityId;
      if (seen.has(anchor)) continue;
      for (const task of tasks) seen.add(task.activityId);
      if (gapBefore(true)) builder.pushBlank(viewColor);
      const primary = currentActorTask(tasks);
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
      const primaryDetail = actorDetails(primary, isOpenCard);
      const anyOtherOpen = otherTasks.some(item => open(item.detail.activity.activityId + '-task-detail'));
      const anyHoveredInside = hovered !== null && (hovered === anchor || otherTasks.some(item => hovered === item.detail.activity.activityId + '-task-detail'));
      if (!isOpenCard && !anyOtherOpen && !requests.has(primary.activityId)) {
        const role = roles[primary.ownerId];
        const stop = primaryDetail.stop;
        const otherSig = otherTasks.map(item => `${item.detail.activity.activityId}:${item.label}:${item.detail.status}`).join('|');
        const live = primaryDetail.live;
        const key = `${rev}|${width}|${viewColor}|${anchor}|${primary.activityId}|${role?.name ?? ''}|${role?.symbol ?? ''}|${role?.color ?? ''}|${primaryDetail.title}|${primaryDetail.status}|${live?.narration ?? ''}|${live?.derived ?? ''}|${live?.activity ?? ''}|${live?.clockStart ?? ''}|${primaryDetail.active ? 1 : 0}|${anyHoveredInside ? hovered : ''}|${stop.disabled ? 1 : 0}${stop.focused ? 1 : 0}${stop.hovered ? 1 : 0}|${otherSig}`;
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
    if (actor && activity && !seen.has(activity.activityId)) {
      seen.add(activity.activityId);
      if (!isDirector(view) && activity.status === 'completed') {
        // In an actor's own thread, completed tasks skip the self-referencing outer Actor card and show the conversation body directly.
      } else {
        const {override, live} = cardState(activity, false);
        const pendingList = requests.get(activity.activityId) ?? [];
        getToolUI('Actor').renderActivity?.({builder, activity, roles, railColor: viewColor, title: activityTitle(activity, override), ...(live ? {live} : {}), status: activityStatus(activity, pendingList.some(item => item.kind === 'permission')),
          active: animated(activity), open: open(activity.activityId), isOpen: open, stop: activeStop(activity.activityId),
          messages: staged.get(activity.activityId) ?? [], pending: pendingList, renderThinking, thinking, originalPrompt: actorGoal(activity),
          detailed: false, renderMessage: body, renderInteraction: interaction});
      }
    }
    if (actor && activity && !isDirector(view) && message.role === 'system' && ['failed', 'cancelled'].includes(activity.status)) continue;
    if (message.role === 'user') {
      if (collaboration) {
        const match = /^\[(?:Message|Broadcast) from ([^\]·]+?)(?: · ([^\]]+))?\]\r?\n?([\s\S]*)$/u.exec(message.text);
        const rawSender = (match?.[1]?.trim() || message.source || 'peer').toLowerCase();
        const role = roles[rawSender];
        const senderLabel = role ? `${role.symbol} ${role.name}` : rawSender;
        const summary = match?.[2]?.trim() || '';
        const cleanBody = (match ? match[3]! : message.text).trim();
        const lines = cleanBody ? cleanBody.split(/\r?\n/).length : 0;
        const isInterrupt = source === 'collaboration_interrupt';
        const senderColor = isInterrupt ? palette.directorIntervention : ownerColor(rawSender, roles);
        const prefix = isInterrupt ? 'Interrupt from ' : 'Message from ';
        const title = `${prefix}${senderLabel}${summary ? ` · ${summary}` : ''}`;
        if (gapBefore(true)) builder.pushBlank(viewColor);
        builder.pushOrdinaryCard({
          id: message.id,
          ownerId: rawSender,
          kind: 'Tool',
          title,
          titleSegments: [
            {text: prefix, color: palette.muted, selectionKey: message.id + ':title', selectionOffset: 0},
            {text: senderLabel, color: senderColor, bold: true, selectionKey: message.id + ':title_sender'},
            ...(summary ? [{text: ` · ${summary}`, color: palette.fg, selectionKey: message.id + ':title_summary'}] : []),
          ],
          status: lines > 0 ? `${lines} line${lines === 1 ? '' : 's'}` : '',
          bodyLines: [],
          open: open(message.id),
          railColor: viewColor,
          renderBody(inner) {
            if (cleanBody) builder.pushMarkdown(message.id + '-body', cleanBody, senderColor, inner, senderColor);
          },
        });
        continue;
      }
      // A steered message arrived inside a running round: it stays a row of that round instead of closing it.
      const steered = source === 'human' && message.source === 'steered';
      if (!steered) {flushRound(); lastUserTime = message.time;}
      builder.pushBlank();
      const queued = source === 'human' && activity && ['queued', 'paused'].includes(activity.status);
      builder.pushTurnHeader(message.id + '-who', source === 'director' ? message.source ?? message.ownerId : 'user',
        steered ? 'steered' : queued ? 'Queued' : source === 'director' ? 'Assignment' : message.source, undefined, undefined, true);
      body(message);
    } else {
      if (systemLike) {
        flushRound();
        builder.pushBlank();
      } else if (!message.kind && !(isDirector(view) && actor) && gapBefore(false)) builder.pushBlank(viewColor);
      body(message);
    }
    if (activity && !actor && grouped.get(activity.activityId)?.at(-1)?.id === message.id) failure(activity.activityId);
  }
  finalRound = true;
  flushRound();
  finalRound = false;
  for (const request of pending.filter(item => !renderedRequests.has(item.requestId))) interaction(request);
  while (notesPlaced < notes.length) placeNote(notes[notesPlaced++]!);
  for (const activity of snapshot.activities.filter(item => item.sessionId === sessionId && (isDirector(view) || item.ownerId === view))) {
    if (activity.kind !== 'anamnesis' && !grouped.has(activity.activityId) && activity.ownerId === view) failure(activity.activityId);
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
  // The timeline never opens with spacer rows (a gap only separates content).
  let lead = 0;
  while (lead < assembled.length && assembled[lead]!.tone === 'spacer') lead++;
  const result = lead ? assembled.slice(lead) : assembled;
  if (perf.active) perf.recordRender('stage_rows', performance.now() - perfStart, {messages: snapshot.messages.length, rows: result.length});
  return result;
}
