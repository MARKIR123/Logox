import {useEffect, useState} from 'react';
import {compositions, galleryPath, galleryPosition, galleryTabs, widths} from '../../commands/gallery.js';
import {Box, Text, useInput} from 'ink';
import {activeTheme, activeThemeFamily, palette, themeColorKeys} from '../../config/theme-palette.js';
import {defaultTheme, themeFamilyLabel} from '../../config/theme-presets.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import {selectionLook} from '../appearance/selection.js';
import {PanelFrame, planPanelFrame, footerParts, hitFooter, panePadding} from '../components/panel-frame.js';
import {ruleRow} from '../components/rule-row.js';
import {planSplitPane} from '../components/split-pane.js';
import {tabRow, tabRowLights, compactTabStep, tabNavigation} from '../components/tab-row.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {sampleRows} from '../panels/theme-sample.js';
import {retroSampleLines} from '../retro/sample.js';
import {inRegion, useAccent, usePointer, useMouse, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {Colors, colorPages, MotionSample, motions} from './foundations.js';
import {markItems, MarkSample} from './marks.js';
import {Specimen, cardSample, specimenHeight, specimens} from './specimens.js';

import {Composition, wideThemeWidth} from './composition.js';
import {CardComposition} from './card-composition.js';
import {nextPattern, Patterns, Practice, type PracticeOutcome} from './patterns.js';

const tabs = galleryTabs.map(label => ({id: label, label}));
const cycle = (n: number, size: number) => (n + size) % size;
interface Props {
  width: number; height: number; roles: ActorStyles; motion: boolean;
  address: string; onCopy(text: string): boolean;
  onClose(): void; onCompare(axis: 'family' | 'brightness'): void;
}

/** All fixture changes are local. Only the reversible palette preview reaches the host. */
export function Gallery({width, height, roles, motion, address, onCopy, onClose, onCompare}: Props) {
  const [start] = useState(() => galleryPosition(address)!);
  const [section, setSection] = useState(start.section);
  const [index, setIndex] = useState(start.index);
  const [variant, setVariant] = useState(start.variant);
  const [focus, setFocus] = useState<'tabs' | 'sample' | 'control'>('sample');
  const [positions, remember] = useState<Record<number, {index: number; variant: number}>>({});
  const [practice, setPractice] = useState(false);
  const [result, setResult] = useState<PracticeOutcome>();
  const [copied, setCopied] = useState('');
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const [paused, setPaused] = useState(false);
  const accent = useAccent(), pointer = usePointer();
  const id = tabs[section]!.id;
  const patterns = id === 'Patterns', composition = id === 'Composition';
  const atTabs = focus === 'tabs', control = focus === 'control';
  const atWidth = composition && control;
  const list = id === 'Components' ? specimens : id === 'Marks' ? markItems : id === 'Motion' ? motions : [];
  const item = list[index];
  const padding = panePadding(width), columns = Math.max(1, width - padding * 2);
  const strip = tabRow({tabs, active: id, focused: atTabs, windowColor: accent, width: columns, x0: padding, y: 1, pointer});
  const family = activeThemeFamily();
  const theme = safeText(activeTheme() ?? defaultTheme(family));
  const style = themeFamilyLabel(family);
  const appearance = style + ' / ' + theme;
  const spare = columns - strip.segments.reduce((n, seg) => n + displayWidth(seg.text), 0) - 1;
  const compact = strip.narrow && spare > 3;
  const badge = compact ? displayWidth(appearance) < spare ? appearance : clipEllipsis(style[0] + '/' + theme, spare) : '';
  const tabLine = <Text wrap="truncate">{strip.segments.map((s, i) =>
    <Text key={i} bold={!!s.bold} color={s.color}>{s.text}</Text>)}
    {!!badge && <Text color={palette.muted}>{' '.repeat(spare + 1 - displayWidth(badge))}{badge}</Text>}</Text>;
  const frame = {width, height, onClose, tabs: tabLine, tabDivider: true};
  const {bodyY, bodyHeight, titleWidth} = planPanelFrame(frame);
  // Keep Fit wide enough to show the real two-pane page; use a top picker on smaller screens.
  const split = (item || composition) && planSplitPane({columns, rows: bodyHeight, focus: 'left', mode: 'preview', minLeft: 18, maxLeft: 23});
  const railWidth = split && split.divider && split.right ? split.right.x0 : 0;
  const sidebar = composition && width - padding - railWidth < wideThemeWidth ? 0 : railWidth;
  const left = padding + sidebar;
  const space = columns - sidebar;
  const top = bodyHeight >= 12 ? 1 : 0;
  const marks = id === 'Marks';
  const origin = item && ('sources' in item ? item.sources[variant % item.states.length] : 'source' in item ? item.source : item.name === 'Cards' ? 'panels/workbench-grid.ts' : 'components/' + item.modules[0] + '.ts');
  const source = typeof origin === 'object' ? origin[Number(family === 'retro-modern')] : origin;
  const wide = !!item && 'wide' in item;
  const sampleWidth = wide ? space : Math.min(item?.name === 'Cards' ? 142 : 72, space);
  const state = item ? variant % item.states.length : 0;
  const stateName = item?.states[state] ?? '';
  const hint = item && bodyHeight >= 10 ? wrapCells('hints' in item ? item.hints[state]! : item.hint, Math.min(space, 82), {trim: true}).slice(0, 3) : [];
  const spacer = bodyHeight >= 14 ? 1 : 0;
  const showSource = bodyHeight >= 9 && !!source && displayWidth(source) <= space;
  const available = Math.max(1, bodyHeight - top - 1 - spacer * 2 - hint.length - Number(showSource));
  const capacity = Math.min(available, item && (marks || item.name === 'Cards' || 'tall' in item) ? 14 : 10);
  const sampleY = bodyY + top + 1 + spacer;
  const cards = item?.name === 'Cards' ? cardSample({name: item.name, width: sampleWidth, height: capacity, state, accent},
    pointer && {x: pointer.x - left, y: pointer.y - sampleY}) : undefined;
  const sampleHeight = !item ? available : cards ? cards.lines.length : id === 'Motion'
    ? Math.min(capacity, item.name === 'Activity' ? Math.max(1, Object.keys(roles).length) : item.name === 'Spinners' ? 4 : item.name === 'Working' ? 6 : item.name === 'Recall' ? 3 : 2)
    : marks ? Math.min(capacity, item.states.length)
    : specimenHeight({width: sampleWidth, height: capacity, name: item.name, state, accent});
  const bodyWidth = Math.min(108, columns - 1);
  const timeline = id === 'Timeline' ? (family === 'retro-modern' ? retroSampleLines : sampleRows)(Math.max(1, bodyWidth)) : [];
  const grid = colorPages(columns, sampleHeight);
  const colors = id === 'Colors';
  const pageSize = colors ? grid.size : Math.max(1, sampleHeight);
  const count = Math.max(1, Math.ceil((colors ? themeColorKeys.length : timeline.length) / pageSize));
  const page = Math.min(count - 1, Math.floor(index / pageSize));
  const offset = page * pageSize;
  const path = galleryPath(section, id === 'Timeline' ? offset : index, item ? state : variant);
  const copy = () => {if (onCopy('/gallery ' + path)) setCopied(path);};
  const title = 'Design System';
  const meta = [...(compact ? [] : [appearance]), ...(!motion || paused ? ['Static'] : []), width + '×' + height];
  const sep = displayWidth([title, path, ...meta].join('  ·  ')) <= titleWidth ? '  ·  ' : ' · ';
  const prefix = displayWidth([title, path, ...(compact ? [] : [appearance])].join(sep)) <= titleWidth ? title + sep : '';
  const shown = clipEllipsis(path, titleWidth - prefix.length);
  const link = {x0: padding + prefix.length, x1: padding + prefix.length + displayWidth(shown), y: 0};
  while (meta.length && displayWidth([prefix + shown, ...meta].join(sep)) > titleWidth) meta.pop();
  const header = <Text wrap="truncate" color={accent}><Text bold>{prefix}</Text>
    <Text underline={inRegion(pointer, link)} color={copied === path ? palette.success : accent}>{shown}</Text>
    {!!meta.length && <Text color={palette.muted}>{sep}{meta.join(sep)}</Text>}</Text>;
  const select = (next: number, preset = 0) => {setIndex(next); setVariant(preset); setResult(undefined);};
  const inline = composition && !sidebar;
  const switchTab = (target: number) => {
    if (!tabs[target]) return;
    setFocus('tabs');
    if (target === section) return;
    remember(previous => ({...previous, [section]: {index, variant}}));
    setSection(target);
    select(positions[target]?.index ?? 0, positions[target]?.variant ?? 0);
  };
  const focusSample = () => setFocus('sample');
  const focusControl = () => setFocus('control');
  const pickControl = (i: number) => {focusControl(); setVariant(i);};
  const pickSample = (i: number, preset = 0) => {focusSample(); select(i, preset);};
  const advance = (by: number) => {
    if (patterns) {
      const row = nextPattern(index, variant, by);
      if (row.index !== index || row.variant !== variant) pickSample(row.index, row.variant);
    } else if (composition || item) {
      if ((composition ? compositions : list)[index + by]) pickSample(index + by, composition ? variant : 0);
    } else if (page + by >= 0 && page + by < count) pickSample((page + by) * pageSize);
  };
  const resize = (by: number) => setVariant(v => cycle(v + by, widths.length));
  const first = patterns ? !index && !variant : colors ? (index - offset) % grid.rows === 0 : item || composition ? !index : !page;
  const atTop = control ? marks ? !state : (composition ? !inline : patterns ? columns >= 84 : !cards || state < cards.columns) : inline || first;
  // Movement enters the next visible zone without changing a value. Local controls
  // own their axis; only a focused strip gets to change pages with arrows.
  const move = (dx: number, dy: number) => {
    const route = tabNavigation({upArrow: dy < 0, downArrow: dy > 0, leftArrow: dx < 0, rightArrow: dx > 0}, atTabs, atTop);
    if (route === 'tabs') return setFocus('tabs');
    if (route === 'body') return focusSample();
    if (route) return switchTab(section + dx);
    if (control) {
      if (dy < 0 && (inline || patterns)) return focusSample();
      if (cards) {
        const target = cards.move(dx ? dx < 0 ? 'left' : 'right' : dy < 0 ? 'up' : 'down');
        if (dx < 0 && state % cards.columns === 0) return focusSample();
        if (target.selected !== state) pickControl(target.selected);
        return;
      }
      if (marks && dy) {if (item?.states[state + dy]) pickControl(state + dy); return;}
      if (dx < 0 && !inline && (marks || !variant || patterns)) return focusSample();
      if (dx && (composition ? widths : item?.states)?.[variant + dx]) pickControl(variant + dx);
      return;
    }
    if (colors) {
      const local = index - offset;
      const dest = index + dx * grid.rows + dy;
      if (dx && (dest < offset || dest >= offset + grid.size)) return;
      if (dy > 0 && local % grid.rows === grid.rows - 1) {
        const below = offset + pageSize + local - grid.rows + 1;
        if (below < themeColorKeys.length) pickSample(below);
      } else if (themeColorKeys[dest]) pickSample(dest);
      return;
    }
    if (inline ? dy > 0 : dx > 0 && (item || patterns || composition)) return focusControl();
    const step = inline ? dx : dy;
    if (step) advance(step);
  };
  const change = () => {
    if (atTabs) return focusSample();
    if (patterns) return setPractice(true);
    if (composition) return resize(1);
    if (item) return setVariant(v => cycle(v + 1, item.states.length));
    if (colors) return select(cycle(index + 1, themeColorKeys.length));
    advance(1);
  };
  const pause = () => setPaused(v => !v);
  const tab = () => switchTab(cycle(section + 1, tabs.length));
  const next = () => advance(1);
  const short = columns < 82;
  const tiny = columns < 45;
  const bodyName = colors ? 'Colors' : patterns ? 'Exercise' : item || composition ? 'Sample' : 'Page';
  const topHint = atTop ? [{label: '↑ Tabs', run: () => setFocus('tabs')}] : [];
  const navigation = atTabs ? [
    {label: '←→ Tab', run: tab}, {label: '↓ ' + bodyName, run: focusSample},
  ] : control ? [
    ...(!patterns ? [{label: cards ? 'Arrows Card' : marks ? '↑↓ Mark' : atWidth ? '←→ Width' : '←→ State', run: change}] : []),
    {label: 'Esc ' + bodyName, run: focusSample}, ...topHint,
  ] : [
    {label: (inline ? '←→ ' : colors ? 'Arrows ' : '↑↓ ') + bodyName, run: next},
    ...(item || composition || patterns ? [{label: (inline ? '↓ ' : '→ ') + (composition ? 'Width' : patterns ? 'Try' : marks ? 'Mark' : 'State'), run: focusControl}] : []),
    ...topHint,
  ];
  const controls = [
    ...navigation,
    ...(!atTabs && patterns ? [{label: 'Enter Try', run: change}] : []),
    ...(!atTabs && !tiny && (item || colors) ? [{label: short ? 'Enter' : colors ? 'Enter Token' : marks ? 'Enter Mark' : 'Enter State', run: change}] : []),
    {label: tiny ? 'f' : 'f Style', run: () => onCompare('family')},
    {label: tiny ? 't' : 't Theme', run: () => onCompare('brightness')},
    ...(motion ? [{label: tiny ? 'm' : short ? (paused ? 'm Play' : 'm Stop') : paused ? 'm Resume' : 'm Pause', run: pause}] : []),
    {label: copied === path ? 'Copied' : tiny ? 'c' : short ? 'c Copy' : 'c Copy link', run: copy},
    ...(!control ? [{label: short ? 'Esc' : 'Esc Close', run: onClose}] : []),
  ];
  const join = short ? ' ' : ' · ';
  const labels: string[] = [];
  for (const {label} of controls) if (displayWidth([...labels, label].join(join)) <= columns) labels.push(label);
  const footer = labels.join(join);
  const parts = footerParts(footer, controls.filter(c => labels.includes(c.label)), width, 0, height, false, frame);
  const targets: {region: Region; run: () => void}[] = [{region: link, run: copy}];
  const sampleTop = bodyY + top;
  const picker = composition ? compositions : list;
  const choices = picker.map((entry, i) => {
    const name = composition && !i && (!inline || columns >= 39) ? 'Theme page' : entry.name;
    return {name, i};
  });
  let cursor = padding + 4;
  const menu = (inline || sidebar) && choices.map(({name, i}) => {
    const x0 = inline ? cursor : padding;
    const x1 = inline ? x0 + displayWidth(name) + 2 : left - 2;
    cursor = x1 + 2;
    const region = {x0, x1, y: inline ? bodyY : sampleTop + i * 2};
    targets.push({region, run: () => {focusSample(); select(i, composition ? variant : 0);}});
    const inactive = focus !== 'sample' && i === index;
    const look = selectionLook({selected: i === index && !inactive, hovered: inRegion(pointer, region), windowColor: accent,
      rest: inactive ? {color: palette.strong, bold: true} : {}});
    return <Box key={name} height={inline ? 1 : 2} marginRight={inline ? 2 : 0}><Text color={look.color} bold={look.bold}>{inactive ? '• ' : look.lead}{name}</Text></Box>;
  });
  const rail = !!sidebar && <Box width={sidebar}><Box width={sidebar - 2} flexDirection="column">{menu}</Box>
    <Text color={palette.line}>{Array.from({length: bodyHeight - top}, () => '│').join('\n')}</Text></Box>;
  const counter = item ? `${index + 1}/${list.length}` : `${page + 1}/${count}`;
  const right = item ? stateName + '  ›' : count > 1 ? counter + '  ›' : counter;
  const numbered = item && item.name + ' · ' + counter;
  const label = item ? (!sidebar && numbered && displayWidth(numbered + right) + 11 <= space ? numbered : item.name)
    : colors ? themeColorKeys.length + ' colors' : 'Sample session';
  const localFocus = !sidebar && focus === 'sample' && !colors;
  const heading = ruleRow({width: space, color: palette.line,
    title: [{text: (localFocus ? '❯ ' : '') + label, color: localFocus ? accent : palette.strong, bold: true}],
    right: [{text: (control ? '❯ ' : '') + right, color: accent, bold: control}]});
  const rightHit = heading.rightRange;
  if (!composition && rightHit) targets.push({region: {x0: left + rightHit.x0, x1: left + rightHit.x1, y: sampleTop}, run: item ? () => pickControl(cycle(state + 1, item.states.length)) : next});
  if (!composition && !sidebar) targets.push({region: {x0: left + 4, x1: left + 4 + displayWidth(label), y: sampleTop}, run: next});
  const compare = item && !cards && !wide && id === 'Components' && available >= sampleHeight + 2 + Math.min(9, sampleHeight) && space >= 58;
  const tileWidth = compare ? Math.min(40, Math.floor((space + 2) / item.states.length) - 2) : 0;
  const tileY = sampleTop + 1 + spacer * 2 + sampleHeight + hint.length + Number(showSource) + 1;
  const tiles = compare && tileWidth >= 15 && item.states.map((label, i) => {
    const x0 = left + i * (tileWidth + 2);
    const region = {x0, x1: x0 + tileWidth, y: tileY};
    const rows = Math.min(9, bodyY + bodyHeight - tileY - 1);
    const drawn = specimenHeight({name: item.name, state: i, width: tileWidth, height: rows, accent});
    for (let n = 0; n <= drawn; n++) targets.push({region: {...region, y: tileY + n}, run: () => pickControl(i)});
    const look = selectionLook({selected: control && state === i, hovered: inRegion(pointer, region), windowColor: accent});
    return <Box key={label} width={tileWidth} flexDirection="column" marginRight={2}>
      <Text wrap="truncate" color={look.color} bold={look.bold}>{look.lead}{label}</Text>
      <Specimen width={tileWidth} height={rows} state={i} name={item.name} accent={accent}/>
    </Box>;
  });
  useInput((input, key) => {
    if (practice || key.eventType === 'release' || key.ctrl || key.meta) return;
    if (composition && (input === '[' || input === ']')) {
      if (atTabs) focusSample();
      return resize(input === '[' ? -1 : 1);
    }
    if (key.escape) return control ? focusSample() : onClose();
    if (key.tab) return switchTab(cycle(section + (key.shift ? -1 : 1), tabs.length));
    if (key.leftArrow || input === 'a') return move(-1, 0);
    if (key.rightArrow || input === 'd') return move(1, 0);
    if (key.upArrow || input === 'w') return move(0, -1);
    if (key.downArrow || input === 's') return move(0, 1);
    if (key.pageUp || key.pageDown) return advance(key.pageUp ? -1 : 1);
    if (key.return || input === ' ') return change();
    if (input === 'c') return copy();
    if (input === 'f') return onCompare('family');
    if (input === 't') return onCompare('brightness');
    if (input === 'm' && motion) pause();
  });
  useMouse(event => {
    if (practice) return;
    if (event.action === 'wheel_down' || event.action === 'wheel_up') {
      const by = event.action === 'wheel_up' ? -1 : 1;
      if (event.y === 1) return switchTab(section + by);
      if (composition && event.y === bodyY + Number(inline) && (inline || event.x >= left)) {
        return pickControl(Math.max(0, Math.min(variant + by, widths.length - 1)));
      }
      return advance(by);
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const hit = strip.regions.find(r => inRegion(event, r.region));
    if (hit) return switchTab(strip.narrow ? cycle(section + compactTabStep(hit, event.x), tabs.length) : tabs.findIndex(t => t.id === hit.id));
    if (patterns || composition) {
      const picked = targets.find(t => inRegion(event, t.region));
      if (picked) return picked.run();
      return hitFooter(parts, event)?.run?.();
    }
    const x = event.x - left, y = event.y - sampleY;
    const card = cards?.hit(x, y);
    if (card !== undefined) return pickControl(card);
    if (colors && x >= 0 && y >= 0 && y < grid.rows && x < grid.columns * grid.cell) {
      const token = offset + Math.floor(x / grid.cell) * grid.rows + y;
      if (token < themeColorKeys.length) return pickSample(token);
    }
    const target = targets.find(t => inRegion(event, t.region));
    if (target) return target.run();
    hitFooter(parts, event)?.run?.();
  });
  if (practice) return <Practice index={index} variant={variant} width={width} height={height}
    finish={outcome => {setResult(outcome); setPractice(false);}}/>;
  const Layout = index === 0 ? Composition : CardComposition;
  const animated = motion && !paused;
  const thumb = scrollThumb({rows: sampleHeight, total: timeline.length, offset});
  return <PanelFrame {...frame} title={title} header={header} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}
    motion={animated} tabLights={tabRowLights(strip)} bleed={composition}>
    {composition ? <Box width={width} height={bodyHeight} overflow="hidden" flexDirection={inline ? 'column' : 'row'}>
      {inline ? <Box height={1} paddingLeft={padding}><Text color={palette.muted}>←→  </Text>{menu}</Box>
        : <Box paddingLeft={padding} width={left} height={bodyHeight} flexDirection="column" overflow="hidden">
          {!!top && <Text color={focus === 'sample' ? palette.strong : palette.muted} bold>↑↓ Sample</Text>}
          {rail}
        </Box>}
      <Layout width={inline ? width : width - left} height={bodyHeight - Number(inline)} x={inline ? 0 : left}
        y={bodyY + Number(inline)} state={variant} accent={accent} focus={control ? 'width' : focus === 'tabs' ? 'tabs' : 'sample'} onPick={pickControl}/>
    </Box> :
      patterns ? <Patterns width={columns} height={bodyHeight} x={padding} y={bodyY} index={index} variant={variant} result={result} focus={focus} select={pickSample} start={() => {focusControl(); setPractice(true);}}/> :
    <Box width={columns} height={bodyHeight} paddingTop={top} overflow="hidden">
      {rail}
      <Box flexDirection="column" width={space} overflow="hidden">
        <Text wrap="truncate">{heading.segments.map((s, i) => <Text key={i} color={s.color} bold={!!s.bold}>{s.text}</Text>)}</Text>
        <Box height={sampleHeight} flexShrink={0} marginY={spacer} flexDirection="column" overflow="hidden">
          {item ? <Box flexDirection="column" width={sampleWidth}>
            {marks ? <MarkSample {...{width: sampleWidth, height: sampleHeight, name: item.name, state, accent, motion: animated, x: left, y: sampleY, onPick: pickControl}}/> : id === 'Motion' ? <MotionSample {...{width: sampleWidth, height: sampleHeight, roles, name: item.name, state, accent, motion: animated, x: left, y: sampleY, onPick: pickControl}}/>
              : <Specimen lines={cards?.lines} {...{width: sampleWidth, height: sampleHeight, name: item.name, state, accent}}/>}
          </Box> : colors ? <Colors width={columns} height={sampleHeight} offset={offset} {...(!atTabs ? {target: themeColorKeys[index]!} : {})}/> :
            timeline.slice(offset, offset + sampleHeight).map((row, i) => <Text key={i} wrap="truncate">{row.map((s, j) =>
              <Text key={j} color={s.color} bold={!!s.bold} italic={!!s.italic} underline={!!s.underline} {...(s.bg ? {backgroundColor: s.bg} : {})}>{s.text}</Text>)}
              {thumb[i] && <Text color={thumb[i].color}>{thumb[i].text}</Text>}</Text>)}
        </Box>
        {hint.map((line, i) => <Text key={i} color={palette.fg} wrap="truncate">{line}</Text>)}
        {showSource && <Text color={palette.muted} wrap="truncate">{source}</Text>}
        {tiles && <Box marginTop={1}>{tiles}</Box>}
      </Box>
    </Box>}
  </PanelFrame>;
}
