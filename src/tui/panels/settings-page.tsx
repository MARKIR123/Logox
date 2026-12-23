import React, {useRef, useState, type ReactElement} from 'react';
import {Box, Text, useInput} from 'ink';
import type {CommandToggle, SettingsItem, SettingsPageLink, SettingsSubPage, ThemePageData} from '../../runtime/command-surface.js';
import type {StatusbarAppearance} from '../../config/statusbar-preferences.js';
import {PanelFrame, footerParts, hitFooter, type FooterAction} from '../components/panel-frame.js';
import {inRegion, useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {changedDrafts, encodeSegs, enterCommand, entryValue, resetValue, settingsLayout, stepValue, type DraftValue, type SettingsCommand, type SettingsView} from './settings-layout.js';
import {TabbedPage} from './tabbed-page.js';
import {ThemePage} from './theme-page.js';

const TEXT_LIMIT = 64;
export const initialSettingsView: SettingsView = {drafts: {}, query: '', searching: false, selected: 0, scroll: 0, editing: undefined, confirming: false, saving: false, error: '', notice: ''};

/**
 * /settings: data-driven rows grouped on one page, values on the right, a description for the selected row, a search box and sub-pages.
 * Drafts stay in the page until Save; the host receives only the changed values. Keyboard, mouse and the footer buttons all run the same commands.
 */
export function SettingsPage({items, pages, initial, width, height, y = 0, motion = true, saving = false, error = '', notice = '', sub, theme, onSave, onPreview, onDiscard, onOpenPage, onCloseSub, onSubSave, onSubAction, onPreviewTheme, onToggleThemeBackground, onChooseTheme, onCloseTheme}: {
  items: readonly SettingsItem[]; pages: readonly SettingsPageLink[]; width: number; height: number; /** Screen row of the page's top rule. */ y?: number;
  /** Optional starting draft. Subsequent changes belong exclusively to this page. */
  initial?: Pick<SettingsView, 'drafts' | 'confirming'>;
  motion?: boolean; saving?: boolean; error?: string; notice?: string;
  /** The sub-page open over the settings; the settings keep their drafts underneath. */
  sub?: SettingsSubPage | undefined;
  /** The /theme page open over the settings (the Theme row); it previews, chooses and returns here. */
  theme?: ThemePageData | undefined;
  onPreviewTheme?(name: string): void;
  onToggleThemeBackground?(name: string): void;
  onChooseTheme?(name: string): void;
  onCloseTheme?(): void;
  onSave(changes: Record<string, DraftValue>): void;
  onPreview?(key: string, value: DraftValue): void;
  onDiscard(confirmed: boolean): void;
  onOpenPage(id: string): void;
  onCloseSub(): void;
  onSubSave?(tabId: string, items: readonly CommandToggle[], appearance?: StatusbarAppearance): void | Promise<void>;
  onSubAction?(tabId: string, action: string): void;
}): ReactElement {
  const view = useRef<SettingsView>(initial ? {...initialSettingsView, ...initial} : initialSettingsView);
  const beforeSearch = useRef({selected: 0, scroll: 0});
  const [, rerender] = useState(0);
  const pointer = usePointer(), hoverColor = useAccent();
  const pointerRef = useRef(pointer); pointerRef.current = pointer;
  const update = (patch: Partial<SettingsView>) => {view.current = {...view.current, ...patch}; rerender(count => count + 1);};
  const muted = view.current.hoverMuted;
  if (muted && pointer && (pointer.x !== muted.x || pointer.y !== muted.y)) view.current = {...view.current, hoverMuted: null};
  const plan = settingsLayout({items, pages, view: {...view.current, saving, error, notice}, width, height, y, pointer, hoverColor});
  // Selection and scroll are normalised by the plan; keep them so the next event starts from what is drawn.
  view.current = {...view.current, selected: plan.selected, scroll: plan.scroll};
  const latest = useRef(plan); latest.current = plan;
  const entryAt = (index: number) => latest.current.entries[index < 0 ? view.current.selected : index];

  const setDraft = (key: string, value: DraftValue) => {
    view.current = {...view.current, drafts: {...view.current.drafts, [key]: value}};
    onPreview?.(key, value);
    rerender(count => count + 1);
  };
  const commitEdit = () => {
    const entry = entryAt(-1);
    if (entry?.item && view.current.editing !== undefined) setDraft(entry.key, view.current.editing);
    update({editing: undefined});
  };
  const save = () => {
    if (saving) return;
    if (view.current.editing !== undefined) commitEdit();
    const changes = changedDrafts(items, view.current.drafts);
    if (Object.keys(changes).length) onSave(changes);
  };
  const closeSettings = () => {
    if (saving || theme?.saving || sub?.saving || view.current.confirming) return;
    // Unwind the child first so its preview is restored before checking the parent draft.
    if (theme) onCloseTheme?.();
    else if (sub) onCloseSub();
    if (view.current.editing !== undefined) commitEdit();
    if (Object.keys(changedDrafts(items, view.current.drafts)).length) update({confirming: true});
    else onDiscard(false);
  };
  const run = (command: SettingsCommand): void => {
    if (saving || sub || theme) return;
    if (view.current.confirming && command.kind !== 'confirm') return;
    if (view.current.editing !== undefined && ('index' in command || command.kind === 'search')) {
      if ('index' in command && command.index === view.current.selected) return;
      commitEdit();
    }
    if ('index' in command && view.current.searching) update({searching: false});
    const count = latest.current.entries.length;
    const select = (index: number) => update({selected: Math.max(0, Math.min(count - 1, index)), editing: undefined});
    switch (command.kind) {
      case 'move': if (command.delta !== 0 && count) select(view.current.selected + command.delta); return;
      case 'select': select(command.index); return;
      case 'section': {
        const entries = latest.current.entries;
        const groups = [...new Set(entries.map(current => current.group))];
        const current = entryAt(-1);
        if (!current) return;
        const target = groups[groups.indexOf(current.group) + command.delta];
        if (target) select(entries.findIndex(row => row.group === target));
        return;
      }
      case 'set': {
        const entry = entryAt(command.index);
        if (entry?.item && entryValue(entry, view.current.drafts) !== command.value) setDraft(entry.key, command.value);
        return;
      }
      case 'change': case 'toggle': {
        const index = command.index < 0 ? view.current.selected : command.index, entry = entryAt(index);
        if (index !== view.current.selected) select(index);
        if (!entry?.item || entry.item.kind === 'text') return;
        const current = entryValue(entry, view.current.drafts)!;
        setDraft(entry.key, stepValue(entry.item, current, command.kind === 'toggle' ? 1 : command.delta));
        return;
      }
      case 'edit': {
        const index = command.index < 0 ? view.current.selected : command.index, entry = entryAt(index);
        if (!entry?.item || entry.item.kind !== 'text') return;
        const current = entryValue(entry, view.current.drafts)!;
        update({selected: index, editing: String(current)});
        return;
      }
      case 'open': {
        const entry = entryAt(command.index);
        if (entry?.kind === 'page') {update({selected: command.index < 0 ? view.current.selected : command.index}); onOpenPage(entry.key.slice('page:'.length));}
        return;
      }
      case 'search':
        if (!view.current.query && !view.current.searching) beforeSearch.current = {selected: view.current.selected, scroll: view.current.scroll};
        update({searching: true, editing: undefined}); return;
      case 'searchDone': update({searching: false}); return;
      case 'searchClear': update({searching: false, query: '', ...beforeSearch.current}); return;
      case 'save': save(); return;
      case 'commit': commitEdit(); return;
      case 'cancelEdit': update({editing: undefined}); return;
      case 'discard':
        if (view.current.query || view.current.searching) {run({kind: 'searchClear'}); return;}
        run({kind: 'close'}); return;
      case 'close': closeSettings(); return;
      case 'confirm': if (command.yes) onDiscard(true); else update({confirming: false}); return;
    }
  };

  useInput((input, key) => {
    if (key.eventType === 'release' || sub || theme || saving) return;
    // Do not light up a stationary pointer when the list scrolls beneath it.
    view.current = {...view.current, hoverMuted: pointerRef.current};
    const state = view.current;
    if (state.confirming) {
      if (input === 'y' || input === 'Y') run({kind: 'confirm', yes: true});
      else if (input === 'n' || input === 'N' || key.escape) run({kind: 'confirm', yes: false});
      return;
    }
    if (latest.current.floor !== undefined) {
      if (key.escape) run({kind: 'close'});
      return;
    }
    if (state.editing !== undefined) {
      if (key.return) run({kind: 'commit'});
      else if (key.escape) run({kind: 'cancelEdit'});
      else if (key.backspace || key.delete) update({editing: [...state.editing].slice(0, -1).join('')});
      else if (key.ctrl && input === 'u') update({editing: ''});
      else if (key.ctrl && input === 's') save();
      else if (input && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(input)) update({editing: [...state.editing + input].slice(0, TEXT_LIMIT).join('')});
      return;
    }
    if (state.searching) {
      if (key.escape) run({kind: 'searchClear'});
      else if (key.return || key.downArrow || key.upArrow) {update({searching: false}); if (key.upArrow || key.downArrow) run({kind: 'move', delta: key.upArrow ? -1 : 1});}
      else if (key.backspace || key.delete) update({query: [...state.query].slice(0, -1).join(''), selected: 0, scroll: 0});
      else if (key.ctrl && input === 'u') update({query: '', selected: 0, scroll: 0});
      else if (input && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(input)) update({query: state.query + input, selected: 0, scroll: 0});
      return;
    }
    const count = latest.current.entries.length;
    if (key.escape) {run({kind: 'discard'}); return;}
    if (key.ctrl && input === 's') {save(); return;}
    if (key.ctrl || key.meta) return;
    const letter = input.toLowerCase();
    if (key.tab || input === '[' || input === ']') {run({kind: 'section', delta: key.shift || input === '[' ? -1 : 1}); return;}
    if (key.upArrow || letter === 'w') {run({kind: 'move', delta: -1}); return;}
    if (key.downArrow || letter === 's') {run({kind: 'move', delta: 1}); return;}
    if (key.pageUp || key.pageDown) {update({selected: Math.max(0, Math.min(count - 1, state.selected + (key.pageUp ? -1 : 1) * latest.current.listRows))}); return;}
    if (key.home || key.end) {update({selected: key.home ? 0 : Math.max(0, count - 1)}); return;}
    const left = key.leftArrow || letter === 'a';
    if (left || key.rightArrow || letter === 'd') {
      const entry = entryAt(-1), item = entry?.item;
      if (!entry || !item || item.kind === 'text') return;
      const value = entryValue(entry, state.drafts)!;
      if (item.kind === 'select' && item.options[item.options.indexOf(String(value)) + (left ? -1 : 1)] === undefined) return;
      run({kind: 'set', index: state.selected, value: item.kind === 'boolean' ? !left : stepValue(item, value, left ? -1 : 1)});
      return;
    }
    if (input === '/') {run({kind: 'search'}); return;}
    const entry = entryAt(-1);
    if (!entry) return;
    if (key.backspace || key.delete) {
      const value = resetValue(entry, state);
      if (value !== undefined) run({kind: 'set', index: state.selected, value});
      return;
    }
    if (key.return || (input === ' ' && entry.item?.kind === 'boolean')) run(enterCommand(entry));
  });

  const actions: readonly FooterAction[] = plan.footer.actions.map(part => ({label: part.label, run: () => run(part.command)}));
  const frame = {width, height, top: y, tabDivider: true, contextFooter: plan.footer.context};
  const footerView = footerParts(plan.footer.text, actions, width, y, height, false, frame);
  const hoveredFooter = hitFooter(footerView, pointer);
  useMouse(event => {
    if (sub || theme || saving || event.x < 0 || event.x >= width || event.y < y || event.y >= y + height) return;
    const wheel = event.action === 'wheel_up' ? -1 : event.action === 'wheel_down' ? 1 : 0;
    if (wheel) {
      if (!plan.floor && !view.current.confirming && view.current.editing === undefined) {
        view.current = {...view.current, hoverMuted: pointerRef.current};
        run({kind: 'move', delta: wheel});
      }
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const clickedFooter = hitFooter(footerView, event);
    if (clickedFooter?.run) {clickedFooter.run(); return;}
    const hit = latest.current.hits.find(candidate => inRegion(event, candidate.region));
    if (hit) run(hit.command);
  });

  if (theme) return <ThemePage onCloseSettings={closeSettings} themes={theme.themes} current={theme.current} backgrounds={theme.backgrounds} width={width} height={height} y={y} saving={theme.saving ?? false} error={theme.error ?? ''} notice={notice}
    onPreview={name => onPreviewTheme?.(name)} onToggleBackground={name => onToggleThemeBackground?.(name)} onChoose={name => onChooseTheme?.(name)} onCancel={() => onCloseTheme?.()}/>;
  if (sub) return <TabbedPage motion={motion} onCloseSettings={closeSettings} key={sub.id} title={sub.title} tabs={sub.tabs} initialTab={sub.initialTab} width={width} height={height} y={y}
    onClose={onCloseSub} saving={sub.saving ?? false} error={sub.error ?? ''} notice={notice}
    {...(sub.confirm ? {confirm: sub.confirm} : {})} {...(onSubSave ? {onSave: onSubSave} : {})} {...(onSubAction ? {onAction: onSubAction} : {})}/>;

  if (plan.floor !== undefined) return <Box width={width} height={height}><Text color={hoverColor} wrap="truncate">{plan.floor}</Text></Box>;
  const bodyText = plan.rows.map(encodeSegs).join('\n');
  return <PanelFrame title="Settings" {...frame} onClose={closeSettings}
    footer={plan.footer.text} parts={footerView} hovered={hoveredFooter} hoverColor={hoverColor} bleed
    header={<Text wrap="truncate">{encodeSegs(plan.header)}</Text>}>
    <Text wrap="truncate">{bodyText}</Text>
  </PanelFrame>;
}
