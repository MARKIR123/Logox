import {useMemo, useState} from 'react';
import {Box, Text, useCursor, useInput, usePaste} from 'ink';
import stringWidth from 'string-width';
import type {PickerItem, SessionRow} from '../../runtime/command-surface.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {footerParts, hitFooter, panePadding, PanelFrame} from '../components/panel-frame.js';
import {overflows, SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {tabRow} from '../components/tab-row.js';
import {emptyDraft, erase, graphemes, insert, type Draft} from '../input/editor.js';
import {inRegion, useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {PickerProps} from './picker.js';

const scopes = ['All', 'Open', 'Waiting', 'History'] as const;
type Scope = typeof scopes[number];
const badge = {approval: 'Approval', question: 'Question', running: 'Running', open: 'Open', history: 'Saved', new: 'Ctrl+N'};
const needsInput = (state: SessionRow['state']) => state === 'approval' || state === 'question';
const clean = (text: string) => safeText(text).replace(/\s+/g, ' ').trim();
const pad = (n: number) => String(n).padStart(2, '0');
function timestamp(value?: number) {
  if (value === undefined) return '';
  const d = new Date(value);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function cell(text: string, width: number): string {
  const clipped = clipLine(text, width);
  return clipped + ' '.repeat(Math.max(0, width - stringWidth(clipped)));
}

/** Filtering is local. A waiting session also belongs to Open and All, with one stable identity. */
export function sessionList(items: readonly PickerItem[], scope: Scope, query: string) {
  const counts = {All: 0, Open: 0, Waiting: 0, History: 0};
  const matches: PickerItem[] = [];
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let create: PickerItem | undefined;
  for (const item of items) {
    const state = item.session?.state;
    if (!state) continue;
    if (state === 'new') {create = item; continue;}
    if (terms.length) {
      const text = (item.label + ' ' + item.detail + ' ' + badge[state]).toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
    }
    counts.All++;
    const group = state === 'history' ? 'History' : 'Open';
    counts[group]++;
    if (needsInput(state)) counts.Waiting++;
    if (scope === 'All' || scope === group || scope === 'Waiting' && needsInput(state)) matches.push(item);
  }
  if (scope === 'All' && !terms.length && create) matches.unshift(create);
  return {matches, counts, create};
}

export function SessionPicker({items, current, focus, status, error, width, height, y = 0, notice,
  onSelect, onCancel, onEdit, onDelete}: PickerProps) {
  const [scope, setScope] = useState<Scope>('All');
  const [search, setSearch] = useState(emptyDraft);
  const initial = focus || current;
  const [cursor, setCursor] = useState({id: initial, index: 0});
  const {matches, counts, create} = useMemo(() => sessionList(items, scope, search.text), [items, scope, search.text]);
  const found = matches.findIndex(item => item.id === cursor.id);
  const index = found >= 0 ? found : Math.min(cursor.index, matches.length - 1);
  const selected = matches[index];
  // When a row leaves Waiting, keep its neighbour selected even if it later returns.
  if (status === 'ready' && selected && (cursor.id !== selected.id || cursor.index !== index)) setCursor({id: selected.id, index});
  const accent = useAccent(), pointer = usePointer();
  const padding = panePadding(width), columns = Math.max(1, width - padding * 2);
  const body = Math.max(0, height - 3), showTabs = body >= 3, showSearch = body >= 2, showInfo = body >= 5;
  const showColumns = body >= 7 && columns >= 44;
  const searchY = y + 2 + Number(showTabs), listY = searchY + Number(showSearch) + Number(showColumns);
  const visible = Math.max(1, y + 2 + body - listY - Number(showInfo));
  const start = Math.max(0, Math.min(index - Math.floor(visible / 2), matches.length - visible));
  const tabs = tabRow({tabs: scopes.map(id => ({id, label: id + ' ' + counts[id]})), active: scope, width: columns,
    windowColor: accent, y: y + 2, x0: padding, pointer, gap: 0});
  const ready = status === 'ready';
  const selectAt = (i: number) => {
    const at = Math.max(0, Math.min(i, matches.length - 1));
    if (matches[at]) setCursor({id: matches[at].id, index: at});
  };
  const changeScope = (next: Scope) => {
    setScope(next);
    setCursor({id: !search.text && next === 'All' ? initial : selected?.id, index: 0});
  };
  const cycle = (delta = 1) => changeScope(scopes[(scopes.indexOf(scope) + delta + scopes.length) % scopes.length]!);
  const edit = (draft: Draft) => {
    if (draft.text.length > 512) return;
    setSearch(draft);
    setCursor({id: draft.text ? '' : initial, index: 0});
  };
  const back = () => {if (search.text) edit(emptyDraft); else onCancel();};
  const choose = () => {if (selected) onSelect(selected.id);};
  const newSession = () => {if (create) onSelect(create.id);};
  const actions = [
    {label: 'Enter Open', run: choose}, {label: 'Tab Filter', run: () => cycle()},
    ...(selected?.editable && onEdit ? [{label: 'Ctrl+E Close', run: () => onEdit(selected.id)}] : []),
    ...(selected?.deletable && onDelete ? [{label: 'Ctrl+X Delete', run: () => onDelete(selected.id)}] : []),
    {label: 'Ctrl+N New', run: newSession}, {label: search.text ? 'Esc Clear' : 'Esc Back', run: back},
  ];
  const footer = (!showInfo && error) || notice || (ready ? actions.map(a => a.label).join(' · ') : status === 'saving' ? 'Processing...' : 'Loading sessions...');
  const parts = footerParts(footer, ready && !notice && (showInfo || !error) ? actions : [], width, y, height, true);
  const {setCursorPosition} = useCursor();
  const query = useMemo(() => {
    const chars = graphemes(search.text);
    let i = chars.length, room = columns - 9;
    while (i > 0 && (room -= stringWidth(chars[i - 1]!)) >= 0) i--;
    return chars.slice(i).join('');
  }, [search.text, columns]);
  setCursorPosition(ready && showSearch ? {x: Math.min(width - 1, padding + 8 + stringWidth(query)), y: searchY} : undefined);
  usePaste(text => {if (ready && showSearch) edit(insert(search, text.replace(/[\r\n\t]/g, ' ')));});
  useInput((input, key) => {
    if (key.eventType === 'release' || status === 'saving') return;
    if (key.escape) return back();
    if (!ready) return;
    if (key.ctrl && input === 'n') return newSession();
    if (key.ctrl && input === 'e' && selected?.editable) return onEdit?.(selected.id);
    if (key.ctrl && input === 'x' && selected?.deletable) return onDelete?.(selected.id);
    if (key.return) return choose();
    if (key.tab) return cycle(key.shift ? -1 : 1);
    if (key.home || key.end) return selectAt(key.home ? 0 : matches.length - 1);
    if (key.pageUp || key.pageDown) return selectAt(index + (key.pageUp ? -visible : visible));
    if (key.upArrow || key.downArrow) return selectAt(index + (key.upArrow ? -1 : 1));
    if (key.ctrl && input === 'u') return edit(emptyDraft);
    if (!showSearch) return;
    if (key.backspace || key.delete) return edit(erase(search, true));
    if (input && !key.ctrl && !key.meta) edit(insert(search, input));
  });
  useMouse(event => {
    if (!ready || event.y < y || event.y >= y + height || event.x < 0 || event.x >= width) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') return selectAt(index + (event.action === 'wheel_up' ? -1 : 1));
    if (event.action !== 'press' || event.button !== 0) return;
    const tab = showTabs && tabs.regions.find(cell => inRegion(event, cell.region));
    if (tab) return tab.id ? changeScope(tab.id as Scope) : cycle();
    const action = hitFooter(parts, event);
    if (action?.run) return action.run();
    const row = event.y - listY, at = start + row;
    if (row >= 0 && row < visible && matches[at]) {if (index === at) choose(); else selectAt(at);}
  });

  const bar = overflows(visible, matches.length);
  const thumb = bar ? scrollThumb({rows: visible, offset: start, total: matches.length}) : [];
  const dateWidth = columns >= 76 ? 16 : columns >= 44 ? 10 : 0;
  const stateWidth = columns >= 25 ? 10 : 0;
  const titleWidth = Math.max(0, columns - 4 - stateWidth - dateWidth - (bar ? SCROLL_BAR_COLS : 0));
  const today = timestamp(Date.now()).slice(0, 10);
  const info = selected?.session?.state === 'new' ? selected.description : selected ?
    (selected.id === current ? 'Current · ' : '') + 'ID ' + selected.detail + (selected.session?.created ? ' · Created ' + timestamp(selected.session.created) : '') : '';
  const empty = search.text ? 'No matches. Esc clears the search.' : scope === 'Waiting' ? 'No sessions need input.' : 'No saved sessions here.';
  const hasNew = matches[0] === create && !!create;
  const position = !selected ? '0/0' : selected === create ? 'New' : (index + 1 - Number(hasNew)) + '/' + (matches.length - Number(hasNew));
  const heading = columns < 36 ? 'Sessions' : 'Sessions  ·  Current project';
  return <PanelFrame docked title="Sessions" width={width} height={height} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}
    header={<Text wrap="truncate" bold color={accent}>{cell(heading, Math.max(0, columns - position.length))}<Text color={palette.muted}>{position}</Text></Text>}>
    {showTabs && <Text wrap="truncate">{tabs.segments.map((part, i) => <Text key={i} color={part.color} bold={part.bold === true}>{part.text}</Text>)}</Text>}
    {showSearch && <Text wrap="truncate" color={palette.fg}>{'Search: ' + query}{!query && columns > 34 && <Text color={palette.muted}>Title, ID or status</Text>}</Text>}
    {showColumns && <Text color={palette.muted}>{'    ' + cell('Session', titleWidth) + cell('Status', stateWidth) + cell('Updated', dateWidth)}</Text>}
    <Box height={visible} flexShrink={0} flexDirection="column" overflow="hidden">
      {matches.length ? matches.slice(start, start + visible).map((item, offset) => {
        const active = item === selected, session = item.session!, state = session.state;
        const hovered = pointer?.y === listY + offset;
        const look = selectionLook({selected: active, hovered, windowColor: accent});
        const color = needsInput(state) ? palette.warning : state === 'running' ? palette.success : state === 'new' ? accent : palette.muted;
        const updated = timestamp(session.updated);
        const date = dateWidth === 10 && updated.startsWith(today) ? updated.slice(11) : updated;
        return <Text key={item.id} wrap="truncate">
          <Text color={look.leadColor}>{look.lead}</Text>
          <Text color={accent}>{item.id === current ? '● ' : state === 'new' ? '+ ' : '  '}</Text>
          <Text color={look.color} bold={look.bold}>{cell(clean(item.label), titleWidth - 1) + ' '}</Text>
          <Text color={color}>{cell(badge[state], stateWidth)}</Text>
          <Text color={palette.muted}>{cell(date, dateWidth)}</Text>
          {bar && <Text color={thumb[offset]!.color}>{thumb[offset]!.text}</Text>}
        </Text>;
      }) : <Text color={palette.muted} wrap="truncate">{ready ? empty : 'Loading sessions...'}</Text>}
    </Box>
    {showInfo && <Text color={error ? palette.error : palette.muted} wrap="truncate">{clipLine(clean(error || info || ''), columns)}</Text>}
  </PanelFrame>;
}
