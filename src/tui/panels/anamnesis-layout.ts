/**
 * Pure layout and reducer for `/anamnesis`: three tabs (`Memory`, `Skills`, `Controls`), rounded-corner cards for Memory and learned Skills,
 * full-text detail view on open, external edit (`e`), delete/archive with inline confirmation (`d`), and promote/demote for learned skills (`p`).
 * Drawing and mouse hit-testing come from this one plan.
 */
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type {AnamnesisControlId, AnamnesisData, AnamnesisMemoryItem, AnamnesisSkillItem, AnamnesisTabId} from '../../runtime/anamnesis-view.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {panePadding, panelRows} from '../components/panel-frame.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipLine, safeText} from '../terminal/text.js';
import {CARD_HEIGHT, roundedCard} from './card-frame.js';
import type {Seg} from './settings-layout.js';

export const EMPTY_MEMORY_TEXT = 'No records yet. Anamnesis saves them when a prompt cache is about to expire, and you can ask any actor to remember something.';
export const EMPTY_SKILLS_TEXT = 'No learned skills yet. Anamnesis writes them during cache harvests; hand-written skills live in /skills.';
export const ANAMNESIS_TABS: readonly AnamnesisTabId[] = ['memory', 'skills', 'controls'];

export interface AnamnesisOpenItem {
  readonly kind: 'memory' | 'skill';
  readonly id: string;
  readonly scroll: number;
}
export interface AnamnesisConfirm {
  readonly kind: 'memory' | 'skill';
  readonly id: string;
  readonly prompt: string;
}
export interface AnamnesisViewState {
  readonly tab: AnamnesisTabId;
  readonly selected: Readonly<Record<AnamnesisTabId, number>>;
  readonly scroll: Readonly<Record<AnamnesisTabId, number>>;
  readonly open?: AnamnesisOpenItem | undefined;
  readonly confirm?: AnamnesisConfirm | undefined;
}

export type AnamnesisCommand =
  | {readonly kind: 'tab'; readonly tab: AnamnesisTabId}
  | {readonly kind: 'tabStep'; readonly delta: -1 | 1}
  | {readonly kind: 'move'; readonly delta: number}
  | {readonly kind: 'scroll'; readonly delta: number}
  | {readonly kind: 'edge'; readonly end: boolean}
  | {readonly kind: 'open'; readonly index: number}
  | {readonly kind: 'edit'}
  | {readonly kind: 'delete'}
  | {readonly kind: 'confirm'; readonly yes: boolean}
  | {readonly kind: 'promote'}
  | {readonly kind: 'back'};

export type AnamnesisEffect =
  | {readonly kind: 'close'}
  | {readonly kind: 'markRead'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'edit'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'remove'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'promote'; readonly id: string}
  | {readonly kind: 'control'; readonly id: AnamnesisControlId};

export interface AnamnesisHit {readonly region: Region; readonly command: AnamnesisCommand}
export interface AnamnesisLayout {
  readonly tabs: readonly Seg[];
  readonly rows: readonly (readonly Seg[])[];
  readonly hits: readonly AnamnesisHit[];
  readonly footer: {readonly text: string; readonly actions: readonly {readonly label: string; readonly command: AnamnesisCommand}[]};
  readonly state: AnamnesisViewState;
  readonly bodyRows: number;
  readonly detailMaxScroll: number;
}

export function initialAnamnesisState(data: AnamnesisData): AnamnesisViewState {
  const tab: AnamnesisTabId = data.initialTab ?? 'memory';
  const controlIndex = data.initialControl ? Math.max(0, data.controls.findIndex(item => item.id === data.initialControl)) : 0;
  let memoryIndex = 0, skillIndex = 0;
  let open: AnamnesisOpenItem | undefined;
  if (data.initialOpen) {
    if (tab === 'memory') {
      const at = data.memories.findIndex(item => item.id === data.initialOpen || item.name === data.initialOpen);
      if (at >= 0) {memoryIndex = at; open = {kind: 'memory', id: data.memories[at]!.id, scroll: 0};}
    } else if (tab === 'skills') {
      const target = data.initialOpen.toLowerCase();
      const at = data.skills.findIndex(item => item.id === target || item.name === target);
      if (at >= 0) {skillIndex = at; open = {kind: 'skill', id: data.skills[at]!.id, scroll: 0};}
    }
  }
  return {tab, selected: {memory: memoryIndex, skills: skillIndex, controls: controlIndex}, scroll: {memory: 0, skills: 0, controls: 0}, ...(open ? {open} : {})};
}

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).find(line => line.trim())?.replace(/^#+\s*/, '').trim() ?? '';
}

export function memoryCardMeta(item: AnamnesisMemoryItem): string {
  return [item.actor, item.scope, item.type, item.learnedAt].filter(Boolean).join(' · ');
}

export function skillCardMeta(item: AnamnesisSkillItem): string {
  const actorPart = item.category ? item.actor + '/' + item.category : item.actor;
  const usesText = item.uses === 1 ? '1 use' : item.uses + ' uses';
  return [actorPart, item.scope, item.learnedAt, usesText].filter(Boolean).join(' · ');
}

function wrapText(text: string, room: number): string[] {
  return wrapAnsi(safeText(text), Math.max(1, room), {hard: true, trim: false}).split('\n');
}

function tabLabel(id: AnamnesisTabId, data: AnamnesisData): string {
  if (id === 'controls') return 'Controls';
  const list = id === 'memory' ? data.memories : data.skills;
  const unread = list.filter(item => item.unread).length;
  const base = id === 'memory' ? 'Memory' : 'Skills';
  if (!list.length) return base;
  return unread ? `${base} (${list.length} · ${unread} new)` : `${base} (${list.length})`;
}

function detailRows(data: AnamnesisData, open: AnamnesisOpenItem, columns: number): {readonly title: string; readonly rows: Seg[][]} | undefined {
  const field = (label: string, value: string, tone: 'normal' | 'muted' = 'normal'): Seg[][] => {
    const head = label + ':', headWidth = stringWidth(head) + 1;
    const style = tone === 'muted' ? {color: palette.muted} : {color: palette.fg, bold: true};
    if (headWidth > Math.floor(columns / 2)) {
      return [[{text: head, color: palette.panelLabel}], ...wrapText(value, columns - 2).map(line => [{text: '  ' + line, ...style}])];
    }
    return wrapText(value, columns - headWidth).map((line, i) => i === 0
      ? [{text: head, color: palette.panelLabel}, {text: ' ' + line, ...style}]
      : [{text: ' '.repeat(headWidth) + line, ...style}]);
  };
  const bodyLines = (text: string): Seg[][] => text.split(/\r?\n/).flatMap(line =>
    line.trim() ? wrapText(line, columns).map(part => [{text: part, color: palette.fg}]) : [[{text: ' ', color: palette.fg}]]);

  if (open.kind === 'memory') {
    const item = data.memories.find(entry => entry.id === open.id);
    if (!item) return undefined;
    const rows: Seg[][] = [
      ...field('Description', item.description),
      ...field('Scope', item.scope + ' · ' + item.type),
      ...(item.actor ? field('Actor', item.actor) : []),
      ...(item.learnedAt ? field('Learned', item.learnedAt, 'muted') : []),
      ...field('File', item.filePath, 'muted'),
      [{text: ' ', color: palette.fg}],
      [{text: 'Content', color: palette.accent, bold: true}],
      ...bodyLines(item.content),
    ];
    return {title: 'Memory · ' + item.id, rows};
  }
  const item = data.skills.find(entry => entry.id === open.id);
  if (!item) return undefined;
  const usesText = item.uses === 1 ? '1 use' : item.uses + ' uses';
  const learnedMeta = [item.learnedAt, item.learnedBy ? 'by ' + item.learnedBy : undefined].filter(Boolean).join(' · ');
  const rows: Seg[][] = [
    ...field('Description', item.description),
    ...field('Actor', item.category ? item.actor + '/' + item.category : item.actor),
    ...field('Scope', item.scope),
    ...(learnedMeta ? field('Learned', learnedMeta, 'muted') : []),
    ...field('Usage', usesText, 'muted'),
    ...field('File', item.filePath, 'muted'),
    [{text: ' ', color: palette.fg}],
    [{text: 'Content', color: palette.accent, bold: true}],
    ...bodyLines(item.body),
  ];
  return {title: 'Skills · ' + item.name, rows};
}

function countFor(tab: AnamnesisTabId, data: AnamnesisData): number {
  return tab === 'memory' ? data.memories.length : tab === 'skills' ? data.skills.length : data.controls.length;
}

export function anamnesisLayout(input: {
  data: AnamnesisData; state: AnamnesisViewState; width: number; height: number; y: number;
  pointer: Pointer | null; hoverColor: string; error?: string; notice?: string;
}): AnamnesisLayout {
  const {data, width, height, y, pointer, hoverColor, error = '', notice = ''} = input;
  const padding = panePadding(width), columns = Math.max(1, width - 2 * padding), frame = panelRows(height);
  const bodyY = y + frame.bodyY;
  const padSeg = (): Seg => ({text: ' '.repeat(padding), color: palette.fg});

  // Normalize state against current data (e.g., after an item was deleted or archived).
  const tab = input.state.tab;
  const clampSel = (t: AnamnesisTabId) => {
    const n = countFor(t, data);
    return n ? Math.max(0, Math.min(n - 1, input.state.selected[t] ?? 0)) : 0;
  };
  const selected: Record<AnamnesisTabId, number> = {
    memory: clampSel('memory'), skills: clampSel('skills'), controls: clampSel('controls'),
  };
  let open = input.state.open;
  if (open) {
    const exists = open.kind === 'memory'
      ? data.memories.some(item => item.id === open!.id)
      : data.skills.some(item => item.id === open!.id);
    if (!exists) open = undefined;
  }
  let confirm = input.state.confirm;
  if (confirm) {
    const exists = confirm.kind === 'memory'
      ? data.memories.some(item => item.id === confirm!.id)
      : data.skills.some(item => item.id === confirm!.id);
    if (!exists) confirm = undefined;
  }

  const hits: AnamnesisHit[] = [];

  // Row 0 of body: tab strip (or detail breadcrumb when an item is open).
  const tabRowY = bodyY;
  const tabsSegs: Seg[] = [padSeg()];
  if (open) {
    const backLabel = '← Back';
    const backRegion: Region = {y: tabRowY, x0: padding, x1: padding + stringWidth(backLabel)};
    const backHover = inRegion(pointer, backRegion);
    hits.push({region: backRegion, command: {kind: 'back'}});
    tabsSegs.push({text: backLabel, color: backHover ? hoverColor : palette.muted, ...(backHover ? {bold: true} : {})});
    const detail = detailRows(data, open, columns);
    const crumb = ' · ' + (detail?.title ?? open.id);
    tabsSegs.push({text: clipLine(crumb, Math.max(1, columns - stringWidth(backLabel))), color: palette.accent, bold: true});
  } else {
    const labels = ANAMNESIS_TABS.map(id => ({id, title: tabLabel(id, data)}));
    const fits = stringWidth(labels.map(item => '  ' + item.title + '  ').join('')) <= columns;
    if (fits) {
      let x = padding;
      for (const item of labels) {
        const active = item.id === tab;
        const text = (active ? '❯ ' : '  ') + item.title + '  ';
        const region: Region = {y: tabRowY, x0: x, x1: x + stringWidth(text)};
        const hovered = !active && inRegion(pointer, region);
        hits.push({region, command: {kind: 'tab', tab: item.id}});
        tabsSegs.push({text, color: active ? palette.accent : hovered ? hoverColor : palette.muted, bold: active || hovered});
        x += stringWidth(text);
      }
    } else {
      const idx = ANAMNESIS_TABS.indexOf(tab);
      const text = clipLine('❯ ' + tabLabel(tab, data) + ' · ' + (idx + 1) + '/' + ANAMNESIS_TABS.length, columns);
      hits.push({region: {y: tabRowY, x0: padding, x1: padding + columns}, command: {kind: 'tabStep', delta: 1}});
      tabsSegs.push({text, color: palette.accent, bold: true});
    }
  }

  // Body rows sit below tab bar (1 row) + spacer (1 row).
  const contentTop = bodyY + 2;
  const contentHeight = Math.max(1, frame.bodyHeight - 2);
  const rows: Seg[][] = [];

  // Optional inline confirmation banner (takes 3 rows at the top of content).
  let reserved = 0;
  if (confirm) {
    const confirmY = contentTop + 1;
    const yesText = '  [y] / Enter Confirm';
    const sepText = ' · ';
    const noText = 'any other key Cancel';
    const yesRegion: Region = {y: confirmY, x0: padding, x1: padding + stringWidth(yesText)};
    const noX = padding + stringWidth(yesText + sepText);
    const noRegion: Region = {y: confirmY, x0: noX, x1: noX + stringWidth(noText)};
    const yesHover = inRegion(pointer, yesRegion), noHover = inRegion(pointer, noRegion);
    hits.push({region: yesRegion, command: {kind: 'confirm', yes: true}});
    hits.push({region: noRegion, command: {kind: 'confirm', yes: false}});
    rows.push([padSeg(), {text: clipLine('▲ ' + confirm.prompt, columns), color: palette.warning, bold: true}]);
    rows.push([padSeg(),
      {text: yesText, color: yesHover ? hoverColor : palette.muted, ...(yesHover ? {bold: true} : {})},
      {text: sepText, color: palette.muted},
      {text: noText, color: noHover ? hoverColor : palette.muted, ...(noHover ? {bold: true} : {})},
    ]);
    rows.push([{text: ' ', color: palette.fg}]);
    reserved = 3;
  }

  const listTop = contentTop + reserved;
  const listHeight = Math.max(1, contentHeight - reserved);
  const nextScroll: Record<AnamnesisTabId, number> = {...input.state.scroll};
  let detailMaxScroll = 0;

  if (open) {
    const detail = detailRows(data, open, columns)!;
    detailMaxScroll = Math.max(0, detail.rows.length - listHeight);
    const clamped = Math.max(0, Math.min(detailMaxScroll, open.scroll));
    open = {...open, scroll: clamped};
    for (const line of detail.rows.slice(clamped, clamped + listHeight)) {
      rows.push([padSeg(), ...line]);
    }
  } else if (tab === 'memory' || tab === 'skills') {
    const items = tab === 'memory'
      ? data.memories.map(item => ({
        title: item.id,
        description: item.description || firstNonEmptyLine(item.content),
        meta: memoryCardMeta(item),
        unread: item.unread,
      }))
      : data.skills.map(item => ({
        title: item.name,
        description: item.description || firstNonEmptyLine(item.body),
        meta: skillCardMeta(item),
        unread: item.unread,
      }));

    if (!items.length) {
      const empty = tab === 'memory' ? EMPTY_MEMORY_TEXT : EMPTY_SKILLS_TEXT;
      for (const line of wrapText(empty, columns).slice(0, listHeight)) {
        rows.push([padSeg(), {text: line, color: palette.muted, italic: true}]);
      }
      nextScroll[tab] = 0;
    } else {
      const totalRows = items.length * CARD_HEIGHT;
      const maxScroll = Math.max(0, totalRows - listHeight);
      const selIndex = selected[tab];
      const selTop = selIndex * CARD_HEIGHT, selBottom = selTop + CARD_HEIGHT;
      let scroll = Math.max(0, Math.min(maxScroll, input.state.scroll[tab] ?? 0));
      if (selTop < scroll) scroll = selTop;
      if (selBottom > scroll + listHeight) scroll = Math.max(0, selBottom - listHeight);
      scroll = Math.max(0, Math.min(maxScroll, scroll));
      nextScroll[tab] = scroll;

      // Determine which card (if any) is hovered so the whole 5-row card highlights together, instantly.
      let hoveredIndex = -1;
      if (!confirm && pointer && pointer.x >= padding && pointer.x < padding + columns && pointer.y >= listTop && pointer.y < listTop + listHeight) {
        const virtualRow = scroll + (pointer.y - listTop);
        const idx = Math.floor(virtualRow / CARD_HEIGHT);
        if (idx >= 0 && idx < items.length) hoveredIndex = idx;
      }

      const startCard = Math.floor(scroll / CARD_HEIGHT);
      const endCard = Math.min(items.length, Math.ceil((scroll + listHeight) / CARD_HEIGHT));
      const renderedRows: {readonly segs: Seg[]; readonly cardIndex: number}[] = [];
      for (let i = startCard; i < endCard; i++) {
        const card = roundedCard({
          width: columns,
          title: items[i]!.title,
          description: items[i]!.description,
          meta: items[i]!.meta,
          unread: items[i]!.unread,
          selected: i === selIndex,
          hovered: i === hoveredIndex,
          unreadColor: palette.accent,
          hoverColor,
        });
        for (const rowSegs of card) renderedRows.push({segs: rowSegs, cardIndex: i});
      }
      const skip = scroll - startCard * CARD_HEIGHT;
      renderedRows.slice(skip, skip + listHeight).forEach((entry, offset) => {
        const rowY = listTop + offset;
        rows.push([padSeg(), ...entry.segs]);
        if (!confirm) hits.push({region: {y: rowY, x0: padding, x1: padding + columns}, command: {kind: 'open', index: entry.cardIndex}});
      });
    }
  } else {
    // Controls tab: Recap now, Dream now, Model, auto switches.
    const controls = data.controls;
    const selIndex = selected.controls;
    const maxScroll = Math.max(0, controls.length - listHeight);
    let scroll = Math.max(0, Math.min(maxScroll, input.state.scroll.controls ?? 0));
    if (selIndex < scroll) scroll = selIndex;
    if (selIndex >= scroll + listHeight) scroll = selIndex - listHeight + 1;
    nextScroll.controls = scroll;
    const selectedBg = mixHex(hoverColor, palette.bg, 0.12);

    controls.slice(scroll, scroll + listHeight).forEach((rowItem, offset) => {
      const idx = scroll + offset, rowY = listTop + offset;
      const isSelected = idx === selIndex;
      const region: Region = {y: rowY, x0: padding, x1: padding + columns};
      const isHovered = !confirm && inRegion(pointer, region);
      const bg = isSelected ? selectedBg : undefined;
      const withBg = (seg: Seg): Seg => bg ? {...seg, bg} : seg;
      const marker = isSelected ? '❯ ' : '  ';
      const labelText = rowItem.label;
      const valueMax = Math.max(0, columns - 2 - stringWidth(labelText) - 2);
      const valueText = valueMax > 0 ? clipLine(rowItem.value, valueMax) : '';
      const gap = Math.max(1, columns - 2 - stringWidth(labelText) - stringWidth(valueText));
      const labelColor = isHovered ? hoverColor : isSelected ? palette.strong : palette.fg;
      const valueColor = rowItem.warning ? palette.warning : palette.muted;
      rows.push([
        {text: ' '.repeat(padding), color: palette.fg, ...(bg ? {bg} : {})},
        withBg({text: marker, color: isHovered ? hoverColor : palette.accent, bold: isSelected}),
        withBg({text: labelText, color: labelColor, bold: isSelected || isHovered}),
        withBg({text: ' '.repeat(gap), color: palette.fg}),
        ...(valueText ? [withBg({text: valueText, color: valueColor})] : []),
        {text: ' '.repeat(padding), color: palette.fg, ...(bg ? {bg} : {})},
      ]);
      if (!confirm) hits.push({region, command: {kind: 'open', index: idx}});
    });
  }

  while (rows.length < contentHeight) rows.push([{text: ' ', color: palette.fg}]);

  // Footer hints and clickable footer actions.
  const footerActions: {label: string; command: AnamnesisCommand}[] = [];
  if (confirm) {
    footerActions.push({label: 'y Confirm', command: {kind: 'confirm', yes: true}}, {label: 'any other key Cancel', command: {kind: 'confirm', yes: false}});
  } else if (open) {
    footerActions.push({label: 'e Edit', command: {kind: 'edit'}});
    if (open.kind === 'memory') {
      footerActions.push({label: 'd Delete', command: {kind: 'delete'}});
    } else {
      const skill = data.skills.find(item => item.id === open!.id);
      footerActions.push({label: 'd Archive', command: {kind: 'delete'}});
      if (skill) footerActions.push({label: skill.scope === 'project' ? 'p Promote' : 'p Demote', command: {kind: 'promote'}});
    }
    footerActions.push({label: 'Esc Back', command: {kind: 'back'}});
  } else if (tab === 'memory') {
    if (data.memories.length) {
      footerActions.push(
        {label: 'Enter Open', command: {kind: 'open', index: -1}},
        {label: 'e Edit', command: {kind: 'edit'}},
        {label: 'd Delete', command: {kind: 'delete'}},
      );
    }
    footerActions.push({label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}}, {label: 'Esc Close', command: {kind: 'back'}});
  } else if (tab === 'skills') {
    const skill = data.skills[selected.skills];
    if (skill) {
      footerActions.push(
        {label: 'Enter Open', command: {kind: 'open', index: -1}},
        {label: 'e Edit', command: {kind: 'edit'}},
        {label: 'd Archive', command: {kind: 'delete'}},
        {label: skill.scope === 'project' ? 'p Promote' : 'p Demote', command: {kind: 'promote'}},
      );
    }
    footerActions.push({label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}}, {label: 'Esc Close', command: {kind: 'back'}});
  } else {
    footerActions.push(
      {label: 'Enter Run', command: {kind: 'open', index: -1}},
      {label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}},
      {label: 'Esc Close', command: {kind: 'back'}},
    );
  }
  const footerHint = open && !confirm
    ? footerActions.slice(0, -1).map(a => a.label).join(' · ') + ' · ↑↓ Scroll · Esc Back'
    : footerActions.map(a => a.label).join(' · ');
  const footerText = error || notice || footerHint;

  return {
    tabs: tabsSegs,
    rows,
    hits,
    footer: {text: footerText, actions: error || notice ? [] : footerActions},
    state: {tab, selected, scroll: nextScroll, ...(open ? {open} : {}), ...(confirm ? {confirm} : {})},
    bodyRows: listHeight,
    detailMaxScroll,
  };
}

/** Pure state transition for keyboard, mouse and footer button commands. */
export function stepAnamnesis(
  state: AnamnesisViewState,
  command: AnamnesisCommand,
  plan: AnamnesisLayout,
  data: AnamnesisData,
): {readonly state: AnamnesisViewState; readonly effect?: AnamnesisEffect} {
  const current = plan.state;
  const activeItem = (): {readonly kind: 'memory' | 'skill'; readonly id: string; readonly label: string} | undefined => {
    if (current.open) return {...current.open, label: current.open.id};
    if (current.tab === 'memory') {
      const item = data.memories[current.selected.memory];
      return item ? {kind: 'memory', id: item.id, label: item.id} : undefined;
    }
    if (current.tab === 'skills') {
      const item = data.skills[current.selected.skills];
      return item ? {kind: 'skill', id: item.id, label: item.name} : undefined;
    }
    return undefined;
  };

  if (current.confirm) {
    if (command.kind === 'confirm' && command.yes) {
      const {kind, id} = current.confirm;
      const {confirm: _c, open: _o, ...rest} = current;
      return {state: rest, effect: {kind: 'remove', itemKind: kind, id}};
    }
    const {confirm: _c, ...rest} = current;
    return {state: rest};
  }

  switch (command.kind) {
    case 'back': {
      if (current.open) {
        const {open: _o, ...rest} = current;
        return {state: rest};
      }
      return {state: current, effect: {kind: 'close'}};
    }
    case 'tab': {
      const {open: _o, confirm: _c, ...rest} = current;
      return {state: {...rest, tab: command.tab}};
    }
    case 'tabStep': {
      if (current.open) return {state: current};
      const idx = ANAMNESIS_TABS.indexOf(current.tab);
      const next = ANAMNESIS_TABS[(idx + ANAMNESIS_TABS.length + command.delta) % ANAMNESIS_TABS.length]!;
      return {state: {...current, tab: next}};
    }
    case 'move': {
      if (current.open) {
        const scroll = Math.max(0, Math.min(plan.detailMaxScroll, current.open.scroll + command.delta));
        return {state: {...current, open: {...current.open, scroll}}};
      }
      const total = countFor(current.tab, data);
      if (!total) return {state: current};
      const next = Math.max(0, Math.min(total - 1, current.selected[current.tab] + command.delta));
      return {state: {...current, selected: {...current.selected, [current.tab]: next}}};
    }
    case 'scroll': {
      if (current.open) {
        const scroll = Math.max(0, Math.min(plan.detailMaxScroll, current.open.scroll + command.delta));
        return {state: {...current, open: {...current.open, scroll}}};
      }
      const total = countFor(current.tab, data);
      if (!total) return {state: current};
      const step = command.delta > 0 ? 1 : -1;
      const next = Math.max(0, Math.min(total - 1, current.selected[current.tab] + step));
      return {state: {...current, selected: {...current.selected, [current.tab]: next}}};
    }
    case 'edge': {
      if (current.open) {
        return {state: {...current, open: {...current.open, scroll: command.end ? plan.detailMaxScroll : 0}}};
      }
      const total = countFor(current.tab, data);
      if (!total) return {state: current};
      return {state: {...current, selected: {...current.selected, [current.tab]: command.end ? total - 1 : 0}}};
    }
    case 'open': {
      if (current.open) return {state: current};
      const idx = command.index >= 0 ? command.index : current.selected[current.tab];
      if (current.tab === 'controls') {
        const rowItem = data.controls[idx];
        if (!rowItem) return {state: current};
        return {state: {...current, selected: {...current.selected, controls: idx}}, effect: {kind: 'control', id: rowItem.id}};
      }
      if (current.tab === 'memory') {
        const item = data.memories[idx];
        if (!item) return {state: current};
        return {
          state: {...current, selected: {...current.selected, memory: idx}, open: {kind: 'memory', id: item.id, scroll: 0}},
          effect: {kind: 'markRead', itemKind: 'memory', id: item.id},
        };
      }
      const item = data.skills[idx];
      if (!item) return {state: current};
      return {
        state: {...current, selected: {...current.selected, skills: idx}, open: {kind: 'skill', id: item.id, scroll: 0}},
        effect: {kind: 'markRead', itemKind: 'skill', id: item.id},
      };
    }
    case 'edit': {
      const target = activeItem();
      if (!target) return {state: current};
      return {state: current, effect: {kind: 'edit', itemKind: target.kind, id: target.id}};
    }
    case 'delete': {
      const target = activeItem();
      if (!target) return {state: current};
      const prompt = target.kind === 'memory'
        ? 'Delete ' + target.label + '? This removes the file.'
        : 'Archive skill ' + target.label + '? You can restore it later from /skills.';
      return {state: {...current, confirm: {kind: target.kind, id: target.id, prompt}}};
    }
    case 'confirm':
      return {state: current};
    case 'promote': {
      const target = activeItem();
      if (!target || target.kind !== 'skill') return {state: current};
      return {state: current, effect: {kind: 'promote', id: target.id}};
    }
  }
}
