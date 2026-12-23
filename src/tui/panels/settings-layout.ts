import {numberText, settingDefinitions} from '../../config/settings-definitions.js';
import {defaultTheme} from '../../config/theme-presets.js';
import {defaultThemeFamily} from '../../config/ui-settings.js';
import type {SettingsItem, SettingsPageLink} from '../../runtime/command-surface.js';
import {palette} from '../appearance/theme.js';
import {planGroupHeader} from '../components/group-header.js';
import {editTail, planOptionRow, type OptionControl} from '../components/option-row.js';
import {paneTiers, resolvePaneTier} from '../components/split-pane.js';
import {clipEllipsis, displayWidth, wrapCells} from '../terminal/text.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {planPanelFrame} from '../components/panel-frame.js';
import {scrollThumb} from '../components/scroll-thumb.js';

/** The /settings page is drawn and hit-tested from this one plan: `settingsLayout` returns the styled rows and the regions they were built from. */
export type DraftValue = string | number | boolean;
export interface SettingsEntry {
  readonly kind: 'item' | 'page';
  readonly key: string; readonly label: string; readonly description: string; readonly group: string;
  readonly item?: SettingsItem;
  /** A page row's current value, shown before its arrow (the saved theme). */
  readonly value?: string;
}
export interface Seg {readonly text: string; readonly color: string; readonly bold?: boolean; readonly italic?: boolean; readonly underline?: boolean; readonly bg?: string}

const ANSI_RESET = '\x1b[0m';
const fgCache = new Map<string, string>();
const bgCache = new Map<string, string>();
function ansiColor(color: string | undefined, bg = false): string {
  if (!color || color.length !== 7 || color.charCodeAt(0) !== 0x23) return '';
  const cache = bg ? bgCache : fgCache;
  let code = cache.get(color);
  if (code !== undefined) return code;
  const value = Number.parseInt(color.slice(1), 16);
  code = Number.isNaN(value) ? '' : `\x1b[${bg ? 48 : 38};2;${value >> 16};${(value >> 8) & 255};${value & 255}m`;
  if (cache.size >= 256) cache.clear();
  cache.set(color, code);
  return code;
}

/** Pre-encodes one styled panel row into a single ANSI string so Ink renders one Text node instead of per-segment fibers. */
export function encodeSegs(segs: readonly Seg[]): string {
  let out = '';
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (!seg.text) continue;
    const prefix = ansiColor(seg.color) + ansiColor(seg.bg, true) + (seg.bold ? '\x1b[1m' : '') + (seg.italic ? '\x1b[3m' : '') + (seg.underline ? '\x1b[4m' : '');
    out += prefix ? prefix + seg.text + ANSI_RESET : seg.text;
  }
  return out;
}
export type SettingsCommand =
  | {readonly kind: 'move'; readonly delta: number}
  | {readonly kind: 'set'; readonly index: number; readonly value: DraftValue}
  | {readonly kind: 'section'; readonly delta: number}
  | {readonly kind: 'select'; readonly index: number}
  | {readonly kind: 'change'; readonly index: number; readonly delta: -1 | 1}
  | {readonly kind: 'toggle'; readonly index: number}
  | {readonly kind: 'edit'; readonly index: number}
  | {readonly kind: 'open'; readonly index: number}
  | {readonly kind: 'search'}
  | {readonly kind: 'searchDone'}
  | {readonly kind: 'searchClear'}
  | {readonly kind: 'save'}
  | {readonly kind: 'commit' | 'cancelEdit' | 'close'}
  | {readonly kind: 'discard'}
  | {readonly kind: 'confirm'; readonly yes: boolean};
export interface SettingsHit {readonly region: Region; readonly command: SettingsCommand}
export interface SettingsView {
  readonly drafts: Readonly<Record<string, DraftValue>>;
  readonly query: string; readonly searching: boolean;
  readonly selected: number; readonly scroll: number;
  /** Text being typed into a `text` row, when one is being edited. */
  readonly editing?: string | undefined;
  readonly confirming: boolean; readonly saving: boolean; readonly error: string; readonly notice: string;
  /** Where the pointer was when a key or the wheel last moved the selection: hover is muted until the pointer moves off that cell. */
  readonly hoverMuted?: Pointer | null | undefined;
}
export interface SettingsLayout {
  readonly entries: readonly SettingsEntry[];
  readonly dirty: number;
  /** Header row (title row of the frame) and its right-hand part. */
  readonly header: readonly Seg[];
  readonly rows: readonly (readonly Seg[])[];
  readonly hits: readonly SettingsHit[];
  readonly floor?: string;
  readonly footer: {readonly context: string; readonly text: string; readonly actions: readonly {readonly label: string; readonly command: SettingsCommand}[]};
  /** Normalised selection and scroll (the page stores them). */
  readonly selected: number; readonly scroll: number;
  readonly listRows: number;
}

export function entryValue(entry: SettingsEntry, drafts: Readonly<Record<string, DraftValue>>): DraftValue | undefined {
  return entry.item ? (Object.hasOwn(drafts, entry.key) ? drafts[entry.key]! : entry.item.value) : undefined;
}
export function isDirty(entry: SettingsEntry, drafts: Readonly<Record<string, DraftValue>>): boolean {
  return Boolean(entry.item) && Object.hasOwn(drafts, entry.key) && drafts[entry.key] !== entry.item!.value;
}
/** Drafts that differ from the saved values, by key. */
export function changedDrafts(items: readonly SettingsItem[], drafts: Readonly<Record<string, DraftValue>>): Record<string, DraftValue> {
  const changed: Record<string, DraftValue> = {};
  for (const item of items) if (Object.hasOwn(drafts, item.key) && drafts[item.key] !== item.value) changed[item.key] = drafts[item.key]!;
  return changed;
}
/** The next draft for a step through a select, number or boolean row; selects wrap around, numbers stop at their bounds. */
export function stepValue(item: SettingsItem, value: DraftValue, delta: -1 | 1): DraftValue {
  if (item.kind === 'boolean') return !value;
  if (item.kind === 'number') {
    const step = item.step ?? 1, min = item.min ?? -Infinity, max = item.max ?? Infinity;
    return Math.min(max, Math.max(min, Number(value) + delta * step));
  }
  if (item.kind === 'select' && item.options.length) {
    const at = item.options.indexOf(String(value));
    return item.options[(at + delta + item.options.length * 2) % item.options.length]!;
  }
  return value;
}
/** Entries in page order, filtered by `query` (every word must appear in the label, description or group). */
export function settingsEntries(items: readonly SettingsItem[], pages: readonly SettingsPageLink[], query: string): SettingsEntry[] {
  const all: SettingsEntry[] = items.map(item => ({kind: 'item' as const, key: item.key, label: item.label, description: item.description, group: item.group, item}));
  const pageEntry = (page: SettingsPageLink): SettingsEntry => ({kind: 'page', key: 'page:' + page.id, label: page.label, description: page.description, group: page.group ?? 'Pages', ...(page.value ? {value: page.value} : {})});
  // A page row that names a group leads that group; the others close the list under `Pages`.
  for (const page of pages.filter(page => page.group)) {
    const at = all.findIndex(entry => entry.group === page.group);
    all.splice(at < 0 ? all.length : at, 0, pageEntry(page));
  }
  all.push(...pages.filter(page => !page.group).map(pageEntry));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? all.filter(entry => words.every(word => (entry.label + ' ' + entry.description + ' ' + entry.group).toLowerCase().includes(word))) : all;
}

type HintPart = {readonly label: string; readonly command: SettingsCommand};
type EnterCommand = Extract<SettingsCommand, {kind: 'open' | 'edit' | 'toggle' | 'change'}>;
export function enterCommand(entry: SettingsEntry | undefined): EnterCommand {
  if (entry?.kind === 'page') return {kind: 'open', index: -1};
  if (entry?.item?.kind === 'text') return {kind: 'edit', index: -1};
  if (entry?.item?.kind === 'boolean') return {kind: 'toggle', index: -1};
  return {kind: 'change', index: -1, delta: 1};
}

function hintParts(entry: SettingsEntry | undefined, view: SettingsView, dirty: number, columns: number): HintPart[] {
  if (view.confirming) return [{label: 'y Discard', command: {kind: 'confirm', yes: true}}, {label: 'n Keep editing', command: {kind: 'confirm', yes: false}}];
  if (view.searching) return [{label: 'Enter Done', command: {kind: 'searchDone'}}, {label: 'Esc Clear', command: {kind: 'searchClear'}}];
  if (view.editing !== undefined) return [{label: 'Enter Apply', command: {kind: 'commit'}}, {label: 'Esc Cancel', command: {kind: 'cancelEdit'}}];
  const parts: HintPart[] = [];
  const enter = enterCommand(entry);
  if (entry) {
    parts.push({label: '↑↓ Move', command: {kind: 'move', delta: 1}});
    if (entry.item && entry.item.kind !== 'text') {
      parts.push({label: entry.item.kind === 'boolean' ? '← Off → On' : '←→ Change', command: entry.item.kind === 'boolean' ? {kind: 'toggle', index: -1} : {kind: 'change', index: -1, delta: 1}});
    }
    const action = {open: 'Open', edit: 'Edit', toggle: 'Toggle', change: entry.item?.kind === 'number' ? 'Step' : 'Next'} as const;
    parts.push({label: 'Enter ' + action[enter.kind], command: enter});
  }
  if (entry) parts.push({label: '[ ] Section', command: {kind: 'section', delta: 1}});
  if (dirty) parts.push({label: 'Ctrl+S Save', command: {kind: 'save'}});
  parts.push({label: '/ Search', command: {kind: 'search'}}, {label: view.query ? 'Esc Clear' : 'Esc Close', command: {kind: 'discard'}});
  // The header keeps Search clickable. Preserve Save and Esc down to the compact tier.
  for (const kind of ['section', 'move', 'change', 'search', 'enter']) {
    if (displayWidth(parts.map(part => part.label).join(' · ')) <= columns) break;
    const at = parts.findIndex(part => kind === 'enter' ? part.command === enter : part.command !== enter && part.command.kind === kind);
    if (at >= 0) parts.splice(at, 1);
  }
  return parts;
}

const defaults = new Map(settingDefinitions.map(item => [item.key, item.default]));
function customized(entry: SettingsEntry, view: SettingsView, themeDefault?: string): boolean {
  if (!entry.item) return entry.key === 'page:theme' && !!entry.value && entry.value !== themeDefault;
  const value = entryValue(entry, view.drafts);
  return value !== (defaults.get(entry.key) ?? entry.item.value);
}

function optionControl(entry: SettingsEntry, view: SettingsView, focused: boolean): OptionControl {
  const item = entry.item;
  if (!item) return {kind: 'page', value: entry.value};
  const value = entryValue(entry, view.drafts);
  if (item.kind === 'boolean') return {kind: 'toggle', checked: value === true};
  if (item.kind === 'text') {
    const editing = focused && view.editing !== undefined;
    return {kind: 'text', value: editing ? view.editing! : String(value), editing};
  }
  return {kind: 'step', value: typeof value === 'number' ? numberText(value, item) : item.labels?.[String(value)] ?? String(value)};
}

export function resetValue(entry: SettingsEntry, view: SettingsView): DraftValue | undefined {
  if (!entry.item || !customized(entry, view) || view.editing !== undefined) return;
  const value = defaults.get(entry.key);
  return entry.item.kind === 'select' && !entry.item.options.includes(String(value)) ? undefined : value;
}

type Inline = Seg & {command?: SettingsCommand};
function details(entry: SettingsEntry, index: number, view: SettingsView, width: number, accent: string): Inline[][] {
  const item = entry.item, room = Math.min(width - 4, 66);
  const lines: Inline[][] = [];
  const label = (value: DraftValue) => typeof value === 'boolean' ? (value ? 'On' : 'Off') : typeof value === 'number' ? numberText(value, item ?? {}) : item?.labels?.[String(value)] ?? (String(value) || '(none)');
  const paragraph = (text: string) => {
    for (const part of wrapCells(text, room, {trim: true})) lines.push([{text: part, color: palette.muted}]);
  };
  if (displayWidth(entry.label) > controlColumn(width) - 3) paragraph(entry.label);
  paragraph(entry.description);
  if (!item) return lines;
  const value = entryValue(entry, view.drafts);
  if (item.kind === 'select' || item.kind === 'boolean') {
    const options = item.kind === 'boolean' ? [true, false] : item.options;
    let row: Inline[] = [], used = 0;
    for (const option of options) {
      const text = clipEllipsis(label(option), room), size = displayWidth(text);
      if (used && used + 3 + size > room) {lines.push(row); row = []; used = 0;}
      if (used) {row.push({text: '   ', color: palette.muted}); used += 3;}
      const on = value === option;
      row.push({text, color: on ? accent : palette.fg, bold: on, underline: on, command: {kind: 'set', index, value: option}});
      used += size;
    }
    if (used) lines.push(row);
  } else if (item.kind === 'number' && item.min !== undefined && item.max !== undefined) {
    paragraph('Range ' + item.min + '–' + item.max + (item.unit ? ' ' + item.unit : '') + ' · step ' + (item.step ?? 1));
  } else if (item.kind === 'text' && view.editing === undefined && displayWidth(String(value)) > width - controlColumn(width) - 2) {
    paragraph(String(value));
  }
  const initial = resetValue(entry, view);
  if (initial !== undefined) {
    const text = 'Default ' + label(initial), reset = 'Backspace Reset';
    if (displayWidth(text) + 3 + reset.length > room) paragraph(text);
    const line: Inline[] = displayWidth(text) + 3 + reset.length > room ? [] : [{text: text + '   ', color: palette.muted}];
    lines.push([...line, {text: reset, color: palette.fg, command: {kind: 'set', index, value: initial}}]);
  }
  return lines;
}

const controlColumn = (width: number) => Math.min(32, 2 + Math.floor(width * .44), width - 17);

export function settingsLayout(input: {
  items: readonly SettingsItem[]; pages: readonly SettingsPageLink[]; view: SettingsView;
  width: number; height: number; y: number; pointer: Pointer | null; hoverColor: string;
}): SettingsLayout {
  const {items, pages, view, width, height, y, pointer, hoverColor} = input;
  const entries = settingsEntries(items, pages, view.query);
  const selected = Math.max(0, Math.min(entries.length - 1, view.selected)), entry = entries[selected];
  const dirty = Object.keys(changedDrafts(items, view.drafts)).length;
  const family = view.drafts.themeFamily ?? items.find(item => item.key === 'themeFamily')?.value ?? defaultThemeFamily;
  const themeDefault = defaultTheme(family === 'classic' ? 'classic' : 'retro-modern');
  const tier = resolvePaneTier(width, height);
  const hits: SettingsHit[] = [], rows: Seg[][] = [];
  if (tier === 'floor') {
    const close = 'Esc Close', message = 'Widen to ' + paneTiers.compactColumns + ' columns · ' + close;
    const choices: HintPart[] = view.confirming
      ? [{label: 'y Discard', command: {kind: 'confirm', yes: true}}, {label: 'n Keep', command: {kind: 'confirm', yes: false}}]
      : [{label: close, command: {kind: 'close'}}];
    const text = view.confirming ? clipEllipsis(choices.map(part => part.label).join(' · '), width)
      : width >= displayWidth(message) ? message : clipEllipsis(close, width);
    for (const {label, command} of choices) {
      const start = text.indexOf(label);
      if (start < 0) continue;
      const x0 = displayWidth(text.slice(0, start));
      hits.push({region: {x0, x1: x0 + displayWidth(label), y}, command});
    }
    return {entries, selected, dirty, scroll: view.scroll, listRows: 0, header: [], hits, rows,
      floor: text, footer: {text: '', actions: [], context: ''}};
  }

  const status = view.confirming ? 'Discard ' + dirty + ' unsaved ' + (dirty === 1 ? 'change?' : 'changes?')
    : view.saving ? 'Saving…' : view.error || view.notice;
  const frame = planPanelFrame({top: y, width, height, onClose: () => {}, tabDivider: true, contextFooter: ' '});
  const {padding, columns, titleWidth} = frame;
  const inlineContext = !!status && frame.context === undefined && frame.bodyHeight > 1;
  const listRows = frame.bodyHeight - Number(inlineContext);
  const pad = (n: number): Seg => ({text: ' '.repeat(n), color: palette.fg});
  const muted = view.hoverMuted && pointer && view.hoverMuted.x === pointer.x && view.hoverMuted.y === pointer.y;
  const hover = muted || view.confirming || view.saving ? null : pointer;
  const rail = columns >= 104 && listRows >= 9 ? 22 : 0;
  const offsetX = rail ? rail + 4 : 0;
  const listWidth = Math.min(70, columns - offsetX - 2);
  const start = padding + Math.floor((columns - offsetX - listWidth - 2) / 2);
  const x = start + offsetX;
  const groups = new Map<string, number>();
  for (const current of entries) groups.set(current.group, (groups.get(current.group) ?? 0) + 1);
  const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
  const nav: Inline[][] = [[]];
  if (rail) {
    const count = (name: string, n: number, active = false, command?: SettingsCommand) => {
      const color = active ? hoverColor : command ? palette.fg : palette.muted;
      nav.push([{text: title(name).padEnd(rail - 4), color, bold: active, ...(command && {command})},
        {text: String(n).padStart(4), color: name === 'Unsaved' && n ? palette.warning : palette.muted, ...(command && {command})}]);
    };
    for (const [name, n] of groups) count(name, n, name === entry?.group, {kind: 'select', index: entries.findIndex(current => current.group === name)});
    nav.push([], []);
    count('Changed', settingsEntries(items, pages, '').filter(current => customized(current, view, themeDefault)).length);
    count('Unsaved', dirty);
    if (dirty) nav.push([], [{text: 'Ctrl+S', color: palette.strong, command: {kind: 'save'}},
      {text: ' Save all', color: palette.muted, command: {kind: 'save'}}]);
  }
  type Line = {heading: string} | {index: number} | Inline[];
  const lines: Line[] = [];
  let first = 0, last = 0;
  entries.forEach((current, index) => {
    if (entries[index - 1]?.group !== current.group) lines.push([], {heading: current.group});
    if (selected !== index) {lines.push({index}); return;}
    first = lines.length;
    lines.push({index}, ...details(current, index, view, listWidth, hoverColor));
    last = lines.length - 1;
    lines.push([]);
  });
  if (!entry) lines.push([], [{text: clipEllipsis('No setting matches "' + view.query + '".', listWidth - 4), color: palette.muted}]);
  const anchor = entries[selected - 1]?.group !== entry?.group ? first - 2 : first;
  const bottom = Math.min(first, last - listRows + 1);
  const scroll = Math.max(0, bottom, Math.min(view.scroll, anchor, lines.length - listRows));
  const thumb = scrollThumb({rows: listRows, offset: scroll, total: lines.length});
  for (let offset = 0; offset < listRows; offset++) {
    const line = lines[scroll + offset], segments = [pad(start)], rowY = y + frame.bodyY + offset;
    const paint = (parts: Inline[], col: number) => {
      let used = 0;
      for (const {command, ...part} of parts) {
        const region = {x0: col + used, x1: col + used + displayWidth(part.text), y: rowY};
        if (command) hits.push({region, command});
        segments.push(command && inRegion(hover, region) ? {...part, color: hoverColor, bold: true} : part);
        used += displayWidth(part.text);
      }
      return used;
    };
    if (rail) segments.push(pad(offsetX - paint(nav[offset] ?? [], start)));
    if (Array.isArray(line)) {
      if (line.length) {segments.push(pad(4)); paint(line, x + 4);}
    } else if (line && 'heading' in line) {
      segments.push(...planGroupHeader({label: title(line.heading), ...(!rail && {count: groups.get(line.heading)!}), active: entry?.group === line.heading, windowColor: hoverColor, width: listWidth}).segments);
    } else if (line) {
      const {index} = line, current = entries[index]!, focused = index === selected;
      // Quiet rows can spend more cells on names; the focused row keeps room for editing.
      const stop = focused ? controlColumn(listWidth) : Math.max(controlColumn(listWidth), 20);
      const row = planOptionRow({x, y: rowY, width: listWidth, pointer: hover, controlColumn: stop, dirty: isDirty(current, view.drafts),
        label: current.label, focused, windowColor: hoverColor, customized: customized(current, view, themeDefault),
        control: optionControl(current, view, focused)});
      segments.push(...row.segments);
      const {left, right, toggle, edit} = row.hits;
      if (left) hits.push({region: left, command: {kind: 'change', index, delta: -1}});
      if (right && !current.item) hits.push({region: {...right, x0: x + stop}, command: {kind: 'open', index}});
      if (right && current.item) hits.push({region: right, command: {kind: 'change', index, delta: 1}});
      if (toggle) hits.push({region: toggle, command: {kind: 'toggle', index}});
      if (edit) hits.push({region: edit, command: {kind: 'edit', index}});
      hits.push({region: row.hits.row, command: {kind: 'select', index}});
    }
    const cell = thumb[offset];
    if (cell) {
      const used = segments.reduce((sum, part) => sum + displayWidth(part.text), 0);
      segments.push(pad(x + listWidth + 1 - used), cell);
    }
    rows.push(segments);
  }
  const context = status ? clipEllipsis(status, columns) : frame.context === undefined ? '' : '• changed from default    * unsaved';
  if (inlineContext) rows.push([pad(padding), {text: context, color: view.error ? palette.error : palette.muted}]);
  const actions = hintParts(entry, view, dirty, columns);
  const footer = {text: actions.map(part => part.label).join(' · '), actions, context};

  const header: Seg[] = [pad(start - padding), {text: 'Settings', color: hoverColor, bold: true}];
  const counter = (entry ? selected + 1 : 0) + '/' + entries.length;
  if (dirty) {
    const unsaved = dirty + ' unsaved';
    const full = titleWidth >= displayWidth('Settings · ' + unsaved + '  /▌  ' + counter);
    header.push({text: ' · ', color: palette.muted}, {text: full ? unsaved : dirty + ' edits', color: palette.warning, bold: true});
  }
  const used = header.reduce((sum, part) => sum + displayWidth(part.text), 0);
  const available = titleWidth - used - displayWidth(counter) - 4;
  const active = view.searching || !!view.query;
  const search = active ? '/' + editTail(view.query, available - 1 - Number(view.searching)) + (view.searching ? '▌' : '')
    : available >= 8 ? '/ Search' : '/';
  const gap = titleWidth - used - displayWidth(search) - displayWidth(counter) - 2;
  const x0 = padding + used + gap;
  const region = {x0, x1: x0 + displayWidth(search), y};
  const hot = active || inRegion(hover, region);
  header.push(pad(gap), {text: search, color: hot ? hoverColor : palette.muted, bold: hot}, pad(2), {text: counter, color: palette.muted});
  hits.push({region, command: {kind: 'search'}});
  return {entries, dirty, header, rows, hits, footer, selected, scroll, listRows};
}
