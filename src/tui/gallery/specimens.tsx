import {Box, Text} from 'ink';
import {palette} from '../appearance/theme.js';
import {planActivityHeatmap} from '../components/activity-heatmap.js';
import {planGroupHeader} from '../components/group-header.js';
import {planKpiGrid} from '../components/kpi-grid.js';
import {planOptionRow, type OptionSegment} from '../components/option-row.js';
import {scrollThumb, SCROLL_BAR_COLS} from '../components/scroll-thumb.js';
import {workbenchGrid} from '../panels/workbench-grid.js';

import type {SideSegment} from '../terminal/terminal-plane.js';
import {componentStates} from '../../commands/gallery.js';
import {shellSpecimens, type Drawing} from './shell-specimens.js';

export const specimens = [
  {...componentStates[0], modules: ['option-row', 'toggle-marker', 'group-header'],
    hint: '❯ marks focus. A check means the option is on.'},
  {...componentStates[1], modules: ['activity-heatmap', 'kpi-grid'],
    hint: 'Compare weekly patterns by column. Small views show 14-day totals.'},
  {...componentStates[2], modules: ['kpi-grid', 'meter-bar'],
    hint: 'Track the context limit. The percentage survives without the bar.'},
  {...componentStates[3], modules: ['scroll-thumb', 'option-row', 'toggle-marker', 'group-header'],
    hint: 'Arrows mark the reorder target. The right edge tracks scrolling.'},
  {...componentStates[4], modules: [],
    hint: 'Pick a card. Gaps never select a neighbor.'},
  // Shells: `source` names the Classic file, then the Retro Modern one. `wide` takes the whole page and no side-by-side tiles; `tall` takes more rows.
  {...componentStates[5], modules: [], source: ['input/classic-composer.tsx', 'retro/composer.tsx'],
    hint: 'Where you write. It keeps your draft while you look elsewhere.'},
  {...componentStates[6], modules: [], wide: true, source: ['input/pending-list.ts', 'retro/inbox.ts'],
    hint: 'Reports and messages wait here until they are sent on.'},
  {...componentStates[7], modules: [], wide: true, tall: true, source: ['commands/command-suggestions.tsx', 'retro/menu.ts'],
    hint: 'Type / to list commands, then pick one.'},
  {...componentStates[8], modules: [], wide: true, source: ['status/classic-footer.tsx', 'retro/footer.tsx'],
    hint: 'Model, permission and context at a glance, and who needs you.'},
  {...componentStates[9], modules: [], source: ['timeline/peer-message.ts', 'retro/block.ts'],
    hint: 'A task between members. Open it to read what came back.'},
  {...componentStates[10], modules: [], tall: true, source: ['interactions/question-classic.tsx', 'retro/question.tsx'],
    hint: 'A member asks you to choose or to type an answer.'},
  {...componentStates[11], modules: [], wide: true, tall: true, source: ['interactions/approval-stage.ts', 'retro/approval.ts'],
    hint: 'A member asks to act. The exact command is always shown in full.'},
  {...componentStates[12], modules: [], wide: true, tall: true, source: ['timeline/use-splash.ts', 'retro/start.ts'],
    hint: 'The first page, with the sessions you can return to.'},
  {...componentStates[13], modules: [], wide: true, tall: true, source: ['components/option-row.ts', 'retro/page.ts'],
    hint: 'How a full page of settings sits on its background.'},
  {...componentStates[14], modules: [], source: ['timeline/scroller.ts', 'retro/scroller.ts'],
    hint: 'Where you are in the conversation. Point at it to see the rounds.'},
] as const;

interface Props {name: string; width: number; height: number; accent: string; state: number}

export function cardSample({width, height, state, accent}: Props, pointer?: {x: number; y: number} | null) {
  return workbenchGrid({kind: 'tools', width, height, selected: state, windowColor: accent, pointer, items: [
    {title: 'Read', description: 'Inspect a file or a range of lines.', owner: 'aletheia'},
    {title: 'Edit', description: 'Replace an exact match in a file.', owner: 'techne'},
    {title: 'Shell', description: 'Run a command in the workspace.', owner: null},
  ]});
}

function rows({name, width, height, accent, state}: Props): OptionSegment[][] {
  const header = (label: string, count: number) => planGroupHeader({label, count, width, active: true, windowColor: accent}).segments;
  if (name === 'Settings') {
    const focus = Math.max(0, state - 1);
    const option = (index: number) => ({width, focused: focus === index, windowColor: accent});
    const values = [
      planOptionRow({...option(0), label: 'Motion', control: {kind: 'toggle', checked: state !== 0}}),
      planOptionRow({...option(1), label: 'Speed', control: {kind: 'step', value: 'Fast'}}),
      planOptionRow({...option(2), label: 'Name', control: {kind: 'text', value: 'Lin', editing: state === 3}}),
    ].map(row => row.segments);
    return height > values.length ? [header('Appearance', values.length), ...values] : values.slice(Math.max(0, focus - height + 1));
  }
  if (name === 'Activity') {
    // End on a Saturday so the three samples cover the same complete weeks.
    const today = Date.UTC(2026, 5, 27) / 86_400_000;
    const daily = Array.from({length: 112}, (_, i) => {
      const workday = i % 7 > 0 && i % 7 < 6;
      const active = state === 2 ? i >= 103 : state === 0 ? workday : !workday;
      return {day: today - 111 + i, calls: active ? 1 + (i * 5) % 12 : 0, sessions: 0, tokens: 0};
    });
    const map = height >= 9 && planActivityHeatmap({width, daily, todayUtcDay: today, accentHex: accent,
      mutedHex: palette.muted, lineHex: palette.borderMuted, bgHex: palette.cardBase});
    if (map) return map.rows;
    const recent = daily.slice(-14);
    return planKpiGrid([{label: '14d calls', value: String(recent.reduce((n, p) => n + p.calls, 0)), color: accent},
      {label: 'Active days', value: String(recent.filter(p => p.calls).length)}], width, 'compact').rows;
  }
  if (name === 'Context') {
    const used = [24, 91, 100][state]!;
    const color = used === 100 ? palette.error : used >= 90 ? palette.warning : accent;
    return planKpiGrid([
      {label: 'Used', value: used + '%', color, bold: true, meter: {ratio: used / 100, cells: 24, tone: color}},
      {label: 'Free', value: (100 - used) + 'k'},
      {label: 'Window', value: '100k'},
    ], width, 'single').rows;
  }
  if (name === 'Cards') return cardSample({name, width, height, state, accent}).lines;
  const items = ['Role', 'Model', 'Effort', 'Permission', 'Context', 'Cache', 'State', 'Tokens', 'Cost', 'Session', 'Project', 'Git'];
  const count = Math.min(6, height > 2 ? height - 1 : height);
  const offset = Math.round(state * (items.length - count) / 2);
  const thumb = scrollThumb({rows: count, offset, total: items.length});
  const list = items.slice(offset, offset + count).map((label, i) => [
    ...planOptionRow({width: Math.min(72, width - SCROLL_BAR_COLS), label, windowColor: accent,
      focused: i === Math.round(state * (count - 1) / 2), control: {kind: 'toggle', checked: offset + i < 6, reorderable: true}}).segments,
    thumb[i]!,
  ]);
  return height > count ? [header('Status bar', items.length), ...list] : list;
}

function drawing(props: Props): Drawing {
  const item = specimens.find(entry => entry.name === props.name);
  if (!item || props.width <= 0 || props.height <= 0) return {lines: []};
  const area = {...props, state: props.state % item.states.length}, shell = shellSpecimens[props.name];
  const drawn = shell ? shell(area) : {lines: rows(area)};
  return 'node' in drawn ? {node: drawn.node, height: Math.min(drawn.height, props.height)} : {lines: drawn.lines.slice(0, props.height)};
}

export function specimenHeight(props: Props) {
  const drawn = drawing(props);
  return 'node' in drawn ? drawn.height : drawn.lines.length;
}

/** Static inputs only. The enclosing gallery owns focus and state changes. */
export function Specimen(props: Props & {lines?: OptionSegment[][] | undefined}) {
  const drawn: Drawing = props.lines ? {lines: props.lines} : drawing(props);
  if ('node' in drawn) return <Box flexDirection="column" width={props.width} height={drawn.height} flexShrink={0} overflow="hidden">{drawn.node}</Box>;
  const lines: readonly (readonly SideSegment[])[] = drawn.lines;
  if (!lines.length) return null;
  return <Box flexDirection="column" width={props.width} overflow="hidden">
    {lines.map((line, i) => <Text key={i} wrap="truncate">
      {!line.length ? ' ' : line.map(({text, color, bg, bold, italic, underline}, j) => <Text key={j} {...(color ? {color} : {})} {...(bg ? {backgroundColor: bg} : {})}
        bold={!!bold} italic={!!italic} underline={!!underline}>{text}</Text>)}
    </Text>)}
  </Box>;
}
