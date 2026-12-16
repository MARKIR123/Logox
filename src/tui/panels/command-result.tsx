import {useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, useInput} from 'ink';
import {PanelFrame, footerParts, hitFooter, panePadding} from '../components/panel-frame.js';
import {COPY_TOO_LARGE} from '../terminal/clipboard.js';
import {palette} from '../appearance/theme.js';
import {layoutInput} from '../input/editor.js';
import {clipLine, safeText} from '../terminal/text.js';
import {overflows, SCROLL_BAR_COLS, scrollThumb} from '../components/scroll-thumb.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import type {ResultLine, ResultTone} from '../../runtime/command-surface.js';
import {layoutMarkdown, type MarkdownLine} from '../timeline/markdown.js';

type MarkdownPiece = MarkdownLine['pieces'][number];

const toneColor = (tone: ResultTone | undefined, accent: string): string => tone === 'title' ? accent : tone === 'strong' ? palette.strong : tone === 'pass' ? palette.success
  : tone === 'warn' ? palette.warning : tone === 'fail' ? palette.error : tone === 'muted' ? palette.muted : palette.fg;

/** Read-only command output. Copy retains the original text, not its display wraps. */
export function CommandResultPanel({title, text, styled, markdown = false, width, height, onClose, onCopy}: {
  title: string; text: string; styled?: readonly ResultLine[] | undefined; markdown?: boolean; width: number; height: number;
  onClose(): void; onCopy(text: string): void | boolean;
}) {
  const columns = Math.max(1, width - 2 * panePadding(width));
  const contentHeight = Math.max(0, height - (height >= 4 ? 4 : 3));
  // A result taller than the page gives its last column to the scroll thumb and is laid out again one column narrower.
  const {lines, bar} = useMemo(() => {
    type Shown = {text: string; tone?: ResultTone | undefined; pieces?: readonly MarkdownPiece[]};
    const lay = (cols: number): readonly Shown[] => markdown
      ? layoutMarkdown(text.trim(), cols).map(line => ({text: line.text, pieces: line.pieces}))
      : styled
      ? styled.flatMap(line => layoutInput({text: safeText(line.text).replace(/\t/g, '  '), cursor: 0}, cols).lines.map(wrapped => ({text: wrapped.text, tone: line.tone})))
      : layoutInput({text: safeText(text).replace(/\t/g, '  '), cursor: 0}, cols).lines;
    const first = lay(columns);
    return overflows(contentHeight, first.length) && columns > 1 ? {lines: lay(columns - SCROLL_BAR_COLS), bar: true} : {lines: first, bar: false};
  }, [text, styled, markdown, columns, contentHeight]);
  const [position, setPosition] = useState(0);
  const textColumns = columns - (bar ? SCROLL_BAR_COLS : 0);
  const max = Math.max(0, lines.length - contentHeight), offset = Math.min(max, position);
  const [copyStatus, setCopyStatus] = useState('');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {if (copyTimer.current) clearTimeout(copyTimer.current);}, []);
  const copy = () => {
    setCopyStatus(onCopy(text) === false ? COPY_TOO_LARGE : 'Copied result');
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyStatus(''), 1800);
  };
  const pointer = usePointer(), hoverColor = useAccent();
  const thumb = bar ? scrollThumb({rows: contentHeight, offset, total: lines.length}) : [];
  const scroll = (amount: number) => setPosition(previous => Math.max(0, Math.min(max, Math.min(max, previous) + amount)));
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.escape) {onClose(); return;}
    if (key.ctrl && input === 'c') {copy(); return;}
    if (key.ctrl || key.meta) return;
    if (key.upArrow || key.downArrow) scroll(key.upArrow ? -1 : 1);
    if (key.pageUp || key.pageDown) scroll((key.pageUp ? -1 : 1) * Math.max(1, contentHeight));
    if (key.home || key.end) setPosition(key.home ? 0 : max);
  });
  const help = width < 55 ? 'Ctrl+C Copy all · Esc Back' : '↑↓ / PgUp PgDn / Home End Scroll · Ctrl+C Copy all · Esc Back';
  const footer = copyStatus ? copyStatus + ' · Ctrl+C Copy all · Esc Back' : help;
  const footerView = footerParts(footer, [{label: 'Ctrl+C Copy all', run: copy}, {label: 'Esc Back', run: onClose}], width, 0, height);
  useMouse(event => {
    if (event.action === 'wheel_up') scroll(-3);
    if (event.action === 'wheel_down') scroll(3);
    if (event.action === 'press' && event.button === 0) hitFooter(footerView, event)?.run?.();
  });
  // PanelFrame has three fixed header/footer rows. Tiny terminals retain the essential copy/back hint instead.
  if (height < 3) return <Box width={width} height={height} overflow="hidden" flexDirection="column">
    {height > 1 && <Text color={hoverColor} wrap="truncate">{clipLine(safeText(title), width)}</Text>}
    {height > 0 && <Text color={palette.muted} wrap="truncate">{clipLine(footer, width)}</Text>}
  </Box>;
  return <PanelFrame title={title} width={width} height={height} footer={footer} parts={footerView} hovered={hitFooter(footerView, pointer)} hoverColor={hoverColor}>
    {lines.slice(offset, offset + contentHeight).map((line, index) => <Box key={offset + index} height={1} flexShrink={0} overflow="hidden">
      <Box flexGrow={1} overflow="hidden">{'pieces' in line && line.pieces
        ? <Text wrap="truncate">{line.pieces.length ? line.pieces.map((piece, at) => <Text key={at} color={piece.muted ? palette.muted : piece.code ? palette.accent : palette.fg} bold={Boolean(piece.bold)} italic={Boolean(piece.italic)}>{piece.text}</Text>) : ' '}</Text>
        : <Text color={toneColor('tone' in line ? line.tone : undefined, hoverColor)} bold={'tone' in line && (line.tone === 'title' || line.tone === 'strong')} wrap="truncate">{clipLine(line.text, textColumns) || ' '}</Text>}</Box>
      {bar ? <Text color={thumb[index]?.color ?? palette.muted}>{thumb[index]?.text ?? ' '}</Text> : null}
    </Box>)}
  </PanelFrame>;
}
