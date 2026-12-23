import {useEffect, useMemo, useState} from 'react';
import {Box, Text, useInput} from 'ink';
import type {Edition, WorkbenchProviders} from '../../commands/workbench-model.js';
import type {WorkbenchAsset} from '../../commands/workbench.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {footerParts, hitFooter, PanelFrame, planPanelFrame} from '../components/panel-frame.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {FOLD_MARK_COLS, foldMarkText} from '../timeline/fold-mark.js';

export interface VersionSource {asset: WorkbenchAsset; history: NonNullable<WorkbenchProviders['history']>}
type Row = {text: string; color?: string; index?: number; fold?: boolean};
const clean = (value: string) => safeText(value).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ');
const short = (entry: Edition) => clean(entry.revision).slice(0, 10);

function editionRows(entry: Edition, index: number, width: number): Row[] {
  const date = new Date(entry.at).toISOString().slice(0, 16).replace('T', ' ');
  const summary = [clean(entry.event), entry.actor && clean(entry.actor), entry.files.length ?
    entry.files.length === 1 ? clean(entry.files[0]!) : `${entry.files.length} files` : ''].filter(Boolean).join(' · ');
  const stamp = date + '  ' + short(entry);
  const room = width - 2 - FOLD_MARK_COLS;
  if (displayWidth(stamp + '  ' + summary) <= room) return [{text: stamp + '  ' + summary, index, fold: true}];
  return [{text: clipEllipsis(stamp, room), index, fold: true},
    {text: clipEllipsis(summary, width - 2), color: palette.muted, index}];
}

function patchRows(text: string, width: number): Row[] {
  return safeText(text).replace(/\t/g, '    ').split('\n').flatMap(raw => {
    const color = /^(?:@@|--- |\+\+\+ )/.test(raw) ? palette.strong : raw.startsWith('+') ? palette.success :
      raw.startsWith('-') ? palette.error : palette.fg;
    return wrapCells(raw, width).map(part => ({text: part, color}));
  });
}

/** Metadata lives only for this visit; the open fold owns the only patch in memory. */
export function WorkbenchHistory({source, width, height, onBack, onClose}: {
  source: VersionSource; width: number; height: number; onBack(): void; onClose(): void;
}) {
  const {asset, history} = source;
  const [editions, setEditions] = useState<readonly Edition[] | null>();
  const [index, select] = useState(0);
  const [open, expand] = useState(false);
  const [offset, scroll] = useState(0);
  const [patch, setPatch] = useState<string | null>();
  const accent = useAccent(), pointer = usePointer();
  const entry = editions?.[index], previous = editions?.[index + 1];
  useEffect(() => {
    let active = true;
    void history(asset.id).then(result => {if (active) setEditions(result);}, () => {if (active) setEditions(null);});
    return () => {active = false;};
  }, [source]);
  useEffect(() => {
    if (!open || !entry) return;
    let active = true;
    void entry.diff().then(result => {if (active) setPatch(result);}, () => {if (active) setPatch(null);});
    return () => {active = false;};
  }, [open, entry]);
  function toggle(at = index) {
    if (!editions?.[at]) return;
    select(at); expand(!open); scroll(0); setPatch(undefined);
  }
  const back = open ? () => toggle() : onBack;
  const frame = {width, height, tabDivider: true, onBack: back, backLabel: open ? 'Versions' : 'Asset', onClose,
    contextFooter: open ? (previous ? 'Changes from the preceding record' : 'Earliest recorded content') : 'Newest first · Recorded versions, not activations'};
  const {columns, padding, bodyY, bodyHeight} = planPanelFrame(frame);
  const rows = Math.max(bodyHeight, 1), cols = columns - 1;
  const layout = useMemo(() => {
    const lines: Row[] = [], starts: number[] = [];
    function paragraph(text: string, color = palette.muted) {
      for (const part of wrapCells(text, cols)) lines.push({text: part, color});
    }
    paragraph(clean(asset.name) + ' · ' + asset.kind + ' · ' + clean(asset.scope), palette.strong);
    if (asset.kind === 'Tool') paragraph('Local built-in code and interfaces only. No remote implementation history.');
    if (!editions?.length) paragraph(editions === undefined ? 'Loading versions…' : editions === null ?
      'Could not read version history.' : 'No versions recorded.', editions === null ? palette.warning : palette.muted);
    else if (open && entry) {
      const header = editionRows(entry, index, cols);
      lines.push(...header);
      paragraph(previous ? short(previous) + ' → ' + short(entry) : 'First record · ' + short(entry), accent);
      if (entry.files.length > 1 || header.at(-1)?.text.endsWith('…')) for (const path of entry.files) paragraph(clean(path));
      if (patch) lines.push(...patchRows(patch, cols));
      else paragraph(patch === undefined ? 'Reading changes…' : patch === null ? 'Could not read this version.' : 'No text changes.',
        patch === null ? palette.warning : palette.muted);
    } else editions.forEach((item, i) => {starts.push(lines.length); lines.push(...editionRows(item, i, cols));});
    return {lines, starts};
  }, [asset, editions, open, entry, index, cols, patch, previous, accent]);
  const {lines, starts} = layout;
  const max = Math.max(0, lines.length - rows);
  const start = starts[index] ?? 0, end = starts[index + 1] ?? lines.length;
  const top = open || !entry ? Math.min(max, offset) : Math.min(start, Math.max(0, end - rows));
  const thumb = scrollThumb({rows, total: lines.length, offset: top});
  function move(step: number) {
    if (open || !entry) scroll(Math.max(0, Math.min(max, top + step)));
    else select(Math.max(0, Math.min(starts.length - 1, index + step)));
  }
  const actions = [{label: open || !entry ? '↑↓ Scroll' : '↑↓ Select', run: () => move(1)},
    ...(!open && entry ? [{label: columns < 42 ? 'Enter' : previous ? 'Enter Diff' : 'Enter View', run: () => toggle()}] : []),
    {label: 'Esc Back', run: back}];
  const footer = actions.map(a => a.label).join(' · ');
  const parts = footerParts(footer, actions, width, 0, height, false, frame);
  useInput((input, key) => {
    if (key.ctrl || key.eventType === 'release') return;
    if (key.escape) back();
    else if (key.return) toggle();
    else if (key.upArrow || input === 'w') move(-1);
    else if (key.downArrow || input === 's') move(1);
    else if (key.pageDown || key.pageUp) move((key.pageUp ? -1 : 1) * (open || !entry ? rows : Math.max(1, Math.floor(rows / 2))));
    else if (key.home || key.end) move(key.home ? -lines.length : lines.length);
  });
  function hit(x: number, y: number) {
    if (x < padding || x >= padding + cols || y < bodyY || y >= bodyY + rows) return;
    return lines[top + y - bodyY]?.index;
  }
  useMouse(event => {
    if (event.action === 'wheel_down' || event.action === 'wheel_up') return move((event.action === 'wheel_up' ? -1 : 1) * (open ? 3 : 1));
    if (event.action !== 'press' || event.button !== 0) return;
    const part = hitFooter(parts, event);
    if (part) return part.text.startsWith('↑↓') ? move(event.x === part.region?.x0 ? -1 : 1) : part.run?.();
    const at = hit(event.x, event.y);
    if (at !== undefined) toggle(at);
  });
  const hovered = pointer && hit(pointer.x, pointer.y);
  return <PanelFrame {...frame} title={(open ? previous ? 'Diff' : 'Content' : 'Versions') + ' · UTC'} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {lines.slice(top, top + rows).map((row, i) => {
      const over = row.index !== undefined && hovered === row.index;
      const look = selectionLook({selected: index === row.index, hovered: over, windowColor: accent});
      return <Box key={i} height={1} flexShrink={0}>
        <Box width={cols}><Text wrap="truncate" color={row.color ?? look.color} bold={!!row.fold && look.bold}>
          {row.index !== undefined && (row.fold ? look.lead : '  ')}{row.text}
          {row.fold && <Text color={over ? accent : palette.muted}>{foldMarkText(open, over)}</Text>}
        </Text></Box>
        {thumb[i] && <Text color={thumb[i].color}>{thumb[i].text}</Text>}
      </Box>;
    })}
  </PanelFrame>;
}
