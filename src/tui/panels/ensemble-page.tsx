import {tabNavigation} from '../components/tab-row.js';
import React, {useRef, useState, type ReactElement} from 'react';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {Box, Text, useInput} from 'ink';
import type {EnsembleData, EnsembleSkillAction} from '../../runtime/ensemble-view.js';
import {pageGround} from '../appearance/page-ground.js';
import {palette} from '../appearance/theme.js';
import {HintText} from '../components/key-hints.js';
import {TabDividerRule, footerParts, hitFooter, panePadding, panelRows, type FooterAction} from '../components/panel-frame.js';
import {inRegion, usePointer, useMouse} from '../terminal/mouse.js';
import {clipLine} from '../terminal/text.js';
import {ensembleLayout, initialState, stepEnsemble, stripLeads, type EnsembleCommand, type EnsembleEffect, type EnsembleState, type Seg} from './ensemble-layout.js';

function Line({segs}: {segs: readonly Seg[]}) {
  return <Box height={1} flexShrink={0} overflow="hidden"><Text wrap="truncate">{segs.map((seg, index) =>
    <Text key={index} color={seg.color} bold={seg.bold === true} italic={seg.italic === true} {...(seg.bg ? {backgroundColor: seg.bg} : {})}>{seg.text}</Text>)}</Text></Box>;
}
const readTextFile = (path: string): string | undefined => {try {return readFileSync(path, 'utf8');} catch {return undefined;}};
const WHEEL_LINES = 3;

/**
 * /ensemble: one tab per actor; each tab is a single scrolling page (profile, parameters, session figures, prompts) with Tools and Skills trees
 * (folders open and close by Space, Enter and a click). `/skills` opens the page straight on the Skills tree.
 * Keyboard, mouse and the footer buttons all run the same commands (`stepEnsemble`); editing is delegated to the host (`onEdit`), never done here.
 */
export function EnsemblePage({data, width, height, y = 0, notice = '', home = homedir(), readText = readTextFile, onClose, onModel, onEdit, onNotice, onRestore, onSkill}: {
  data: EnsembleData; width: number; height: number; /** Screen row of the page's top rule. */ y?: number; notice?: string; home?: string;
  readText?: (path: string) => string | undefined;
  onClose(): void; onModel(actorId: string): void; onEdit(path: string): void; onNotice?(text: string): void;
  /** Moves an archived skill back; the host refreshes `data` afterwards. */
  onRestore?(name: string): void;
  /** Retires, shares or unshares one skill (asked and confirmed on the page); the host refreshes `data` afterwards. */
  onSkill?(action: EnsembleSkillAction): void;
}): ReactElement {
  const start = Math.max(0, data.actors.findIndex(actor => actor.id === data.initial));
  const view = useRef<EnsembleState>(initialState(start, data.initialRoute === 'skills' ? {kind: 'skills'} : {kind: 'main'}));
  const dataRef = useRef(data); dataRef.current = data;
  const [, rerender] = useState(0);
  const pointer = usePointer();
  const plan = ensembleLayout({data, state: view.current, width, height, y, pointer, home, readText, notice});
  view.current = plan.state;
  const latest = useRef(plan); latest.current = plan;

  const apply = (effect: EnsembleEffect | undefined) => {
    if (!effect) return;
    if (effect.kind === 'close') onClose();
    else if (effect.kind === 'model') onModel(effect.actorId);
    else if (effect.kind === 'edit') onEdit(effect.path);
    else if (effect.kind === 'restore') onRestore?.(effect.name);
    else if (effect.kind === 'skill') onSkill?.(effect.action);
    else onNotice?.(effect.text);
  };
  const run = (command: EnsembleCommand) => {
    const result = stepEnsemble(view.current, command, latest.current, dataRef.current);
    view.current = result.state;
    rerender(count => count + 1);
    apply(result.effect);
  };

  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.escape) {run({kind: 'back'}); return;}
    const state = view.current;
    if (key.tab) {run({kind: 'tabStep', delta: key.shift ? -1 : 1}); return;}
    const upArrow = key.upArrow || input === 'w', downArrow = key.downArrow || input === 's';
    const leftArrow = key.leftArrow || input === 'a', rightArrow = key.rightArrow || input === 'd';
    const tree = state.route.kind === 'tools' || state.route.kind === 'skills';
    const atTop = state.scroll === 0 && (tree || state.route.kind === 'main' ? state.selected === 0 : true);
    const nav = tabNavigation({upArrow, downArrow, leftArrow, rightArrow, return: key.return || input === ' '}, !!state.tabsFocused, atTop);
    if (nav === 'tabs' || nav === 'body') {run({kind: 'focus', tabs: nav === 'tabs'}); return;}
    if (nav === 'prev' || nav === 'next') {run({kind: 'adjacent', delta: nav === 'prev' ? -1 : 1}); return;}
    if (state.tabsFocused || leftArrow || rightArrow) return;
    if (input === ' ' && tree) {run({kind: 'fold'}); return;}
    if (upArrow || downArrow) {run({kind: 'move', delta: upArrow ? -1 : 1}); return;}
    if (key.pageUp || key.pageDown) {run({kind: 'page', delta: key.pageUp ? -1 : 1}); return;}
    if (key.home || key.end) {run({kind: 'edge', end: Boolean(key.end)}); return;}
    if (key.return || input === ' ') {run({kind: 'open', index: -1}); return;}
    if (input === 'm') {run({kind: 'model'}); return;}
    if (input === 'e') run({kind: 'edit'});
    else if (input === 'r') run({kind: 'restore'});
    else if (input === 'h') run({kind: 'share'});
    else if (input === 'u') run({kind: 'unshare'});
    else if (input === 'x') run({kind: 'retire'});
  });

  const actions: readonly FooterAction[] = plan.footer.actions.map(item => ({label: item.label, run: () => run(item.command)}));
  const footerView = footerParts(plan.footer.text, actions, width, y, height);
  const hoveredFooter = hitFooter(footerView, pointer);
  useMouse(event => {
    if (event.x < 0 || event.x >= width || event.y < y || event.y >= y + height) return;
    const wheel = event.action === 'wheel_up' ? -1 : event.action === 'wheel_down' ? 1 : 0;
    if (wheel) {
      const route = latest.current.state.route.kind;
      run({kind: 'scroll', delta: wheel * (route === 'tools' || route === 'skills' ? 1 : WHEEL_LINES)});
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const clickedFooter = hitFooter(footerView, event);
    if (clickedFooter?.run) {clickedFooter.run(); return;}
    const hit = latest.current.hits.find(candidate => inRegion(event, candidate.region));
    if (!hit) return;
    // A click on a main-page row selects it before it opens, so the cursor follows what was used.
    if (hit.command.kind === 'open' && hit.command.index >= 0) {
      const route = latest.current.state.route.kind;
      view.current = {...view.current, selected: hit.command.index};
      if (route === 'main' || route === 'tools' || route === 'skills') {run(hit.command); return;}
    }
    run(hit.command);
  });

  const padding = panePadding(width), columns = Math.max(1, width - 2 * padding), frame = panelRows(height);
  const rule = <Box height={1} flexShrink={0}><Text color={plan.color} wrap="truncate">{'─'.repeat(width)}</Text></Box>;
  const strip = <Box height={1} flexShrink={0}><Text wrap="truncate">{plan.tabs.map((seg, index) =>
    <Text key={index} color={seg.color} bold={seg.bold === true}>{seg.text}</Text>)}</Text></Box>;
  return <Box width={width} height={height} flexShrink={0} overflow="hidden" flexDirection="column" {...pageGround()()}>
    {stripLeads() ? <>{strip}<TabDividerRule columns={width} color={plan.color} lights={[{...plan.tabSpan, intensity: 1}]}/></> : <>{rule}{strip}</>}
    <Box height={frame.bodyHeight} flexShrink={0} overflow="hidden" flexDirection="column">
      {plan.rows.map((segs, index) => <Line key={index} segs={segs}/>)}
    </Box>
    <Box height={1} flexShrink={0} paddingX={padding}><HintText text={clipLine(plan.footer.text, columns)} parts={footerView.length ? footerView : undefined} hovered={hoveredFooter} hoverColor={plan.color}/></Box>
    {height >= 4 && rule}
  </Box>;
}
