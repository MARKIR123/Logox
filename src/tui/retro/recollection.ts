/**
 * `/anamnesis` in Retro Modern: what the team remembers, as something to read and not as a dashboard. The page opens with what is new; a memory is one line in a list
 * and its words lie beside it on a sheet of glass in the colour of whoever wrote it down; a skill is a door of the same cabinet as on the Team page. State, keys and
 * actions stay with `panels/anamnesis-layout.ts`; rows and hits here are relative to the body.
 */
import type {AnamnesisControlRow, AnamnesisMemoryItem, AnamnesisOverview, AnamnesisSkillItem} from '../../runtime/anamnesis-view.js';
import {ownerColor, ownerHeader, ownerStyle} from '../appearance/actor-style.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {toggleColor, toggleMarker} from '../components/toggle-marker.js';
import type {AnamnesisCommand, OverviewTarget} from '../panels/anamnesis-layout.js';
import type {Seg} from '../panels/settings-layout.js';
import {workbenchGrid, type GridDirection} from '../panels/workbench-grid.js';
import {clipEllipsis, clipLine, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {markdownLines} from '../timeline/tool-code.js';
import {tileColor} from './cabinet.js';

export interface RecollectionBody {
  readonly rows: readonly (readonly Seg[])[];
  readonly hits: readonly {readonly y: number; readonly x0: number; readonly x1: number; readonly command: AnamnesisCommand}[];
  readonly scroll: number;
  readonly maxScroll?: number;
  /** Rows a page key moves by. */
  readonly page?: number;
  /** Where an arrow key leads from the chosen door of a cabinet. */
  readonly step?: (direction: GridDirection) => number;
}
interface Frame {
  readonly columns: number; readonly height: number; readonly scroll: number;
  /** The chosen item, or -1 while the tabs have the keyboard. */ readonly selected: number;
  readonly windowColor: string; readonly pointer: {readonly x: number; readonly y: number} | null;
}
type Hit = RecollectionBody['hits'][number];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (iso: string | undefined): string => {const at = /^\d{4}-(\d\d)-(\d\d)/.exec(iso ?? ''); return at ? `${MONTHS[Number(at[1]) - 1] ?? ''} ${Number(at[2])}` : '';};
const width = (line: readonly Seg[]) => line.reduce((sum, seg) => sum + displayWidth(seg.text), 0);
const pad = (line: readonly Seg[], columns: number): Seg[] => {const rest = columns - width(line); return rest > 0 ? [...line, {text: ' '.repeat(rest), color: palette.fg}] : [...line];};
/** Words that fit keep their spaces. */
const clip = (text: string, room: number): string => displayWidth(text) <= room ? text : clipEllipsis(text, Math.max(0, room));
const quiet = (text: string): Seg => ({text, color: palette.muted});
const plain = (text: string): Seg => ({text, color: palette.fg});
const heading = (text: string): Seg[] => [{text, color: palette.strong, bold: true}];
/** `left` to the left edge, `right` to the right one; words give way to it. */
const spread = (left: readonly Seg[], right: readonly Seg[], columns: number): Seg[] => {
  const room = columns - width(right), line: Seg[] = [];
  let used = 0;
  for (const seg of left) {
    const text = clip(seg.text, Math.max(0, room - used - 1));
    if (!text) break;
    line.push({...seg, text}); used += displayWidth(text);
  }
  return [...pad(line, room), ...right];
};
const count = (n: number, one: string, more = one + 's') => `${n} ${n === 1 ? one : more}`;
const newest = (a: {learnedAt?: string | undefined; name: string}, b: {learnedAt?: string | undefined; name: string}) => (b.learnedAt ?? '').localeCompare(a.learnedAt ?? '') || a.name.localeCompare(b.name);
/** A record without an author was written by hand; its date is only that of its file, so it is neither learned nor news. */
const isLearned = (item: AnamnesisMemoryItem | AnamnesisSkillItem): boolean => !!item.actor && !!item.learnedAt;
export const isNew = (item: AnamnesisMemoryItem | AnamnesisSkillItem): boolean => item.unread && isLearned(item);

// ---- order: what belongs together stands together, the latest first ----
const KINDS = [['user', 'About you'], ['feedback', 'How to work with you'], ['project', 'This work'], ['reference', 'Where to look']] as const;
const kindOf = (item: AnamnesisMemoryItem) => KINDS.findIndex(([type]) => type === item.type);
export const orderMemories = (items: readonly AnamnesisMemoryItem[]): readonly AnamnesisMemoryItem[] => [...items].sort((a, b) => kindOf(a) - kindOf(b) || newest(a, b));
/** `null`: everyone's. */
const ownerOf = (item: AnamnesisSkillItem): string | null => ownerStyle(item.actor) ? item.actor : null;
export function orderSkills(items: readonly AnamnesisSkillItem[]): readonly AnamnesisSkillItem[] {
  const cast = ['logox', 'techne', 'kalon', 'aletheia'], rank = (item: AnamnesisSkillItem) => {const owner = ownerOf(item); return owner === null ? 99 : cast.includes(owner) ? cast.indexOf(owner) : 50;};
  return [...items].sort((a, b) => rank(a) - rank(b) || (ownerOf(a) ?? '').localeCompare(ownerOf(b) ?? '') || newest(a, b));
}

/** Rows that scroll together. A row that can be chosen has a `target`: its place among all of them. */
interface Row {readonly line: (chosen: boolean, hovered: boolean) => readonly Seg[]; readonly target?: number; readonly command?: AnamnesisCommand}
const still = (line: readonly Seg[]): Row => ({line: () => line});
function list(rows: readonly Row[], {columns, height, selected, scroll, pointer}: Frame): RecollectionBody & {readonly over: number | undefined} {
  const maxScroll = Math.max(0, rows.length - height), at = rows.findIndex(row => row.target === selected && selected >= 0);
  let top = Math.max(0, Math.min(maxScroll, scroll));
  // The heading above the first item of a group comes along.
  if (at >= 0) top = Math.max(0, Math.min(maxScroll, Math.max(at + 2 - height, Math.min(top, at <= 2 ? 0 : at - 1))));
  const shown = rows.slice(top, top + height), hits: Hit[] = [];
  const over = pointer && pointer.x >= 0 && pointer.x < columns ? shown[pointer.y]?.target : undefined;
  const lines = shown.map((row, y) => {
    if (row.command) hits.push({y, x0: 0, x1: columns, command: row.command});
    return row.line(row.target !== undefined && row.target === selected, row.target !== undefined && row.target === over);
  });
  return {rows: lines, hits, scroll: top, maxScroll, page: Math.max(1, height - 2), over};
}

// ---- a sheet of glass with somebody's words ----
type Note = {readonly kind: 'memory'; readonly item: AnamnesisMemoryItem} | {readonly kind: 'skill'; readonly item: AnamnesisSkillItem};
const authorOf = (note: Note) => note.kind === 'memory' ? note.item.actor : ownerOf(note.item) ?? undefined;
const sheetOwner = (note: Note) => note.kind === 'skill' ? ownerOf(note.item) : note.item.actor && ownerStyle(note.item.actor) ? note.item.actor : undefined;
function words(note: Note, columns: number): Seg[][] {
  const {item} = note, author = authorOf(note), facts = [
    ...(item.learnedAt ? [(isLearned(item) ? 'learned ' : 'written ') + day(item.learnedAt)] : []),
    ...(item.scope === 'user' ? ['in every project'] : []),
    ...(note.kind === 'skill' ? [note.item.uses ? 'used ' + (note.item.uses === 1 ? 'once' : note.item.uses + ' times') : 'not used yet'] : []),
  ];
  const who: Seg[] = author ? [{text: ownerHeader(author), color: ownerColor(author)}] : note.kind === 'skill' ? [quiet('Everyone')] : [];
  const about = safeText(item.description).replace(/\s+/g, ' ').trim(), body = (note.kind === 'memory' ? note.item.content : note.item.body).trim();
  return [
    [{text: clip(safeText(item.name), columns), color: palette.strong, bold: true}],
    ...(who.length || facts.length ? [[...who, ...(who.length && facts.length ? [quiet('   ')] : []), quiet(clip(facts.join('   '), Math.max(0, columns - width(who) - 3)))]] : []),
    [],
    ...(about ? [...wrapCells(about, columns, {trim: true}).map(line => [quiet(line)]), []] : []),
    ...markdownLines(body, columns).map(line => (line.segments ?? []).map((seg): Seg => ({text: seg.text, color: seg.color ?? palette.fg,
      ...(seg.bold ? {bold: true} : {}), ...(seg.italic ? {italic: true} : {}), ...(seg.underline ? {underline: true} : {})}))),
  ];
}
/** The glass of a cabinet door, opened to the size of a page. */
function sheet(lines: readonly (readonly Seg[])[], owner: string | null | undefined, columns: number, height: number): Seg[][] {
  const glass = (foot = false) => tileColor(owner, palette.anamnesis, 0.12, foot), blank = (bg: string): Seg[] => [{text: ' '.repeat(columns), color: palette.fg, bg}];
  return [blank(glass()), ...Array.from({length: Math.max(0, height - 2)}, (_, i) => pad([plain('   '), ...lines[i] ?? []], columns).map(seg => ({...seg, bg: glass()}))), blank(glass(true))];
}

const READING = 100;
export function recollectionNote(note: Note, {columns, height, scroll}: Frame): RecollectionBody {
  const across = Math.min(READING + 6, columns);
  if (height < 6 || across < 24) {
    const lines = words(note, columns), maxScroll = Math.max(0, lines.length - height), top = Math.max(0, Math.min(maxScroll, scroll));
    return {rows: lines.slice(top, top + height), hits: [], scroll: top, maxScroll, page: height};
  }
  const room = across - 6, lines = [...words(note, room), [], ...wrapCells(safeText(note.item.filePath), room).map(line => [quiet(line)])];
  const inner = height - 2, maxScroll = Math.max(0, lines.length - inner), top = Math.max(0, Math.min(maxScroll, scroll));
  // A short note is a short sheet.
  return {rows: sheet(lines.slice(top, top + inner), sheetOwner(note), across, Math.min(height, lines.length + 2)), hits: [], scroll: top, maxScroll, page: inner};
}

// ---- Memory ----
export function recollectionMemories(items: readonly AnamnesisMemoryItem[], frame: Frame): RecollectionBody {
  const {columns, height, windowColor, selected} = frame, split = columns >= 96 && height >= 8;
  const own = split ? Math.max(40, Math.min(60, Math.round(columns * 0.4))) : columns;
  const longest = Math.min(30, Math.max(...items.map(item => displayWidth(item.name)))), dated = items.some(item => item.learnedAt), rows: Row[] = [];
  items.forEach((item, index) => {
    if (!index || kindOf(items[index - 1]!) !== kindOf(item)) {
      if (index) rows.push(still([]));
      rows.push(still([quiet(KINDS[kindOf(item)]?.[1] ?? 'Notes')]));
    }
    const date = day(item.learnedAt), right: Seg[] = [...(isNew(item) ? [{text: ' New', color: palette.anamnesis, bold: true}] : []), ...(dated ? [quiet(date.padStart(8))] : [])];
    rows.push({target: index, command: {kind: 'open', index}, line: (chosen, hovered) => {
      const look = selectionLook({selected: chosen, hovered, windowColor}), name = split ? item.name : clip(item.name, longest).padEnd(longest + 3);
      return spread([{text: look.lead, color: look.leadColor, bold: chosen}, {text: name, color: look.color, ...(look.bold ? {bold: true} : {})},
        ...(split ? [] : [quiet(safeText(item.description).replace(/\s+/g, ' '))])], right, own);
    }});
  });
  const body = list(rows, {...frame, columns: own});
  if (!split) return body;
  // Pointing at a line is enough to read it.
  const at = body.over ?? Math.max(0, selected), item = items[at]!, gap = 3, across = Math.min(READING + 6, columns - own - gap), note: Note = {kind: 'memory', item};
  const text = words(note, across - 6), inner = height - 2;
  const lines = text.length > inner ? [...text.slice(0, inner - 1), [quiet('Open it to read on')]] : text;
  const page = sheet(lines, sheetOwner(note), across, height);
  return {...body, rows: page.map((line, y) => [...pad(body.rows[y] ?? [], own + gap), ...line]),
    hits: [...body.hits, ...page.map((_, y): Hit => ({y, x0: own + gap, x1: own + gap + across, command: {kind: 'open', index: at}}))]};
}

// ---- Skills ----
export function recollectionSkills(items: readonly AnamnesisSkillItem[], frame: Frame): RecollectionBody {
  const {columns, height, selected, windowColor, pointer, scroll} = frame;
  const grid = workbenchGrid({kind: 'skills', width: columns, height, selected: Math.max(0, selected), dimmed: selected < 0, offset: scroll, windowColor, pointer,
    items: items.map(item => ({title: item.name, description: item.description, owner: ownerOf(item), note: isNew(item) ? 'New' : item.uses ? count(item.uses, 'use') : '', fresh: isNew(item)}))});
  const hits: Hit[] = [];
  for (let y = 0; y < grid.lines.length; y++) for (let x = 0; x < columns;) {
    const index = grid.hit(x, y);
    let end = x + 1; while (end < columns && grid.hit(end, y) === index) end++;
    if (index !== undefined) hits.push({y, x0: x, x1: end, command: {kind: 'open', index}});
    x = end;
  }
  return {rows: grid.lines, hits, scroll: grid.offset, step: direction => grid.move(direction).selected};
}

// ---- Overview ----
const tokens = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M tokens' : n >= 1000 ? (n / 1000).toFixed(1) + 'k tokens' : n + ' tokens';
const price = (bucket: AnamnesisOverview['cost']['projectTotal']) => bucket.usd === undefined ? '' : `   ${bucket.partial ? 'about ' : ''}$${bucket.usd < 0.01 ? bucket.usd.toFixed(4) : bucket.usd.toFixed(2)}`;
const DAY = 86_400_000;
/** How much was written down on each of the last days: a calm sea with a wave where something was learned. */
function tide(dates: readonly string[], columns: number, high = 3): Seg[][] {
  const days = Math.min(28, Math.floor((columns + 1) / 2)), stamp = (iso: string) => Math.floor(Date.parse(iso.slice(0, 10)) / DAY), at = dates.map(stamp).filter(Number.isFinite);
  if (!at.length || days < 7) return [];
  const last = Math.max(...at), sums = Array.from({length: days}, (_, i) => at.filter(value => value === last - days + 1 + i).length), top = Math.max(...sums);
  const rows = Array.from({length: high}, (_, y): Seg[] => [{color: palette.anamnesis, text: sums.map(sum => {
    const level = Math.round(sum / top * high * 8) - (high - 1 - y) * 8;
    return level <= 0 ? ' ' : '▁▂▃▄▅▆▇█'[Math.min(8, level) - 1]!;
  }).join(' ')}]);
  const name = (value: number) => day(new Date(value * DAY).toISOString()), from = name(last - days + 1), to = name(last);
  return [...rows, [{text: '▔'.repeat(days * 2 - 1), color: palette.borderMuted}], [quiet(from + ' '.repeat(Math.max(1, days * 2 - 1 - from.length - to.length)) + to)]];
}

export interface RecollectionOverview extends RecollectionBody {readonly targets: readonly OverviewTarget[]}
export function recollectionOverview({overview, memories, skills, empty}: {
  readonly overview: AnamnesisOverview; readonly memories: readonly AnamnesisMemoryItem[]; readonly skills: readonly AnamnesisSkillItem[]; readonly empty: string;
}, frame: Frame): RecollectionOverview {
  const {columns, windowColor, height} = frame, {activity, use, cost} = overview, targets: OverviewTarget[] = [], rows: Row[] = [];
  const target = (to: OverviewTarget) => {targets.push(to); return {target: targets.length - 1, command: {kind: 'jump', target: to} satisfies AnamnesisCommand};};
  const news: Note[] = [...memories.filter(isNew).map((item): Note => ({kind: 'memory', item})), ...skills.filter(isNew).map((item): Note => ({kind: 'skill', item}))]
    .sort((a, b) => newest(a.item, b.item));

  if (!memories.length && !skills.length) for (const line of wrapCells(empty, Math.min(columns, 90), {trim: true})) rows.push(still([quiet(line)]));
  else {
    const learned = [memories.length ? count(memories.length, 'memory', 'memories') : '', skills.length ? count(skills.length, 'learned skill') : ''].filter(Boolean).join(' and ');
    const run = activity.lastRunAt === undefined ? undefined : new Date(activity.lastRunAt);
    const looked = run && `Last looked back on ${MONTHS[run.getMonth()]} ${run.getDate()} at ${String(run.getHours()).padStart(2, '0')}:${String(run.getMinutes()).padStart(2, '0')}.`;
    rows.push(still([{text: clip(`The team keeps ${learned}.`, columns), color: palette.strong, bold: true}, ...(looked && displayWidth(looked) + learned.length + 20 < columns ? [quiet('   ' + looked)] : [])]), still([]));
  }
  if (news.length) {
    rows.push(still([...heading('New to you'), quiet('   ' + news.length)]));
    const most = Math.max(3, Math.min(8, height - 16)), names = Math.min(34, Math.max(...news.slice(0, most).map(note => displayWidth(note.item.name)))), whos = Math.max(...news.map(note => displayWidth(authorOf(note) ? ownerHeader(authorOf(note)!) : 'Everyone')));
    for (const note of news.slice(0, most)) {
      const {item} = note, author = authorOf(note), roomy = columns >= 72, told = columns - names - whos - 24 >= 24, who = author ? ownerHeader(author) : 'Everyone';
      rows.push({...target(note.kind === 'memory' ? {kind: 'memory-item', id: item.id} : {kind: 'skill-item', id: item.id}), line: (selected, hovered) => {
        const look = selectionLook({selected, hovered, windowColor});
        return spread([{text: look.lead, color: look.leadColor, bold: selected}, {text: clip(item.name, names).padEnd(names + 3), color: look.color, ...(look.bold ? {bold: true} : {})},
          quiet(note.kind.padEnd(9)), ...(told ? [quiet(safeText(item.description).replace(/\s+/g, ' '))] : [])],
        [...(roomy ? [{text: '  ' + who + ' '.repeat(whos - displayWidth(who)), color: author ? ownerColor(author) : palette.muted}] : []), quiet(day(item.learnedAt).padStart(8))], columns);
      }});
    }
    const link = (label: string, to: OverviewTarget): Row => ({...target(to), line: (selected, hovered) => {
      const look = selectionLook({selected, hovered, windowColor, rest: {color: palette.muted}});
      return [{text: look.lead, color: look.leadColor, bold: selected}, {text: label, color: look.color, ...(look.bold ? {bold: true} : {})}];
    }});
    if (news.length > most) {
      if (news.some(note => note.kind === 'memory')) rows.push(link('All unread memories', {kind: 'memory', filter: 'unread'}));
      if (news.some(note => note.kind === 'skill')) rows.push(link('All unread skills', {kind: 'skills', filter: 'unread'}));
    }
    rows.push(still([]));
  }

  // Two things side by side: when it was learned, and whether it is any use.
  const dates = [...memories, ...skills].flatMap(item => isLearned(item) ? [item.learnedAt!] : []), beside = columns >= 90, half = beside ? 58 : columns;
  const wave = tide(dates, Math.min(56, half)), left: Seg[][] = wave.length ? [[...heading('Learned, day by day'), quiet(`   ${dates.length}`)], ...wave] : [];
  const right: Row[] = [];
  if (skills.length) {
    const room = beside ? Math.min(46, columns - (left.length ? half + 4 : 0)) : columns;
    const line = (label: string, value: string, to: OverviewTarget): Row => ({...target(to), line: (selected, hovered) => {
      const look = selectionLook({selected, hovered, windowColor});
      return spread([{text: look.lead, color: look.leadColor, bold: selected}, {text: label, color: look.color, ...(look.bold ? {bold: true} : {})}], [quiet(value)], room);
    }});
    right.push(still(heading('In use')));
    for (const item of use.topUsed.slice(0, 5)) right.push(line(item.name, count(item.uses, 'use'), {kind: 'skill-item', id: item.name}));
    if (use.neverUsed) right.push(line('Not used yet', count(use.neverUsed, 'skill'), {kind: 'skills', filter: 'unused'}));
  }
  if (beside && left.length) for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const row = right[i], lead = pad(left[i] ?? [], half + 4);
    rows.push(row ? {...row, line: (selected, hovered) => {
      const line = row.line(selected, hovered); return [...lead, ...line];
    }} : still(left[i] ?? []));
  } else rows.push(...left.map(still), ...(left.length && right.length ? [still([])] : []), ...right);

  const facts: [string, string][] = [
    ['Runs', [activity.harvestsSession + ' this session', activity.harvestsProject + ' in this project', ...(activity.recaps ? [count(activity.recaps, 'recap')] : []), ...(activity.dreams ? [count(activity.dreams, 'dream')] : []), ...(activity.transcriptProject ? [activity.transcriptProject + ' by hand'] : [])].join('   ')],
    ['Changes', [activity.memoriesWritten ? count(activity.memoriesWritten, 'memory', 'memories') + ' written' : '', activity.skillsCreated ? count(activity.skillsCreated, 'skill') + ' written' : '', activity.skillsPatched ? activity.skillsPatched + ' improved' : '', activity.skillsPromoted ? activity.skillsPromoted + ' promoted' : '', activity.skillsRefused ? activity.skillsRefused + ' refused' : '', overview.library.archivedTotal ? overview.library.archivedTotal + ' archived' : ''].filter(Boolean).join('   ')],
    ['Compactions', [activity.compactionsApplied ? activity.compactionsApplied + ' applied' : '', activity.compactionsStaged ? activity.compactionsStaged + ' staged' : '', activity.compactionsKept ? activity.compactionsKept + ' kept' : '', activity.compactionsRestored ? activity.compactionsRestored + ' restored' : ''].filter(Boolean).join('   ')],
    ['This session', cost.sessionTotal.requests ? tokens(cost.sessionTotal.tokens) + price(cost.sessionTotal) + (cost.sessionSharePct === undefined ? '' : `   ${cost.sessionSharePct.toFixed(1)}% of all it used`) : ''],
    ['This project', cost.projectTotal.requests ? tokens(cost.projectTotal.tokens) + price(cost.projectTotal) : ''],
  ];
  if (activity.harvestsProject || activity.recaps || activity.dreams || cost.projectTotal.requests) {
    rows.push(still([]), still(heading('What it took')));
    for (const [label, value] of facts) if (value) rows.push(still([quiet(label.padEnd(15)), plain(clip(value, Math.max(1, columns - 15)))]));
  }
  return {...list(rows, frame), targets};
}

// ---- Controls ----
export function recollectionControls(items: readonly AnamnesisControlRow[], frame: Frame): RecollectionBody {
  const {columns, windowColor} = frame, names = Math.min(Math.floor(columns / 2), Math.max(...items.map(item => displayWidth(item.label))) + 4), rows: Row[] = [];
  items.forEach((item, index) => {
    const auto = item.id.startsWith('auto-');
    if (index && auto !== items[index - 1]!.id.startsWith('auto-') || item.id === 'model') rows.push(still([]));
    rows.push({target: index, command: {kind: 'open', index}, line: (chosen, hovered) => {
      const look = selectionLook({selected: chosen, hovered, windowColor}), label = clipLine(item.label, names - 1), on = item.value === 'On';
      return [{text: look.lead, color: look.leadColor, bold: chosen}, {text: label, color: look.color, ...(look.bold ? {bold: true} : {})}, plain(' '.repeat(names - displayWidth(label))),
        ...(auto ? [{text: toggleMarker(on, '✓'), color: toggleColor(on, chosen, false, windowColor)}] : [{text: clip(item.value, Math.max(1, columns - names - 2)), color: item.warning ? palette.warning : palette.muted}])];
    }});
  });
  return list(rows, frame);
}
