import {Box, Text} from 'ink';
import {patternStates} from '../../commands/gallery.js';
import {palette} from '../../config/theme-palette.js';
import {appendQuote} from '../input/quote.js';
import {EchoesPage} from '../panels/echoes-page.js';
import type {EchoesEntry} from '../panels/echoes-types.js';
import {entryRow} from '../panels/echoes-layout.js';
import {inRegion, useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis, wrapCells} from '../terminal/text.js';
import {selectionLook} from '../appearance/selection.js';
import {SettingsPractice, SettingsPreview} from './settings-practice.js';

const entries: EchoesEntry[] = [
  {headerId: 'light', number: 8, owner: 'Kalon', title: 'Reading by lamplight', summary: '',
    prompt: 'What should glow?', answer: 'Light the edges, not the text.\n\nKeep the words still.'},
  {headerId: 'cards', number: 7, owner: 'Techne', title: 'Room between cards', summary: '',
    prompt: 'What if I click a gap?', answer: 'Empty space selects nothing.'},
];
const draft = {text: 'Keep this thought:', cursor: 0};
const outcomes = {saved: 'Save tried. No settings written.', discarded: 'Sample change discarded.', closed: 'Closed without changes.'};
export type PracticeOutcome = {message: string; draft?: string};

/** The live page alone owns input. Its exits terminate here, not in CommandSurfaces or the composer. */
export function Practice({index, variant, width, height, finish}: {
  index: number; variant: number; width: number; height: number; finish(result: PracticeOutcome): void;
}) {
  const accent = useAccent();
  if (!index) return <SettingsPractice width={width} height={height} pending={variant === 1}
    onFinish={result => finish({message: outcomes[result]})}/>;
  return <Box flexDirection="column" height={height} width={width} overflow="hidden">
    <EchoesPage width={width} height={Math.max(1, height - 1)} entries={entries}
      onJump={entry => finish({message: `Jump tried on #${entry.number}. No navigation.`})}
      onClose={() => finish({message: 'Closed. No quote added.'})}
      onQuote={quote => finish({message: 'Sample draft · not sent', draft: appendQuote(draft, quote).text})}/>
    <Text color={accent} wrap="truncate">  Practice · No messages sent</Text>
  </Box>;
}

const exercises = [
  {index: 0, variant: 0, title: 'Hover or focus', hint: 'Hover over Speed. Enter still toggles Motion. Esc asks before exit.'},
  {index: 0, variant: 1, title: 'Cancel a discard', hint: 'Press Esc once. The question closes, but your change stays.'},
  {index: 1, variant: 0, title: 'Quote to draft', hint: 'Press → then Enter. Quote without sending.'},
];
export function nextPattern(index: number, variant: number, delta: number) {
  const at = exercises.findIndex(row => row.index === index && row.variant === variant);
  return exercises[at + delta] ?? exercises[at]!;
}

export function Patterns({index, variant, width, height, x, y, result, focus, select, start}: {
  index: number; variant: number; width: number; height: number; x: number; y: number;
  focus: 'tabs' | 'sample' | 'control'; result: PracticeOutcome | undefined; select(index: number, variant: number): void; start(): void;
}) {
  const accent = useAccent(), pointer = usePointer();
  const wide = width >= 84, side = wide ? 24 : 0, room = Math.max(1, width - side);
  const current = nextPattern(index, variant, 0);
  const top = height >= 14 ? 1 : 0;
  const menu = wide ? exercises : [current];
  const regions = menu.map((_, i) => ({x0: x, x1: x + (wide ? side - 2 : width), y: y + top + i * 2}));
  const button = {x0: x + side, x1: x + side + Math.min(12, room), y: y + top + Number(!wide)};
  useMouse(e => {
    if (e.action !== 'press' || e.button !== 0) return;
    if (inRegion(e, button)) return start();
    const hit = regions.findIndex(region => inRegion(e, region));
    if (hit < 0) return;
    const choice = wide ? menu[hit]! : current === exercises.at(-1) ? exercises[0]! : nextPattern(index, variant, 1);
    select(choice.index, choice.variant);
  });
  const rows = menu.map((item, i) => {
    const look = selectionLook({selected: focus === 'sample' && item === current, hovered: inRegion(pointer, regions[i]!), windowColor: accent});
    return <Text key={item.title} color={look.color} bold={look.bold} wrap="truncate">{item === current && focus !== 'sample' ? '• ' : look.lead}{item.title}{wide ? '' : '  ›'}</Text>;
  });
  const lines = wrapCells(current.hint, Math.min(room, 68), {trim: true});
  const gap = height >= 14 ? 1 : 0;
  const remaining = Math.max(0, height - top - Number(!wide) - 1 - lines.length - gap * 2 - Number(!!result));
  const name = patternStates[index]!.name;
  return <Box width={width} height={height} paddingTop={top} overflow="hidden">
    {wide && <Box width={side}><Box flexDirection="column" width={side - 2} gap={1}>{rows}</Box>
      <Text color={palette.line}>{Array.from({length: height - top}, () => '│').join('\n')}</Text></Box>}
    <Box flexDirection="column" width={room}>
      {!wide && rows}
      <Text wrap="truncate"><Text color={accent} bold underline={inRegion(pointer, button)}>{focus === 'control' ? '❯ ' : ''}{focus === 'tabs' ? 'Try' : 'Enter · Try'}</Text><Text color={palette.muted}>  {name} · Sample</Text></Text>
      <Box flexDirection="column" marginY={gap}>{lines.map((line, i) => <Text key={i} color={palette.fg}>{line}</Text>)}</Box>
      {result && <Text bold color={accent} wrap="truncate">{result.message}</Text>}
      <Box height={remaining} flexDirection="column" overflow="hidden">
        {result ? (result.draft ? <Text color={palette.fg}>{result.draft.trimEnd()}</Text> : null) : index === 0
          ? <SettingsPreview width={Math.min(88, room)} height={Math.min(8, remaining)} pending={variant === 1}/>
          : <>
            {entries.map((entry, i) => <Text key={entry.number} wrap="truncate">{entryRow(entry, [], Math.min(60, room), 1,
              {selected: !i, focused: false, hovered: false, windowColor: accent}).map((s, j) => <Text key={j} bold={!!s.bold} color={s.color ?? palette.fg}>{s.text}</Text>)}</Text>)}
            <Text color={palette.muted} wrap="truncate">{clipEllipsis('Draft · ' + draft.text, room)}</Text>
          </>}
      </Box>
    </Box>
  </Box>;
}
