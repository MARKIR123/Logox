import {expanderId, faultFoldId, goalFoldId, noticeFoldId, peerBodyId, resultId, reworkId, taskDetailFoldId} from '../../../tui/timeline/fold-id.js';
import {isUnfinished, isUnsuccessful} from '../../../runtime/activity-status.js';
import {DIRECTOR_ID, isDirector} from '../../../runtime/director-id.js';
import {isWakeBatch} from '../../../runtime/envelope.js';
import {userLabel} from '../../../config/user-profile.js';
import {uiSettings} from '../../../config/ui-settings.js';
import {basename} from 'node:path';
import type {Activity, Interaction, Message} from '../../../runtime/contracts.js';
import {briefCheckClock, type LiveStatus} from '../../../tui/timeline/live-status.js';
import {faintColor} from '../../../tui/appearance/colors.js';
import type {ThinkingRequest} from '../../../tui/timeline/thinking-groups.js';
import {type ActorStyles} from '../../../tui/appearance/actor-style.js';
import type {ToolFrame} from '../../ui-types.js';
import {ownerColor} from '../../../tui/appearance/actor-style.js';
import {palette} from '../../../tui/appearance/theme.js';
import {appendActorCard, type createBuilder, type SceneSegment} from '../../../tui/timeline/scene.js';
import {stepElapsed} from '../../../runtime/steps.js';
import type {ToolCall} from '../../../runtime/messages.js';
import type {ToolUI} from '../../ui-types.js';
import {callLabel, createToolUI, hiddenToolUI, messageToolCall} from '../../../tui/timeline/tool-ui.js';
import {stripNarration} from '../../../runtime/narration.js';
import {parseAssignmentForDisplay} from './brief.js';
import {groupTimeline} from '../../../tui/timeline/tool-groups.js';
import {pushToolGroupCard} from '../../../tui/timeline/group-row.js';
import {incomingEnvelopes, peerTags, pushPeerMessage, speakerSequence} from '../../../tui/timeline/peer-message.js';
import {pushNoticeRow} from '../../../tui/timeline/notice-row.js';
import {pushCornerFault, pushCornerText} from '../../../tui/timeline/corner-row.js';
import {formatElapsed} from '../../../tui/appearance/animation.js';
import {attemptTag, type AttemptKind} from '../../../runtime/card-groups.js';

export interface ActorActivityContext {
  builder: ReturnType<typeof createBuilder>;
  activity: Activity;
  roles: ActorStyles;
  /** Rail of the surrounding surface (Director accent in the main timeline). */
  railColor?: string | undefined;
  title: string;
  /** What the running card is doing now (the current reply's `⏵` line, the running tool or the thinking state), drawn after `title`. */
  live?: LiveStatus | undefined;
  status: string;
  active: boolean;
  open: boolean;
  isOpen?: ((id: string) => boolean) | undefined;
  messages: readonly Message[];
  pending: readonly Interaction[];
  thinking: ReadonlyMap<string, ThinkingRequest>;
  originalPrompt: string;
  /** Finished harvests of this actor's work (oldest first) that hang under the card as `⎿ Anamnesis · <kind> · <result>` corners; `stage` is the one-row result, `detail` the full text. */
  anamnesis?: readonly {readonly id: string; readonly kind: string; readonly stage: string; readonly detail: string}[] | undefined;
  stop: {disabled: boolean; focused: boolean; hovered: boolean};
  cardId?: string;
  otherTasks?: readonly {detail: ActorActivityContext; label: string}[];
  /** The card continues earlier work of the same plan node: this is attempt `n` (header tag `attempt 2 · resumed`); `afterFailure`: the attempt before it failed. */
  attempt?: {readonly n: number; readonly kind: AttemptKind; readonly afterFailure?: boolean} | undefined;
  /** The earlier attempts of that node, oldest first: their content opens the body of the card, each later attempt introduced by its dispatch message or a `resumed` divider. */
  earlier?: readonly {detail: ActorActivityContext; n: number; kind: AttemptKind; afterFailure: boolean}[] | undefined;
  /** Folds all thinking of the card into one row (first row inside an open card). */
  renderThinking?: ((messages: readonly Message[], frame: ToolFrame, activityId: string, ownerId: string) => void) | undefined;
  /** `run` (merged same-file edits) renders as one row; the first message carries the card. */
  renderMessage(message: Message, frame: ToolFrame, run?: readonly Message[]): void;
  renderInteraction(request: Interaction, frame: ToolFrame): void;
}

export function renderActivity(context: ActorActivityContext): void {
  const {builder, activity, roles} = context;
  const color = builder.surfaceColor;
  const roleColor = ownerColor(activity.ownerId, roles);
  appendActorCard(builder, {id: context.cardId ?? activity.activityId, ...(context.cardId && context.cardId !== activity.activityId ? {activityId: activity.activityId} : {}), owner: activity.ownerId, roles,
    task: context.title, ...(context.attempt ? {tag: attemptTag(context.attempt.n, context.attempt.kind)} : {}), ...(context.live ? {subtitle: {narration: context.live.narration ?? context.live.derived, activity: context.live.activity, clockStart: context.live.clockStart}} : {}), status: context.status, active: context.active, open: context.open,
    ...(isUnfinished(activity.status) ? {stop: context.stop} : {}),
    renderBody(inlineFrame, _color, _action, outer) {
      for (const item of context.earlier ?? []) {
        renderAttempt(item.detail, {n: item.n, kind: item.kind, afterFailure: item.afterFailure}, inlineFrame, outer);
        // An earlier attempt that failed keeps its reason as the corner closing that attempt (the card's own closing corner belongs to the newest one).
        const earlier = item.detail.activity;
        if (earlier.status === 'failed') {
          const id = resultId(earlier.activityId);
          pushCornerFault(builder, {id, fault: {label: 'Failed', tone: 'error', lines: failureLines(earlier.detail)}, expanded: context.isOpen?.(faultFoldId(id)) ?? false,
            bodyExpanded: context.isOpen?.(expanderId(faultFoldId(id))) ?? false, frame: inlineFrame, hoverColor: roleColor});
        }
      }
      renderAttempt(context, context.attempt, inlineFrame, outer);
    },
    renderFooter(headFrame) {
      const id = resultId(activity.activityId);
      // Open, the result is in the header (`openResult`); folded, it is the corner right under it. The one place a failure reason is drawn: a long or multi-line reason expands from the corner.
      if (!context.open && activity.status === 'failed') {
        pushCornerFault(builder, {id, fault: {label: 'Failed', tone: 'error', lines: failureLines(activity.detail)}, expanded: context.isOpen?.(faultFoldId(id)) ?? false,
          bodyExpanded: context.isOpen?.(expanderId(faultFoldId(id))) ?? false, frame: headFrame, hoverColor: roleColor});
      } else if (!context.open) {
        const parts = resultParts(context);
        if (parts) pushCornerText(builder, id, parts, headFrame);
      }
      // A harvest of this actor's work reads as one more result of the card: `⎿ Anamnesis · dream · Saved 2 memories`, expanding to the full text.
      for (const note of context.anamnesis ?? []) {
        pushCornerFault(builder, {id: note.id, fault: {label: 'Anamnesis · ' + note.kind, tone: 'muted', lines: [note.stage, ...note.detail.split('\n')]},
          expanded: context.isOpen?.(faultFoldId(note.id)) ?? false, bodyExpanded: context.isOpen?.(expanderId(faultFoldId(note.id))) ?? false, frame: headFrame, hoverColor: roleColor});
      }
    },
    ...openResult(),
    renderQueue(inlineFrame) {
      pushTaskCards(context.otherTasks, inlineFrame);
    }});
  /** An open ended card shows its result in the header (`Done · 97 tool uses · 16m56s`, `Failed` in the error colour); a failed reason hangs directly under the header, still expandable. */
  function openResult(): Pick<Parameters<typeof appendActorCard>[1], 'result'> {
    const parts = resultParts(context);
    if (!parts) return {};
    if (activity.status !== 'failed') return {result: {text: parts.join(' · ')}};
    const id = resultId(activity.activityId);
    return {result: {text: 'Failed', error: true, corner: headFrame => pushCornerFault(builder, {id, fault: {label: 'Failed', tone: 'error', lines: failureLines(activity.detail)},
      expanded: context.isOpen?.(faultFoldId(id)) ?? false, bodyExpanded: context.isOpen?.(expanderId(faultFoldId(id))) ?? false, frame: headFrame, hoverColor: roleColor})}};
  }
  /** One attempt inside the single card: a later attempt starts with its dispatch (rework: the Director's message as chat) or a quiet divider (resumed), then its own content. */
  function renderAttempt(detail: ActorActivityContext, attempt: ActorActivityContext['attempt'], inlineFrame: ToolFrame, outer: ToolFrame): void {
    const later = !!attempt && attempt.n > 1;
    let afterIncoming = false;
    if (later && attempt.kind === 'rework') {
      const prompt = parseAssignmentForDisplay(detail.originalPrompt, roles).body.trim();
      if (prompt) {
        const id = reworkId(detail.activity.activityId);
        pushPeerMessage(builder, {id, from: DIRECTOR_ID, tags: [], body: prompt, expanded: context.isOpen?.(expanderId(id)) ?? false, frame: outer, breakout: true, roles,
          ...(roles[DIRECTOR_ID] ? {} : {speaker: {name: 'Logox', glyph: '◈', color: palette.accent}})});
        afterIncoming = true;
      }
    } else if (later) {
      builder.pushProse(detail.activity.activityId + '-resumed', attempt.afterFailure ? 'resumed after error' : 'resumed', color, 'body', inlineFrame, undefined, palette.muted);
    }
    renderDetails(detail, inlineFrame, color, roleColor, !later, outer, afterIncoming);
  }
  function pushTaskCards(tasks: ActorActivityContext['otherTasks'], inlineFrame: ToolFrame): void {
    for (const {detail, label} of tasks ?? []) {
      const id = taskDetailFoldId(detail.activity.activityId);
      builder.pushOrdinaryCard({id, kind: 'Task', title: label, status: detail.status, bodyLines: [], expandable: true,
        railColor: color, parentFrame: inlineFrame, open: context.isOpen?.(id) ?? false,
        renderBody(inner) {renderDetails(detail, inner, color, roleColor);}});
    }
  }
}

/** Tool calls the activity's owner made (hidden actor-to-actor messages are not counted: they are not in the card's transcript). */
export function toolUses(messages: readonly Message[], ownerId: string): number {
  return messages.filter(message => (message.kind === 'tool' || (message.role as string) === 'tool') && message.step?.call && message.ownerId === ownerId).length;
}

/**
 * The words of the card's closing `⎿` row once its activity ended: `Done · 4 tool uses · 12s`, `Failed · <reason>`, `Interrupted`; none while it runs.
 * With a merged node card the context is the newest attempt.
 */
/** The failure text of an activity as rows: the first is the one-row reason (`Failure reason:` prefix dropped). */
export function failureLines(detail: string): string[] {
  return detail.split(/\r?\n/).map(line => line.replace(/^Failure reason:\s*/i, '').trim()).filter(Boolean);
}

export function resultParts(context: Pick<ActorActivityContext, 'activity' | 'messages'>): string[] | undefined {
  const {activity} = context;
  if (activity.status === 'completed') {
    const uses = toolUses(context.messages, activity.ownerId), elapsed = activity.startedAt !== undefined && activity.finishedAt !== undefined ? formatElapsed(activity.finishedAt - activity.startedAt) : '';
    return ['Done', ...(uses ? [uses === 1 ? '1 tool use' : uses + ' tool uses'] : []), ...(elapsed ? [elapsed] : [])];
  }
  if (activity.status === 'failed') {
    const reason = failureLines(activity.detail)[0];
    return ['Failed', ...(reason ? [reason] : [])];
  }
  if (activity.status === 'cancelled') return ['Interrupted'];
  return undefined;
}

function renderDetails(context: ActorActivityContext, actorTreeFrame: ToolFrame, color: string, roleColor: string, showBrief = true, breakout?: ToolFrame, afterIncoming = false): void {
  const {builder, activity, roles, messages} = context;
  // Pending approvals render unfolded at the very top of the actor card so they are never buried under a long tool transcript.
  for (const request of context.pending.filter(item => item.kind === 'permission')) context.renderInteraction(request, actorTreeFrame);
  if (context.renderThinking) context.renderThinking(messages.filter(m => m.kind === 'thinking'), actorTreeFrame, activity.activityId, activity.ownerId);
  // The blocks that break out to the card's header level (a peer's or the person's words) and the actor's speaker header that resumes after one.
  // Inside a nested task card there is no header level to break out to, so they stay in the frame they are given.
  const incomingFrame = breakout ?? actorTreeFrame, breakoutOpts = breakout ? {breakout: true} : {};
  // The card's transcript is a speaker sequence of its own (`speakerSequence`): the actor holds the stage unless the card opens right after an incoming block.
  // Speaker blocks inside the card are set apart by a blank row of the card's frame, never right under the card's own header.
  const transcriptAt = builder.rows.length;
  const blank = () => {const last = builder.rows.at(-1); if (builder.rows.length > transcriptAt && last?.tone !== 'spacer') builder.pushBlank('', incomingFrame);};
  const stage = speakerSequence(builder, {roles, frame: incomingFrame, breakout: !!breakout, blank, onStage: afterIncoming ? null : activity.ownerId});
  // How the activity started decides how its opening input shows: a Director dispatch is the one `Task from` brief; the person's message is their chat block;
  // a peer message or runtime notice is drawn from the transcript below (its own chat block or `◌` row), never again here.
  const startedBy = activity.inputKind ?? 'director';
  if (showBrief && context.originalPrompt && context.originalPrompt.trim() && startedBy === 'human') {
    const goalId = goalFoldId(activity.activityId);
    pushPeerMessage(builder, {id: goalId, from: 'user', tags: [], body: context.originalPrompt.trim(), expanded: context.isOpen?.(expanderId(goalId)) ?? false,
      frame: incomingFrame, ...breakoutOpts, roles, speaker: {name: userLabel(), glyph: '❯', color: palette.user}});
    stage.onStage = null;
  } else if (showBrief && context.originalPrompt && context.originalPrompt.trim() && startedBy !== 'collaboration' && startedBy !== 'collaboration_interrupt') {
    const goalId = goalFoldId(activity.activityId);
    const goalOpen = context.isOpen ? context.isOpen(goalId) : false;
    const sender = DIRECTOR_ID;
    const senderRole = roles[sender];
    const senderLabel = senderRole ? `${senderRole.symbol} ${senderRole.name}` : '◈ Logox';
    const senderColor = senderRole ? senderRole.color : palette.accent;
    const goalTitle = `Task from ${senderLabel}`;

    builder.pushOrdinaryCard({
      id: goalId,
      ownerId: sender,
      kind: 'Task',
      title: goalTitle,
      titleSegments: [
        {text: (goalOpen ? '▾ ' : '▸ ') + 'Task from ', color: palette.muted, selectionKey: goalId + ':title_prefix'},
        {text: senderLabel, color: senderColor, bold: true, selectionKey: goalId + ':title_sender'},
      ],
      status: 'Full brief',
      bodyLines: [],
      expandable: true,
      open: goalOpen,
      railColor: color,
      parentFrame: actorTreeFrame,
      renderBody(inner) {
        const parsed = parseAssignmentForDisplay(context.originalPrompt, roles);
        if (parsed.body) builder.pushMarkdown(peerBodyId(goalId), parsed.body, color, inner, senderColor);
        if (parsed.metadata) builder.pushProse(goalId + '-meta', parsed.metadata, color, 'body', inner, undefined, palette.muted);
      },
    });
  }
  const renderableItems = groupTimeline(messages.filter(message => {
    if (message.notice) return true;
    if (message.inputKind === 'collaboration_interrupt' || message.inputKind === 'collaboration' || isWakeBatch(message.text) && message.role === 'user' && message.inputKind === 'actor') return true;
    if (message.droppedByAttempt) return false;
    if (message.role === 'user' && message.inputKind === 'human' && message.source === 'steered') return true;
    if (message.role === 'user' || (message.role === 'system' && isUnsuccessful(activity.status))) return false;
    if ((message.role as string) === 'context') return false;
    return !(message.role === 'assistant' && !message.kind && (!message.text || !message.text.trim()));
  }), {live: isUnfinished(activity.status), verbose: uiSettings().toolOutput === 'verbose'});

  const speaking = (id: string, draw: () => void): void => stage.speak(activity.ownerId, id, draw);
  for (let i = 0; i < renderableItems.length; i++) {
    const item = renderableItems[i]!;

    if (item.type === 'group') {
      speaking(item.id, () => pushToolGroupCard(builder, item, {
        ownerId: activity.ownerId, open: context.isOpen ? context.isOpen(item.id) : false,
        railColor: color, parentFrame: actorTreeFrame,
        verbs: roles[activity.ownerId]?.activityVerbs,
        renderChild: (m, inner) => context.renderMessage(m, inner),
        isOpen: context.isOpen, renderEdits: (edits, inner) => context.renderMessage(edits[0]!, inner, edits),
      }));
      continue;
    }

    if (item.type === 'edits') {
      speaking(item.messages[0]!.id, () => context.renderMessage(item.messages[0]!, actorTreeFrame, item.messages));
      continue;
    }
    const message = item.message;
    if (message.notice) {
      pushNoticeRow(builder, {id: message.id, label: message.notice.label, text: message.text, expanded: context.isOpen?.(noticeFoldId(message.id)) ?? false,
        bodyExpanded: context.isOpen?.(expanderId(message.id)) ?? false, rail: color, frame: actorTreeFrame});
    } else if (message.inputKind === 'collaboration_interrupt' || message.inputKind === 'collaboration') {
      // A peer message reads like a chat message, exactly as in the recipient's own window (`pushPeerMessage`), inline between the tool rows.
      for (const {id, peer, interrupt} of incomingEnvelopes(message)) {
        stage.incoming(() => pushPeerMessage(builder, {id, from: (peer.from ?? message.source ?? 'peer').toLowerCase(), tags: peerTags(peer, interrupt),
          summary: peer.summary, body: peer.body, expanded: context.isOpen?.(expanderId(id)) ?? false, frame: incomingFrame, ...breakoutOpts, roles}));
      }
    } else if (message.role === 'user') {
      // The person typed to this actor while it worked (its own window, or `@actor` from the Director window): they speak in the card.
      stage.incoming(() => pushPeerMessage(builder, {id: message.id, from: 'user', tags: [], body: message.text.trim(), expanded: context.isOpen?.(expanderId(message.id)) ?? false,
        frame: incomingFrame, ...breakoutOpts, roles, speaker: {name: userLabel(), glyph: '❯', color: palette.user}}));
    } else {
      speaking(message.id, () => context.renderMessage(message, actorTreeFrame));
    }
  }
  for (const request of context.pending.filter(item => item.kind !== 'permission')) context.renderInteraction(request, actorTreeFrame);
  // The delivered report closes the card. A completed round's report is its last substantive assistant message, possibly wrapped
  // (`Goal/Status/Reply:`) or clipped, so it is not repeated when that message is in the transcript and holds the whole reply body.
  const wrapped = activity.summary ? /(?:^|\n)Reply: ([\s\S]*?)(?:\n[A-Za-z]+: |$)/.exec(activity.summary.report) : null;
  const reply = (wrapped?.[1] ?? activity.summary?.report ?? '').trim();
  const deliveredInTranscript = activity.status === 'completed' && !!reply &&
    messages.some(m => m.role === 'assistant' && !m.kind && stripNarration(m.text).includes(reply));
  if (activity.summary && !deliveredInTranscript) {
    builder.pushMarkdown(activity.activityId + '-summary', activity.summary.report, color, actorTreeFrame, roleColor);
  }
  // A failed activity's reason is not repeated here: it lives only in the card's closing `⎿ Failed · <reason>` corner (`renderFooter`).
  if (activity.status === 'cancelled') {
    const detail = activity.detail.trim();
    if (detail && !/^(?:Stopped|Cancelled)(?:\s+by\s+.*)?\.?$/i.test(detail)) builder.pushProse(activity.activityId + '-error', detail, color, 'body', actorTreeFrame, undefined, palette.muted);
  }
}
const base = createToolUI(['actor', 'ownerId']);
function dispatchTarget(call: ToolCall): string {
  try {
    const args: unknown = JSON.parse(call.arguments);
    const tasks = args && typeof args === 'object' ? (args as Record<string, unknown>).tasks : undefined;
    const owners = Array.isArray(tasks) ? tasks.map(task => task && typeof task === 'object' ? (task as Record<string, unknown>).ownerId : undefined).filter((owner): owner is string => typeof owner === 'string') : [];
    if (owners.length) return 'Actor(' + [...new Set(owners)].join(', ') + ')';
  } catch {}
  return callLabel('Actor', ['actor', 'ownerId'])(call);
}

/** The dispatch call draws nothing on success (the actor card is the surface); a failed dispatch shows one quiet row. */
const visible: ToolUI = {...base, renderActivity, title(call: Parameters<typeof base.title>[0]) {
  try {
    const args: unknown = JSON.parse(call.arguments);
    const tasks = args && typeof args === 'object' ? (args as Record<string, unknown>).tasks : undefined;
    const task = Array.isArray(tasks) && tasks[0] && typeof tasks[0] === 'object' ? tasks[0] as Record<string, unknown> : undefined;
    if (task && typeof task.ownerId === 'string') {
      const mainTitle = typeof task.title === 'string' ? task.title
        : typeof task.description === 'string' ? task.description
        : typeof task.goal === 'string' ? task.goal
        : typeof task.prompt === 'string' ? task.prompt : '';
      const detail = mainTitle.replace(/\s+/g, ' ').trim().slice(0, 60);
      return 'Actor · ' + task.ownerId + (detail ? ' (' + detail + ')' : '');
    }
  } catch {}
  return base.title(call);
}};

const hidden = hiddenToolUI(visible, dispatchTarget);
export const UI: ToolUI = {
  ...hidden,
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    const briefCheck = context.message.step?.state === 'running' ? context.message.step.briefCheck : undefined;
    if (call && briefCheck) {
      const {builder, message, frame, accent} = context;
      const step = message.step!;
      const detail = briefCheck.detail?.replace(/\s+/g, ' ').trim() || 'thinking';
      builder.pushOrdinaryCard({
        id: message.id, ownerId: message.ownerId, kind: 'Tool', title: dispatchTarget(call),
        summarySegments: [
          {text: 'Checking briefs', color: palette.muted},
          {text: ' · ', color: palette.muted, separator: true},
          {text: briefCheckClock(Date.now() - briefCheck.startedAt), color: faintColor(), selectionKey: message.id + ':brief_time', selectionOffset: 0},
          {text: ' · ', color: palette.muted, separator: true},
          {text: detail, color: palette.fg},
        ],
        bodyLines: [], open: false, fixed: true, railColor: accent, step,
        ...(context.stop ? {stop: {...context.stop, action: {kind: 'stop_actor', foldId: message.id, owner: message.ownerId}}} : {}),
        ...(frame ? {parentFrame: frame} : {}),
      });
      return;
    }
    hidden.render?.(context);
  },
};
