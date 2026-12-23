import {useEffect, useMemo, useRef, useState, type ReactElement} from 'react';
import {Box, Text, useInput} from 'ink';
import type {CommandTab, ProviderRow} from '../../runtime/command-surface.js';
import {SELECT_BLANK, SELECT_LEAD} from '../appearance/selection.js';
import {pageGround} from '../appearance/page-ground.js';
import {palette} from '../appearance/theme.js';
import {footerParts, hitFooter, PanelFrame, planPanelFrame, TabDividerRule} from '../components/panel-frame.js';
import {overflows, SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {compactTabStep, tabRow, tabRowLights} from '../components/tab-row.js';
import {inRegion, useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {indicator, providerActions, providerDetails, wrap} from './providers-layout.js';

interface Props {
  tab: CommandTab; width: number; height: number; y?: number; motion?: boolean; onClose(): void; onCloseSettings?(): void;
  onAction?(tab: string, action: string): void;
  confirm?: {tabId: string; action: string; prompt: string} | undefined;
  saving?: boolean; error?: string; notice?: string;
  login?: ((height: number, y: number) => ReactElement) | undefined;
}
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
type Zone = 'tabs' | 'actions' | 'models';
const modelId = (model: ProviderRow['models'][number]) => model.id ?? model.name;

export function ProvidersPanel({tab, width, height, y = 0, motion = true, onClose, onCloseSettings, onAction, confirm, error, notice, saving, login}: Props) {
  const accent = useAccent(), pointer = usePointer();
  const providers = useMemo(() => tab.rows?.filter((row): row is ProviderRow => row.kind === 'provider') ?? [], [tab.rows]);
  const current = providers.find(p => p.current);
  // null is Connect. Keep the name, not the array position, through refresh and login.
  const [name, select] = useState<string | null>(current?.name ?? providers[0]?.name ?? null);
  const hasTabs = providers.length > 0;
  const [area, focus] = useState<Zone>('tabs'), [action, point] = useState(''), [model, pick] = useState('');
  const zone = hasTabs ? area : 'actions';
  const [offset, scroll] = useState(0);
  const show = (target?: ProviderRow, next: Zone = 'tabs') => {
    select(target?.name ?? null); focus(next); point(''); pick(''); scroll(0);
  };
  const previous = useRef(providers);
  useEffect(() => {
    const added = providers.find(p => !previous.current.some(old => old.name === p.name));
    previous.current = providers;
    if (added) show(added);
    else if (name !== null && !providers.some(p => p.name === name)) show(current ?? providers[0]);
  }, [providers, name, current]);
  const p = providers.find(item => item.name === name), models = p?.models ?? [];
  const openingConnect = useRef(false);
  const active = p && !(login && openingConnect.current) ? providers.indexOf(p) : providers.length;
  const actions = providerActions(p), button = Math.max(0, actions.findIndex(a => a.id === action));
  const selected = Math.max(0, models.findIndex(m => model ? modelId(m) === model : m.current));
  const locked = saving || !!login || height <= 0;
  const cancel = () => onAction?.(tab.id, 'cancel_confirm');
  const back = () => confirm ? cancel() : hasTabs && zone !== 'tabs' ? focus('tabs') : onClose();
  const feedback = error || notice;
  const contextFooter = confirm ? '' : feedback || (zone === 'models' ? 'Enter uses the selected model for new requests.' : 'Browsing tabs never changes the model in use.');
  const frame = {width, height, top: y, tabDivider: true, tabs: hasTabs, contextFooter,
    onClose: () => {if (!locked) (confirm ? cancel : onCloseSettings ?? onClose)();},
    ...(onCloseSettings && !confirm ? {onBack: () => {if (!locked) onClose();}, backLabel: 'Settings'} : {})};
  const {titleWidth, padding, columns, bodyHeight, bodyY, context} = planPanelFrame(frame);
  const top = y + bodyY, inline = !!feedback && !context && !confirm, page = Math.max(1, bodyHeight - Number(inline));
  const lines = useMemo(() => {
    const layout = (w: number) => providerDetails(p, w, accent, page >= 18);
    const full = layout(columns);
    return overflows(page, full.length) ? layout(columns - SCROLL_BAR_COLS) : full;
  }, [p, page, columns, accent]);
  const rowFor = (index: number) => lines.findIndex(line => line.model === index);
  const anchor = zone === 'models' ? rowFor(selected) : lines.findIndex(line => line.buttons?.some(b => b.index === button));
  const max = lines.length - page;
  const end = zone === 'models' ? Math.min(anchor + page, rowFor(selected + 1) < 0 ? lines.length : rowFor(selected + 1)) : anchor + 1;
  const at = zone === 'tabs' ? 0 : clamp(Math.min(anchor, Math.max(offset, end - page)), max);
  const bar = scrollThumb({rows: page, total: lines.length, offset: at});
  const visible = lines.slice(at, at + page);
  const hits = visible.flatMap((line, i) => line.buttons?.map(b => ({...b, region: {y: top + i, x0: padding + b.x, x1: padding + b.x + 2 + displayWidth(b.text)}})) ?? []);
  const step = (delta: number, cycle = true) => {
    const next = active + delta;
    if (!hasTabs || !cycle && (next < 0 || next > providers.length)) return;
    show(providers[(next + providers.length + 1) % (providers.length + 1)]);
  };
  const buttonRows = lines.flatMap(line => line.buttons ? [line.buttons] : []);
  const row = buttonRows.findIndex(buttons => buttons.some(b => b.index === button));
  const enterModels = (index: number) => {
    const item = models[index];
    if (item) {focus('models'); pick(modelId(item)); scroll(at);}
  };
  const run = (i: number) => {
    const id = actions[i]!.id;
    openingConnect.current = !p;
    if (p && id !== 'key' && id !== 'login') {focus('actions'); point(id); scroll(0);}
    onAction?.(tab.id, p ? id + ':' + p.name : 'connect');
  };
  const connect = () => {openingConnect.current = true; onAction?.(tab.id, 'connect');};
  const enter = () => {
    if (confirm) onAction?.(confirm.tabId, confirm.action);
    else if (zone === 'tabs') focus('actions');
    else if (!p) connect();
    else if (zone === 'actions') run(button);
    else if (models[selected] && !models[selected].current) onAction?.(tab.id, 'use:' + p.name + ':' + modelId(models[selected]));
  };
  const move = (delta: number) => {
    if (!models.length) return;
    if (selected === 0 && delta < 0 && zone === 'models') {focus('actions'); scroll(0); return;}
    enterModels(clamp((zone === 'models' ? selected : -1) + delta, models.length - 1));
  };
  useInput((input, key) => {
    if (locked || key.ctrl || key.meta || key.eventType === 'release') return;
    const letter = input.toLowerCase();
    if (key.eventType === 'repeat' && (confirm || key.return || ['c', 't', 'r', 'k', 'l', 'x'].includes(letter))) return;
    if (key.escape) return back();
    if (confirm) {
      if (key.return || letter === 'y') enter();
      else if (letter === 'n') cancel();
      return;
    }
    if (key.tab || letter === '[' || letter === ']') return step(key.shift || letter === '[' ? -1 : 1);
    if (/^[1-9]$/.test(letter) && Number(letter) <= providers.length + 1) return show(providers[Number(letter) - 1]);
    if (key.return) return enter();
    if (letter === 'c') return connect();
    const delta = key.leftArrow || letter === 'a' ? -1 : key.rightArrow || letter === 'd' ? 1 : 0;
    if (delta) {
      if (zone === 'tabs') step(delta, false);
      else if (zone === 'actions' && buttonRows[row]?.some(b => b.index === button + delta)) point(actions[button + delta]!.id);
      return;
    }
    const vertical = key.upArrow || letter === 'w' ? -1 : key.downArrow || letter === 's' ? 1 : 0;
    if (vertical) {
      if (zone === 'tabs') {if (vertical > 0) focus('actions'); return;}
      if (zone === 'models') return move(vertical);
      const adjacent = buttonRows[row + vertical];
      if (adjacent) {
        const x = buttonRows[row]!.find(b => b.index === button)!.x;
        const nearest = adjacent.reduce((a, b) => Math.abs(a.x - x) <= Math.abs(b.x - x) ? a : b);
        point(actions[nearest.index]!.id);
      } else if (vertical < 0 && hasTabs) focus('tabs');
      else if (vertical > 0) enterModels(0);
      return;
    }
    if (!p) return;
    if (letter === 'm') return enterModels(selected);
    if (key.pageUp || key.pageDown) return move((key.pageUp ? -1 : 1) * page);
    const i = actions.findIndex(a => a.label[0] === letter);
    if (i >= 0) run(i);
  });
  const esc = {label: 'Esc ' + (!hasTabs || zone === 'tabs' ? onCloseSettings ? 'Settings' : 'Close' : 'Tabs'), run: back};
  const foot = confirm ? [{label: 'Enter Confirm', run: enter}, {label: 'Esc Cancel', run: cancel}]
    : !p ? [zone === 'tabs' ? {label: '↓ Actions', run: enter} : {label: 'Enter Connect', run: connect}, esc]
    : zone === 'tabs' ? [{label: '↓ Actions', run: enter}, ...(models.length ? [{label: 'm Models', run: () => enterModels(selected)}] : []), {label: 'c Connect', run: connect}, esc]
    : [{label: 'Enter ' + (zone === 'actions' ? actions[button]!.label.slice(2) : 'Use for Logox'), run: enter}, esc];
  const hints = zone === 'tabs' ? '←→ Browse' : zone === 'actions' ? !p ? '' : buttonRows.length > 1 ? '←→ ↑↓ Actions' : models.length ? '←→ Action · ↓ Models' : '←→ Action' : '↑↓ Model';
  const labelsInFooter = foot.map(a => a.label);
  if (!confirm) {
    if (hints && displayWidth([hints, ...labelsInFooter].join(' · ')) <= columns) labelsInFooter.unshift(hints);
    if (hasTabs && displayWidth([...labelsInFooter, '[ ] Provider'].join(' · ')) <= columns) labelsInFooter.splice(-1, 0, '[ ] Provider');
    while (labelsInFooter.length > 2 && displayWidth(labelsInFooter.join(' · ')) > columns) labelsInFooter.splice(-2, 1);
  }
  const footer = labelsInFooter.join(' · ');
  const parts = footerParts(footer, foot, width, y, height, false, frame);
  const tabs = [...providers.map((item, i) => ({id: String(i), label: indicator(item).text + ' ' + item.name})), {id: String(providers.length), label: '+ Connect'}];
  const strip = tabRow({tabs, focused: zone === 'tabs' && !locked && !confirm, active: String(active), windowColor: accent, width: columns, y: y + 1, x0: padding, pointer: locked || confirm ? null : pointer});
  const title = confirm ? 'Confirm logout' : 'Providers';
  const right = width - padding - 2, available = titleWidth - title.length - 2;
  const links: {item: ProviderRow; text: string; region: {x0: number; x1: number; y: number}}[] = [];
  if (!confirm && !login) {
    const link = (item: ProviderRow, text: string) => {
      const x1 = links.length ? links[0]!.region.x0 - 4 : right, x0 = x1 - displayWidth(text);
      if (text && x0 >= right - available) links.unshift({item, text, region: {x0, x1, y}});
    };
    if (current) {
      const full = 'In use ' + current.name + (current.currentModel ? ' / ' + current.currentModel : '');
      link(current, displayWidth(full) <= available ? full : current.currentModel ?? '');
    }
    for (const item of providers) if (item !== p && item.state === 'error') link(item, '! ' + item.name + ' failed');
  }
  const hot = links.find(l => inRegion(pointer, l.region));
  const over = hot && !strip.narrow ? strip.regions[providers.indexOf(hot.item)]?.region : undefined;
  const lights = tabRowLights(over && hot?.item !== p ? {...strip, hoveredSpan: {x0: over.x0 - padding + 2, x1: over.x1 - padding - 2}} : strip);
  useMouse(event => {
    if (locked || event.x < 0 || event.x >= width) return;
    const click = event.action === 'press' && event.button === 0;
    if (click && hitFooter(parts, event)) return hitFooter(parts, event)?.run?.();
    if (confirm) return;
    const wheel = event.action === 'wheel_down' ? 1 : event.action === 'wheel_up' ? -1 : 0;
    if (hasTabs && wheel && event.y === y + 1) return step(wheel);
    if (click) {
      const link = links.find(l => inRegion(event, l.region));
      if (link) return show(link.item, link.item.current && link.item.models.length ? 'models' : 'actions');
      const tabHit = strip.regions.find(t => inRegion(event, t.region));
      if (hasTabs && tabHit) return strip.narrow ? step(compactTabStep(tabHit, event.x)) : show(providers[Number(tabHit.id)]);
    }
    if (event.y < top || event.y >= top + page) return;
    if (wheel) return move(wheel);
    if (!click) return;
    const hit = hits.find(b => inRegion(event, b.region));
    if (hit) return run(hit.index);
    const index = visible[event.y - top]?.model;
    if (index !== undefined) enterModels(index);
  });
  if (height <= 0) return null;
  const header = <Text wrap="truncate"><Text bold color={accent}>{title}</Text>{links.map((l, i) => <Text key={i} color={l === hot ? accent : l.item.state === 'error' ? palette.error : palette.strong} underline={l === hot}>
    {' '.repeat(i ? 4 : l.region.x0 - right + titleWidth - title.length) + l.text}</Text>)}</Text>;
  const labels = <Text wrap="truncate">{strip.segments.map((part, i) => {
    const item = strip.narrow ? i === 0 ? p : undefined : i % 3 === 1 ? providers[Math.floor(i / 3)] : undefined;
    return <Text key={i} color={part.color} bold={!!part.bold}>{item && part.text.startsWith(indicator(item).text)
      ? <><Text color={indicator(item).color}>{part.text[0]}</Text>{part.text.slice(1)}</> : part.text}</Text>;
  })}</Text>;
  if (login) return <Box width={width} height={height} flexDirection="column" overflow="hidden" {...pageGround()()}>
    <Box height={1} paddingX={padding}>{header}</Box><Box height={1} paddingX={padding}>{labels}</Box>
    <TabDividerRule columns={columns} color={accent} lights={lights} motion={motion} padding={padding}/>
    {login(Math.max(0, height - 3), y + 3)}
  </Box>;
  return <PanelFrame {...frame} title={title} header={header} tabs={hasTabs ? labels : null} tabLights={hasTabs ? lights : []} motion={motion} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {confirm ? wrap(confirm.prompt, columns).map((text, i) => <Text key={i} color={palette.warning}>{text}</Text>) : <>
      {visible.map((line, i) => {
        const selectedRow = line.model !== undefined && zone === 'models' && line.model === selected;
        const hovered = line.model !== undefined && pointer?.y === top + i;
        const lead = selectedRow && at + i === anchor ? SELECT_LEAD : line.current ? '◆ ' : SELECT_BLANK;
        const content = line.model === undefined ? line.text : lead + line.text.slice(2);
        const prefix = line.prefix?.length ?? 0, end = content.length - (line.suffix?.length ?? 0);
        const used = line.buttons?.reduce((n, b) => n + 2 + displayWidth(b.text), 0) ?? displayWidth(content);
        return <Text key={i} color={selectedRow || hovered ? accent : line.color} bold={(!!line.bold && !line.prefix && !line.suffix) || selectedRow || hovered} wrap="truncate">
          {line.buttons?.map(b => {
            const activeButton = zone === 'actions' && button === b.index;
            const overButton = hits.some(h => h.index === b.index && inRegion(pointer, h.region));
            return <Text key={b.index} bold={activeButton || overButton} underline={activeButton || overButton} color={activeButton || overButton ? accent : palette.fg}>
              {(activeButton ? '▸ ' : SELECT_BLANK) + b.text}</Text>;
          }) ?? (selectedRow || hovered || !line.prefix && !line.suffix ? content || ' ' : <>
            {line.prefix && <Text color={line.prefix.color} bold={!!line.current}>{content.slice(0, prefix)}</Text>}
            <Text bold={!!line.bold && !line.current}>{content.slice(prefix, end)}</Text>
            {line.suffix && <Text color={line.suffix.color}>{content.slice(end)}</Text>}
          </>)}
          {bar[i] && <Text color={bar[i].color}>{' '.repeat(Math.max(0, columns - SCROLL_BAR_COLS - Math.max(1, used))) + bar[i].text}</Text>}
        </Text>;
      })}
      {inline && <Text color={error ? palette.error : palette.muted}>{clipEllipsis(feedback, columns)}</Text>}
    </>}
  </PanelFrame>;
}
