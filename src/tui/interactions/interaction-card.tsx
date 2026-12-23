import {memo, type ReactNode} from 'react';
import {Box, Text} from 'ink';
import type {Interaction} from '../../runtime/contracts.js';
import {QuestionCard} from '../../tools/AskUserQuestionTool/QuestionCard.js';
import {palette} from '../appearance/theme.js';
import {ownerColor, ownerHeader, ownerSurface} from '../appearance/actor-style.js';
import {safeText} from '../terminal/text.js';
import type {QuestionDraft} from './choice-style.js';
import {approvalPresentation, type ApprovalSegment} from './approval-presentation.js';

const draw = (segments: readonly ApprovalSegment[], bg?: string) => <Text wrap="truncate-end" {...(bg ? {backgroundColor: bg} : {})}>{segments.map((segment, at) =>
  <Text key={at} color={segment.color} bold={segment.bold === true} italic={segment.italic === true}>{segment.text}</Text>)}</Text>;

/** Rows of the approval card below the pinned part (options, note, hint), with the index of the row holding the selection. */
export function approvalBody(request: Extract<Interaction, {kind: 'permission'}>, draft: QuestionDraft, accent: string, actorName: string, focused: boolean, multi?: {readonly index: number; readonly total: number}, shortcuts = true) {
  const body = approvalPresentation(request, actorName, draft, accent, {focused, multi, shortcuts});
  const rows: {key: string; segments: ApprovalSegment[]; selected?: boolean}[] = [...body.choices];
  if (body.note) rows.push({key: 'note', segments: body.note});
  return {...body, rows};
}

export const InteractionCard = memo(function InteractionCard({request, draft, focused, shortcuts = true, height, pendingIndex, pendingCount}: {request: Interaction; draft: QuestionDraft; focused: boolean; shortcuts?: boolean; height?: number; pendingIndex?: number; pendingCount?: number}) {
  const color = ownerColor(request.ownerId);
  const bg = ownerSurface(request.ownerId, focused) ?? (focused ? palette.cardExpanded : palette.cardCollapsed);
  if (request.kind === 'permission') {
    const header = ownerHeader(request.ownerId), actorName = header.replace(/^\S+\s+/, '');
    const multi = pendingCount && pendingCount > 1 && pendingIndex !== undefined ? {index: pendingIndex, total: pendingCount} : undefined;
    const body = approvalBody(request, draft, color, actorName, focused, multi, shortcuts);
    const pinned: ReactNode[] = [
      <Box key="title" justifyContent="space-between" backgroundColor={bg}>
        <Text wrap="truncate-end"><Text bold color={body.paint.accent}>{safeText(header)}</Text><Text color={body.paint.muted}> wants to run · </Text><Text bold color={body.paint.text}>{body.model.tool}</Text></Text>
        <Text color={body.paint.warning}> {body.status}</Text>
      </Box>,
      <Box key="purpose" paddingLeft={2} backgroundColor={bg}>{draw(body.purpose, bg)}</Box>,
      <Box key="target" paddingLeft={2} backgroundColor={bg}>{draw(body.target, bg)}</Box>,
      <Box key="risk" paddingLeft={2} backgroundColor={bg}>{draw(body.risk, bg)}</Box>,
    ];
    // A short viewport keeps the title and reason; only the options scroll, always showing the selection.
    const list = body.rows, room = height === undefined ? Infinity : Math.max(1, height - pinned.length - 3);
    const selectedAt = Math.max(0, list.findIndex(row => row.selected));
    const start = list.length <= room ? 0 : Math.max(0, Math.min(list.length - room, selectedAt - Math.floor(room / 2)));
    const visible = list.slice(start, start + (Number.isFinite(room) ? room : list.length));
    return <Box flexDirection="column" flexShrink={0} paddingX={2} backgroundColor={bg}>
      {pinned}
      <Box height={1} backgroundColor={bg}><Text> </Text></Box>
      {visible.map(row => <Box key={row.key} backgroundColor={bg}>{draw(row.segments, bg)}</Box>)}
      {draft.error ? <Text color={body.paint.error} backgroundColor={bg}>{draft.error}</Text> : null}
      <Box height={1} backgroundColor={bg}><Text> </Text></Box>
      <Text color={body.paint.muted} italic backgroundColor={bg}>{body.hint}</Text>
    </Box>;
  }
  return <QuestionCard request={request} draft={draft} focused={focused}/>;
});
