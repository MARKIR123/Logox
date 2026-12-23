import {useEffect, useState} from 'react';
import {Box, Text} from 'ink';
import {palette} from '../../config/theme-palette.js';
import {mixHex} from '../appearance/colors.js';
import {markGroups, type MarkEntry} from '../appearance/marks.js';
import {workingLight} from '../appearance/working-light.js';
import {inRegion, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';

export const markItems = markGroups.map(group => ({name: group.name, states: group.marks.map(entry => entry.name), hint: group.rule,
  hints: group.marks.map(entry => entry.means), sources: group.marks.map(entry => entry.source)}));

interface Props {width: number; height: number; accent: string; name: string; state: number; motion: boolean; x: number; y: number; onPick(index: number): void}
const NAME_COLS = 13;
const inkOf = (entry: MarkEntry, accent: string, now: number, motion: boolean) => entry.moves === 'light'
  ? mixHex(entry.color(accent), palette.muted, motion ? workingLight().breath(now) : workingLight().still) : entry.color(accent);

/** One group: the sign as it is drawn, its name and what it means. The chosen row says the whole sentence below the sample. */
export function MarkSample({width, height, accent, name, state, motion, x, y, onPick}: Props) {
  const {marks} = markGroups.find(group => group.name === name)!, pointer = usePointer();
  const moving = motion && marks.some(entry => entry.moves);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [moving]);
  const from = Math.max(0, Math.min(state - height + 1, marks.length - height)), rows = marks.slice(from, from + height);
  useMouse(event => {
    if (event.action !== 'press' || event.button !== 0) return;
    const at = rows.findIndex((_, index) => inRegion(event, {x0: x, x1: x + width, y: y + index}));
    if (at >= 0) onPick(from + at);
  });
  return <Box flexDirection="column">{rows.map((entry, index) => {
    const chosen = from + index === state, hovered = inRegion(pointer, {x0: x, x1: x + width, y: y + index});
    const glyph = entry.glyph(motion ? now : 0), room = width - 6 - NAME_COLS;
    return <Text key={entry.name} wrap="truncate">
      <Text color={inkOf(entry, accent, now, motion)}>{glyph}{' '.repeat(Math.max(1, 6 - displayWidth(glyph)))}</Text>
      <Text bold={chosen} color={hovered ? accent : chosen ? palette.strong : palette.fg}>{entry.name.padEnd(NAME_COLS)}</Text>
      {room >= 12 && <Text color={hovered ? palette.fg : palette.muted}>{clipEllipsis(entry.means, room)}</Text>}
    </Text>;
  })}</Box>;
}
