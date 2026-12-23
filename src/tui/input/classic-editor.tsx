import {Box, Text} from 'ink';
import stringWidth from 'string-width';
import {palette} from '../appearance/theme.js';
import {panePadding} from '../components/panel-frame.js';
import {useHoverColor} from '../terminal/mouse.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {EditorPaint, EditorShell} from './editor-shell.js';

/** Editing geometry is shared by drawing, mouse hit testing and the native caret. */
export function fullscreenEditorLayout(width: number, height: number) {
  width = Math.max(1, width); height = Math.max(1, height);
  const padding = panePadding(width), columns = Math.max(1, width - padding * 2 - 1);
  const top = height >= 5 ? 1 : 0, header = height >= 2 ? 1 : 0;
  const footer = height >= 3 ? 1 : 0, bottom = height >= 6 ? 1 : 0;
  const bodyY = top + header, bodyHeight = height - top - header - footer - bottom;
  const collapse = width >= 18 ? '[Collapse]' : '[↙]';
  const send = width >= 12 ? '[Send]' : '[↵]';
  const collapseX = Math.max(0, width - stringWidth(collapse)), sendX = Math.max(0, width - stringWidth(send)), footerY = height - bottom - footer;
  return {width, height, padding, columns, top, header, footer, bottom, bodyY, bodyHeight, collapse, collapseX, send, sendX, footerY,
    ...(header ? {collapseHit: {x: collapseX, y: top, width: width - collapseX}} : {}), ...(footer ? {sendHit: {x: sendX, y: footerY, width: width - sendX}} : {})};
}
type Geometry = ReturnType<typeof fullscreenEditorLayout>;

function View({geometry, title, notice, accent, hover, canSend, caret, lines}: EditorPaint<Geometry>) {
  const hoverColor = useHoverColor(palette.strong);
  const footer = notice ? safeText(notice).replace(/\n/g, ' ') : geometry.width >= 65
    ? 'Enter / Shift+Enter Newline · Ctrl+Enter Send · Esc Back' : 'Enter Newline · ^Enter Send · Esc Back';
  const rule = <Box height={1} flexShrink={0}><Text color={palette.composerBorder}>{'─'.repeat(geometry.width)}</Text></Box>;
  return <Box width={geometry.width} height={geometry.height} overflow="hidden" flexDirection="column">
    {caret}
    {Boolean(geometry.top) && rule}
    {Boolean(geometry.header) && <Box height={1} flexShrink={0}>
      <Box width={geometry.collapseX} overflow="hidden"><Text bold color={accent} wrap="truncate">{clipLine(safeText(title), Math.max(0, geometry.collapseX - 1))}</Text></Box>
      <Text color={hover === 'collapse' ? hoverColor : palette.muted} bold={hover === 'collapse'}>{clipLine(geometry.collapse, geometry.width)}</Text>
    </Box>}
    <Box height={geometry.bodyHeight} flexShrink={0} flexDirection="column" overflow="hidden" paddingX={geometry.padding}>
      {lines().map((line, index) => <Box key={index} height={1} flexShrink={0} overflow="hidden"><Text wrap="truncate" color={palette.composerFg}>{line}</Text></Box>)}
    </Box>
    {Boolean(geometry.footer) && <Box height={1} flexShrink={0}>
      <Box width={geometry.sendX} overflow="hidden"><Text color={notice ? accent : palette.muted} wrap="truncate">{clipLine(footer, Math.max(0, geometry.sendX - 1))}</Text></Box>
      <Text color={canSend ? hover === 'send' ? hoverColor : palette.fg : palette.muted} bold={hover === 'send' && canSend}>{clipLine(geometry.send, geometry.width)}</Text>
    </Box>}
    {Boolean(geometry.bottom) && rule}
  </Box>;
}

export const classicEditor: EditorShell<Geometry> = {layout: fullscreenEditorLayout, View};
