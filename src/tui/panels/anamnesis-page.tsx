import {tabNavigation} from '../components/tab-row.js';
import React, {useRef, useState, type ReactElement} from 'react';
import {Box, Text, useInput} from 'ink';
import type {AnamnesisControlId, AnamnesisData, AnamnesisTarget} from '../../runtime/anamnesis-view.js';
import {PanelFrame, TabDividerRule, footerParts, hitFooter, panePadding, panelRows, type FooterAction} from '../components/panel-frame.js';
import {inRegion, useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {anamnesisLayout, initialAnamnesisState, stepAnamnesis, type AnamnesisCommand, type AnamnesisEffect, type AnamnesisViewState} from './anamnesis-layout.js';
import {RevisionPreview, type RevisionActions} from './anamnesis-revision.js';
import {encodeSegs} from './settings-layout.js';

const WHEEL_DETAIL_LINES = 3;

/**
 * `/anamnesis` page: Memory and learned Skills as rounded-corner cards (unread cards carry an accent frame and `NEW!`), plus a Controls tab
 * for manual recap/dream, model selection and auto-harvest switches. Keyboard, mouse and clickable footer hints share `stepAnamnesis`.
 */
export function AnamnesisPage({data, width, height, y = 0, motion = true, error = '', notice = '', onClose, onMarkRead, onEdit, onRemove, onPromote, onControl, onRevision, onRestore}: RevisionActions & {
  data: AnamnesisData; width: number; height: number; /** Screen row of the page's top rule. */ y?: number; motion?: boolean;
  error?: string; notice?: string;
  onClose(): void;
  onMarkRead(kind: 'memory' | 'skill', id: string): void;
  onEdit(kind: 'memory' | 'skill', id: string): void;
  onRemove(kind: 'memory' | 'skill', id: string): void;
  onPromote(kind: 'memory' | 'skill', id: string): void;
  onControl(id: AnamnesisControlId): void;
}): ReactElement {
  const [revision, preview] = useState<AnamnesisTarget>();
  const view = useRef<AnamnesisViewState>(initialAnamnesisState(data));
  const dataRef = useRef(data); dataRef.current = data;
  const [, rerender] = useState(0);
  const pointer = usePointer(), hoverColor = useAccent();
  const left = useRef<typeof pointer>(null), resting = !!pointer && left.current?.x === pointer.x && left.current.y === pointer.y;
  const plan = anamnesisLayout({data, state: view.current, width, height, y, pointer, hoverColor, error, notice, resting});
  view.current = plan.state;
  const latest = useRef(plan); latest.current = plan;

  const apply = (effect: AnamnesisEffect | undefined) => {
    if (!effect) return;
    if (effect.kind === 'revision') preview(effect.target);
    else if (effect.kind === 'close') onClose();
    else if (effect.kind === 'markRead') onMarkRead(effect.itemKind, effect.id);
    else if (effect.kind === 'edit') onEdit(effect.itemKind, effect.id);
    else if (effect.kind === 'remove') onRemove(effect.itemKind, effect.id);
    else if (effect.kind === 'promote') onPromote(effect.itemKind, effect.id);
    else onControl(effect.id);
  };
  const run = (command: AnamnesisCommand) => {
    left.current = pointer;
    const result = stepAnamnesis(view.current, command, latest.current, dataRef.current);
    view.current = result.state;
    rerender(count => count + 1);
    apply(result.effect);
  };

  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (view.current.confirm) {
      run({kind: 'confirm', yes: input === 'y' || input === 'Y' || Boolean(key.return)});
      return;
    }
    if (key.escape) {run({kind: 'back'}); return;}
    if (key.ctrl || key.meta) return;
    const state = view.current;
    if (key.tab && !state.open) {run({kind: 'tabStep', delta: key.shift ? -1 : 1}); return;}
    const upArrow = key.upArrow || input === 'w', downArrow = key.downArrow || input === 's';
    const leftArrow = key.leftArrow || input === 'a', rightArrow = key.rightArrow || input === 'd';
    const tiles = state.open ? undefined : latest.current.step;
    const atTop = (tiles ? tiles('up') === state.selected[state.tab] : state.selected[state.tab] === 0) && (state.tab !== 'overview' || latest.current.overviewTargets.length > 0 || state.scroll.overview === 0);
    const nav = state.open ? undefined : tabNavigation({upArrow, downArrow, leftArrow, rightArrow, return: key.return || input === ' '}, !!state.tabsFocused, atTop);
    if (nav === 'tabs' || nav === 'body') {run({kind: 'focus', tabs: nav === 'tabs'}); return;}
    if (nav === 'prev' || nav === 'next') {run({kind: 'adjacent', delta: nav === 'prev' ? -1 : 1}); return;}
    if (state.tabsFocused) return;
    if (tiles) {
      const way = upArrow ? 'up' : downArrow ? 'down' : leftArrow ? 'left' : rightArrow ? 'right' : key.pageUp ? 'pageUp' : key.pageDown ? 'pageDown' : key.home ? 'home' : key.end ? 'end' : undefined;
      if (way) {run({kind: 'select', index: tiles(way)}); return;}
    }
    if (leftArrow || rightArrow) return;
    if (upArrow || downArrow) {run({kind: 'move', delta: upArrow ? -1 : 1}); return;}
    if (key.pageUp || key.pageDown) {
      const step = view.current.open ? latest.current.bodyRows : Math.max(1, Math.floor(latest.current.bodyRows / 5));
      run({kind: 'move', delta: (key.pageUp ? -1 : 1) * step});
      return;
    }
    if (key.home || key.end) {run({kind: 'edge', end: Boolean(key.end)}); return;}
    if (key.return || input === ' ') {run({kind: 'open', index: -1}); return;}
    const lower = input.toLowerCase();
    if (lower === 'v') run({kind: 'revision'});
    else if (lower === 'e') run({kind: 'edit'});
    else if (lower === 'x') run({kind: 'delete'});
    else if (lower === 'p') run({kind: 'promote'});
  }, {isActive: !revision});

  const actions: readonly FooterAction[] = plan.footer.actions.map(item => ({label: item.label, run: () => run(item.command)}));
  const footerView = footerParts(plan.footer.text, actions, width, y, height);
  const hoveredFooter = hitFooter(footerView, pointer);

  useMouse(event => {
    if (revision || event.x < 0 || event.x >= width || event.y < y || event.y >= y + height) return;
    const wheel = event.action === 'wheel_up' ? -1 : event.action === 'wheel_down' ? 1 : 0;
    if (wheel) {
      if (view.current.confirm) return;
      run({kind: 'scroll', delta: wheel * (view.current.open || view.current.tab === 'overview' ? WHEEL_DETAIL_LINES : 1)});
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const clickedFooter = hitFooter(footerView, event);
    if (clickedFooter?.run) {clickedFooter.run(); return;}
    const hit = latest.current.hits.find(candidate => inRegion(event, candidate.region));
    if (hit) run(hit.command);
  });

  if (revision) return <RevisionPreview target={revision} width={width} height={height} y={y}
    onRevision={onRevision} onRestore={onRestore} onBack={() => preview(undefined)}/>;

  const frame = panelRows(height);
  const bodyRowsHeight = Math.max(0, frame.bodyHeight - 2);
  const bodyText = plan.rows.slice(0, bodyRowsHeight).map(encodeSegs).join('\n');
  const padding = panePadding(width), columns = Math.max(1, width - padding * 2);
  return <PanelFrame title="Anamnesis" width={width} height={height} footer={plan.footer.text} parts={footerView} hovered={hoveredFooter} hoverColor={hoverColor} bleed>
    <Box height={1} flexShrink={0} overflow="hidden"><Text wrap="truncate">{encodeSegs(plan.tabs)}</Text></Box>
    <TabDividerRule columns={columns} color={hoverColor} lights={plan.tabLights} motion={motion} padding={padding}/>
    <Box flexDirection="column" height={bodyRowsHeight} flexShrink={0} overflow="hidden">
      <Text wrap="truncate">{bodyText}</Text>
    </Box>
  </PanelFrame>;
}
