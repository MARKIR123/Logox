import type {MessageRewindPreview} from '../../application-sessions.js';
import type {Message} from '../../runtime/contracts.js';
import {formatFinishTime} from '../appearance/animation.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth, patchRow, wrapCells} from '../terminal/text.js';
import {COPY_ICON} from './markdown.js';
import {imageHits} from './image-links.js';
import {peerBodyId} from './fold-id.js';
import {railColumns} from './selection.js';
import {rowSegments} from './row-presentation.js';
import type {SceneRow, SceneSegment} from './scene.js';
import type {Row} from './viewport.js';
import {STICKY_ID} from './timeline-overlay.js';

export type MarginTarget =
  | {kind: 'user'; id: string; text: string; time: number | undefined; rewindable: boolean}
  | {kind: 'reply'; id: string; replies: readonly Pick<Message, 'id' | 'text'>[]; owner: string; time: number}
  | {kind: 'peer'; id: string; owner: string; text: string};

const icons = {Copy: COPY_ICON, Quote: '❝', Rewind: '↶', Open: '↗'};
export type Verb = keyof typeof icons;
export interface MarginFocus {id: string; verb?: Verb | undefined; keyboard?: boolean}
export interface Button {verb: Verb; left: number; right: number}
export interface MarginRow extends SceneRow {buttons?: readonly Button[]}
export function verbs(target: MarginTarget, rewind: boolean): Verb[] {
  if (target.kind === 'peer') return ['Copy', 'Quote', 'Open'];
  if (rewind && target.kind === 'user' && target.rewindable) return ['Copy', 'Quote', 'Rewind'];
  return ['Copy', 'Quote'];
}

/** The row owning the margin is not necessarily the one under the pointer. */
export function marginAt(rows: readonly Row[], y: number): MarginTarget | undefined {
  const row = rows[y] as SceneRow | undefined;
  if (!row || row.image || row.controls?.length) return;
  if (row.marginTarget) return row.marginTarget;
  for (const raw of rows) {
    const target = (raw as SceneRow).marginTarget;
    if (!target) continue;
    if (target.kind === 'reply') {
      if (target.replies.some(m => m.id === row.messageId)) return target;
    } else if (target.kind === 'user') {
      if (row.messageId === target.id) return target;
    } else if (row.messageId === peerBodyId(target.id) || row.messageId === target.id + '-receipt' || row.messageId === target.id + '-lead') return target;
  }
  return;
}

const size = (parts: readonly SceneSegment[]) => parts.reduce((n, p) => n + displayWidth(p.text), 0);
function fit(parts: readonly SceneSegment[], width: number): SceneSegment[] {
  const result: SceneSegment[] = [];
  for (const part of parts) {
    if (width <= 0) break;
    const w = displayWidth(part.text);
    if (w <= width) result.push(part);
    else result.push({...part, text: clipLine(part.text, width)});
    width -= w;
  }
  return result;
}

/** Only touches the displayed viewport. The source rows, copying and scroll anchors never include these glyphs. */
export function withMargin(row: SceneRow, width: number, focus: MarginFocus, color: string, rewind: boolean): MarginRow {
  const target = row.marginTarget;
  if (!target || target.id !== focus.id) return row;
  const sticky = row.messageId === STICKY_ID;
  // The person's words on a band: the buttons continue the band to the window's edge.
  const words = target.kind === 'user' && row.band?.open;
  const actions = verbs(target, rewind);
  const at = target.kind === 'peer' ? undefined : target.time;
  const time = at ? formatFinishTime(at, at) : '';
  const room = width - railColumns(row);
  const buttonWidth = 3;
  const space = actions.length * buttonWidth;
  if (room < space + 2) return row;
  const buttons = actions.map((verb, i) => ({verb, left: width - space + i * buttonWidth, right: width - space + (i + 1) * buttonWidth}));
  const active = focus.verb;
  const label = active ?? time;
  const body = rowSegments(row);
  // Reuse the finish time instead of printing a second timestamp next to it.
  const lead = target.kind === 'reply' ? [{text: body.map(p => p.text).join('').split(' · ')[0]!, color: body[0]?.color ?? palette.muted}] : body;
  // Words are never covered: the buttons fit the clock's place, and the caption shows only where the line leaves room for it.
  const free = room - space - (words ? displayWidth(row.text) + 2 : 3);
  const labelWidth = words && free < displayWidth(label) ? 0 : Math.min(6, Math.max(0, free));
  const available = room - space - labelWidth - (words && !labelWidth ? 0 : 1);
  const dock = (parts: readonly SceneSegment[]) => {
    const prefix = fit(parts, available);
    const bg = sticky ? parts[0]?.bg : words ? row.band!.color : undefined;
    const tint = bg ? {bg} : {};
    const caption = clipLine(label, labelWidth);
    const tail: SceneSegment[] = [
      {text: ' '.repeat(room - size(prefix) - space - displayWidth(caption)) + caption, color: active ? color : palette.muted, ...tint},
      ...buttons.map(({verb}) => ({text: ' ' + icons[verb] + ' ', color: active === verb ? color : palette.muted, bold: active === verb, ...tint})),
    ];
    return {prefix, tail};
  };
  const {prefix, tail} = dock(lead);
  const glow = row.glow;
  const result: MarginRow = patchRow(row, {segments: prefix, turnMargin: tail, ...(words ? {band: {...row.band!, to: size(prefix)}} : {}),
    ...(sticky ? {hits: [...imageHits(prefix), ...row.hits?.filter(hit => hit.action.kind !== 'open_image') ?? []]} : {}),
    ...(glow ? {glow: {...glow, paint: level => dock(glow.paint(level)).prefix}} : {})});
  return Object.assign(result, {buttons});
}

export interface Confirmation {preview: MessageRewindPreview; busy: boolean; hot?: 'Confirm' | 'Cancel' | undefined}
export interface DecisionRow extends SceneRow {choices?: {left: number; right: number; name: 'Confirm' | 'Cancel'}[]}

/** Local, non-scrolling confirmation. Dim only the history at and after the selected message. */
export function previewRows(rows: readonly Row[], state: Confirmation, width: number, height: number): readonly Row[] {
  const {preview, busy} = state;
  const target = Math.max(0, rows.findIndex(raw => (raw as SceneRow).marginTarget?.id === preview.messageId));
  const panel: DecisionRow[] = [];
  const add = (text: string, color: string, choices?: DecisionRow['choices']) => {
    panel.push({messageId: 'rewind-preview', line: panel.length, text: clipLine(text, width), railColor: '', gutterCols: 0,
      noSelect: true, softWrap: false, tone: 'body', color, ...(choices ? {choices} : {})});
  };
  const n = preview.rounds, files = preview.files.length;
  const scope = `${n} ${n === 1 ? 'activity' : 'activities'} · ${files} file${files === 1 ? '' : 's'}`;
  const title = '╌╌ Rewind here ';
  const full = title + '· ' + scope + ' ';
  const split = displayWidth(full) > width;
  const heading = split ? title : full;
  add(heading + '╌'.repeat(Math.max(0, width - displayWidth(heading))), palette.warning);
  if (split) add(scope, palette.warning);
  const detail = 'Restore chat and file edits. Shell/MCP effects stay.';
  for (const line of wrapCells(detail, width).slice(0, Math.max(1, height - panel.length - 2))) add(line, palette.fg);
  if (busy) add('Restoring…', palette.muted);
  else {
    const confirm = width >= 30 ? 'Enter Confirm' : 'Confirm';
    const cancel = width >= 21 ? 'Esc Cancel' : 'Cancel';
    const offset = confirm.length + 3;
    const choices: DecisionRow['choices'] = [{left: 0, right: confirm.length, name: 'Confirm'}, {left: offset, right: offset + cancel.length, name: 'Cancel'}];
    add(confirm + '   ' + cancel, palette.warning, choices);
    if (width >= offset + cancel.length) panel[panel.length - 1] = {...panel.at(-1)!, segments: [
      {text: confirm, color: palette.warning, bold: true, underline: state.hot === 'Confirm'},
      {text: '   '}, {text: cancel, color: state.hot === 'Cancel' ? palette.fg : palette.muted, underline: state.hot === 'Cancel'},
    ]};
  }
  const start = Math.min(target, Math.max(0, height - panel.length - 3));
  const below = rows.slice(target, target + Math.max(0, height - panel.length - start)).map(raw => {
    const r = raw as SceneRow;
    const dim = (color = palette.fg) => mixHex(color, palette.bg, 0.52);
    const segments = rowSegments(r).map(s => ({text: s.text, color: dim(s.color)}));
    return {messageId: r.messageId, line: r.line, text: '', segments, noSelect: true, softWrap: false, tone: 'body',
      railColor: dim(r.railColor || palette.muted), gutterCols: r.gutterCols, ...(r.railGlyph ? {railGlyph: r.railGlyph} : {})} satisfies SceneRow;
  });
  return [...rows.slice(target - start, target), ...panel, ...below].slice(0, height);
}
