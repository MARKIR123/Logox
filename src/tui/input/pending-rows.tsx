// The area directly above the composer: the preview panel (when a row is open), the Inbox rule with its rows and the user's queued rows. Lines, hit regions
// and the scroll window come from `pending-list.ts`; `App` decides what is shown and how tall; this file only draws. The rules fade like the composer's
// hairlines, and the Inbox title lights up for a moment when the first item arrives (`flash`).
import {useEffect, useRef, useState} from 'react';
import {Box, Text} from 'ink';
import {palette} from '../appearance/theme.js';
import {lerpColor, useHoverFade} from '../panels/hover-fade.js';
import {fadedColor, useComposerFade} from './composer-fade.js';
import {inboxArrived, type PendingLine, type PendingSegment} from './pending-list.js';

export interface PendingRowsProps {
  shown: readonly PendingLine[];
  height: number;
  /** The window's accent colour (the rules fade from it like the composer's hairlines). */
  accent: string;
  /** Whether the composer is the focused region (the rules dim with it). */
  active: boolean;
  motion: boolean;
  /** The Inbox title is lit (a report just arrived). */
  flash: boolean;
}

export function PendingRows({shown, height, active, motion, flash, accent}: PendingRowsProps) {
  const level = useComposerFade(active, motion), glow = useHoverFade(flash, motion);
  const paint = (segment: PendingSegment) => {
    if (segment.role === 'rule') return {color: fadedColor(segment.color, level), bold: false};
    if (segment.role === 'title') return {color: lerpColor(segment.color, accent, glow), bold: Boolean(segment.bold) || glow > 0.3};
    return {color: segment.color, bold: Boolean(segment.bold)};
  };
  return <Box height={height} flexShrink={0} flexDirection="column" overflow="hidden">
    {shown.map((line, index) => <Box key={index} height={1} flexShrink={0} overflow="hidden">
      <Text wrap="truncate">{line.segments.map((segment, i) => {
        const {color, bold} = paint(segment);
        return <Text key={i} color={color || palette.fg} {...(segment.bg ? {backgroundColor: segment.bg} : {})} bold={bold} italic={Boolean(segment.italic)} underline={Boolean(segment.underline)}>{segment.text}</Text>;
      })}</Text>
    </Box>)}
  </Box>;
}

/** True for a moment after the inbox of `key` (a window) goes from empty to holding something; the Inbox title lights up with it. */
export function useInboxFlash(count: number, key: string, ms = 1800): boolean {
  const last = useRef<{key: string; count: number} | undefined>(undefined);
  const arrived = last.current?.key === key && inboxArrived(last.current.count, count);
  last.current = {key, count};
  const [lit, setLit] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!arrived) return;
    setLit(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setLit(false), ms);
  }, [arrived, ms]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return lit;
}
