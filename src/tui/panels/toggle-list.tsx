import React, {type ReactElement} from 'react';
import {Box, Text} from 'ink';
import stringWidth from 'string-width';
import type {CommandToggle} from '../../runtime/command-surface.js';
import {statusbarLabels, type StatusbarId} from '../../config/statusbar-preferences.js';
import {palette} from '../appearance/theme.js';
import {SELECT_BLANK, SELECT_LEAD, selectionLook} from '../appearance/selection.js';
import {safeText} from '../terminal/text.js';
import {clipLine} from '../terminal/text.js';
import {toggleColor, toggleMarker} from '../components/toggle-marker.js';

export function toggleLabel(item: CommandToggle): string {
  return item.label ?? (Object.hasOwn(statusbarLabels, item.id) ? statusbarLabels[item.id as StatusbarId] : item.id);
}

/** Rows with `‹ ›` controls: option rows always, boolean rows once the width allows. */
export function toggleHasControls(item: CommandToggle, width: number): boolean {return Boolean(item.options?.length) || width >= 18;}
export type ToggleZone = 'row' | 'dec' | 'inc';
/** Which part of a row a column (relative to the row) falls on; shared by drawing, hover and clicks. */
export function toggleZone(item: CommandToggle, width: number, x: number): ToggleZone {
  return toggleHasControls(item, width) && x >= width - 4 ? (x < width - 2 ? 'dec' : 'inc') : 'row';
}
export function moveToggle(items: readonly CommandToggle[], index: number, direction: number): {items: readonly CommandToggle[]; index: number} {
  const next = Math.max(0, Math.min(items.length - 1, index + direction)), reordered = [...items];
  if (next !== index) [reordered[index], reordered[next]] = [reordered[next]!, reordered[index]!];
  return {items: reordered, index: next};
}

export function cycleToggleOption(item: CommandToggle, direction: number): CommandToggle {
  if (!item.options || item.options.length === 0) return item;
  const currentIndex = item.value ? item.options.indexOf(item.value) : -1;
  const nextIndex = (currentIndex + direction + item.options.length) % item.options.length;
  const nextVal = item.options[nextIndex];
  return {...item, ...(nextVal !== undefined ? {value: nextVal} : {})};
}

/** Choice focus and selection are independent: ❯ marks focus, the square marks the saved choice. */
export function ToggleList({items, selected, start, count, width, disabled = false, hover, hoverColor = palette.accent}: {
  items: readonly CommandToggle[]; selected: number; start: number; count: number; width: number; disabled?: boolean;
  /** Hovered row (index into `items`) and the part of it under the pointer. */
  hover?: {readonly index: number; readonly zone: ToggleZone} | undefined; hoverColor?: string;
}): ReactElement {
  return (
    <Box flexDirection="column" height={count} overflow="hidden">
      {items.slice(start, start + count).map((item, offset) => {
        const focused = selected === start + offset;
        const hasOptions = Boolean(item.options && item.options.length > 0);
        const controls = (hasOptions || width >= 18) ? ' ‹ ›' : '';
        const over = !disabled && hover?.index === start + offset ? hover.zone : undefined;
        const rowHover = over !== undefined && !focused;
        const controlColor = (part: 'dec' | 'inc') => over === part ? hoverColor : focused && !disabled ? hoverColor : palette.muted;
        const look = selectionLook({selected: focused && !disabled, hovered: rowHover, windowColor: hoverColor, rest: {color: palette.muted}});
        const lead = focused ? <Text color={disabled ? palette.muted : hoverColor}>{SELECT_LEAD}</Text> : <Text>{SELECT_BLANK}</Text>;
        const controlsWidth = stringWidth(controls);
        const label = safeText(toggleLabel(item));

        if (item.value !== undefined) {
          // Value option line (e.g. Theme, Cursor)
          const displayText = clipLine(`${label}: ${item.value}`, Math.max(1, width - 4 - controlsWidth));
          const totalContentWidth = stringWidth((focused ? SELECT_LEAD : SELECT_BLANK) + displayText);
          const spacer = ' '.repeat(Math.max(0, width - totalContentWidth - controlsWidth));

          return (
            <Box key={item.id} height={1} flexShrink={0}>
              <Text wrap="truncate">
                {lead}
                <Text color={disabled ? palette.muted : look.color} bold={focused || rowHover}>
                  {displayText}
                </Text>
                <Text>{spacer}</Text>
                {controls ? <><Text color={palette.muted}> </Text><Text color={controlColor('dec')} bold={over === 'dec'}>‹</Text><Text> </Text><Text color={controlColor('inc')} bold={over === 'inc'}>›</Text></> : null}
              </Text>
            </Box>
          );
        }

        // Boolean toggle line
        const displayLabel = clipLine(label, Math.max(1, width - 8 - controlsWidth));
        const checkMark = toggleMarker(item.enabled) + ' ';
        const stateColor = toggleColor(item.enabled, focused, disabled, hoverColor);
        const totalContentWidth = stringWidth((focused ? SELECT_LEAD : SELECT_BLANK) + checkMark + displayLabel);
        const spacer = ' '.repeat(Math.max(0, width - totalContentWidth - controlsWidth));

        return (
          <Box key={item.id} height={1} flexShrink={0}>
            <Text wrap="truncate">
              {lead}
              <Text color={stateColor}>
                {checkMark}
              </Text>
              <Text color={rowHover ? hoverColor : stateColor} bold={focused || rowHover}>
                {displayLabel}
              </Text>
              <Text>{spacer}</Text>
              {controls ? <><Text color={palette.muted}> </Text><Text color={controlColor('dec')} bold={over === 'dec'}>‹</Text><Text> </Text><Text color={controlColor('inc')} bold={over === 'inc'}>›</Text></> : null}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
