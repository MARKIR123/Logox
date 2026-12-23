import React, {useRef, useState, type ReactElement} from 'react';
import stringWidth from 'string-width';
import {Box, Text, useInput} from 'ink';
import type {CommandTab, CommandToggle} from '../../runtime/command-surface.js';
import {EmbeddedLogin} from '../login/login.js';
import {ProvidersPanel} from './providers-page.js';
import {palette} from '../appearance/theme.js';
import {clipLine, wrapCells} from '../terminal/text.js';
import {PanelFrame as CommandPane, footerParts, hitFooter, panePadding, panelRows, type FooterAction} from '../components/panel-frame.js';
import {overflows, SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {compactTabStep, tabNavigation, tabRow, tabRowLights} from '../components/tab-row.js';
import {planSplitPane} from '../components/split-pane.js';
import {ruleRow} from '../components/rule-row.js';
import {ToggleList, planToggleList, moveToggle, cycleToggleOption, toggleZone} from './toggle-list.js';
import {inRegion, useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import type {StatusbarAppearance} from '../../config/statusbar-preferences.js';
import {StatusbarEditor} from '../status/statusbar-editor.js';
import {initialPermissionsUi, permissionsView, reduceClick, reducePermissions, selectedRule, type EditorClick, type PermissionsUi} from './permissions-editor.js';

interface Cell {readonly text: string; readonly color: string; readonly bold?: boolean; readonly bg?: string; readonly lead?: true; readonly hit?: EditorClick}
type DisplayRow = readonly Cell[];
const blankRow: DisplayRow = [];
/** Word wrap by display cells (long words break hard); continuation rows are the caller's to indent. */
function pageRule(columns: number, accent: string, title?: string): DisplayRow {
  // A titled rule heads a section (window colour); a bare one divides content (`palette.line`).
  return ruleRow({width: columns, color: title ? accent : palette.line, ...(title ? {title} : {})}).segments.map(({text, color, bold}) => ({text, color, ...(bold ? {bold} : {})}));
}
/** Hanging indent: the leading spaces and bullet stay on the first row, every continuation row aligns under the text after them. */
function textRows(text: string, columns: number, color: string, indent = 0, bold = false): DisplayRow[] {
  const lead = ' '.repeat(indent) + /^ *(• )?/u.exec(text)![0], body = text.replace(/^ *(• )?/u, '');
  const hang = Math.min(stringWidth(lead), Math.max(0, columns - 8));
  return wrapCells(body, columns - hang).map((line, index) => [{text: (index === 0 ? lead.slice(0, hang) : ' '.repeat(hang)) + line, color, ...(bold ? {bold} : {})}]);
}
/** Widest aligned label column: a longer label hangs its value on the rows below instead of pushing every value right. */
const LABEL_COLUMN_MAX = 32;
interface FieldItem {readonly label: string; readonly value: string; readonly tone?: 'muted' | undefined}
/** One label/value pair; `labelColumn` is the shared label width of its run, so the values of neighbouring fields start in one column. */
function fieldRows(item: FieldItem, columns: number, labelColumn: number): DisplayRow[] {
  const label = item.label + ':', labelWidth = Math.max(stringWidth(label), labelColumn) + 1;
  // A muted field (for example a model with no price) draws its value in the muted tone and not bold.
  const valueStyle = item.tone === 'muted' ? {color: palette.muted} : {color: palette.fg, bold: true};
  // A long label puts the value on its own indented rows; otherwise continuation rows align under the value.
  if (labelWidth > Math.floor(columns / 2)) {
    return [...wrapCells(label, columns).map((text): DisplayRow => [{text, color: palette.panelLabel}]), ...wrapCells(item.value, columns - 2).map((line): DisplayRow => [{text: '  ' + line, ...valueStyle}])];
  }
  return wrapCells(item.value, columns - labelWidth).map((line, index): DisplayRow => index === 0
    ? [{text: label + ' '.repeat(labelWidth - stringWidth(label)), color: palette.panelLabel}, {text: line, ...valueStyle}]
    : [{text: ' '.repeat(labelWidth) + line, ...valueStyle}]);
}
/** Label column for each item of a run of consecutive fields: the run's longest label that fits `LABEL_COLUMN_MAX` (and half the pane). */
function labelColumns<T>(items: readonly T[], field: (item: T) => FieldItem | undefined, columns: number): number[] {
  const cap = Math.min(LABEL_COLUMN_MAX, Math.floor(columns / 2) - 1), out: number[] = [];
  for (let at = 0; at < items.length;) {
    if (!field(items[at]!)) {out.push(0); at++; continue;}
    let end = at, widest = 0;
    for (; end < items.length && field(items[end]!); end++) {
      const width = stringWidth(field(items[end]!)!.label + ':');
      if (width <= cap) widest = Math.max(widest, width);
    }
    // A lone field keeps `Label: value`; only neighbours share a column.
    const column = end - at > 1 ? widest : 0;
    for (; at < end; at++) out.push(column);
  }
  return out;
}
/** Rows come from the producer when it supplied them; plain `lines` render as text, with full-width rules for dash-only lines. */
export function tabDisplay(tab: CommandTab | undefined, columns: number, accent: string = palette.accent): DisplayRow[] {
  if (!tab) return [];
  if (tab.rows) {
    const rows = tab.rows, aligned = labelColumns(rows, item => item.kind === 'field' ? item : undefined, columns);
    return rows.flatMap((item, index): DisplayRow[] => {
      if (item.kind === 'blank') return [blankRow];
      if (item.kind === 'rule') return [pageRule(columns, accent, item.title)];
      if (item.kind === 'provider') return []; // The dedicated provider browser owns this row.
      if (item.kind === 'heading') return textRows(item.text, columns, accent, 0, true);
      if (item.kind === 'text') return textRows(item.text, columns, item.tone === 'muted' ? palette.muted : palette.fg, item.indent ?? 0);
      return fieldRows(item, columns, aligned[index]!);
    });
  }
  return tab.lines.flatMap((line, index): DisplayRow[] => {
    if (!line.trim()) return [blankRow];
    if (/^[─-]{2,}$/u.test(line.trim())) return [pageRule(columns, accent)];
    const titled = /^─{2,3} (.+?) ─+$/u.exec(line);
    if (titled) return [pageRule(columns, accent, titled[1])];
    return textRows(line, columns, index === 0 ? accent : palette.fg, 0, index === 0);
  });
}
/** Read-only reference sheets: compare whole sections, never break a table across columns. */
function referenceRows(tab: CommandTab | undefined, columns: number, height: number, accent: string): DisplayRow[] {
  if (!tab?.rows || !['shortcuts', 'models', 'status', 'config'].includes(tab.id)) return tabDisplay(tab, columns, accent);
  const measure = tab.id === 'models' ? 132 : 94;
  const single = () => tabDisplay(tab, Math.min(columns, measure), accent);
  const min = tab.id === 'models' ? 88 : 64;
  if (columns < min * 2 + 3) return single();
  const panes = planSplitPane({columns, rows: height, mode: 'preview', focus: 'left', leftRatio: .5, minLeft: min, maxLeft: measure});
  if (!panes.divider || !panes.left || !panes.right) return single();
  const span = Math.min(panes.left.x1, panes.right.x1 - panes.right.x0);
  const sections: DisplayRow[][] = [];
  let start = 0;
  for (let at = 1; at <= tab.rows.length; at++) {
    const row = tab.rows[at];
    if (row && !(row.kind === 'rule' && row.title) && row.kind !== 'heading') continue;
    // A sheet's introductory note belongs to the first table, not a column of its own.
    if (row?.kind === 'heading' && start === 0 && tab.rows.slice(0, at).every(item => item.kind === 'text' || item.kind === 'blank')) continue;
    const rows = tab.rows.slice(start, at);
    if (rows.at(-1)?.kind === 'blank') rows.pop();
    sections.push(tabDisplay({...tab, rows}, span, accent));
    start = at;
  }
  if (sections.length < 2) return single();
  const total = sections.reduce((n, section) => n + section.length + 1, 0);
  let split = 1, size = sections[0]!.length + 1;
  while (split + 1 < sections.length && size + (sections[split]!.length + 1) / 2 < total / 2) size += sections[split++]!.length + 1;
  const join = (groups: DisplayRow[][]) => groups.flatMap((group, i) => i ? [blankRow, ...group] : group);
  const left = join(sections.slice(0, split)), right = join(sections.slice(split));
  const divider = panes.divider;
  return Array.from({length: Math.max(height, left.length, right.length)}, (_, i) => {
    const line = left[i] ?? blankRow, used = line.reduce((sum, part) => sum + stringWidth(part.text), 0);
    return [...line, {text: ' '.repeat(Math.max(0, divider.col - used)) + divider.text + ' ', color: divider.color}, ...(right[i] ?? blankRow)];
  });
}

/** The click target of the cell under column `x` (relative to the row), if any; the same cells are drawn. */
function hitAt(row: DisplayRow, x: number): EditorClick | undefined {
  let column = 0;
  for (const cell of row) {
    const end = column + stringWidth(cell.text);
    if (x >= column && x < end) return cell.hit;
    column = end;
  }
  return undefined;
}
function DisplayLine({row, hovered, hoverColor}: {row: DisplayRow; hovered?: EditorClick | undefined; hoverColor?: string}) {
  return <Box height={1} flexShrink={0} overflow="hidden">
    {row.length ? <Text wrap="truncate">{row.map((cell, at) => {
      const over = hovered !== undefined && cell.hit === hovered && hoverColor !== undefined && cell.lead !== true;
      return <Text key={at} color={over ? hoverColor : cell.color} bold={cell.bold === true || over} {...(cell.bg ? {backgroundColor: cell.bg} : {})}>{cell.text}</Text>;
    })}</Text> : <Text> </Text>}
  </Box>;
}

interface PageProps {
  title: string; tabs: readonly CommandTab[]; initialTab: string; width: number; height: number; /** Screen row of the page's top rule. */ y?: number; motion?: boolean; onCloseSettings?(): void; onClose(): void;
  /** A pending yes/no from the host; while set, y or Enter confirms and any other key (Esc included) cancels it. */
  confirm?: {readonly tabId: string; readonly action: string; readonly prompt: string} | undefined;
  onSave?(tabId: string, items: readonly CommandToggle[], appearance?: StatusbarAppearance): void | Promise<void>;
  onAction?(tabId: string, action: string): void;
  saving?: boolean; error?: string; notice?: string;
}

export function TabbedPage(props: PageProps): ReactElement {
  const login = React.useContext(EmbeddedLogin);
  const tab = props.tabs[0];
  if (props.tabs.length === 1 && tab?.id === 'providers') return <ProvidersPanel {...props} tab={tab} {...(login ? {login} : {})}/>;
  return <CommandPage {...props}/>;
}

function CommandPage({title, tabs, initialTab, width, height, y = 0, motion = true, onCloseSettings, onClose, onSave, onAction, confirm, saving = false, error = '', notice = ''}: PageProps): ReactElement {
  const [active, setActive] = useState(initialTab);
  // Permission mode is edited as a draft; nothing is saved until Enter.
  const [modeDraft, setModeDraft] = useState<string | undefined>(undefined);
  const [permissionsUi, setPermissionsUi] = useState<PermissionsUi>(initialPermissionsUi);
  const hasTabBar = tabs.length > 1;
  const [focusArea, setFocusArea] = useState<'tabs' | 'content'>(hasTabBar && !tabs.find(tab => tab.id === initialTab)?.toggles ? 'tabs' : 'content');
  const onTabs = hasTabBar && focusArea === 'tabs' && !confirm && !permissionsUi.form && !permissionsUi.confirmDelete;
  const [appearances, setAppearances] = useState<Record<string, StatusbarAppearance>>({});
  const appearanceDrafts = useRef<Record<string, StatusbarAppearance>>({});
  const itemDrafts = useRef<Record<string, readonly CommandToggle[]>>({});
  const pendingSave = useRef(false);
  const [offsets, setOffsets] = useState<Record<string, number>>({});
  const [choices, setChoices] = useState<Record<string, readonly CommandToggle[]>>({});
  const [focused, setFocused] = useState<Record<string, number>>({});
  const index = Math.max(0, tabs.findIndex(tab => tab.id === active)), tab = tabs[index];
  const columns = Math.max(1, width - 2 * panePadding(width));
  const frameOptions = {width, tabDivider: true, tabs: hasTabBar ? true : null};
  const frame = panelRows(height, false, frameOptions);
  const contentHeight = Math.max(1, frame.bodyHeight);
  const modeTab = tab?.mode, draftMode = modeTab && modeDraft && modeDraft !== modeTab.current ? modeDraft : undefined;
  const shownMode = draftMode ?? modeTab?.current;
  const modeDescription = modeTab?.options.find(option => option.id === shownMode)?.description ?? '';
  // A click on the mode name steps to the next mode, exactly like Space.
  const modeIds = modeTab?.options.map(option => option.id) ?? [];
  const modeCycle: EditorClick = {kind: 'mode', id: modeIds[(Math.max(0, modeIds.indexOf(shownMode ?? '')) + 1) % Math.max(1, modeIds.length)] ?? ''};
  const windowColor = useAccent();
  // The page's text is laid out to `cols`; a page that scrolls (not a toggle list) gives its last column to the scroll thumb and is laid out again one column narrower.
  const build = (cols: number) => {
  const permissionsView_ = tab?.permissions ? permissionsView(tab.permissions, permissionsUi, cols, undefined, windowColor, !onTabs) : undefined;
  const lines: DisplayRow[] = permissionsView_ ? [...permissionsView_.rows] : [
    ...(confirm && confirm.tabId === tab?.id ? [[{text: '▲ ' + confirm.prompt, color: palette.warning, bold: true}] as DisplayRow,
      [{text: '  [y] / Enter Confirm', color: palette.muted, hit: {kind: 'confirm', yes: true}}, {text: ' · ', color: palette.muted}, {text: 'any other key Cancel', color: palette.muted, hit: {kind: 'confirm', yes: false}}] as DisplayRow, blankRow] : []),
    ...(modeTab && shownMode ? [[{text: 'Mode:', color: palette.panelLabel, hit: modeCycle}, {text: ' ' + shownMode, color: palette.fg, bold: true, hit: modeCycle},
      ...(draftMode ? [{text: ' · unsaved (Enter applies, Esc discards)', color: palette.warning, bold: true, hit: {kind: 'save-mode'} as const}] : []),
      {text: ' · ' + modeDescription, color: palette.muted}] as DisplayRow, blankRow] : []),
    ...referenceRows(tab, cols, contentHeight, windowColor)];
  return {permissionsView_, lines};
  };
  const first = build(columns);
  const bar = !tab?.toggles && overflows(contentHeight, first.lines.length);
  const {permissionsView_, lines} = bar ? build(columns - SCROLL_BAR_COLS) : first;
  const max = Math.max(0, lines.length - contentHeight);
  // The permissions page keeps its selected rule (or form field) in view instead of scrolling freely.
  const offset = permissionsView_ ? Math.max(0, Math.min(max, permissionsView_.focusRow - contentHeight + 2, Math.max(0, permissionsView_.focusRow - 3)))
    : Math.min(max, offsets[tab?.id ?? ''] ?? 0);
  const items = tab?.toggles ? choices[tab.id] ?? tab.toggles : undefined;
  const thumb = bar ? scrollThumb({rows: contentHeight, offset, total: lines.length}) : [];
  const selected = Math.min(Math.max(0, (items?.length ?? 1) - 1), focused[tab?.id ?? ''] ?? 0);
  const toggleHeight = Math.max(1, contentHeight - 1);
  const hasLinesWithItems = Boolean(items && lines.length > 0);
  const visibleToggleCount = hasLinesWithItems
    ? Math.min(items!.length, Math.max(1, contentHeight - 4))
    : toggleHeight;
  const start = Math.max(0, Math.min(selected - Math.floor(visibleToggleCount / 2), (items?.length ?? 0) - visibleToggleCount));

  const changeItems = (update: (items: readonly CommandToggle[]) => readonly CommandToggle[]) => {
    if (!tab || !items || saving || pendingSave.current) return;
    const next = update(itemDrafts.current[tab.id] ?? items);
    itemDrafts.current = {...itemDrafts.current, [tab.id]: next};
    setChoices(itemDrafts.current);
  };
  const changeAppearance = (update: (value: StatusbarAppearance) => StatusbarAppearance) => {
    if (!tab?.statusbar || saving || pendingSave.current) return;
    const next = update(appearanceDrafts.current[tab.id] ?? tab.statusbar.appearance);
    appearanceDrafts.current = {...appearanceDrafts.current, [tab.id]: next};
    setAppearances(appearanceDrafts.current);
  };
  const saveCurrent = () => {
    if (!tab || !items || !onSave || saving || pendingSave.current) return;
    pendingSave.current = true;
    const appearance = appearanceDrafts.current[tab.id] ?? tab.statusbar?.appearance;
    try {
      const result = onSave(tab.id, itemDrafts.current[tab.id] ?? items, appearance);
      void Promise.resolve(result).then(() => {pendingSave.current = false;}, () => {pendingSave.current = false;});
    } catch (error) {pendingSave.current = false; throw error;}
  };

  // Settings edit values in a fixed order. Only status-bar modules have ordering semantics.
  const reorderable = tab?.id === 'statusbar';
  const toggle = (at: number) => {
    if (!tab || !items || saving) return;
    changeItems(current => current.map((item, i) => i === at ? {...item, enabled: !item.enabled} : item));
  };
  const changeValue = (at: number, direction: number) => {
    if (!tab || !items || saving) return;
    changeItems(current => current.map((item, i) => i !== at ? item
      : item.options?.length ? cycleToggleOption(item, direction) : {...item, enabled: !item.enabled}));
  };
  const reorder = (at: number, direction: number) => {
    if (!tab || !items || saving || !reorderable) return;
    const changed = moveToggle(items, at, direction);
    changeItems(current => moveToggle(current, at, direction).items);
    setFocused(previous => ({...previous, [tab.id]: changed.index}));
  };
  const adjustItem = reorderable ? reorder : changeValue;

  const leave = (action: () => void) => {if (!saving && !pendingSave.current) action();};
  const back = () => {
    if (saving || pendingSave.current) return;
    if (confirm) onAction?.(confirm.tabId, 'cancel_confirm');
    else if (tab?.permissions && (permissionsUi.form || permissionsUi.confirmDelete)) {
      setPermissionsUi(reducePermissions(tab.permissions, permissionsUi, '', {escape: true}).ui);
    } else onClose();
  };

  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.escape) {back(); return;}
    if (confirm) {
      onAction?.(confirm.tabId, input === 'y' || input === 'Y' || key.return ? confirm.action : 'cancel_confirm');
      return;
    }
    if (tab?.permissions && (permissionsUi.form || permissionsUi.confirmDelete)) {
      const step = reducePermissions(tab.permissions, permissionsUi, input, key);
      setPermissionsUi(step.ui);
      if (step.action) onAction?.(tab.id, step.action);
      return;
    }
    if (key.ctrl || key.meta || saving || pendingSave.current) return;
    const letter = input.toLowerCase();
    key = {...key, upArrow: key.upArrow || letter === 'w', downArrow: key.downArrow || letter === 's',
      leftArrow: key.leftArrow || letter === 'a', rightArrow: key.rightArrow || letter === 'd'};
    if (key.tab && hasTabBar) {
      const step = key.shift ? -1 : 1;
      setActive(tabs[(index + tabs.length + step) % tabs.length]!.id);
      setFocusArea('tabs');
      return;
    }
    if (!tab) return;
    // StatusbarEditor owns its top boundary. The other pages use the first visible item or scroll origin.
    const atTop = items ? !tab.statusbar && !selected : tab.permissions ? !selectedRule(tab.permissions, permissionsUi) : !offset;
    const nav = hasTabBar && tabNavigation(key, onTabs, atTop);
    if (nav === 'tabs') return setFocusArea('tabs');
    if (onTabs) {
      if (nav === 'body' || input === ' ') setFocusArea('content');
      if (nav === 'prev' || nav === 'next') {
        const target = tabs[index + (nav === 'prev' ? -1 : 1)];
        if (target) setActive(target.id);
      }
      return;
    }
    const tabAction = tab.actions?.find(item => item.key === letter);
    if (tabAction && !key.leftArrow && !key.rightArrow && !key.upArrow && !key.downArrow) {onAction?.(tab.id, tabAction.id); return;}
    if (items) {
      if (key.return) return saveCurrent();
      if (tab.statusbar) return;
      if (key.upArrow || key.downArrow) return moveFocus(key.upArrow ? -1 : 1);
      const item = items[selected];
      if (!item) return;
      if (key.leftArrow || key.rightArrow) {
        const step = key.leftArrow ? -1 : 1;
        if (!reorderable && !item.options?.length) {
          if (item.enabled !== (step > 0)) toggle(selected);
          return;
        }
        if (item.options && item.options[item.options.indexOf(item.value ?? '') + step] === undefined) return;
        adjustItem(selected, step);
      } else if (input === '[' || input === ']' || input === '<' || input === '>') {
        adjustItem(selected, input === '[' || input === '<' ? -1 : 1);
      } else if (input === ' ') {
        if (item.options?.length) adjustItem(selected, 1);
        else toggle(selected);
      }
      return;
    }

    if (tab.permissions) {
      const step = reducePermissions(tab.permissions, permissionsUi, input, key);
      setPermissionsUi(step.ui);
      if (step.action) onAction?.(tab.id, step.action);
      if (step.handled) return;
    }
    if (modeTab) {
      const ids = modeTab.options.map(option => option.id), at = Math.max(0, ids.indexOf(shownMode ?? modeTab.current));
      const step = key.leftArrow ? -1 : (input === ' ' || input === 'm' || input === 'M' || key.rightArrow) ? 1 : 0;
      if (step && ids.length) {
        const target = key.leftArrow || key.rightArrow ? at + step : (at + step + ids.length) % ids.length;
        if (ids[target]) setModeDraft(ids[target]);
        return;
      }
      if (key.return) {
        if (draftMode) onAction?.(tab.id, 'set_mode:' + draftMode);
        return;
      }
    }

    let next: number | undefined;
    if (key.upArrow || key.downArrow) next = offset + (key.upArrow ? -1 : 1);
    if (key.pageUp || key.pageDown) next = offset + (key.pageUp ? -contentHeight : contentHeight);
    if (key.home || key.end) next = key.home ? 0 : max;
    if (next !== undefined) setOffsets(previous => ({...previous, [tab.id]: Math.max(0, Math.min(max, next))}));
  });

  const itemHelp = reorderable ? '←→ Reorder · Space Toggle'
    : items?.[selected]?.options?.length ? '←→ Previous/next · Space Next'
    : '← Off · → On · Space Toggle';
  const footer = saving ? 'Saving...'
    : confirm ? 'y Confirm · any other key Cancel'
    : onTabs ? (columns < 46 ? '←→ Tabs · ↓ Enter · Esc Back' : '←→ / Tab Switch · ↓ / Enter Content · Esc Back')
    : permissionsView_ ? permissionsView_.footer
    : modeTab ? (draftMode ? 'Enter Apply and save · Space / ←→ Change · Esc Discard' : 'Space / m / ←→ Change mode · ↑↓ Scroll · Esc Back')
    : tab?.actions?.length ? tab.actions.map(item => item.key + ' ' + item.label).join(' · ') + ' · ↑↓ Scroll · Esc Back'

    : columns < 52 && items ? '↑↓ Move · Enter Save · Esc Discard'
    : items ? `${hasTabBar ? 'Tab Switch · ' : ''}↑↓ Select · Enter ${hasTabBar ? 'Apply tab' : 'Save'} · Esc ${hasTabBar ? 'Close / discard unsaved' : 'Discard'}`
    : columns < 55 ? (hasTabBar ? 'Tab Switch · ↑↓ Scroll · Esc Back' : '↑↓ Scroll · Esc Back')
    : `${hasTabBar ? 'Tab Switch · ' : ''}↑↓ / PgUp PgDn Scroll · Esc Back`;

  const padding = panePadding(width), contentTop = y + frame.bodyY, tabBarY = contentTop - 2;
  const pointer = usePointer(), hoverColor = useAccent();
  const tabStrip = hasTabBar ? tabRow({focused: onTabs, tabs: tabs.map(item => ({id: item.id, label: item.title})), active: tab?.id ?? '', windowColor: hoverColor, width: columns, y: tabBarY, x0: padding, pointer}) : undefined;
  const tabCells = tabStrip?.regions ?? [];
  const activate = (click: EditorClick) => {
    if (confirm && click.kind === 'confirm') {onAction?.(confirm.tabId, click.yes ? confirm.action : 'cancel_confirm'); return;}
    if (tab?.permissions) {
      const step = reduceClick(tab.permissions, permissionsUi, click);
      setPermissionsUi(step.ui);
      if (step.action) onAction?.(tab.id, step.action);
    } else if (modeTab && click.kind === 'mode') setModeDraft(click.id);
    else if (modeTab && click.kind === 'save-mode' && draftMode && tab) onAction?.(tab.id, 'set_mode:' + draftMode);
  };
  const moveFocus = (delta: number) => {
    if (!tab || !items) return;
    setFocusArea('content');
    setFocused(previous => ({...previous, [tab.id]: Math.max(0, Math.min(items.length - 1, (previous[tab.id] ?? 0) + delta))}));
  };
  const ui = permissionsUi, permDirty = Boolean(tab?.permissions && ui.draftMode !== undefined && ui.draftMode !== tab.permissions.mode.current);
  const rule = tab?.permissions ? selectedRule(tab.permissions, ui) : undefined, ruleIndex = rule && tab?.permissions ? tab.permissions.rules.indexOf(rule) : -1;
  const saveMode = () => {if (tab && draftMode) onAction?.(tab.id, 'set_mode:' + draftMode);};
  const footerActions: readonly FooterAction[] = confirm ? [
    {label: 'y Confirm', run: () => activate({kind: 'confirm', yes: true})}, {label: 'any other key Cancel', run: () => activate({kind: 'confirm', yes: false})}]
    : onTabs ? [{label: 'Esc Back', run: onClose}]
    : permissionsView_ ? (ui.form ? [{label: 'Enter Add', run: () => activate({kind: 'submit'})}, {label: 'Esc Cancel', run: () => activate({kind: 'cancel'})}]
      : ui.confirmDelete ? [{label: 'y Delete', run: () => activate({kind: 'confirm', yes: true})}, {label: 'any other key Cancel', run: () => activate({kind: 'confirm', yes: false})}]
      : permDirty && ruleIndex < 0 ? [{label: 'Enter Save mode', run: () => activate({kind: 'save-mode'})}, {label: 'Esc Discard', run: onClose}]
      : [{label: 'n Add', run: () => activate({kind: 'add'})}, ...(ruleIndex >= 0 ? [{label: 'x / Del Delete', run: () => activate({kind: 'delete', index: ruleIndex})}] : []), {label: 'Esc Back', run: onClose}])
    : modeTab ? (draftMode ? [{label: 'Enter Apply and save', run: saveMode}, {label: 'Esc Discard', run: onClose}] : [{label: 'Esc Back', run: onClose}])
    : tab?.actions?.length ? [...tab.actions.map(item => ({label: item.key + ' ' + item.label, run: () => onAction?.(tab.id, item.id)})), {label: 'Esc Back', run: onClose}]

    : items ? [{label: 'Enter ' + (hasTabBar && columns >= 52 ? 'Apply tab' : 'Save'), run: saveCurrent}, {label: 'Esc ' + (hasTabBar && columns >= 52 ? 'Close / discard unsaved' : 'Discard'), run: onClose}]
    : [{label: 'Esc Back', run: onClose}];
  const footerText = error || notice || footer;
  const footerView = footerParts(footerText, error || notice || saving ? [] : footerActions, width, y, height, false, frameOptions);
  const hoveredFooter = hitFooter(footerView, pointer);

  const toggleRows = items && !tab?.statusbar ? planToggleList({items, saved: tab?.toggles, selected: onTabs ? -1 : selected, start,
    count: visibleToggleCount, reorderable, width: columns, x: padding, y: contentTop, pointer, disabled: saving, hoverColor}) : [];
  useMouse(event => {
    if (saving || pendingSave.current || event.x < 0 || event.x >= width || event.y < y || event.y >= y + height) return;
    const wheel = event.action === 'wheel_up' ? -1 : event.action === 'wheel_down' ? 1 : 0;
    if (wheel) {
      if (confirm || permissionsUi.form || permissionsUi.confirmDelete) return;
      setFocusArea('content');
      if (tab?.statusbar) return;
      if (items) moveFocus(wheel);
      else if (tab?.permissions && !permissionsUi.form && !permissionsUi.confirmDelete) {
        setPermissionsUi(reducePermissions(tab.permissions, permissionsUi, '', wheel < 0 ? {upArrow: true} : {downArrow: true}).ui);
      } else if (tab) setOffsets(previous => ({...previous, [tab.id]: Math.max(0, Math.min(max, offset + wheel * 3))}));
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const clickedFooter = hitFooter(footerView, event);
    if (clickedFooter?.run) {clickedFooter.run(); return;}
    const clickedTab = tabCells.find(cell => inRegion(event, cell.region));
    if (clickedTab) {
      if (confirm || permissionsUi.form || permissionsUi.confirmDelete) return;
      const target = clickedTab.id === '' ? tabs[(index + tabs.length + compactTabStep(clickedTab, event.x)) % tabs.length] : tabs.find(item => item.id === clickedTab.id);
      if (target) {setActive(target.id); setFocusArea('tabs');}
      return;
    }
    if (tab?.statusbar) {
      if (event.y >= contentTop && event.y < contentTop + contentHeight) setFocusArea('content');
      return;
    }
    if (tab && items && event.y >= contentTop && event.y < contentTop + visibleToggleCount) {
      const row = toggleRows[event.y - contentTop];
      if (!row) return;
      const at = row.index, item = items[at]!, zone = toggleZone(row.hits, event);
      if (!zone) return;
      setFocusArea('content');
      setFocused(previous => ({...previous, [tab.id]: at}));
      if (zone !== 'row') adjustItem(at, zone === 'dec' ? -1 : 1);
      else if (item.options?.length) changeValue(at, 1);
      else toggle(at);
      return;
    }
    if (tab && !items && event.y >= contentTop && event.y < contentTop + contentHeight) {
      const line = lines[offset + event.y - contentTop], hit = line ? hitAt(line, event.x - padding) : undefined;
      if (confirm && hit?.kind !== 'confirm') return;
      setFocusArea('content');
      if (hit) activate(hit);
    }
  });
  const lineHover = (row: DisplayRow, at: number): EditorClick | undefined =>
    pointer && pointer.y === contentTop + at && pointer.x >= padding && pointer.x < padding + columns ? hitAt(row, pointer.x - padding) : undefined;

  return (
    <CommandPane title={title} top={y} {...(onCloseSettings ? {onBack: () => leave(onClose), backLabel: 'Settings'} : {})}
      onClose={() => leave(onCloseSettings ?? onClose)}
      width={width} height={height} footer={footerText} parts={footerView} hovered={hoveredFooter} hoverColor={hoverColor}
      tabDivider tabLights={tabRowLights(tabStrip)} motion={motion}
      tabs={tabStrip ? <Text wrap="truncate">{tabStrip.segments.map((part, at) =>
        <Text key={at} bold={part.bold === true} color={part.color}>{part.text}</Text>)}</Text> : null}>
      <Box height={contentHeight} flexShrink={0} overflow="hidden" flexDirection="column">
        {tab?.statusbar && items ? <StatusbarEditor key={tab.id} items={items} appearance={appearances[tab.id] ?? tab.statusbar.appearance}
          status={tab.statusbar.status} width={columns} height={contentHeight} x={padding} y={contentTop}
          active={!onTabs} disabled={saving} isLocked={() => saving || pendingSave.current} error={error}
          onItems={changeItems} onAppearance={changeAppearance}
          onFocusTabs={() => {if (hasTabBar) setFocusArea('tabs');}}/> : items ? (
          <>
            <ToggleList plan={toggleRows} count={visibleToggleCount}/>
            <Text color={error ? palette.error : palette.muted} wrap="truncate">
              {clipLine(error || (onTabs ? '' : reorderable ? itemHelp + ' · Order sets narrow-screen priority' : itemHelp), columns)}
            </Text>
            {hasLinesWithItems && (
              <Box flexDirection="column" marginTop={1} overflow="hidden">
                {lines.slice(0, Math.max(0, contentHeight - visibleToggleCount - 2)).map((line, i) => <DisplayLine key={i} row={line}/>)}
              </Box>
            )}
          </>
        ) : (
          lines.slice(offset, offset + contentHeight).map((line, i) => bar
            ? <Box key={i} height={1} flexShrink={0}><Box width={columns - SCROLL_BAR_COLS} flexShrink={0}><DisplayLine row={line} hovered={lineHover(line, i)} hoverColor={hoverColor}/></Box><Text color={thumb[i]?.color ?? palette.muted}>{thumb[i]?.text ?? ' '}</Text></Box>
            : <DisplayLine key={i} row={line} hovered={lineHover(line, i)} hoverColor={hoverColor}/>)
        )}
      </Box>
    </CommandPane>
  );
}
