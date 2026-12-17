import {useEffect, useMemo, useState} from 'react';
import {Text, useCursor, useInput, usePaste} from 'ink';
import {palette} from '../appearance/theme.js';
import {paintTooltipRow, planHoverTooltip, useHoverTooltip, type OverlaySegment} from '../components/hover-tooltip.js';
import {footerParts, hitFooter, panePadding, PanelFrame, planPanelFrame, type FooterAction} from '../components/panel-frame.js';
import {planSplitPane, resolvePaneTier} from '../components/split-pane.js';
import {compactTabStep, tabRow} from '../components/tab-row.js';
import {emptyDraft, erase, graphemes, insert, type Draft} from '../input/editor.js';
import {inRegion, useAccent, useMouse, type Pointer} from '../terminal/mouse.js';
import {displayWidth} from '../terminal/text.js';
import {FadeSet, FADE_TICK_MS} from './hover-fade.js';
import type {PickerProps} from './picker.js';
import {pinHint, scopes, sessionIdLabel, sessionLayout, sessionList, type Scope} from './session-picker-layout.js';

export {sessionList} from './session-picker-layout.js';

function usePaneFade(right: boolean, motion: boolean) {
  const [fade] = useState(() => new FadeSet());
  const [, tick] = useState(0);
  const busy = fade.step(right ? ['focus'] : [], Date.now(), motion);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => tick(n => n + 1), FADE_TICK_MS);
    return () => clearTimeout(timer);
  });
  return fade.level('focus');
}

function line(parts: readonly OverlaySegment[]) {
  return parts.length ? parts.map((part, i) => <Text key={i} color={part.color ?? palette.fg}
    {...(part.bg ? {backgroundColor: part.bg} : {})} bold={!!part.bold}>{part.text}</Text>) : ' ';
}

function trailing(text: string, room: number) {
  const chars = graphemes(text);
  let i = chars.length;
  while (i > 0 && (room -= displayWidth(chars[i - 1]!)) >= 0) i--;
  return chars.slice(i).join('');
}

export function SessionPicker({items, current, focus, status = 'ready', error, width, height, y = 0, notice, motion = true,
  onSelect, onCancel, onEdit, onDelete, onTogglePin, onRename}: PickerProps) {
  const accent = useAccent();
  const tier = resolvePaneTier(width, height), split = tier === 'split', ready = status === 'ready';
  const [pane, setPane] = useState<'left' | 'right'>('left');
  const [scope, setScope] = useState<Scope>('All');
  const [search, setSearch] = useState(emptyDraft);
  const [typing, setTyping] = useState(false);
  const [rename, setRename] = useState<{id: string; draft: Draft}>();
  const [pointer, setPointer] = useState<Pointer | null>(null);
  const initial = focus || current;
  const [cursor, setCursor] = useState({id: initial, index: 0});
  const list = useMemo(() => sessionList(items, scope, search.text), [items, scope, search.text]);
  const {matches, counts, create, showNew} = list;
  const found = matches.findIndex(item => item.id === cursor.id);
  const index = showNew && cursor.id === create?.id ? -1 :
    found >= 0 ? found : Math.min(Math.max(0, cursor.index), matches.length - 1);
  const session = matches[index], selected = session ?? (showNew ? create : undefined);
  // Live status changes and pinning can move a row without changing its identity.
  if (ready && session && (cursor.id !== session.id || cursor.index !== index)) setCursor({id: session.id, index});
  const focusPane = split ? pane : 'right';
  const left = focusPane === 'left';
  const panes = planSplitPane({columns: width, rows: height, mode: 'dual', focus: focusPane});
  const rightLevel = usePaneFade(!left, split && motion);
  const padding = panePadding(width), columns = width - padding * 2;
  const tabs = tabRow({tabs: scopes.map(id => ({id, label: id})), active: scope, width: tier === 'compact' ? Math.min(24, columns) : width,
    windowColor: accent, y: y + 1, x0: tier === 'compact' ? padding : 0, pointer});
  // The outer frame already supplies the strip's two edge pads.
  const strip = tabs.narrow ? tabs.segments : tabs.segments.slice(1, -1);
  const canRename = !!session && (onRename ? session.session?.created !== undefined : !!onEdit && session.editable);
  const selectAt = (i: number) => {
    const at = Math.max(showNew ? -1 : 0, Math.min(i, matches.length - 1));
    setPane('right');
    setTyping(false);
    const item = at < 0 ? create : matches[at];
    if (item) setCursor({id: item.id, index: at});
  };
  const changeScope = (next: Scope) => {
    setScope(next);
    setTyping(false);
    setPane(split ? 'left' : 'right');
    setCursor({id: next === 'All' && !search.text ? initial : session?.id, index: 0});
  };
  const cycle = (delta = 1) => changeScope(scopes[(scopes.indexOf(scope) + delta + scopes.length) % scopes.length]!);
  const edit = (draft: Draft) => {
    if (rename) {
      if (draft.text.length <= 100) setRename({...rename, draft});
    } else if (draft.text.length <= 512) {
      setPane('right');
      setTyping(true);
      setSearch(draft);
      setCursor({id: draft.text ? undefined : initial, index: 0});
    }
  };
  const back = () => {
    if (rename) return setRename(undefined);
    if (typing || search.text) {
      setTyping(false);
      setSearch(emptyDraft);
      if (!split) return;
    }
    if (split && !left) return setPane('left');
    onCancel();
  };
  const saveName = () => {
    if (!rename?.draft.text.trim()) return;
    onRename?.(rename.id, rename.draft.text.trim().replace(/\s+/g, ' '));
    setRename(undefined);
  };
  const open = () => {if (selected) onSelect(selected.id);};
  const newSession = () => {if (create) onSelect(create.id);};
  const startRename = () => {
    if (!canRename || !session) return;
    if (!onRename) return onEdit?.(session.id);
    setRename({id: session.id, draft: {...insert(emptyDraft, session.label), anchor: 0}});
  };
  const actions: FooterAction[] = [];
  const hint = (label: string, run: () => void) => actions.push({label, run});
  if (rename) {
    hint('Enter Save', saveName);
    hint('Esc Cancel', back);
  } else {
    if (left) {
      hint('↑↓ Scope', () => cycle());
      hint('→/Enter Sessions', () => setPane('right'));
    } else {
      if (selected) hint(tier === 'compact' ? 'Enter' : selected === create ? 'Enter New' : 'Enter Open', open);
      if (!typing && session && onTogglePin) {
        const label = tier === 'compact' ? pinHint(session) : session.session?.pinned ? 's Unpin' : 's Pin';
        hint(label, () => onTogglePin(session.id));
      }
    }
    hint(split && !left ? '←/Esc Back' : !split && (typing || search.text) ? 'Esc Clear' : 'Esc Close', back);
    if (!left && !typing && session) {
      if (canRename) hint('e Rename', startRename);
      if (session.deletable && onDelete) hint('d Delete', () => onDelete(session.id));
      if (session.editable && onEdit && onRename) hint('Ctrl+E Close', () => onEdit(session.id));
    }
    if (create) hint('Ctrl+N New', newSession);
    if (!typing) hint('/ Search', () => edit(search));
    if (!split) hint('Tab Scope', () => cycle());
  }
  const contextFooter = error || notice || (rename ? 'Rename session' : typing ? 'Filter by title, ID or status' :
    left ? scope + ' · ' + counts[scope] + ' sessions · → or Enter to browse' :
    session ? [onTogglePin && pinHint(session), session.detail && sessionIdLabel(session.detail), session.label].filter(Boolean).join(' · ') :
    selected?.description || 'No matching sessions');
  const frame = {width, height, top: y, tabDivider: true, docked: true, onClose: onCancel, contextFooter,
    tabs: split ? null : <Text wrap="truncate">{line(strip)}</Text>};
  const {bodyHeight, bodyY, context} = planPanelFrame(frame);
  const visible: FooterAction[] = [];
  let footer = '';
  for (const action of actions) {
    const next = footer ? footer + ' · ' + action.label : action.label;
    if (displayWidth(next) > columns) continue;
    visible.push(action);
    footer = next;
  }
  const message = !ready ? status === 'saving' ? 'Processing…' : 'Loading sessions…' : !context && (error || notice);
  const parts = footerParts(message || footer, message ? [] : visible, width, y, height, true, frame);
  const empty = !ready ? 'Loading sessions…' : search.text ? 'No matches. Ctrl+U clears the search.' :
    scope === 'Waiting' ? 'No sessions need input.' : scope === 'Pinned' ? 'No pinned sessions.' : 'No saved sessions here.';
  const prefix = rename ? 'Rename: ' : '/ ';
  const room = width - padding - (split ? panes.right!.x0 : padding) - prefix.length - 1;
  const query = trailing((rename?.draft ?? search).text, room);
  const searchLabel = prefix + (query || (typing || rename ? '' : 'Type to filter…'));
  const layout = sessionLayout({panes, top: y + bodyY, height: bodyHeight, padding, scope, list, index, current,
    accent, pointer, rightLevel, searchLabel, empty, canPin: !!onTogglePin});
  const hovered = pointer && layout.hits.find(hit => hit.kind === 'pin' && inRegion(pointer, hit.region));
  const pin = ready && !rename && hovered?.kind === 'pin' ? hovered : null;
  const shown = useHoverTooltip(pin ? JSON.stringify([pin.item.id, pin.region.y, pin.region.x0]) : null, motion);
  const tooltip = shown && pin ? planHoverTooltip({anchorCol: pin.region.x0, anchorRow: pin.region.y, text: pinHint(pin.item), bounds: layout.bounds}) : undefined;
  const {setCursorPosition} = useCursor();
  setCursorPosition(ready && (typing || rename) && tier !== 'floor' ?
    {x: layout.bounds.x0 + displayWidth(prefix + query), y: layout.bounds.y0 + layout.searchRow} : undefined);

  const type = (input: string) => edit(insert(rename?.draft ?? search, input.replace(/[\r\n\t]/g, ' ')));
  usePaste(text => {if (ready && tier !== 'floor') {setPointer(null); type(text);}});
  useInput((input, key) => {
    if (key.eventType === 'release' || status === 'saving') return;
    setPointer(null);
    if (tier === 'floor') {if (key.escape) onCancel(); return;}
    if (key.escape) return back();
    if (!ready) return;
    if (key.ctrl && input === 'u') return edit(emptyDraft);
    if (key.backspace || key.delete) return edit(erase(rename?.draft ?? search, true));
    if (rename) {
      if (key.return) return saveName();
      if (input && !key.ctrl && !key.meta) type(input);
      return;
    }
    if (key.ctrl && input === 'n') return newSession();
    if (!left && key.ctrl && input === 'e' && session?.editable) return onEdit?.(session.id);
    if (!left && key.ctrl && input === 'x' && session?.deletable) return onDelete?.(session.id);
    if (key.tab) return cycle(key.shift ? -1 : 1);
    if (split && key.leftArrow) {setPane('left'); setTyping(false); return;}
    if (left && (key.rightArrow || key.return)) return setPane('right');
    if (!split && (key.leftArrow || key.rightArrow)) return cycle(key.leftArrow ? -1 : 1);
    if (key.return) return open();
    if (key.home || key.end) return left ? changeScope(key.home ? 'All' : 'History') : selectAt(key.home ? 0 : matches.length - 1);
    if (key.pageUp || key.pageDown) return left ? cycle(key.pageUp ? -1 : 1) : selectAt(index + (key.pageUp ? -layout.page : layout.page));
    if (key.upArrow || key.downArrow) return left ? cycle(key.upArrow ? -1 : 1) : selectAt(index + (key.upArrow ? -1 : 1));
    if (!input || key.ctrl || key.meta) return;
    if (!typing) {
      if (input === '/') return edit(search);
      if (input === 's') {if (!left && session) onTogglePin?.(session.id); return;}
      if (input === 'e') {if (!left) startRename(); return;}
      if (input === 'd') {if (!left && session?.deletable) onDelete?.(session.id); return;}
    }
    type(input);
  });
  useMouse(event => {
    if (event.action === 'move') {
      setPointer(event);
      if (ready && split && !rename && !typing && panes.divider &&
        event.x >= 0 && event.x < width && event.y >= y + bodyY && event.y < y + bodyY + bodyHeight) {
        if (event.x > panes.divider.col && pane !== 'right') setPane('right');
        else if (event.x < panes.divider.col && pane !== 'left') setPane('left');
      }
      return;
    }
    if (event.action === 'drag') {setPointer(null); return;}
    if (!ready || tier === 'floor' || event.y < y || event.y >= y + height || event.x < 0 || event.x >= width) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      if (rename) return;
      setPointer(null);
      const delta = event.action === 'wheel_up' ? -1 : 1;
      if (panes.divider && event.x < panes.divider.col) return cycle(delta);
      return selectAt(index + delta);
    }
    if (event.action !== 'press' || event.button !== 0) return;
    setPointer(null);
    const action = hitFooter(parts, event);
    if (action?.run) return action.run();
    if (rename) return;
    const tab = !split && tabs.regions.find(cell => inRegion(event, cell.region));
    if (tab) return tab.id ? changeScope(tab.id as Scope) : cycle(compactTabStep(tab, event.x));
    const hit = layout.hits.find(cell => inRegion(event, cell.region));
    if (!hit) {
      if (panes.divider && event.y >= y + bodyY && event.y < y + bodyY + bodyHeight) {
        if (event.x < panes.divider.col) {setPane('left'); setTyping(false);}
        else if (event.x > panes.divider.col) setPane('right');
      }
      return;
    }
    if (hit.kind === 'scope') return changeScope(hit.scope);
    if (hit.kind === 'search') return edit(search);
    if (hit.kind === 'pin') {selectAt(hit.index); onTogglePin?.(hit.item.id); return;}
    selectAt(hit.index);
    onSelect(hit.item.id);
  });

  if (tier === 'floor') return <Text wrap="truncate" color={palette.muted}>Widen to 38 columns · Esc Close</Text>;
  return <PanelFrame {...frame} bleed title="Sessions · Current project" footer={footer} parts={parts}
    hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {layout.rows.map((row, i) => <Text key={i} wrap="truncate">{line(paintTooltipRow(row, layout.bounds.y0 + i, tooltip))}</Text>)}
  </PanelFrame>;
}
