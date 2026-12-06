import React, {useRef, useState, type ReactElement} from 'react';
import {Box, Text, useInput} from 'ink';
import type {AnamnesisControlId, AnamnesisData} from '../../runtime/anamnesis-view.js';
import {palette} from '../appearance/theme.js';
import {PanelFrame, footerParts, hitFooter, panelRows, type FooterAction} from '../components/panel-frame.js';
import {inRegion, useHoverColor, useMouse, usePointer} from '../terminal/mouse.js';
import {anamnesisLayout, initialAnamnesisState, stepAnamnesis, type AnamnesisCommand, type AnamnesisEffect, type AnamnesisViewState} from './anamnesis-layout.js';
import type {Seg} from './settings-layout.js';

function Line({segs}: {segs: readonly Seg[]}) {
  return <Box height={1} flexShrink={0} overflow="hidden"><Text wrap="truncate">{segs.map((seg, index) =>
    <Text key={index} color={seg.color} bold={seg.bold === true} italic={seg.italic === true} underline={seg.underline === true} {...(seg.bg ? {backgroundColor: seg.bg} : {})}>{seg.text}</Text>)}</Text></Box>;
}

const WHEEL_DETAIL_LINES = 3;

/**
 * `/anamnesis` page: Memory and learned Skills as rounded-corner cards (unread cards carry an accent frame and `NEW!`), plus a Controls tab
 * for manual recap/dream, model selection and auto-harvest switches. Keyboard, mouse and clickable footer hints share `stepAnamnesis`.
 */
export function AnamnesisPage({data, width, height, y = 0, error = '', notice = '', onClose, onMarkRead, onEdit, onRemove, onPromote, onControl}: {
  data: AnamnesisData; width: number; height: number; /** Screen row of the page's top rule. */ y?: number;
  error?: string; notice?: string;
  onClose(): void;
  onMarkRead(kind: 'memory' | 'skill', id: string): void;
  onEdit(kind: 'memory' | 'skill', id: string): void;
  onRemove(kind: 'memory' | 'skill', id: string): void;
  onPromote(kind: 'memory' | 'skill', id: string): void;
  onControl(id: AnamnesisControlId): void;
}): ReactElement {
  const view = useRef<AnamnesisViewState>(initialAnamnesisState(data));
  const dataRef = useRef(data); dataRef.current = data;
  const [, rerender] = useState(0);
  const pointer = usePointer(), hoverColor = useHoverColor(palette.accent);
  const plan = anamnesisLayout({data, state: view.current, width, height, y, pointer, hoverColor, error, notice});
  view.current = plan.state;
  const latest = useRef(plan); latest.current = plan;

  const apply = (effect: AnamnesisEffect | undefined) => {
    if (!effect) return;
    if (effect.kind === 'close') onClose();
    else if (effect.kind === 'markRead') onMarkRead(effect.itemKind, effect.id);
    else if (effect.kind === 'edit') onEdit(effect.itemKind, effect.id);
    else if (effect.kind === 'remove') onRemove(effect.itemKind, effect.id);
    else if (effect.kind === 'promote') onPromote(effect.itemKind, effect.id);
    else onControl(effect.id);
  };
  const run = (command: AnamnesisCommand) => {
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
    if (!view.current.open && (key.leftArrow || (key.tab && key.shift))) {run({kind: 'tabStep', delta: -1}); return;}
    if (!view.current.open && (key.rightArrow || key.tab)) {run({kind: 'tabStep', delta: 1}); return;}
    if (key.upArrow) {run({kind: 'move', delta: -1}); return;}
    if (key.downArrow) {run({kind: 'move', delta: 1}); return;}
    if (key.pageUp || key.pageDown) {
      const step = view.current.open ? latest.current.bodyRows : Math.max(1, Math.floor(latest.current.bodyRows / 5));
      run({kind: 'move', delta: (key.pageUp ? -1 : 1) * step});
      return;
    }
    if (key.home || key.end) {run({kind: 'edge', end: Boolean(key.end)}); return;}
    if (key.return) {run({kind: 'open', index: -1}); return;}
    const lower = input.toLowerCase();
    if (lower === 'e') run({kind: 'edit'});
    else if (lower === 'd') run({kind: 'delete'});
    else if (lower === 'p') run({kind: 'promote'});
  });

  const actions: readonly FooterAction[] = plan.footer.actions.map(item => ({label: item.label, run: () => run(item.command)}));
  const footerView = footerParts(plan.footer.text, actions, width, y, height);
  const hoveredFooter = hitFooter(footerView, pointer);

  useMouse(event => {
    if (event.x < 0 || event.x >= width || event.y < y || event.y >= y + height) return;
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

  const frame = panelRows(height);
  return <PanelFrame title="Anamnesis" width={width} height={height} footer={plan.footer.text} parts={footerView} hovered={hoveredFooter} hoverColor={hoverColor} bleed>
    <Line segs={plan.tabs}/>
    <Box height={1} flexShrink={0}/>
    <Box flexDirection="column" height={Math.max(0, frame.bodyHeight - 2)} flexShrink={0} overflow="hidden">
      {plan.rows.map((segs, index) => <Line key={index} segs={segs}/>)}
    </Box>
  </PanelFrame>;
}
