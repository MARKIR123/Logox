// The review page of a multi-question form as a self-contained panel (keyboard + mouse), for hosts without the runtime
// question dock (the interactive preview). The dock draws the same rows through `productionQuestionView`.
import {useState} from 'react';
import {Box, Text, useInput} from 'ink';
import {useHoverColor, useMouse, usePointer} from '../terminal/mouse.js';
import {palette} from '../appearance/theme.js';
import {pointerOnRow} from '../appearance/selection.js';
import type {ReviewItem} from '../../tools/AskUserQuestionTool/review.js';
import {buildReviewRows} from './review-rows.js';
import type {QuestionTab} from './tab-bar.js';

export function ReviewPanel({items, tabs, width, height, y = 0, error, onJump, onSubmit, onCancel}: {
  readonly items: readonly ReviewItem[];
  readonly tabs: readonly QuestionTab[];
  readonly width: number;
  readonly height: number;
  readonly y?: number;
  readonly error?: string | undefined;
  /** Open question `index` to change its answer. */
  readonly onJump: (index: number) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  const [selected, setSelected] = useState(items.length);
  const pointer = usePointer(), hoverColor = useHoverColor(palette.accent);
  const {rows} = buildReviewRows({items, selected, width, height, tabs, windowColor: hoverColor, ...error ? {error} : {}});
  const choose = (index: number) => {if (index >= items.length) onSubmit(); else onJump(index);};
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.upArrow || key.downArrow) setSelected(current => ((current + (key.upArrow ? -1 : 1)) % (items.length + 1) + items.length + 1) % (items.length + 1));
    else if (key.return) choose(selected);
    else if (key.leftArrow) onJump(items.length - 1);
    else if (key.escape) onCancel();
  });
  useMouse(event => {
    if (event.y < y || event.y >= y + rows.length || event.action !== 'press' || event.button !== 0) return;
    const row = rows[event.y - y];
    const target = row?.targets?.find(item => event.x >= item.start && event.x < item.end);
    if (target) {if (target.index < items.length) onJump(target.index); return;}
    if (row?.action === 'submit') onSubmit();
    else if (typeof row?.action === 'number') onJump(row.action);
  });
  return <Box width={width} flexDirection="column" flexShrink={0}>
    {rows.map((row, index) => {
      const hovered = row.action !== undefined && pointerOnRow(pointer, y + index, width);
      return <Box key={index} width={width} height={1} flexShrink={0}><Text wrap="truncate">{row.segments.map((segment, at) =>
        <Text key={at} color={hovered && !segment.lead ? hoverColor : segment.color} bold={Boolean(segment.bold) || hovered && !segment.lead}>{segment.text}</Text>)}</Text></Box>;
    })}
  </Box>;
}
