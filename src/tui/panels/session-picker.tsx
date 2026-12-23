import {useContext, useEffect, useInsertionEffect, useMemo, useState} from 'react';
import type {CommandSurface} from '../../runtime/command-surface.js';
import {themeRevision} from '../../config/theme-palette.js';
import type {TerminalPlane} from '../terminal/terminal-plane.js';
import {TerminalPlaneContext} from '../terminal/terminal.js';
import {Text, useCursor, useInput, usePaste} from 'ink';
import {familyPart} from '../appearance/family.js';
import {palette} from '../appearance/theme.js';
import {pageRows} from '../retro/page.js';
import {paintTooltipRow, planHoverTooltip, useHoverTooltip, type OverlaySegment} from '../components/hover-tooltip.js';
import {footerParts, hitFooter, panePadding, PanelFrame, planPanelFrame, type FooterAction} from '../components/panel-frame.js';
import {planSplitPane, resolvePaneTier} from '../components/split-pane.js';
import {emptyDraft, erase, insert, move, type Draft} from '../input/editor.js';
import {editTitle, titleDraft, titleLine} from '../input/title-editor.js';
import {inRegion, useAccent, useMouse, type Pointer} from '../terminal/mouse.js';
import {tabNavigation} from '../components/tab-row.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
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
    {...(part.bg ? {backgroundColor: part.bg} : {})} bold={!!part.bold} underline={!!part.underline}>{part.text}</Text>) : ' ';
}

const openingLabel = 'Opening…';

export function presentSessionOpening(plane: TerminalPlane, state: CommandSurface | null, width: number, height: number) {
  if (state?.kind === 'picker' && state.opening) plane.panelStatus(height - 1, ' '.repeat(panePadding(width)) + openingLabel);
}

type BodyRows = readonly (readonly OverlaySegment[])[];
/** What the body stands on. The measured rows, their hits and the caret are the same in every family. */
const bodySheet = familyPart((rows: BodyRows, _width: number, _height: number, _y: number): BodyRows => rows, pageRows);

function presentBody(plane: TerminalPlane, width: number, height: number, y: number, rows: BodyRows) {
  const lines = bodySheet()(rows, width, height, y);
  plane.present({rows: [], start: 0, height: 0, width, selection: null,
    band: {y, width, height: lines.length, textOnly: true, animate: () => ({lines, sprites: [], busy: false})}});
  plane.flush();
}

const initialFrames = new WeakMap<object, {width: number; height: number; accent: string; theme: number; layout: ReturnType<typeof sessionLayout>}>();

/** Publish the cold split panes in the key batch. The mounted picker adopts the same rows and hit regions. */
export function presentWorkspaceBrowser(plane: TerminalPlane, state: CommandSurface | null, width: number, height: number, accent: string) {
  if (state?.kind !== 'picker' || !state.browser?.loading || state.items.length || resolvePaneTier(width, height) !== 'split') return;
  const {browser, current} = state;
  const workspaceIndex = Math.max(0, browser.workspaces.findIndex(row => row.key === browser.selected));
  const {bodyHeight, bodyY, padding} = planPanelFrame({width, height, docked: true, tabDivider: true,
    contextFooter: browser.workspaces[workspaceIndex]?.name ?? 'Enter a project directory'});
  const panes = planSplitPane({columns: width, rows: height, mode: 'dual', focus: 'left'});
  const layout = sessionLayout({panes, top: bodyY, height: bodyHeight, padding, scope: 'All', list: sessionList([], 'All', ''),
    index: -1, current, accent, pointer: null, rightLevel: 0, searchLabel: '/ Type to filter…', empty: 'Loading sessions…',
    canPin: true, browser, workspaceIndex, columns: width});
  initialFrames.set(browser, {width, height, accent, theme: themeRevision(), layout});
  presentBody(plane, width, height, bodyY, layout.rows);
}

export function SessionPicker({items, current, focus, status = 'ready', error, width, height, y = 0, notice, motion = true,
  browser, opening, onPreview, onPinWorkspace, onManageWorkspace, onAddWorkspace, onStop,
  onSelect, onCancel, onEdit, onDelete, onTogglePin, onRename}: PickerProps) {
  const accent = useAccent();
  const tier = resolvePaneTier(width, height), split = tier === 'split', ready = status === 'ready';
  const [pane, setPane] = useState<'left' | 'right'>(tier === 'floor' ? 'right' : 'left');
  const [adding, setAdding] = useState<Draft>();
  const [addRow, setAddRow] = useState(false);
  const workspaces = browser?.workspaces ?? [];
  const workspaceIndex = addRow ? workspaces.length : Math.max(0, workspaces.findIndex(w => w.key === browser?.selected));
  const workspace = workspaces[workspaceIndex], floor = tier === 'floor';
  const [scope, setScope] = useState<Scope>('All');
  // Arrow focus on the scope strip: left/right change the scope only while it is focused, otherwise they switch panes.
  const [strip, setStrip] = useState(false);
  const [search, setSearch] = useState(emptyDraft);
  const [typing, setTyping] = useState(false);
  const [rename, setRename] = useState<{id: string; draft: Draft; workspace?: boolean}>();
  const [hiding, setHiding] = useState(false);
  const [reason, setReason] = useState('');
  const [actionPage, setActionPage] = useState(0);
  const modal = !!(rename || adding || hiding);
  const real = workspace && workspace.state !== 'all' ? workspace : undefined;
  const registered = real && real.state !== 'history-only';
  const [pointer, setPointer] = useState<Pointer | null>(null);
  const initial = focus || current;
  const [cursor, setCursor] = useState({id: initial, index: 0});
  const list = useMemo(() => sessionList(items, scope, search.text), [items, scope, search.text]);
  const {matches, create, showNew} = list;
  const found = matches.findIndex(item => item.id === cursor.id);
  const index = showNew && cursor.id === create?.id ? -1 :
    found >= 0 ? found : Math.min(Math.max(0, cursor.index), matches.length - 1);
  const session = matches[index], selected = session ?? (showNew ? create : undefined);
  // Live status changes and pinning can move a row without changing its identity.
  if (ready && session && (cursor.id !== session.id || cursor.index !== index)) setCursor({id: session.id, index});

  const left = pane === 'left';
  const stripOn = !!browser && !floor && !left, stripFocused = strip && stripOn && !modal && !typing;
  const toLeft = () => {setStrip(false); setTyping(false); setPane('left');};
  const panes = useMemo(() => planSplitPane({columns: width, rows: height, mode: 'dual', focus: pane}), [width, height, pane]);
  const rightLevel = usePaneFade(!left, split && motion);
  const padding = panePadding(width), columns = width - padding * 2;
  const selectWorkspace = (i: number) => {
    const at = Math.max(0, Math.min(workspaces.length, i));
    const target = workspaces[at];
    setAddRow(!target);
    setPane('left'); setStrip(false); setTyping(false); setSearch(emptyDraft); setScope('All');
    if (target && target.key !== browser?.selected) {
      setCursor({id: current, index: 0});
      onPreview?.(target.key);
    }
  };
  const enter = () => {
    if (addRow) return setAdding(emptyDraft);
    if (workspace?.disabledReason) return setReason(workspace.disabledReason);
    setPane('right');
  };
  const add = () => {
    const path = adding?.text.trim();
    if (!path) return;
    setAdding(undefined); setAddRow(false);
    onAddWorkspace?.(path);
  };
  const pinWorkspace = () => {
    if (registered) onPinWorkspace?.(!real.pinned);
    else if (real) setReason('Cannot pin history-only workspace');
  };
  const canRename = !browser?.loading && !!session && !session.disabled && (onRename ? session.session?.created !== undefined : !!onEdit && session.editable);
  const selectAt = (i: number) => {
    const at = Math.max(showNew ? -1 : 0, Math.min(i, matches.length - 1));
    setPane('right'); setAddRow(false);
    setStrip(false); setTyping(false);
    const item = at < 0 ? create : matches[at];
    if (item) setCursor({id: item.id, index: at});
  };
  const changeScope = (next: Scope) => {
    setScope(next);
    setTyping(false);
    setPane('right'); setAddRow(false);
    setCursor({id: next === 'All' && !search.text ? initial : session?.id, index: 0});
  };
  const cycle = (delta = 1) => changeScope(scopes[(scopes.indexOf(scope) + delta + scopes.length) % scopes.length]!);
  const edit = (draft: Draft) => {
    if (adding) {setAdding(draft); return;}
    if (draft.text.length <= 512) {
      setPane('right'); setAddRow(false);
      setStrip(false); setTyping(true);
      setSearch(draft);
      setCursor({id: draft.text ? undefined : initial, index: 0});
    }
  };
  const back = () => {
    if (hiding) return setHiding(false);
    if (adding) return setAdding(undefined);
    if (rename) return setRename(undefined);
    if (typing || search.text) {setTyping(false); setSearch(emptyDraft); return;}
    if (!split && !left) return toLeft();
    onCancel();
  };
  const saveName = () => {
    if (!rename?.draft.text.trim()) return;
    const name = rename.draft.text.trim().replace(/\s+/g, ' ');
    if (rename.workspace) onManageWorkspace?.({rename: name});
    else onRename?.(rename.id, name);
    setRename(undefined);
  };
  const hide = () => {setHiding(false); onManageWorkspace?.({hide: true});};
  const closeHost = () => {
    if (real?.host === 'active') onManageWorkspace?.({close: true});
    else if (real) setReason('Workspace host is not active');
  };
  const open = () => {
    if (selected?.disabledReason) return setReason(selected.disabledReason);
    if (selected && !selected.disabled) onSelect(selected.id);
  };
  const newSession = () => {if (create && !browser?.loading && !addRow) onSelect(create.id);};
  const startRename = () => {
    if (left) {
      if (!real || !onManageWorkspace) return;
      if (!registered) return setReason('Cannot rename history-only workspace');
      return setRename({id: real.key, draft: titleDraft(real.name), workspace: true});
    }
    if (!canRename || !session) return;
    if (!onRename) return onEdit?.(session.id);
    setRename({id: session.id, draft: titleDraft(session.label)});
  };
  const actions: FooterAction[] = [];
  const hint = (label: string, run: () => void) => actions.push({label, run});
  if (hiding) {
    hint('Enter/y Confirm', hide);
    hint('Esc Cancel', back);
  } else if (typing) {
    hint('↓/Enter Results', () => selectAt(Math.max(0, index)));
    hint('Esc Clear', back);
  } else if (adding || rename) {
    hint(adding ? 'Enter Add' : 'Enter Save', adding ? add : saveName);
    hint('Esc Cancel', back);
  } else {
    if (left) {
      if (!workspace?.disabledReason) hint(addRow ? 'Enter Add' : '→/Enter Sessions', enter);
      if (registered) hint(real.pinned ? 's Unpin' : 's Pin', pinWorkspace);
      if (real && onManageWorkspace) {
        if (registered) hint('e Rename', startRename);
        hint('d Hide', () => setHiding(true));
        if (real.host === 'active') hint('Ctrl+E Close', closeHost);
      }
    } else {
      if (selected && !selected.disabled) hint(selected === create ? 'Enter New' : 'Enter Open', open);
      if (!session?.disabled && session?.session?.running && onStop) hint('Ctrl+X Stop', () => onStop(session.id));
      if (session && !session.disabled && onTogglePin) hint(session.session?.pinned ? 's Unpin' : 's Pin', () => onTogglePin(session.id));
    }
    if (split && !left && !stripFocused) hint('← Workspaces', () => toLeft());
    if (stripFocused) hint('←→ Scope', () => cycle(1));
    hint(floor ? 'Tab Switch' : left || split ? 'Esc Close' : stripFocused ? 'Esc Back' : '←/Esc Back', floor ? () => left ? enter() : toLeft() : back);
    if (!left && session && !session.disabled) {
      if (canRename) hint('e Rename', startRename);
      if (session.deletable && onDelete) hint('d Delete', () => onDelete(session.id));
      if (session.editable && onEdit && onRename) hint('Ctrl+E Close', () => onEdit(session.id));
    }
    if (create && !browser?.loading && !addRow) hint('Ctrl+N New', newSession);
    if (!addRow && !workspace?.disabledReason) hint('/ Search', () => edit(search));
  }
  const unavailable = reason || (left ? workspace?.disabledReason : selected?.disabledReason);
  const prompt = hiding ? 'Hide workspace "' + clipEllipsis(workspace?.name ?? '', Math.max(6, columns - 47)) + '"? Session files stay on disk.' :
    rename ? rename.workspace ? 'Rename workspace' : 'Rename session' : adding ? 'Enter an absolute project path' :
    typing ? 'Filter by title, ID, workspace or status' : '';
  const feedback = prompt || (reason && 'Unavailable: ' + reason) || error || (unavailable && 'Unavailable: ' + unavailable) || notice;
  const contextFooter = feedback || (left ? workspace?.path ?? workspace?.name ?? 'Enter a project directory' :
    session ? [session.session?.workspaceName, onTogglePin && pinHint(session), session.detail && sessionIdLabel(session.detail), session.label].filter(Boolean).join(' · ') :
    selected?.description || 'No matching sessions');
  const frame = {width, height, top: y, tabDivider: true, docked: true, onClose: modal ? back : onCancel, contextFooter,
    ...(!split && !left ? {backLabel: workspace?.name ?? 'Workspaces', backIcon: '‹', onBack: modal || typing ? back : toLeft} : {})};
  const {bodyHeight, bodyY, context} = planPanelFrame(frame);
  const overflow = displayWidth(actions.map(a => a.label).join(' · ')) > columns;
  const pages: FooterAction[][] = [[]];
  for (const action of actions) {
    const page = pages.at(-1)!;
    const width = displayWidth([...page, action].map(a => a.label).join(' · '));
    if (page.length && width > columns - (overflow ? 9 : 0)) pages.push([action]);
    else page.push(action);
  }
  const visible = pages[actionPage % pages.length]!;
  if (pages.length > 1) visible.push({label: 'More ›', run: () => setActionPage((actionPage + 1) % pages.length)});
  const footer = visible.map(a => a.label).join(' · ');
  const message = opening ? openingLabel : !ready ? status === 'saving' ? 'Processing…' : 'Loading sessions…' : '';
  const parts = footerParts(message || footer, message ? [] : visible, width, y, height, true, frame);
  const empty = browser?.loading || !ready ? 'Loading sessions…' : search.text ? 'No matches. Ctrl+U clears the search.' :
    scope === 'Waiting' ? 'No sessions need input.' : scope === 'Pinned' ? 'No pinned sessions.' : 'No saved sessions here.';
  const prefix = '/ ';
  const room = width - padding - (split ? panes.right!.x0 : padding) - prefix.length - 1;
  const {text: query, column} = titleLine(search, room);
  const pathLine = adding && titleLine(adding, (panes.divider?.col ?? width) - 12);
  const searchLabel = prefix + (query || (typing ? '' : 'Type to filter…'));
  const theme = themeRevision(), canPin = !!onTogglePin;
  const layout = useMemo(() => {
    const initial = browser && initialFrames.get(browser);
    if (initial && initial.width === width && initial.height === height && initial.accent === accent && initial.theme === theme &&
        left && !addRow && !adding && !rename && !pointer && !rightLevel && scope === 'All' && !typing && !search.text && !items.length) return initial.layout;
    return sessionLayout({panes, top: y + bodyY, height: bodyHeight, padding, scope, list, index, current,
      accent, pointer, rightLevel, searchLabel, showSearch: typing || !!search.text, empty, canPin, browser, workspaceIndex, columns: width, rename,
      stripFocused, addLabel: pathLine ? 'Path: ' + pathLine.text : undefined});
  }, [panes, y, bodyY, bodyHeight, padding, scope, list, index, current, accent, pointer, rightLevel, searchLabel, empty,
    canPin, browser, workspaceIndex, width, height, adding, rename, left, addRow, typing, search.text, items.length, theme, stripFocused]);
  const hovered = pointer && layout.hits.find(hit => hit.kind === 'pin' && inRegion(pointer, hit.region));
  const pin = ready && !modal && hovered?.kind === 'pin' ? hovered : null;
  const shown = useHoverTooltip(pin ? JSON.stringify([pin.item.id, pin.region.y, pin.region.x0]) : null, motion);
  const tooltip = shown && pin ? planHoverTooltip({anchorCol: pin.region.x0, anchorRow: pin.region.y, text: pinHint(pin.item), bounds: layout.bounds}) : undefined;
  const {setCursorPosition} = useCursor();
  setCursorPosition(ready && pathLine ? {
    x: padding + 8 + pathLine.column,
    y: y + bodyY + bodyHeight - 1,
  } : ready && rename ? layout.caret : ready && typing ?
    {x: layout.bounds.x0 + displayWidth(prefix) + column, y: layout.bounds.y0 + layout.searchRow} : undefined);

  const type = (input: string) => edit(insert(adding ?? search, input.replace(/[\r\n\t]/g, ' ')));
  usePaste(text => {
    if (!ready) return;
    setPointer(null);
    if (rename) setRename({...rename, draft: editTitle(rename.draft, text)});
    else if (typing || adding) type(text);
  });
  useInput((input, key) => {
    if (key.eventType === 'release' || status === 'saving') return;
    setPointer(null);
    setReason(''); setActionPage(0);
    if (key.escape) return back();
    if (!ready) return;
    if (hiding) {
      if (key.return || (!key.ctrl && !key.meta && input.toLowerCase() === 'y')) hide();
      return;
    }
    if (rename) {
      if (key.return) return saveName();
      return setRename({...rename, draft: editTitle(rename.draft, input, key)});
    }
    if (key.ctrl && input === 'u' && !typing && !adding && search.text) {setSearch(emptyDraft); return;}
    if (adding || typing) {
      if (key.ctrl && input === 'u') return edit(emptyDraft);
      if (key.leftArrow || key.rightArrow || key.home || key.end) {
        const delta = key.home ? -Infinity : key.end ? Infinity : key.leftArrow ? -1 : 1;
        return adding ? setAdding(move(adding, delta)) : setSearch(move(search, delta));
      }
      if (key.backspace || key.delete) return edit(erase(adding ?? search, !!key.backspace));
      if (adding && key.return) return add();
      if (typing && (key.return || key.downArrow)) return selectAt(Math.max(0, index));
      if (input && !key.ctrl && !key.meta && !key.tab) type(input);
      return;
    }
    if (key.ctrl && input === 'n') return newSession();
    if (left && key.ctrl && input === 'e') return closeHost();
    if (!left && !session?.disabled && key.ctrl && input === 'e' && session?.editable) return onEdit?.(session.id);
    if (!left && !session?.disabled && key.ctrl && input === 'x' && session?.session?.running) return onStop?.(session.id);
    if (key.tab) {
      if (floor) return left ? enter() : toLeft();
      return cycle(key.shift ? -1 : 1);
    }
    // Spatial moves: up from the first row enters the scope strip and left/right then change the scope. Below it
    // left/right only switch panes, so at either edge an arrow never leaves the page or opens a session.
    const top = index < 0 || (index === 0 && !showNew);
    const nav = tabNavigation(key, stripFocused, stripOn && !modal && top);
    if (nav === 'prev' || nav === 'next') {
      const next = scopes[scopes.indexOf(scope) + (nav === 'next' ? 1 : -1)];
      if (next) changeScope(next);
      return;
    }
    if (nav === 'stay') return;
    if (nav === 'tabs') {setTyping(false); return setStrip(true);}
    if (nav === 'body') return setStrip(false);
    if (key.leftArrow) {setTyping(false); if (!left) toLeft(); return;}
    if (key.rightArrow) {if (!left || addRow) return; setTyping(false); return setPane('right');}
    if (key.return) return left ? enter() : open();
    if (key.home || key.end) return left ? selectWorkspace(key.home ? 0 : workspaces.length) : selectAt(key.home ? 0 : matches.length - 1);
    if (key.pageUp || key.pageDown || key.upArrow || key.downArrow) {
      const step = (key.pageUp || key.upArrow ? -1 : 1) * (key.pageUp || key.pageDown ? layout.page : 1);
      return left ? selectWorkspace(workspaceIndex + step) : selectAt(index + step);
    }
    if (!input || key.ctrl || key.meta) return;
    if (input === '/' && !addRow) return workspace?.disabledReason ? setReason(workspace.disabledReason) : edit(search);
    if (!left && (session?.disabled || browser?.loading)) return;
    if (input === 's') {if (left) pinWorkspace(); else if (session) onTogglePin?.(session.id); return;}
    if (input === 'e') return startRename();
    if (input === 'd') {
      if (left && real && onManageWorkspace) setHiding(true);
      else if (!left && session?.deletable) onDelete?.(session.id);
    }
  });
  useMouse(event => {
    if (event.action === 'move') {
      setPointer(event);
      if (ready && split && !modal && !typing && panes.divider &&
        event.x >= 0 && event.x < width && event.y >= y + bodyY && event.y < y + bodyY + bodyHeight) {
        if (event.x > panes.divider.col && pane !== 'right') {setAddRow(false); setStrip(false); setPane('right');}
        else if (event.x < panes.divider.col && pane !== 'left') toLeft();
      }
      return;
    }
    if (event.action === 'drag') {setPointer(null); return;}
    if (!ready || event.y < y || event.y >= y + height || event.x < 0 || event.x >= width) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      if (modal) return;
      setReason(''); setActionPage(0);
      setPointer(null);
      const delta = event.action === 'wheel_up' ? -1 : 1;
      if (panes.divider ? event.x < panes.divider.col : left) return selectWorkspace(workspaceIndex + delta);
      return selectAt(index + delta);
    }
    if (event.action !== 'press' || event.button !== 0) return;
    setPointer(null);
    setReason(''); setActionPage(0);
    const action = hitFooter(parts, event);
    if (action?.run) return action.run();
    if (modal) return;
    const hit = layout.hits.find(cell => inRegion(event, cell.region));
    if (!hit) {
      if (panes.divider && event.y >= y + bodyY && event.y < y + bodyY + bodyHeight) {
        if (event.x < panes.divider.col) toLeft();
        else if (event.x > panes.divider.col) {setStrip(false); setPane('right');}
      }
      return;
    }
    if (hit.kind === 'workspace') {
      selectWorkspace(hit.index);
      if (hit.index === workspaces.length) setAdding(emptyDraft);
      return;
    }
    if (hit.kind === 'cycle') return cycle();
    if (hit.kind === 'scope') {setStrip(true); return changeScope(hit.scope);}
    if (hit.kind === 'search') return edit(search);
    if (hit.kind === 'pin') {selectAt(hit.index); onTogglePin?.(hit.item.id); return;}
    if (hit.kind === 'open') {selectAt(hit.index); if (!hit.item.disabled) onSelect(hit.item.id);}
  });

  // Ink owns the header, footer and cursor. The plane can paint the already measured
  // body as one band, without mounting an Ink text node for every styled run.
  const plane = useContext(TerminalPlaneContext);
  const rows = layout.rows.map((row, i) => paintTooltipRow(row, layout.bounds.y0 + i, tooltip));
  useInsertionEffect(() => () => plane?.hide(), [plane]);
  useInsertionEffect(() => {
    if (!plane) return;
    presentBody(plane, width, y + height, layout.bounds.y0, rows);
  });
  return <PanelFrame {...frame} bleed title={!context && feedback ? feedback : split ? 'Resume Session' : left ? 'WORKSPACES' : ''} footer={footer} parts={parts}
    hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {!plane && rows.map((row, i) => <Text key={i} wrap="truncate">{line(row)}</Text>)}
  </PanelFrame>;
}
