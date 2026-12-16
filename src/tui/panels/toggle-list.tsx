import React, {type ReactElement} from 'react';
import {Box, Text} from 'ink';
import type {CommandToggle} from '../../runtime/command-surface.js';
import {statusbarLabels, type StatusbarId} from '../../config/statusbar-preferences.js';
import {planOptionRow, type OptionHits} from '../components/option-row.js';
import {inRegion, type Pointer} from '../terminal/mouse.js';

export function toggleLabel(item: CommandToggle): string {
  return item.label ?? (Object.hasOwn(statusbarLabels, item.id) ? statusbarLabels[item.id as StatusbarId] : item.id);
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

interface ToggleListInput {
  items: readonly CommandToggle[]; selected: number; start: number; count: number; width: number;
  x?: number; y?: number; disabled?: boolean; pointer?: Pointer | null; hoverColor?: string;
  reorderable?: boolean;
  saved?: readonly CommandToggle[] | undefined;
}

export function planToggleList({items, saved, reorderable = false, selected, start, count, width, disabled = false, pointer = null, hoverColor, x = 0, y = 0}: ToggleListInput) {
  return items.slice(start, start + count).map((item, offset) => {
    const original = saved?.find(candidate => candidate.id === item.id);
    const stepped = !!item.options?.length || item.value !== undefined;
    return {id: item.id, index: start + offset, ...planOptionRow({
      x, y: y + offset, width, label: toggleLabel(item), focused: selected === start + offset,
      disabled, pointer, windowColor: hoverColor,
      customized: !!original && (stepped ? original.value !== item.value : original.enabled !== item.enabled),
      control: stepped ? {kind: 'step', value: item.value ?? ''} : {kind: 'toggle', checked: item.enabled, reorderable},
    })};
  });
}

export function toggleZone(hits: OptionHits, pointer: Pointer) {
  if (hits.left && inRegion(pointer, hits.left)) return 'dec';
  if (hits.right && inRegion(pointer, hits.right)) return 'inc';
  return inRegion(pointer, hits.row) ? 'row' : undefined;
}

export function ToggleList(props: ToggleListInput | {plan: ReturnType<typeof planToggleList>; count: number}): ReactElement {
  const plan = 'plan' in props ? props.plan : planToggleList(props);
  return <Box flexDirection="column" height={props.count} overflow="hidden">
    {plan.map(row => <Box key={row.id} height={1} flexShrink={0}>
      <Text wrap="truncate">{row.segments.map((part, i) =>
        <Text key={i} color={part.color} bold={!!part.bold}>{part.text}</Text>)}</Text>
    </Box>)}
  </Box>;
}
