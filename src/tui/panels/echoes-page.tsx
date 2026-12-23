/**
 * Echoes: this window's rounds as a dated diary. Typing searches at once; the preview splits the selected round into quotable passages. Enter in the list jumps to the
 * round in the timeline, Alt+Q (or the passage's `Quote` control) hands one literal passage and its source to the host, Esc closes. The host owns the
 * timeline, the draft and what a jump or quote does; this page owns its own keys, pointer and layout (`echoes-layout.ts`).
 */
import {useMemo, useState} from 'react';
import {Text, useCursor, useInput, usePaste} from 'ink';
import {palette} from '../appearance/theme.js';
import type {OverlaySegment} from '../components/hover-tooltip.js';
import {footerParts, hitFooter, PanelFrame, planPanelFrame, type FooterAction} from '../components/panel-frame.js';
import {planSplitPane} from '../components/split-pane.js';
import {emptyDraft, erase, insert, move, type Draft} from '../input/editor.js';
import {titleLine} from '../input/title-editor.js';
import {inRegion, useAccent, useMouse, type Pointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, clipLine, displayWidth} from '../terminal/text.js';
import {dayRow, entryRow, filterEntries, fit, initialPassage, listRows, passageName, previewOf, previewRow, QUOTE_GUTTER,
  quoteOf, scrollTo, searchTerms, visiblePassage} from './echoes-layout.js';
import type {EchoesEntry, EchoesQuote} from './echoes-types.js';

export interface EchoesPageProps {
  readonly width: number;
  readonly height: number;
  /** Newest first; a snapshot taken when Echoes opened. */
  readonly entries: readonly EchoesEntry[];
  readonly onJump: (entry: EchoesEntry) => void;
  readonly onQuote: (quote: EchoesQuote) => void;
  readonly onClose: () => void;
}

type Pane = 'list' | 'preview';
type Hit =
  | {readonly kind: 'entry'; readonly index: number; readonly region: Region}
  | {readonly kind: 'passage'; readonly index: number; readonly region: Region}
  | {readonly kind: 'quote'; readonly index: number; readonly region: Region}
  | {readonly kind: 'search'; readonly region: Region};

const PLACEHOLDER = 'Search rounds: words, names or #number';
const WHEEL_LINES = 3;

function Row({segments}: {segments: readonly OverlaySegment[]}) {
  // An empty Text collapses to no row in Ink; a blank keeps the body rows aligned with their hit regions.
  if (!segments.some(part => part.text)) return <Text> </Text>;
  return <Text wrap="truncate">{segments.map((part, i) => <Text key={i} color={part.color ?? palette.fg} bold={!!part.bold}>{part.text}</Text>)}</Text>;
}

export function EchoesPage({width, height, entries, onJump, onQuote, onClose}: EchoesPageProps) {
  const accent = useAccent();
  const [now] = useState(() => Date.now());
  const [search, setSearch] = useState(emptyDraft);
  const [editing, setEditing] = useState(false);
  const query = search.text;
  const [pane, setPane] = useState<Pane>('list');
  const [chosen, setChosen] = useState<string | undefined>(entries[0]?.headerId);
  const [listOffset, setListOffset] = useState(0);
  const [reading, setReading] = useState<{key: string; passage: number; offset: number}>({key: '', passage: 0, offset: 0});
  const [pointer, setPointer] = useState<Pointer | null>(null);

  const terms = useMemo(() => searchTerms(query), [query]);
  const matches = useMemo(() => filterEntries(entries, terms), [entries, terms]);
  const found = matches.findIndex(entry => entry.headerId === chosen);
  const index = found >= 0 ? found : 0, entry = matches[index];

  // Geometry: search row, an optional spacer, then one or two panes.
  const contextWidth = Math.max(1, width - 4);
  const frameBase = {width, height, docked: true, tabDivider: true, contextFooter: ' '};
  const {padding, columns, bodyY, bodyHeight, context: frameContext} = planPanelFrame(frameBase);
  // Without the frame's context line (narrow or short), the last body row says what a quote would take.
  const panes = planSplitPane({columns, rows: height, mode: 'dual', focus: pane === 'list' ? 'left' : 'right'});
  const split = panes.tier === 'split';
  const statusRow = frameContext === undefined && bodyHeight >= 4 && (split || pane === 'preview');
  const spacer = bodyHeight >= 12 ? 1 : 0, paneTop = 1 + spacer, paneHeight = Math.max(0, bodyHeight - paneTop - Number(statusRow));
  const showList = split || pane === 'list', showPreview = split || pane === 'preview';
  const listWidth = split ? panes.left!.x1 - panes.left!.x0 : columns;
  const previewX = padding + (split ? panes.right!.x0 : 0), previewWidth = split ? panes.right!.x1 - panes.right!.x0 : columns;

  // List model.
  const rows = useMemo(() => listRows(matches, now), [matches, now]);
  const selectedRow = rows.findIndex(row => row.kind === 'entry' && row.index === index);
  const digits = String(matches[0]?.number ?? 1).length;
  const listTop = scrollTo(listOffset, Math.max(0, selectedRow), paneHeight, rows.length, true);
  if (listTop !== listOffset) setListOffset(listTop);

  // Preview model: the current passage resets whenever the round or the query changes.
  const preview = useMemo(() => entry ? previewOf(entry, terms, previewWidth, now) : undefined, [entry, terms, previewWidth, now]);
  const key = (entry?.headerId ?? '') + '\0' + query + '\0' + previewWidth;
  let passage = reading.passage, previewTop = reading.offset;
  if (preview && reading.key !== key) {
    passage = initialPassage(preview.passages, terms);
    previewTop = 0;
  }
  const keep = (at: number, top: number) => {
    if (!preview?.passages.length) return 0;
    const start = preview.starts[at]!, end = start + preview.spans[at]!;
    let next = top;
    if (end > next + paneHeight) next = Math.min(start, end - paneHeight);
    if (start < next) next = start;
    return Math.max(0, Math.min(next, Math.max(0, preview.lines.length - paneHeight)));
  };
  if (preview && reading.key !== key) {
    previewTop = keep(passage, preview.starts[passage] !== undefined && preview.starts[passage]! < paneHeight ? 0 : previewTop);
    // Adopt the reset synchronously so this render and the next agree.
    setReading({key, passage, offset: previewTop});
  }
  const current = preview?.passages[passage];

  // Actions.
  const select = (at: number) => {
    const target = matches[Math.max(0, Math.min(at, matches.length - 1))];
    if (!target) return;
    setChosen(target.headerId);
  };
  const movePassage = (at: number) => {
    if (!preview?.passages.length) return;
    const next = Math.max(0, Math.min(at, preview.passages.length - 1));
    setReading({key, passage: next, offset: keep(next, previewTop)});
  };
  const scrollPreview = (delta: number) => {
    if (!preview) return;
    const offset = Math.max(0, Math.min(previewTop + delta, Math.max(0, preview.lines.length - paneHeight)));
    setReading({key, passage: visiblePassage(preview, passage, offset, paneHeight), offset});
  };
  const quote = (at = passage) => {
    const target = preview?.passages[at];
    if (!entry || !target) return;
    if (at !== passage) setReading({key, passage: at, offset: keep(at, previewTop)});
    onQuote(quoteOf(entry, target, now));
  };
  const jump = () => {if (entry) onJump(entry);};
  const editQuery = (next: Draft) => {
    setSearch(next);
    setEditing(!!next.text);
    setPane('list');
    setChosen(undefined);
    setListOffset(0);
  };
  const back = () => {
    if (!split && pane === 'preview') return setPane('list');
    if (query || editing) return editQuery(emptyDraft);
    onClose();
  };
  const togglePane = () => {
    if (!entry) return;
    setEditing(false);
    setPane(pane === 'list' ? 'preview' : 'list');
  };

  // Footer: highest priority first; Esc always stays.
  const actions: FooterAction[] = [];
  const escape: FooterAction = {label: !split && pane === 'preview' ? 'Esc Rounds' : query ? 'Esc Clear' : 'Esc Close', run: back};
  const wanted: FooterAction[] = pane === 'list'
    ? [editing ? {label: '↓ Results', run: () => setEditing(false)} : {label: '↑↓ Select', run: () => select(index + 1)}, {label: 'Enter Jump', run: jump}, {label: 'Alt+Q Quote', run: () => quote()},
      {label: split ? 'Tab Passages' : editing ? 'Tab Read' : '→ Read', run: togglePane}]
    : [{label: '↑↓ Passage', run: () => movePassage(passage + 1)}, {label: 'Enter Quote', run: () => quote()},
      ...(split ? [{label: 'Tab Rounds', run: togglePane}] : [])];
  // Keep Quote and Jump before navigation hints when the row is short; show the kept ones in reading order.
  const priority = ['Enter Quote', 'Enter Jump', '→ Read', 'Tab Read', '↓ Results', 'Alt+Q Quote', 'Tab Passages', 'Tab Rounds', '↑↓ Select', '↑↓ Passage'];
  const kept = new Set<FooterAction>();
  for (const action of [...wanted].sort((a, b) => priority.indexOf(a.label) - priority.indexOf(b.label))) {
    if (!entry && action.label !== '↑↓ Select') continue;
    const trial = wanted.filter(item => kept.has(item) || item === action);
    if (displayWidth([...trial, escape].map(a => a.label).join(' · ')) <= columns) kept.add(action);
  }
  actions.push(...wanted.filter(action => kept.has(action)), escape);
  const footer = actions.map(a => a.label).join(' · ');
  const target = entry && current ? passageName(entry, current, contextWidth - 7) : undefined;
  const contextFooter = target && showPreview ? 'Quote: ' + target : ' ';
  const frame = {...frameBase, contextFooter: contextFooter || ' ', onClose,
    ...(!split && pane === 'preview' ? {backLabel: 'Rounds', backIcon: '‹', onBack: () => setPane('list')} : {})};
  const parts = footerParts(footer, actions, width, 0, height, true, frame);

  // Body rows and hit regions.
  const hits: Hit[] = [];
  const body: OverlaySegment[][] = [];
  const counter = query ? matches.length + ' of ' + entries.length : '';
  const queryRoom = Math.max(1, columns - 2 - (counter ? displayWidth(counter) + 2 : 0));
  const {text: shownQuery, column} = titleLine(search, queryRoom);
  body.push([{text: ' '.repeat(padding)}, ...fit([{text: '/ ', color: accent, bold: true},
    query ? {text: shownQuery, color: palette.strong} : {text: clipEllipsis(PLACEHOLDER, queryRoom), color: palette.muted}], columns - (counter ? displayWidth(counter) : 0)),
  ...(counter ? [{text: counter, color: palette.muted}] : [])]);
  hits.push({kind: 'search', region: {y: bodyY, x0: padding, x1: padding + columns}});
  if (spacer) body.push([]);
  const listCell = (row: number): OverlaySegment[] => {
    const item = rows[listTop + row];
    const y = bodyY + paneTop + row;
    if (!item) {
      if (row === 0 && !matches.length) {
        const text = entries.length ? 'No rounds match “' + query + '”. Ctrl+U clears.' : 'No rounds yet. Finished rounds of this window appear here.';
        return fit([{text: clipEllipsis(text, listWidth), color: palette.muted}], listWidth);
      }
      return fit([], listWidth);
    }
    if (item.kind === 'day') return dayRow(item.label, item.count, listWidth);
    const region = {y, x0: padding + (split ? panes.left!.x0 : 0), x1: padding + (split ? panes.left!.x1 : columns)};
    hits.push({kind: 'entry', index: item.index, region});
    return entryRow(item.entry, terms, listWidth, digits, {selected: item.index === index, hovered: inRegion(pointer, region) && item.index !== index,
      focused: pane === 'list' && !editing, windowColor: accent});
  };
  const quoteRegionOf = (y: number): Region => ({y, x0: previewX + previewWidth - QUOTE_GUTTER + 1, x1: previewX + previewWidth});
  const hoveredPassage = pointer && preview ? (() => {
    const row = pointer.y - bodyY - paneTop;
    if (row < 0 || row >= paneHeight || pointer.x < previewX || pointer.x >= previewX + previewWidth) return undefined;
    const line = preview.lines[previewTop + row];
    return line?.kind === 'passage' ? line.passage : undefined;
  })() : undefined;
  const quoteHovered = hoveredPassage !== undefined && preview?.gutter === true && pointer !== null && pointer.x >= previewX + previewWidth - QUOTE_GUTTER + 1;
  const previewCell = (row: number): OverlaySegment[] => {
    if (!preview) return fit([], previewWidth);
    const line = preview.lines[previewTop + row], y = bodyY + paneTop + row;
    if (line?.kind === 'passage') {
      hits.push({kind: 'passage', index: line.passage, region: {y, x0: previewX, x1: previewX + previewWidth}});
      if (preview.gutter && line.first && (line.passage === passage || line.passage === hoveredPassage)) hits.push({kind: 'quote', index: line.passage, region: quoteRegionOf(y)});
    }
    return previewRow(line, preview, previewWidth, {current: passage, hovered: hoveredPassage, quoteHovered, focused: pane === 'preview', windowColor: accent});
  };
  for (let row = 0; row < paneHeight; row++) {
    const line: OverlaySegment[] = [{text: ' '.repeat(padding)}];
    if (split) {
      line.push(...listCell(row), {text: ' '}, {text: '│', color: palette.line}, {text: ' '}, ...previewCell(row));
    } else line.push(...(showList ? listCell(row) : showPreview ? previewCell(row) : []));
    body.push(line);
  }
  if (statusRow) body.push([{text: ' '.repeat(padding)}, {text: clipEllipsis(contextFooter.trim(), columns), color: palette.muted}]);

  const {setCursorPosition} = useCursor();
  setCursorPosition(editing ? {x: padding + 2 + column, y: bodyY} : undefined);

  const listPage = Math.max(1, paneHeight - 1);
  usePaste(text => {
    setPointer(null);
    editQuery(insert(search, text.replace(/\s+/g, ' ')));
  });
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    setPointer(null);
    if (key.escape) return back();
    if (key.meta && input.toLowerCase() === 'q') return quote();
    if (key.return) return pane === 'preview' ? quote() : jump();
    if (key.tab) return togglePane();
    if (key.ctrl && input === 'u') return editQuery(emptyDraft);
    if (key.backspace || key.delete) return query ? editQuery(erase(search, !!key.backspace)) : undefined;
    if (editing) {
      if (key.leftArrow || key.rightArrow) return setSearch(move(search, key.leftArrow ? -1 : 1));
      if (key.home || key.end) return setSearch(move(search, key.home ? -Infinity : Infinity));
      if (key.downArrow || key.pageDown) return setEditing(false);
      if (key.upArrow || key.pageUp) return;
    }
    if (pane === 'list' && key.upArrow && index === 0) return setEditing(true);
    if (key.rightArrow) {if (pane === 'list' && entry) setPane('preview'); return;}
    if (key.leftArrow) {if (pane === 'preview') setPane('list'); return;}
    if (pane === 'list') {
      if (key.upArrow || key.downArrow) return select(index + (key.upArrow ? -1 : 1));
      if (key.pageUp || key.pageDown) return select(index + (key.pageUp ? -listPage : listPage));
      if (key.home || key.end) return select(key.home ? 0 : matches.length - 1);
    } else {
      if (key.upArrow || key.downArrow) return movePassage(passage + (key.upArrow ? -1 : 1));
      if (key.pageUp || key.pageDown) return scrollPreview((key.pageUp ? -1 : 1) * Math.max(1, paneHeight - 2));
      if (key.home || key.end) return movePassage(key.home ? 0 : (preview?.passages.length ?? 1) - 1);
    }
    if (!input || key.ctrl || key.meta) return;
    editQuery(insert(search, input.replace(/[\r\n\t]/g, ' ')));
  });
  useMouse(event => {
    if (event.action === 'move') {setPointer(previous => previous && previous.x === event.x && previous.y === event.y ? previous : {x: event.x, y: event.y}); return;}
    if (event.action === 'drag' || event.action === 'release') return;
    if (event.x < 0 || event.x >= width || event.y < 0 || event.y >= height) return;
    const inPreview = showPreview && event.x >= previewX && event.y >= bodyY + paneTop && event.y < bodyY + paneTop + paneHeight;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      const delta = event.action === 'wheel_up' ? -1 : 1;
      if (inPreview) return scrollPreview(delta * WHEEL_LINES);
      if (showList) return select(index + delta);
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const action = hitFooter(parts, event);
    if (action?.run) return action.run();
    const hit = hits.filter(cell => inRegion(event, cell.region)).sort((a, b) => Number(b.kind === 'quote') - Number(a.kind === 'quote'))[0];
    if (!hit) return;
    setEditing(hit.kind === 'search');
    if (hit.kind === 'search') return setPane('list');
    if (hit.kind === 'entry') {
      if (hit.index === index) return jump();
      setPane('list');
      return select(hit.index);
    }
    if (hit.kind === 'quote') {setPane('preview'); return quote(hit.index);}
    setPane('preview');
    movePassage(hit.index);
  });

  const title = query ? matches.length + ' of ' + entries.length : entries.length + (entries.length === 1 ? ' round' : ' rounds');
  const header = <Text wrap="truncate"><Text bold color={accent}>Echoes</Text><Text color={palette.muted}>{clipLine(' · ' + title, Math.max(0, columns - 'Echoes'.length))}</Text></Text>;
  return <PanelFrame {...frame} bleed title="Echoes" header={header} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    {body.map((segments, i) => <Row key={i} segments={segments}/>)}
  </PanelFrame>;
}
