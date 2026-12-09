import {DIRECTOR_ID, isDirector} from '../../../runtime/director-id.js';
import {userLabel} from '../../../config/user-profile.js';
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
import {groupToolMessages} from '../../../tui/timeline/tool-groups.js';
import {pushToolGroupCard} from '../../../tui/timeline/group-row.js';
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
  stop: {disabled: boolean; focused: boolean; hovered: boolean};
  cardId?: string;
  otherTasks?: readonly {detail: ActorActivityContext; label: string}[];
  /** The card continues earlier work of the same plan node: this is attempt `n` (header tag `attempt 2 · resumed`). */
  attempt?: {readonly n: number; readonly kind: AttemptKind} | undefined;
  /** The earlier attempts of that node, oldest first: one expandable line each at the top of the open card, the report inside. */
  earlier?: readonly {detail: ActorActivityContext; label: string}[] | undefined;
  /** Folds all thinking of the card into one row (first row inside an open card). */
  renderThinking?: ((messages: readonly Message[], frame: ToolFrame, activityId: string, ownerId: string) => void) | undefined;
  /** `run` (merged same-file edits) renders as one row; the first message carries the card. */
  renderMessage(message: Message, frame: ToolFrame, run?: readonly Message[]): void;
  renderInteraction(request: Interaction, frame: ToolFrame): void;
}

function parseIncomingCollaboration(message: Message, roles: ActorStyles) {
  const match = /^\[(?:Message|Broadcast) from ([^\]·]+?)(?: · ([^\]]+))?\]\r?\n?([\s\S]*)$/u.exec(message.text);
  const rawSender = (match?.[1]?.trim() || message.source || 'peer').toLowerCase();
  const role = roles[rawSender];
  const senderLabel = role ? `${role.symbol} ${role.name}` : rawSender;
  const summary = match?.[2]?.trim() || '';
  const cleanBody = (match ? match[3]! : message.text).trim();
  const lines = cleanBody ? cleanBody.split(/\r?\n/).length : 0;
  return {rawSender, senderLabel, summary, cleanBody, lines};
}

export function renderActivity(context: ActorActivityContext): void {
  const {builder, activity, roles} = context;
  const color = builder.surfaceColor;
  const roleColor = ownerColor(activity.ownerId, roles);
  appendActorCard(builder, {id: context.cardId ?? activity.activityId, ...(context.cardId && context.cardId !== activity.activityId ? {activityId: activity.activityId} : {}), owner: activity.ownerId, roles,
    task: context.title, ...(context.attempt ? {tag: attemptTag(context.attempt.n, context.attempt.kind)} : {}), ...(context.live ? {subtitle: {narration: context.live.narration ?? context.live.derived, activity: context.live.activity, clockStart: context.live.clockStart}} : {}), status: context.status, active: context.active, open: context.open,
    ...(['queued', 'running', 'waiting_input', 'paused'].includes(activity.status) ? {stop: context.stop} : {}),
    renderBody(inlineFrame) {
      pushTaskCards(context.earlier, inlineFrame);
      renderDetails(context, inlineFrame, color, roleColor);
    },
    renderQueue(inlineFrame) {
      pushTaskCards(context.otherTasks, inlineFrame);
    }});
  function pushTaskCards(tasks: ActorActivityContext['otherTasks'], inlineFrame: ToolFrame): void {
    for (const {detail, label} of tasks ?? []) {
      const id = detail.activity.activityId + '-task-detail';
      builder.pushOrdinaryCard({id, kind: 'Task', title: label, status: detail.status, bodyLines: [], expandable: true,
        railColor: color, parentFrame: inlineFrame, open: context.isOpen?.(id) ?? false,
        renderBody(inner) {renderDetails(detail, inner, color, roleColor);}});
    }
  }
}

function renderDetails(context: ActorActivityContext, actorTreeFrame: ToolFrame, color: string, roleColor: string): void {
  const {builder, activity, roles, messages} = context;
  // Pending approvals render unfolded at the very top of the actor card so they are never buried under a long tool transcript.
  for (const request of context.pending.filter(item => item.kind === 'permission')) context.renderInteraction(request, actorTreeFrame);
  if (context.renderThinking) context.renderThinking(messages.filter(m => m.kind === 'thinking'), actorTreeFrame, activity.activityId, activity.ownerId);
  if (context.originalPrompt && context.originalPrompt.trim()) {
    const goalId = activity.activityId + '-goal';
    const goalOpen = context.isOpen ? context.isOpen(goalId) : false;
    const isHuman = activity.inputKind === 'human';
    const sender = isHuman
      ? 'user'
      : activity.inputKind === 'collaboration' || activity.inputKind === 'collaboration_interrupt'
        ? 'peer'
        : DIRECTOR_ID;
    const senderRole = roles[sender];
    const senderLabel = isHuman ? `❯ ${userLabel()}` : senderRole ? `${senderRole.symbol} ${senderRole.name}` : isDirector(sender) ? '◈ Logox' : sender;
    const senderColor = isHuman ? palette.user : senderRole ? senderRole.color : isDirector(sender) ? palette.accent : roleColor;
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
        if (parsed.body) builder.pushMarkdown(goalId + '-body', parsed.body, color, inner, senderColor);
        if (parsed.metadata) builder.pushProse(goalId + '-meta', parsed.metadata, color, 'body', inner, undefined, palette.muted);
      },
    });
  }
  const renderableItems = groupToolMessages(messages.filter(message => {
    if (message.inputKind === 'collaboration_interrupt' || message.inputKind === 'collaboration') return true;
    if (message.droppedByAttempt) return false;
    if (message.role === 'notice' && message.text.startsWith('[Notice] ')) return false;
    if (message.role === 'user' || (message.role === 'system' && ['failed', 'cancelled'].includes(activity.status))) return false;
    if ((message.role as string) === 'context') return false;
    return !(message.role === 'assistant' && !message.kind && (!message.text || !message.text.trim()));
  }));

  for (let i = 0; i < renderableItems.length; i++) {
    const item = renderableItems[i]!;

    if (item.type === 'group') {
      pushToolGroupCard(builder, item, {
        ownerId: activity.ownerId, open: context.isOpen ? context.isOpen(item.id) : false,
        railColor: color, parentFrame: actorTreeFrame,
        verbs: roles[activity.ownerId]?.activityVerbs,
        renderChild: (m, inner) => context.renderMessage(m, inner),
      });
      continue;
    }

    if (item.type === 'edits') {
      context.renderMessage(item.messages[0]!, actorTreeFrame, item.messages);
      continue;
    }
    if (item.type === 'plan') {
      context.renderMessage(item.message, actorTreeFrame, [...item.retries, item.message]);
      continue;
    }
    const message = item.message;
    if (message.inputKind === 'collaboration_interrupt' || message.inputKind === 'collaboration') {
      const isInterrupt = message.inputKind === 'collaboration_interrupt';
      const {rawSender, senderLabel, summary, cleanBody, lines} = parseIncomingCollaboration(message, roles);
      const senderColor = isInterrupt ? palette.directorIntervention : ownerColor(rawSender, roles);
      const prefix = isInterrupt ? 'Interrupt from ' : 'Message from ';
      const title = `${prefix}${senderLabel}${summary ? ` · ${summary}` : ''}`;
      const titleSegments: SceneSegment[] = [
        {text: prefix, color: palette.muted, selectionKey: message.id + ':title', selectionOffset: 0},
        {text: senderLabel, color: senderColor, bold: true, selectionKey: message.id + ':title_sender'},
        ...(summary ? [{text: ` · ${summary}`, color: palette.fg, selectionKey: message.id + ':title_summary'}] : []),
      ];
      const cardOpen = context.isOpen ? context.isOpen(message.id) : false;
      builder.pushOrdinaryCard({
        id: message.id,
        ownerId: rawSender,
        kind: 'Tool',
        title,
        titleSegments,
        status: lines > 0 ? `${lines} line${lines === 1 ? '' : 's'}` : '',
        bodyLines: [],
        open: cardOpen,
        railColor: color,
        parentFrame: actorTreeFrame,
        renderBody(inner) {
          if (cleanBody) builder.pushMarkdown(message.id + '-body', cleanBody, color, inner, senderColor);
        },
      });
    } else {
      context.renderMessage(message, actorTreeFrame);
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
  if (['failed', 'cancelled'].includes(activity.status)) {
    const detail = activity.detail.trim();
    if (activity.status === 'failed' && detail) {
      // An expanded actor card keeps its task title in the header and renders the full failure text once in red inside the body.
      const [first = '', ...rest] = detail.split('\n');
      const cleanFirst = first.replace(/^Failure reason:\s*/i, '').trim();
      const body = [cleanFirst, ...rest].filter(line => line.trim()).join('\n');
      if (body) builder.pushProse(activity.activityId + '-error', body, color, 'body', actorTreeFrame, undefined, palette.error);
    } else if (activity.status === 'cancelled' && detail && !/^(?:Stopped|Cancelled)(?:\s+by\s+.*)?\.?$/i.test(detail)) {
      builder.pushProse(activity.activityId + '-error', detail, color, 'body', actorTreeFrame, undefined, palette.muted);
    }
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
