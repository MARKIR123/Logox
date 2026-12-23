import {useEffect, useState, useSyncExternalStore} from 'react';
import {Box, Text} from 'ink';
import {themeColorKeys, palette} from '../../config/theme-palette.js';
import {ownerColor, ownerHeader, customActivityFrames, type ActorStyles} from '../appearance/actor-style.js';
import {activityDot, ACTIVITY_FRAME_MS, spinnerFrame, spinnerPresets} from '../appearance/animation.js';
import {TAB_GLIDE_MS, TAB_HOVER_INTENSITY, TAB_SPECULAR_SPREAD} from '../appearance/lighting.js';
import {TabDividerRule} from '../components/panel-frame.js';
import {compactTabStep, tabRow, tabRowLights} from '../components/tab-row.js';
import {BREATH_MS, COMPOSER_FADE_MS, ComposerPrompt, ComposerRule, RecallLight} from '../input/composer-fade.js';
import {subscribeTerminalFocus, terminalFocus} from '../terminal/focus.js';
import {inRegion, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis} from '../terminal/text.js';

import {WorkingRows} from './working-rows.js';
import {motionStates} from '../../commands/gallery.js';

export const motions = [
  {...motionStates[0], source: 'input/composer-fade.tsx',
    hint: `Recall breathes every ${BREATH_MS / 1000}s. Only the edges fade as focus changes (${COMPOSER_FADE_MS} ms).`},
  {...motionStates[1], source: 'appearance/lighting.ts',
    hint: `The crest glides in ${TAB_GLIDE_MS} ms, fading over ${TAB_SPECULAR_SPREAD} cells. Hover adds a second pool at ${TAB_HOVER_INTENSITY * 100}%.`},
  {...motionStates[2], source: 'appearance/animation.ts',
    hint: `The badge stays still. The default orbit steps every ${ACTIVITY_FRAME_MS} ms.`},
  {...motionStates[3], source: 'appearance/animation.ts',
    hint: 'Single-cell braille (Logox, Pi, Antigravity) and multi-cell dot-matrix specimens.'},
  {...motionStates[4], source: 'appearance/working-light.ts', hint: '', hints: [
    'The square swells every 3.2 s and never goes out. A soft gleam crosses the tool name, then rests for 1.2 s.',
    'The same gleam over the word. The frames in front belong to the actor.',
    'The line that says what an actor does now rests in grey; the gleam brings the colour of the actor along.',
    'One wave of the tide in 3.2 s. Somebody else works, this window rests.']},
] as const;

interface SampleProps {width: number; height: number; accent: string; state: number; motion: boolean; roles: ActorStyles; x: number; y: number; onPick(index: number): void}
function Actors({width, height, state, motion, roles}: SampleProps) {
  const focused = useSyncExternalStore(subscribeTerminalFocus, () => terminalFocus() !== false);
  const running = !state && motion && focused;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), ACTIVITY_FRAME_MS);
    return () => clearInterval(timer);
  }, [running]);
  return <Box flexDirection="column">{Object.keys(roles).slice(0, height).map(id => {
    const frames = customActivityFrames(id, roles[id]);
    const label = clipEllipsis(ownerHeader(id, roles), Math.max(1, width - 13));
    return <Text key={id} wrap="truncate" color={ownerColor(id, roles)}><Text bold>{label}</Text>
      {'  '}{running ? activityDot(now, frames) : '·'}<Text color={palette.muted}>{state ? ' Idle' : ' Working'}</Text></Text>;
  })}</Box>;
}

function Rail({width, state, accent, motion, x, y, onPick}: SampleProps) {
  const tabs = motions[1].states.map(label => ({id: label, label}));
  const strip = tabRow({tabs, active: tabs[state]!.id, windowColor: accent, width, x0: x, y, pointer: usePointer()});
  useMouse(event => {
    if (event.action !== 'press' || event.button !== 0) return;
    const hit = strip.regions.find(r => inRegion(event, r.region));
    if (hit) onPick(strip.narrow ? (state + compactTabStep(hit, event.x) + tabs.length) % tabs.length : tabs.findIndex(t => t.id === hit.id));
  });
  return <Box flexDirection="column"><Text wrap="truncate">{strip.segments.map((s, i) => <Text key={i} color={s.color} bold={!!s.bold}>{s.text}</Text>)}</Text>
    <TabDividerRule columns={width} color={accent} lights={tabRowLights(strip)} motion={motion}/></Box>;
}

function Spinners({width, height, accent, state, motion}: SampleProps) {
  const focused = useSyncExternalStore(subscribeTerminalFocus, () => terminalFocus() !== false);
  const idle = state === 2;
  const matrix = state === 1;
  const running = !idle && motion && focused;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 40);
    return () => clearInterval(timer);
  }, [running]);
  const category = matrix ? 'matrix' : 'braille';
  const glyphWidth = matrix ? 6 : 1;
  const nameWidth = Math.max(1, Math.min(14, width - glyphWidth - 10));
  const showTiming = width >= glyphWidth + nameWidth + 7;
  return <Box flexDirection="column">{spinnerPresets.filter(preset => preset.category === category).slice(0, height).map(preset => {
    const glyph = idle ? '·' : running ? spinnerFrame(preset, now) : preset.frames[0]!;
    const label = clipEllipsis(preset.label, nameWidth).padEnd(nameWidth);
    const meta = idle ? 'Idle' : `${preset.intervalMs}ms`;
    return <Text key={preset.id} wrap="truncate">
      <Text color={idle ? palette.muted : accent}>{glyph.padEnd(glyphWidth)}</Text>
      {'  '}<Text bold color={palette.fg}>{label}</Text>
      {showTiming && <Text color={palette.muted}>{'  '}{meta}</Text>}
    </Text>;
  })}</Box>;
}

export function MotionSample(props: SampleProps & {name: string}) {
  const {name, state, accent, width, motion} = props;
  if (name === 'Activity') return <Actors {...props}/>;
  if (name === 'Spinners') return <Spinners {...props}/>;
  if (name === 'Working') return <WorkingRows {...props}/>;
  if (name === 'Tab light') return <Rail {...props}/>;
  const recalling = state === 0;
  const edge = {active: state !== 2, motion, color: accent, recalling};
  return <RecallLight enabled={motion && recalling}>
    <ComposerRule {...edge} width={width} history={recalling ? {current: 3, total: 12} : undefined}/>
    <Text color={palette.composerFg} wrap="truncate"><ComposerPrompt {...edge} glyph="❯"/> {clipEllipsis('Compare the two drafts.', width - 2)}</Text>
    <ComposerRule {...edge} width={width}/>
  </RecallLight>;
}

// Column-major pages: a narrow terminal still exposes every key and full value.
export function colorPages(width: number, height: number) {
  const cell = Math.max(...themeColorKeys.map(k => k.length)) + 14;
  const columns = Math.max(1, Math.min(4, Math.floor(width / cell)));
  const rows = Math.max(1, Math.min(Math.ceil(themeColorKeys.length / columns), height));
  return {columns, rows, cell, size: columns * rows};
}
export function Colors({width, height, offset, target}: {width: number; height: number; offset: number; target?: string}) {
  const {columns, rows, cell} = colorPages(width, height);
  return <Box>{Array.from({length: columns}, (_, col) => <Box key={col} flexDirection="column" width={Math.min(cell, width)}>
    {themeColorKeys.slice(offset + rows * col, offset + rows * (col + 1)).map(key => <Text key={key} wrap="truncate">
      <Text color={palette[key]}>██</Text><Text color={palette.accent}>{target === key ? '❯' : ' '}</Text><Text bold={target === key} color={palette.fg}>{clipEllipsis(key, Math.max(0, Math.min(cell, width) - 12)).padEnd(Math.max(0, Math.min(cell, width) - 12))}</Text>
      <Text color={palette.muted}> {palette[key]}</Text>
    </Text>)}
  </Box>)}</Box>;
}
