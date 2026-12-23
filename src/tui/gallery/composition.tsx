import {Box, Text} from 'ink';
import {widths as labels} from '../../commands/gallery.js';
import {activeTheme, activeThemeFamily, palette} from '../../config/theme-palette.js';
import {listThemes} from '../../config/theme-presets.js';
import {panePadding} from '../components/panel-frame.js';
import {hoverStyle} from '../appearance/hover.js';
import {ruleRow} from '../components/rule-row.js';
import {themeLayout, themeTiers, type Seg} from '../panels/theme-layout.js';
import {inRegion, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, safeText} from '../terminal/text.js';

export interface CompositionProps {
  width: number; height: number; x: number; y: number; accent: string;
  state: number; focus?: 'tabs' | 'sample' | 'width'; onPick(index: number): void;
}

// Use the actual /theme breakpoint so Narrow → Tight isolates a one-column change.
const stacked = themeTiers.stackedColumns + 2 * panePadding(themeTiers.stackedColumns);
export const wideThemeWidth = themeTiers.wideColumns + 2 * panePadding(themeTiers.wideColumns);

function view(width: number, height: number) {
  const current = safeText(activeTheme() ?? 'Live palette');
  const shipped = listThemes(activeThemeFamily()).filter(theme => theme.source === 'shipped');
  const themes = [...new Set([current, ...shipped.map(theme => theme.name)])]
    .map(name => ({name, source: 'shipped' as const}));
  return themeLayout({themes, current, view: {selected: 0, scroll: 0, sampleScroll: 0}, width, height, y: 0,
    focused: false, saving: false, error: ''});
}

function Line({row}: {row: readonly Seg[]}) {
  return <Text wrap="truncate">{row.map((s, i) => <Text key={i} color={s.color} bold={!!s.bold}
    italic={!!s.italic} underline={!!s.underline} {...(s.bg ? {backgroundColor: s.bg} : {})}>{s.text}</Text>)}</Text>;
}

type TabProps = Omit<CompositionProps, 'height'> & {sizes: readonly number[]};

export function ViewportTabs({sizes, width, state, x, y, accent, focus, onPick}: TabProps) {
  const focused = focus === 'width';
  const pad = panePadding(width), room = width - 2 * pad;
  const pointer = usePointer();
  const compact = room < 40;
  const title = compact ? 'Width ' : 'Width  ';
  const gap = compact ? ' ' : '   ';
  const choices = labels.map((label, i) => (i === state ? '●' : '○') + (compact ? '' : ' ') + label);
  const numbered = choices.map((label, i) => label + ' ' + sizes[i]);
  const fits = (items: string[]) => displayWidth(title + items.join(gap) + '  Enter') <= room;
  const shown = fits(numbered) ? numbered : fits(choices) ? choices : ['‹ ' + labels[state] + ' ›'];
  let at = x + pad + displayWidth(title);
  const options = shown.map((text, i) => {
    const region = {x0: at, x1: at + displayWidth(text), y};
    at = region.x1 + displayWidth(gap);
    const active = shown.length > 1 && i === state;
    const look = hoverStyle(active || inRegion(pointer, region), accent, {color: palette.fg});
    return {text, region, look};
  });
  const end = options.at(-1)!.region.x1 + 2;
  const hints = focus === 'tabs' ? ['Click a size'] : focused ? ['←→ Width · Enter to cycle', '←→ · Enter', 'Enter'] :
    ['Click a size or press Enter to cycle', 'Enter to cycle', 'Enter'];
  const hint = hints.find(text => end + displayWidth(text) <= x + width - pad);
  const action = hint && {x0: end, x1: end + displayWidth(hint), y};
  const next = (by: number) => onPick((state + by + labels.length) % labels.length);
  useMouse(event => {
    if (event.action !== 'press' || event.button !== 0) return;
    if (action && inRegion(event, action)) return next(1);
    const hit = options.findIndex(option => inRegion(event, option.region));
    if (hit < 0) return;
    if (shown.length === 1) return next(event.x === options[0]!.region.x0 ? -1 : 1);
    onPick(hit);
  });
  const lead = focused && pad >= 2 ? '❯ ' : '';
  return <Box height={1} paddingLeft={pad - lead.length}><Text wrap="truncate"><Text bold color={focused ? accent : palette.strong}>{lead}{title}</Text>
    {options.map(({text, look}, i) => <Text key={i} {...look}>{i ? gap : ''}<Text underline={focused && (i === state || shown.length === 1)}>{text}</Text></Text>)}
    {action && <Text {...hoverStyle(inRegion(pointer, action), accent, {color: palette.muted})}>  {hint}</Text>}
  </Text></Box>;
}

export function PreviewRule({width}: {width: number}) {
  const row = ruleRow({width, color: palette.line, title: [{text: 'Read-only preview', color: palette.muted}]});
  return <Line row={row.segments}/>;
}

/** Only the viewport changes. The specimen never owns keyboard focus or writes a preference. */
export function Composition(props: CompositionProps) {
  const {width, height, state} = props;
  if (height < 1 || width < 1) return null;
  const sizes = [width, Math.min(width, stacked), Math.min(width, stacked - 1)];
  const span = sizes[state]!;
  const plan = view(span, Math.max(4, height));
  const pad = panePadding(span), room = span - 2 * pad;
  const mode = plan.mode === 'list' ? 'List only' : plan.mode === 'wide' ? 'Side by side' : 'Stacked';
  const detail = span < stacked ? 'Preview hidden below ' + stacked + ' cols.' : plan.mode === 'list' ? 'Too short for a preview.'
    : plan.mode === 'stacked' ? 'Preview below the theme list.' : 'Preview beside the theme list.';
  const size = span + '×' + height + ' · ' + mode;
  const caption = size + ' · ' + detail;
  const summary = width < stacked ? size + ' · Window limit' : displayWidth(caption) <= room ? caption : size;
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    {height >= 2 && <ViewportTabs {...props} sizes={sizes}/>}
    <Box>
      <Box width={span} height={Math.max(1, height - 1)} flexDirection="column" overflow="hidden">
        {height >= 4 && <Box paddingLeft={pad} height={1}><PreviewRule width={room}/></Box>}
        {height >= 3 && <Box paddingLeft={pad} height={1}><Text color={palette.muted}>{clipEllipsis(summary, room)}</Text></Box>}
        {plan.rows.map((row, i) => <Line key={i} row={row}/>)}
      </Box>
      {span < width && <Text color={palette.line}>{Array.from({length: height - 1}, () => '│').join('\n')}</Text>}
    </Box>
  </Box>;
}
