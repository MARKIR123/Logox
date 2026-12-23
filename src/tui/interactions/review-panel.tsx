// The review page of a multi-question form as a self-contained panel (keyboard + mouse), for hosts without the runtime
// question dock (the interactive preview). The dock draws the same rows through `productionQuestionView`.
import {useEffect, useState} from 'react';
import {Box, Text, useInput} from 'ink';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {TabDividerRule} from '../components/panel-frame.js';
import {palette} from '../appearance/theme.js';
import {pointerOnRow} from '../appearance/selection.js';
import type {ReviewItem} from '../../tools/AskUserQuestionTool/review.js';
import {buildReviewRows} from './review-rows.js';
import {questionTabNavigation, type QuestionTab} from './tab-bar.js';

export function ReviewPanel({items, tabs, width, height, y = 0, error, motion = true, onJump, onSubmit, onCancel}: {
  readonly items: readonly ReviewItem[];
  readonly tabs: readonly QuestionTab[];
  readonly width: number;
  readonly height: number;
  readonly y?: number;
  readonly error?: string | undefined;
  readonly motion?: boolean;
  /** Open question `index` to change its answer. */
  readonly onJump: (index: number) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  const [selected, setSelected] = useState(items.length);
  /** The tab bar owns the keyboard: entered from row 0, left with ↓ or Enter, and ← / → step through its tabs. */
  const [tabFocus, setTabFocus] = useState(false);
  const pointer = usePointer(), hoverColor = useAccent();
  const hoveredTabX = pointer && pointer.y === y + 1 ? pointer.x : undefined;
  const {rows} = buildReviewRows({items, selected, width, height, tabs, tabFocused: tabFocus, windowColor: hoverColor, hoveredTabX, ...error ? {error} : {}});
  // The bar is a keyboard stop only while its row is drawn (two or more tabs and enough rows for it).
  const tabBar = tabs.length > 1 && rows.some(row => row.targets !== undefined && row.targets.length > 0);
  useEffect(() => {if (!tabBar && tabFocus) setTabFocus(false);}, [tabBar, tabFocus]);
  const choose = (index: number) => {if (index >= items.length) onSubmit(); else onJump(index);};
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    const step = tabBar ? questionTabNavigation(key, tabFocus, selected === 0) : undefined;
    if (step === 'tabs') {setTabFocus(true); return;}
    if (step === 'body') {setTabFocus(false); return;}
    if (step === 'stay' || step === 'next') return; // Submit is the last tab of the review page.
    if (step === 'prev') {onJump(items.length - 1); return;}
    if (tabFocus) setTabFocus(false);
    if (key.upArrow || key.downArrow) setSelected(current => Math.max(0, Math.min(items.length, current + (key.upArrow ? -1 : 1))));
    else if (key.return) choose(selected);
    else if (key.leftArrow && !tabBar) onJump(items.length - 1);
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
      if (row.tabLights) return <TabDividerRule key={index} columns={Math.max(1, width)} color={hoverColor} lights={row.tabLights} motion={motion}/>;
      const hovered = row.action !== undefined && pointerOnRow(pointer, y + index, width);
      return <Box key={index} width={width} height={1} flexShrink={0}><Text wrap="truncate">{row.segments.map((segment, at) =>
        <Text key={at} color={hovered && !segment.lead ? hoverColor : segment.color} bold={Boolean(segment.bold) || hovered && !segment.lead}>{segment.text}</Text>)}</Text></Box>;
    })}
  </Box>;
}
