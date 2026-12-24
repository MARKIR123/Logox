import {useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useInput} from 'ink';
import type {AnamnesisRevision, AnamnesisTarget} from '../../runtime/anamnesis-view.js';
import {palette} from '../appearance/theme.js';
import {footerParts, hitFooter, PanelFrame, planPanelFrame} from '../components/panel-frame.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {safeText, wrapCells} from '../terminal/text.js';

interface Outcome {ok: boolean; message?: string}
export interface RevisionActions {
  onRevision(target: AnamnesisTarget): Promise<AnamnesisRevision>;
  onRestore(target: AnamnesisTarget, token: string): Promise<Outcome>;
}
const failure = (error: unknown) => error instanceof Error ? error.message : 'Operation failed.';
const clean = (value: string) => safeText(value).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/\t/g, '    ');

/** A visit pins one comparison. Never silently replace the pair during confirmation or a store refresh. */
export function RevisionPreview({target, width, height, y, onRevision, onRestore, onBack}: RevisionActions & {
  target: AnamnesisTarget; width: number; height: number; y: number; onBack(): void;
}) {
  const [revision, setRevision] = useState<AnamnesisRevision>();
  const [confirm, ask] = useState(false), [busy, saving] = useState(false), [result, finish] = useState<Outcome>();
  const [offset, scroll] = useState(0), submitted = useRef(false);
  const accent = useAccent(), pointer = usePointer();
  const load = useRef(onRevision);
  useEffect(() => {
    let active = true;
    void load.current(target).then(value => {if (active) setRevision(value);}, error => {if (active) setRevision({reason: failure(error)});});
    return () => {active = false;};
  }, [target]);
  const token = !result && !revision?.reason && revision?.previous && revision.latest && revision.diff ? revision.token : undefined;
  const back = () => {if (!busy) {if (confirm) ask(false); else onBack();}};
  const frame = {width, height, top: y, tabDivider: true, ...(!busy ? {onBack: back, backLabel: confirm ? 'Cancel' : 'Back'} : {})};
  const {columns, bodyHeight} = planPanelFrame(frame), cols = Math.max(1, columns - 1);
  const lines = useMemo(() => {
    const rows: {text: string; color: string; bold: boolean}[] = [];
    const add = (text: string, color = palette.fg, bold = false) => {
      for (const part of wrapCells(clean(text), cols)) rows.push({text: part || ' ', color, bold});
    };
    add(`Project ${target.kind} · ${target.name}`, palette.strong, true);
    if (busy) add('Restoring previous version…', accent);
    else if (confirm) add(`Replace ${revision?.latest} with ${revision?.previous}?`, palette.warning, true);
    else if (result) add(result.message || (result.ok ? 'Previous version restored.' : 'Restore failed.'), result.ok ? palette.success : palette.error, true);
    else if (!revision) add('Loading revision…', palette.muted);
    else if (revision.reason) add('Read only · ' + revision.reason, palette.warning);
    if (revision) {
      add(revision.source ? 'Source · ' + revision.source : 'Source not recorded', palette.muted);
      if (revision.diff) {
        add(' ');
        add(`${revision.previous ?? 'Previous'} → ${revision.latest ?? 'Recorded version'}`, accent, true);
        // The page already says which file this is: start at the first change.
        for (const raw of revision.diff.slice(Math.max(0, revision.diff.search(/^@@ /m))).split(/\r?\n/)) {
          add(raw, /^(?:@@|--- |\+\+\+ )/.test(raw) ? palette.strong : raw.startsWith('+') ? palette.success : raw.startsWith('-') ? palette.error : palette.fg);
        }
      } else if (revision.latest) add('Recorded version · ' + revision.latest);
    }
    return rows;
  }, [target, revision, confirm, busy, result, cols, accent]);
  const max = Math.max(0, lines.length - bodyHeight), top = confirm ? 0 : Math.min(max, offset);
  const move = (step: number) => {if (!confirm && !busy) scroll(Math.max(0, Math.min(max, top + step)));};
  const restore = async () => {
    if (!confirm || submitted.current || !token) return;
    submitted.current = true;
    ask(false); saving(true); scroll(0);
    try {finish(await onRestore(target, token));}
    catch (error) {finish({ok: false, message: failure(error)});}
    finally {saving(false);}
  };
  // Cancel occupies the old Restore position so a double click cannot confirm a write.
  const actions = busy ? [] : confirm ? [{label: 'Esc Cancel', run: back}, {label: 'y Confirm', run: restore}] : [
    ...(token ? [{label: 'r Restore', run: () => ask(true)}] : []),
    {label: 'Esc Back', run: back}, ...(max ? [{label: '↑↓ Scroll', run: () => move(1)}] : []),
  ];
  const footer = actions.map(action => action.label).join(' · ');
  const parts = footerParts(footer, actions, width, y, height, false, frame);
  useInput((input, key) => {
    if (busy || key.ctrl || key.meta || key.eventType === 'release') return;
    if (key.escape || (confirm && input === 'n')) back();
    else if (confirm) {if (input.toLowerCase() === 'y') void restore();}
    else if (input === 'r' && token) ask(true);
    else if (key.upArrow || input === 'w') move(-1);
    else if (key.downArrow || input === 's') move(1);
    else if (key.pageUp || key.pageDown) move(key.pageUp ? -bodyHeight : bodyHeight);
    else if (key.home || key.end) move(key.home ? -lines.length : lines.length);
  });
  useMouse(event => {
    if (busy || event.x < 0 || event.x >= width || event.y < y || event.y >= y + height) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') return move(event.action === 'wheel_up' ? -3 : 3);
    if (event.action !== 'press' || event.button !== 0) return;
    const part = hitFooter(parts, event);
    if (part?.text === '↑↓ Scroll') move(event.x === part.region?.x0 ? -1 : 1);
    else part?.run?.();
  });
  const thumb = scrollThumb({rows: bodyHeight, total: lines.length, offset: top});
  return <PanelFrame {...frame} title="Last recorded revision" footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {lines.slice(top, top + bodyHeight).map((row, i) => <Box key={i} height={1} flexShrink={0}>
      <Box width={cols}><Text wrap="truncate" color={row.color} bold={row.bold}>{row.text}</Text></Box>
      {thumb[i] && <Text color={thumb[i].color}>{thumb[i].text}</Text>}
    </Box>)}
  </PanelFrame>;
}
