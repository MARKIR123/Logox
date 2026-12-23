/** Retro Modern's answers to `timeline/look.ts`: turns the shared data of a block into this family's rows. */
import {uiSettings} from '../../config/ui-settings.js';
import {parseSynopsis} from '../../context/synopsis.js';
import type {Message} from '../../runtime/contracts.js';
import {sendFacts} from '../../tools/coordination/SendMessageTool/pairing.js';
import {pushToolGroupCard} from '../timeline/group-row.js';
import {groupTimeline} from '../timeline/tool-groups.js';
import type {FrameWrap as ToolFrame} from '../timeline/scene.js';
import {isFinished, isWorking} from '../../runtime/activity-status.js';
import {parseAssignmentForDisplay} from '../../tools/orchestration/ActorTool/brief.js';
import type {ActorActivityContext} from '../../tools/orchestration/ActorTool/UI.js';
import {ownerColor} from '../appearance/actor-style.js';
import {expanderId, faultFoldId} from '../timeline/fold-id.js';
import type {TimelineLook} from '../timeline/look.js';
import {pushCornerFault} from '../timeline/tool-card.js';
import {pushExchangeBlock} from './block.js';
import {clock, taskLedger, type LedgerFacts, type LedgerRow} from './ledger.js';
import {pushOwnWords, pushReceived, pushUserWords, pushWaiting} from './rows.js';

/** The row for what is going on now; a task whose last round has ended has none. */
function nowOf({activity, status, pending, dispatch, live = dispatch?.live}: ActorActivityContext): LedgerFacts['now'] {
  const doing = live && (live.activity ?? live.heading ?? live.derived), gist = doing ? {gist: doing} : {};
  if (isFinished(activity.status)) return undefined;
  if (pending.length || /^Awaiting/.test(status)) return {label: 'Needs you', tone: 'attention'};
  if (!isWorking(activity.status)) return {label: activity.status === 'queued' ? 'Waiting' : status, ...(dispatch?.facts[0]?.startsWith('Waits for') ? {gist: dispatch.facts[0]} : {})};
  if (dispatch?.state) return {label: dispatch.state, ...(/^Reconnecting/.test(dispatch.state) ? {tone: 'warning' as const} : {})};
  return {label: activity.startedAt ? 'Working since ' + clock(activity.startedAt) : 'Working', live: true, ...gist};
}

/**
 * The member's own work, cut at the ledger rows it stands between. Thinking is left to the live row, words sent to the Director and the reply that became the
 * report are ledger rows already.
 */
function workOf(context: ActorActivityContext, ledger: readonly LedgerRow[]): Map<string, (frame: ToolFrame) => void> {
  const {builder, activity, roles, isOpen} = context, reported = new Set(ledger.flatMap(row => row.result ? [row.body!.trim()] : []));
  const parts = new Map<string, Message[]>();
  for (const message of context.messages) {
    if (message.ownerId !== activity.ownerId || message.role === 'user' || message.kind === 'thinking' || message.droppedByAttempt || (message.role as string) === 'context') continue;
    if (sendFacts(message)?.to === context.dispatch!.from || message.role === 'system') continue;
    if (message.role === 'assistant' && !message.kind) {
      const said = parseSynopsis(message.text).answer.trim();
      if (!said || [...reported].some(text => text.includes(said) || said.includes(text))) continue;
    }
    const before = ledger.find(row => row.at !== undefined && row.at >= (message.time ?? 0))?.id ?? ledger.find(row => row.live)?.id ?? '';
    const part = parts.get(before);
    if (part) part.push(message); else parts.set(before, [message]);
  }
  return new Map([...parts].map(([before, messages]) => [before, (frame: ToolFrame) => {
    const rail = builder.surfaceColor, live = !isFinished(activity.status) && !!ledger.find(row => row.id === before)?.live;
    for (const item of groupTimeline(messages, {live, verbose: uiSettings().toolOutput === 'verbose'})) {
      if (item.type === 'group') {
        if (item.headingMessage) context.renderEarlierHeadings?.(item.headingMessage, frame);
        pushToolGroupCard(builder, item, {ownerId: activity.ownerId, verbs: roles[activity.ownerId]?.activityVerbs, open: context.groupExpanded?.(item) ?? isOpen?.(item.id) ?? false,
          railColor: rail, parentFrame: frame, renderChild: (message, inner) => context.renderMessage(message, inner), isOpen, renderEdits: (edits, inner) => context.renderMessage(edits[0]!, inner, edits)});
      } else if (item.type === 'edits') context.renderMessage(item.messages[0]!, frame, item.messages);
      else context.renderMessage(item.message, frame);
    }
  }]));
}

function dispatch(context: ActorActivityContext): void {
  const {builder, activity, roles, dispatch: facts, isOpen} = context;
  if (!facts) return;
  const rounds = context.attempts ?? [activity], id = rounds[0]!.activityId, now = nowOf(context);
  const ledger = taskLedger({with: activity.ownerId, title: facts.title, rounds: [...rounds.slice(0, -1), activity], exchanges: facts.exchanges.map(item => item.kind === 'rework' ? {...item, text: parseAssignmentForDisplay(item.text)} : item), ...(now ? {now} : {})});
  pushExchangeBlock(builder, {id, activityId: activity.activityId, with: activity.ownerId, from: facts.from, title: facts.title,
    brief: facts.brief, briefClock: clock(facts.briefTime), facts: [...context.tag ? [context.tag] : [], ...facts.facts], open: context.open, briefOpen: isOpen?.(expanderId(id)) ?? false,
    ledger, ...(context.open ? {work: workOf(context, ledger)} : {}),
    ...(isWorking(activity.status) || activity.status === 'queued' ? {stop: context.stop} : {})}, roles);
  for (const request of context.pending) context.renderInteraction(request, {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: ownerColor(activity.ownerId, roles)});
  for (const note of context.anamnesis ?? []) pushCornerFault(builder, {id: note.id, fault: {label: 'Anamnesis · ' + note.kind, tone: 'muted', lines: [note.stage, ...note.detail.split('\n')]},
    expanded: isOpen?.(faultFoldId(note.id)) ?? false, bodyExpanded: isOpen?.(expanderId(faultFoldId(note.id))) ?? false, hoverColor: ownerColor(activity.ownerId, roles)});
}

export const retroLook: TimelineLook = {
  grouped: true,
  dispatch,
  speech: {person: pushUserWords, owner: pushOwnWords, waiting: pushWaiting},
  received: (builder, note, roles) => pushReceived(builder, {...note, clock: clock(note.time)}, roles),
};
