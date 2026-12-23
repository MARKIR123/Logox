/**
 * What waits above the slab: reports and messages the team has not handed over yet, then the person's own queued words. They lie on one sheet of the glass the
 * command menu is made of. The sender's colour is a light behind their name that fades into the pane, so no rule has to separate the two groups. A click on a
 * row opens it in place, over the conversation.
 *
 * `retroInboxShell` says what stands where; `retroTray` paints it.
 */
import {ownerColor, ownerStyle} from '../appearance/actor-style.js';
import {formatElapsed} from '../appearance/animation.js';
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import type {HeldEntry, PendingControl, QueuedEntry, ReportStats} from '../input/inbox-model.js';
import {THUMB_GLYPH} from '../components/scroll-thumb.js';
import type {InboxPaint, InboxShell, InboxTray, PendingHit, PendingLine, PendingSegment} from '../input/pending-list.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {presentedSegments} from '../timeline/row-presentation.js';
import {createBuilder} from '../timeline/scene.js';
import {glassLook, glassSheet, type Ink, type Inlay} from './sheet.js';
import {deep} from './slab.js';

const MARGIN = 2, NAME_COLS = 12, GAP = 3;
/** Below this many columns a row keeps the sender's badge only. */
const NARROW = 56;
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const cols = (parts: readonly PendingSegment[]): number => parts.reduce((sum, part) => sum + displayWidth(part.text), 0);

interface Button {readonly control: PendingControl; readonly text: string}
interface Band {
  readonly id: string; readonly owner: string; readonly lead: readonly PendingSegment[]; readonly title: string; readonly quiet: string;
  readonly buttons: readonly Button[]; readonly body: string; readonly expanded: boolean; readonly ink: string;
}

function facts(stats: ReportStats | undefined): string {
  if (!stats) return '';
  return [stats.uses ? stats.uses + (stats.uses === 1 ? ' tool use' : ' tool uses') : '', stats.elapsed ? formatElapsed(stats.elapsed) : ''].filter(Boolean).join('  ');
}

function bandLines(band: Band, {width, roles, hover}: InboxPaint): PendingLine[] {
  const {id} = band, over = hover?.id === id ? hover.control : undefined, tone = {color: band.ink, lit: over === 'open'};
  const quiet = palette.muted, {lead} = band;
  // The buttons give way whole, from the left; the words keep a few columns.
  const buttons = [...band.buttons], docked = () => buttons.reduce((sum, item) => sum + displayWidth(item.text) + GAP, 0);
  while (buttons.length && width - MARGIN - cols(lead) - docked() < 8) buttons.shift();
  const room = Math.max(1, width - MARGIN - cols(lead) - docked()), title = clipEllipsis(band.title, room, {collapse: false});
  const note = band.quiet && displayWidth(title) + GAP + displayWidth(band.quiet) <= room ? ' '.repeat(GAP) + band.quiet : '';
  const segments: PendingSegment[] = [...lead, {text: title, color: palette.fg, bold: true}, ...(note ? [{text: note, color: quiet}] : [])].map(part => ({...part, control: 'open' as const}));
  const hits: PendingHit[] = [];
  let x = cols(segments), free = 0;
  const pad = (to: number) => {if (to > x) {segments.push({text: ' '.repeat(to - x), color: quiet, control: 'open'}); x = to;}};
  pad(width - MARGIN - docked());
  for (const {text, control} of buttons) {
    pad(x + GAP);
    hits.push({x0: free, x1: x, control: 'open', id});
    const end = x + displayWidth(text), lit = over === control;
    segments.push({text, color: lit ? palette.strong : palette.fg, control, ...(lit ? {bold: true, underline: true} : {})});
    hits.push({x0: x, x1: end, control, id}); x = free = end;
  }
  pad(width);
  hits.push({x0: free, x1: width, control: 'open', id});
  const lines: PendingLine[] = [{kind: 'row', entryId: id, segments, hits, tone}];
  if (!band.expanded) return lines;
  // A member's words stand under their badge, the person's own under their first word.
  const inset = band.owner === 'user' ? MARGIN : MARGIN * 2;
  const builder = createBuilder(Math.max(1, width - MARGIN - inset), null, roles, band.ink);
  builder.pushMarkdown(id, band.body.trim() ? band.body : '(empty)', band.ink, {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: Math.max(1, width - MARGIN - inset), surfaceColor: band.ink}, band.ink);
  const row = (parts: readonly PendingSegment[]): PendingLine => ({kind: 'body', entryId: id, tone, hits: [{x0: 0, x1: width, control: 'open', id}],
    segments: [{text: ' '.repeat(inset), color: quiet}, ...parts, {text: ' '.repeat(Math.max(0, width - inset - cols(parts))), color: quiet}]});
  lines.push(...builder.rows.map((item, index) => row(presentedSegments(item, index, null).map((part): PendingSegment => ({text: part.text, color: part.color ?? palette.fg, ...(part.bg ? {bg: part.bg} : {}),
    ...(part.bold ? {bold: true} : {}), ...(part.italic ? {italic: true} : {}), ...(part.underline ? {underline: true} : {})})))), row([]));
  return lines;
}

function held(entry: HeldEntry, paint: InboxPaint): PendingLine[] {
  const style = ownerStyle(entry.from, paint.roles), ink = ownerColor(entry.from, paint.roles), badge = (style?.symbol ?? '◇') + ' ', name = style?.name ?? flat(entry.from);
  const lead = '  ' + (paint.width < NARROW ? badge : (badge + name).padEnd(Math.max(NAME_COLS, displayWidth(badge + name) + 2)));
  return bandLines({id: entry.id, owner: entry.from, ink, lead: [{text: lead, color: ink, bold: true}], title: flat(entry.title), quiet: facts(entry.stats),
    buttons: [{control: 'send', text: 'Send now'}], body: entry.body, expanded: entry.expanded}, paint);
}
function queued(entry: QueuedEntry, paint: InboxPaint): PendingLine[] {
  // Too narrow for whose it is and what it says: the words win.
  const target = entry.targetId === undefined || paint.width < 34 ? undefined : ownerStyle(entry.targetId, paint.roles)?.name ?? entry.targetId;
  return bandLines({id: entry.id, owner: 'user', ink: palette.user, lead: [{text: '❯ ', color: palette.user, bold: true}, ...(target ? [{text: 'To ' + target + '  ', color: palette.muted}] : [])],
    title: flat(entry.body) || '(empty)', quiet: entry.restored ? 'From last time' : '', buttons: [{control: 'edit', text: 'Edit'}, {control: 'send', text: entry.restored ? 'Send' : 'Send now'}], body: entry.body, expanded: entry.expanded}, paint);
}

export const retroInboxShell: InboxShell = (model, paint) => {
  const {width, hover} = paint, quiet = palette.muted, lines = [...model.inbox.flatMap(entry => held(entry, paint)), ...model.queued.flatMap(entry => queued(entry, paint))];
  if (!model.inbox.length) return {edge: undefined, lines};
  const label = 'Send all', all = model.sendAll && width >= 34, at = width - MARGIN - label.length, lit = hover?.control === 'sendAll';
  const status = clipEllipsis(model.status.charAt(0).toUpperCase() + model.status.slice(1), Math.max(0, (all ? at - GAP : width - MARGIN) - MARGIN - 8));
  const segments: PendingSegment[] = [{text: '  Inbox', color: palette.fg, bold: true, role: 'title'}, {text: '   ' + status, color: quiet}];
  if (all) segments.push({text: ' '.repeat(Math.max(0, at - cols(segments))), color: quiet}, {text: label, color: lit ? palette.strong : palette.fg, control: 'sendAll', ...(lit ? {bold: true, underline: true} : {})});
  return {edge: {kind: 'edge', segments, hits: all ? [{x0: at, x1: at + label.length, control: 'sendAll', id: 'sendAll'}] : []}, lines};
};

/** Columns the light of a sender reaches before it has faded into the glass. */
const REACH = 46;
/** A lamp behind the name: bright where the name stands, gone long before the buttons. */
function lamp(color: string, power: number, width: number): Inlay[] {
  // As glass a person's colour is deep at night and soft by day; taken as it is, a pale one would only leave grey fog.
  const light = isLightTheme(), stain = light ? deep(color, 232, 0.6, 0.5) : deep(color, 150, 1.7, 0.16), out: Inlay[] = [];
  for (let x = 0; x < Math.min(REACH, width); x++) out.push({x, width: 1, color: stain, share: power * 0.5 * (1 - x / REACH) ** 2});
  return out;
}

export const retroTray: InboxTray = (lines, {y, width, height, head, accent, flash}) => ({
  x: 0, y, width, height,
  // A report that has just come in: the title lights up in the colour of the window and goes out again.
  light: {id: 'inbox', on: flash, ms: 520},
  paint: (behind, level = 0) => glassSheet(behind, {x: 0, y, width}, [...Array.from({length: head}, () => ({inks: []})), ...lines.map(({kind, segments, tone}) => {
    const inks: Ink[] = [], inlays: Inlay[] = tone ? lamp(tone.color, kind === 'body' ? 0.45 : 1, width) : level > 0 ? lamp(accent, level, width) : [];
    let x = 0;
    for (const {text, color, bg, role, ...style} of segments) {
      const size = displayWidth(text);
      if (role === 'rule') {x += size; continue;}
      if (text === THUMB_GLYPH) inlays.push({x, width: 1, color: palette.muted, share: 0.35});
      else if (text.trim()) inks.push({x, text, color: role === 'title' ? mixHex(accent, color, level) : color, ...(style.bold ? {bold: true} : {}), ...(style.italic ? {italic: true} : {}), ...(style.underline ? {underline: true} : {})});
      if (bg) inlays.push({x, width: size, color: bg, share: 0.6});
      x += size;
    }
    return {inks, inlays, light: tone?.lit ? 0.5 : 0};
  })].slice(0, height), {...glassLook(), ...(head ? {} : {rim: 0})}),
});
