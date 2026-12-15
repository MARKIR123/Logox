import {useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Box, Text, useInput} from 'ink';
import {actorTabs, teamTabs, workbenchBlocks, type WorkbenchBlock, type WorkbenchTarget} from '../../commands/workbench.js';
import {row, rowText} from '../../commands/tab-rows.js';
import type {WorkbenchProviders, WorkbenchView} from '../../commands/workbench-model.js';
import type {EvalConfirmation, WorkbenchEvalActions} from '../../commands/workbench-evals.js';
import type {TelemetrySummaryV1} from '../../runtime/workbench-contracts.js';
import {expandedTint} from '../appearance/colors.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {PanelFrame, footerParts, hitFooter, panePadding, panelRows} from '../components/panel-frame.js';
import {overflows, SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {tabRow} from '../components/tab-row.js';
import {inRegion, useAccent, useMouse, usePointer, type Region} from '../terminal/mouse.js';
import {clipLine, displayWidth} from '../terminal/text.js';
import {FOLD_MARK_COLS, foldMarkText} from '../timeline/fold-mark.js';
import {tabDisplay} from './tabbed-page.js';

const windows = ['session', '7d', '30d', 'all'] as const;
type WindowLabel = typeof windows[number];
interface Position {actorId: string | null; tab: string; cursor?: string; offset?: number}
interface Line {
  cells: ReturnType<typeof tabDisplay>[number];
  target?: WorkbenchTarget;
  first?: boolean;
  mark?: boolean;
  expanded: boolean;
  indent: number;
  warning: boolean;
}
function layout(blocks: readonly WorkbenchBlock[], expanded: ReadonlySet<string>, width: number, accent: string) {
  const lines: Line[] = [], targets: {target: WorkbenchTarget; start: number; end: number}[] = [];
  for (const {rows, narrow, details, target, warning} of blocks) {
    const open = !!(target && details && expanded.has(target.id)), start = lines.length;
    const cols = Math.max(1, width - (target ? 2 : 0) - (details ? FOLD_MARK_COLS : 0));
    // Keep a short value beside its label even when the label alone takes half the pane.
    const primary = width < 48 ? (narrow ?? rows).map(item =>
      item.kind === 'field' && displayWidth(item.label) + 2 > Math.floor(cols / 2) && displayWidth(rowText(item)) <= cols
        ? row.text(rowText(item)) : item) : rows;
    const head = tabDisplay({id: '', title: '', lines: [], rows: primary}, cols, accent);
    head.forEach((cells, i) => lines.push({cells, ...(target ? {target} : {}), first: !i, mark: !!details && i === head.length - 1,
      expanded: open, indent: target ? 2 : 0, warning: !!warning}));
    if (target) targets.push({target, start, end: lines.length});
    if (open) for (const cells of tabDisplay({id: '', title: '', lines: [], rows: details}, Math.max(1, width - 2), accent)) {
      lines.push({cells, expanded: true, indent: 2, warning: false});
    }
  }
  return {lines, targets};
}

const noSubscription = () => () => {};
const noProgress = () => undefined;
export function WorkbenchPage({view, telemetry, evals, width, height, onClose}: {
  view: WorkbenchView; telemetry?: WorkbenchProviders['telemetry']; width: number; height: number; onClose(): void;
  evals?: WorkbenchEvalActions | undefined;
}) {
  const [pos, go] = useState<Position>({actorId: view.actorId, tab: 'overview'});
  const [parent, saveParent] = useState<Position>({actorId: null, tab: 'overview'});
  const [origin, saveOrigin] = useState<Position>();
  const [menu, showMenu] = useState<number>();
  const [expanded, expand] = useState<ReadonlySet<string>>(new Set());
  const [window, setWindow] = useState<WindowLabel>('7d');
  const [summaries, setSummaries] = useState<Partial<Record<WindowLabel, TelemetrySummaryV1 | null>>>({});
  const requested = useRef(new Set<WindowLabel>());
  const progress = useSyncExternalStore(evals?.subscribe ?? noSubscription, evals?.snapshot ?? noProgress);
  const [estimate, setReview] = useState<EvalConfirmation>();
  const review = estimate?.ready === progress ? estimate : undefined;
  const estimateRequest = useRef(0);
  const {actorId, tab} = pos, team = actorId === null, picking = menu !== undefined;
  const snapshot = view.snapshot, actors = snapshot?.actors ?? [];
  const owner = actors.findIndex(a => a.actorId === actorId);
  const accent = useAccent(), pointer = usePointer(), frame = panelRows(height), x0 = panePadding(width);
  const columns = Math.max(1, width - 2 * x0), rows = Math.max(1, frame.bodyHeight - 2);
  const top = frame.bodyY + 2;
  const tabs = (team ? teamTabs : actorTabs).map(label => ({id: label.toLowerCase(), label}));
  const chooseTab = (id: string) => {
    if (id !== tab) {
      estimateRequest.current++;
      setReview(undefined);
      go({actorId, tab: id});
      if (team) saveOrigin(undefined);
    }
    showMenu(undefined);
  };
  const stepTab = (step: number) => chooseTab(tabs[(tabs.findIndex(t => t.id === tab) + tabs.length + step) % tabs.length]!.id);
  const chooseWindow = (label: WindowLabel) => {
    setWindow(label);
    go({actorId, tab});
    if (label !== '7d' && !requested.current.has(label) && telemetry) {
      requested.current.add(label);
      // Key results by requested window. A slower read cannot replace a later selection.
      const show = (summary?: TelemetrySummaryV1) => setSummaries(old => ({...old, [label]: summary ?? null}));
      let pending: Promise<TelemetrySummaryV1 | undefined> | undefined;
      void telemetry({label}, snapshot?.skills, job => {pending = job;}).catch(() => undefined).then(async cached => {
        show(cached);
        const fresh = await pending;
        if (fresh) show(fresh);
      });
    }
  };
  const stepWindow = (step: number) => chooseWindow(windows[(windows.indexOf(window) + windows.length + step) % windows.length]!);
  const summary = window === '7d' ? snapshot?.telemetry : summaries[window] ?? undefined;
  const loading = !!telemetry && tab === 'telemetry' && window !== '7d' && !(window in summaries);
  const blocks = useMemo((): WorkbenchBlock[] => {
    if (picking) return actors.map(a => ({target: {kind: 'actor', id: a.actorId},
      rows: [{kind: 'text', text: a.name + ' · ' + a.role + ' · ' + a.state}]}));
    if (loading) return [{rows: [{kind: 'text', text: 'Loading telemetry…'}]}];
    return workbenchBlocks({...view, actorId}, tab, summary, progress, review);
  }, [view, actorId, tab, summary, loading, picking, actors, progress, review]);
  const {lines, targets} = useMemo(() => {
    const full = layout(blocks, expanded, columns, accent);
    return overflows(rows, full.lines.length) ? layout(blocks, expanded, columns - SCROLL_BAR_COLS, accent) : full;
  }, [blocks, expanded, columns, rows, accent]);
  const max = Math.max(0, lines.length - rows), cols = columns - (max ? SCROLL_BAR_COLS : 0);
  const focus = picking ? targets[menu] : targets.find(t => t.target.id === pos.cursor) ?? targets[0];
  const clamp = (n: number) => Math.max(0, Math.min(max, n));
  const offset = clamp(picking ? (focus?.start ?? 0) - Math.floor(rows / 2) : pos.offset ?? (pos.cursor ? (focus?.start ?? 0) - 1 : 0));
  const thumb = scrollThumb({rows, total: lines.length, offset});
  const visible = (n: number) => n >= offset && n < offset + rows;
  const scroll = (n: number) => {
    const next = clamp(n);
    const chosen = targets.find(t => t.end > next && t.start < next + rows);
    go({actorId, tab, offset: next, ...(chosen ? {cursor: chosen.target.id} : {})});
  };
  const move = (delta: number) => {
    if (picking) {showMenu(Math.max(0, Math.min(actors.length - 1, menu + delta))); return;}
    const at = focus && visible(focus.start) ? targets.indexOf(focus) : -1;
    const next = at >= 0 ? targets[at + delta] : targets.find(t => visible(t.start));
    if (!next || (delta > 0 && next.start > offset + rows) || (delta < 0 && next.end < offset)) {
      go({...pos, offset: clamp(offset + delta)});
      return;
    }
    go({...pos, cursor: next.target.id, offset: clamp(Math.min(next.start, Math.max(offset, next.end - rows)))});
  };
  const switchActor = (id: string) => {
    showMenu(undefined);
    go({actorId: id, tab: team ? 'overview' : tab});
  };
  const stepActor = (delta: number) => {
    if (actors.length) switchActor(actors[(owner + actors.length + delta) % actors.length]!.actorId);
  };
  const toggleMenu = () => showMenu(picking || owner < 0 ? undefined : owner);
  const back = () => {
    if (review) {setReview(undefined); go({actorId, tab});}
    else if (picking) showMenu(undefined);
    else if (origin) {go(origin); saveOrigin(undefined);}
    else if (!team) go(parent);
    else onClose();
  };
  const activate = (target: WorkbenchTarget) => {
    const here = {...pos, cursor: target.id, offset};
    if (target.kind === 'eval' && evals) {
      if (target.action === 'replay') {
        go({...here, cursor: 'eval:' + target.runId});
        void evals.replay(target.runId);
        return;
      }
      go({actorId, tab});
      setReview(undefined);
      if (target.action === 'quick' || target.action === 'full') {
        const request = ++estimateRequest.current;
        void evals.estimate(target.action).then(result => {
          if (request === estimateRequest.current) setReview(result);
        });
      } else if (target.action === 'confirm') void review?.confirm();
      else if (target.action === 'cancel') void evals.cancel();
    } else if (target.kind === 'actor') {
      if (team) saveParent(here);
      switchActor(target.id);
    } else if (target.kind === 'asset') {
      saveOrigin(here);
      expand(new Set([...expanded, target.id]));
      go({actorId: null, tab: 'assets', cursor: target.id});
    } else {
      const next = new Set(expanded);
      if (next.has(target.id)) next.delete(target.id); else next.add(target.id);
      expand(next);
      const start = targets.find(t => t.target.id === target.id)!.start;
      go({...here, offset: next.has(target.id) ? Math.max(offset, start - Math.max(0, rows - 4)) : offset});
    }
  };
  const enter = () => {if (focus && (visible(focus.start) || visible(focus.end - 1))) activate(focus.target);};
  const strip = tabRow({tabs, active: tab, width: columns, windowColor: accent, x0, y: frame.bodyY, pointer});
  const selector = tab === 'telemetry' ? tabRow({tabs: windows.map(id => ({id, label: id})), active: window,
    width: columns, windowColor: accent, x0, y: frame.bodyY + 1, pointer}) : undefined;
  const title = 'Workbench · ' + (actorId ?? 'Team');
  const controls: {text: string; region: Region; run(): void}[] = [];
  let right = columns;
  function control(text: string, run: () => void) {
    const size = displayWidth(text);
    if (right < size) return;
    controls.unshift({text, region: {x0: x0 + right - size, x1: x0 + right, y: frame.bodyY - 1}, run});
    right -= size + 1;
  }
  if (!team) {
    if (columns >= displayWidth('[◀ Team] [Actor ▾]')) control('[Actor ▾]', toggleMenu);
    control('[◀ Team]', () => {showMenu(undefined); go(parent);});
  } else if (origin) control('[◀ ' + origin.actorId + ']', back);
  const heading = clipLine(title, Math.max(0, right));
  const header = <Text wrap="truncate"><Text color={accent} bold>{heading}</Text>
    {' '.repeat(Math.max(0, (controls[0]?.region.x0 ?? x0) - x0 - displayWidth(heading)))}
    {controls.map((c, i) => <Text key={i} color={inRegion(pointer, c.region) ? accent : palette.fg} bold={inRegion(pointer, c.region)}>{i ? ' ' : ''}{c.text}</Text>)}</Text>;
  const footerActions = [
    {label: 'Esc ' + (team && !origin && !review ? 'Close' : 'Back'), run: back},
    ...(targets.length ? [{label: 'Enter ' + (picking || focus?.target.kind === 'eval' ? 'Choose' : focus?.target.kind === 'fold' ? (expanded.has(focus.target.id) ? 'Fold' : 'Expand') : 'Open'), run: enter}] : []),
    ...(!team ? [{label: 'a Actors', run: toggleMenu}] : []),
    ...(selector ? [{label: '] Window', run: () => stepWindow(1)}] : []),
  ];
  const hints = footerActions.map(a => a.label);
  if (picking) hints.push('↑↓ Select');
  else {
    hints.push('←→ Tabs', '↑↓ Move');
    if (!team) hints.push('[ ] Actor');
  }
  while (displayWidth(hints.join(' · ')) > columns) hints.pop();
  const footer = hints.join(' · ');
  const parts = footerParts(footer, footerActions, width, 0, height);
  useInput((input, key) => {
    if (key.ctrl || key.eventType === 'release') return;
    if (key.escape) back();
    else if (key.return || input === ' ') enter();
    else if (!team && input === 'a') toggleMenu();
    else if (key.upArrow || key.downArrow) move(key.upArrow ? -1 : 1);
    else if (picking) {
      if (key.leftArrow || key.rightArrow) move(key.leftArrow ? -1 : 1);
    } else if (key.tab || key.leftArrow || key.rightArrow) stepTab(key.shift || key.leftArrow ? -1 : 1);
    else if (input === '[' || input === ']') {
      const step = input === '[' ? -1 : 1;
      if (selector) stepWindow(step); else if (!team) stepActor(step);
    } else if (key.pageDown || key.pageUp) scroll(offset + (key.pageDown ? rows : -rows));
    else if (key.home || key.end) scroll(key.home ? 0 : max);
  });
  const hits = lines.slice(offset, offset + rows).map((line, i) => {
    const button = line.target?.kind === 'eval';
    const start = x0 + (button ? line.indent : 0);
    const end = button ? start + line.cells.reduce((n, c) => n + displayWidth(c.text), 0) : x0 + cols;
    return {line, region: {x0: start, x1: end, y: top + i}};
  });
  useMouse(event => {
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      const d = event.action === 'wheel_up' ? -1 : 1;
      if (picking) move(d);
      else if (event.y === frame.bodyY) stepTab(d);
      else if (selector && event.y === frame.bodyY + 1) stepWindow(d);
      else scroll(offset + d * 3);
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const button = controls.find(c => inRegion(event, c.region)) ?? hitFooter(parts, event);
    if (button) {button.run?.(); return;}
    const clicked = strip.regions.find(t => inRegion(event, t.region));
    if (clicked) {if (clicked.id) chooseTab(clicked.id); else stepTab(1); return;}
    const period = selector?.regions.find(t => inRegion(event, t.region));
    if (period) {if (period.id) chooseWindow(period.id as WindowLabel); else stepWindow(1); return;}
    const hit = hits.find(h => inRegion(event, h.region))?.line.target;
    if (hit) activate(hit);
  });
  return <PanelFrame title={title} header={header} width={width} height={height} footer={footer}
    parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {[strip, selector].map((bar, i) => <Box key={i} height={1} flexShrink={0}><Text wrap="truncate">
      {bar?.segments.map((s, j) => <Text key={j} color={s.color} bold={!!s.bold}>{s.text}</Text>) ??
        (picking ? <Text color={accent}>Choose actor</Text> : ' ')}</Text></Box>)}
    {hits.map(({line, region}, i) => {
      const hovered = inRegion(pointer, region), selected = !!line.target && focus?.target === line.target;
      const look = selectionLook({selected, hovered, windowColor: accent});
      const bg = line.expanded ? expandedTint(accent) : undefined;
      const rest = cols - line.indent - line.cells.reduce((n, c) => n + displayWidth(c.text), 0) - (line.mark ? FOLD_MARK_COLS : 0);
      return <Box key={i} height={1} flexShrink={0}>
        <Box width={cols} flexShrink={0}><Text wrap="truncate" {...(bg ? {backgroundColor: bg} : {})}>
          {line.indent ? <Text color={look.leadColor}>{line.first ? look.lead : '  '}</Text> : null}
          {line.cells.map((cell, j) => {
            const active = line.target && (line.first || hovered) && (selected || hovered);
            return <Text key={j} color={active ? look.color : line.warning ? palette.warning : cell.color}
              bold={active ? look.bold : !!cell.bold}>{cell.text}</Text>;
          })}
          {line.mark ? <Text color={hovered ? accent : palette.muted}>{foldMarkText(line.expanded, hovered)}</Text> : null}
          {bg ? ' '.repeat(Math.max(0, rest)) : null}
        </Text></Box>
        {thumb[i] ? <Text color={thumb[i].color}>{thumb[i].text}</Text> : null}
      </Box>;
    })}
  </PanelFrame>;
}
