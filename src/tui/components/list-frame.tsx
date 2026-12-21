import type {ReactNode} from 'react';
import {Box, Text} from 'ink';
import {HintText} from './key-hints.js';
import {palette} from '../appearance/theme.js';
import {safeText, clipLine} from '../terminal/text.js';
import {useAccent, useMouse} from '../terminal/mouse.js';
import {ruleRow} from './rule-row.js';

/** Space available between the two-column insets of a floating list. */
export function listContentWidth(columns: number): number {
  const width = Math.max(0, Math.floor(columns));
  return width < 8 ? width : width - 4;
}
export interface ListFrameProps {
  readonly title: string;
  readonly columns: number;
  readonly rows: readonly ReactNode[];
  readonly footer?: string | null;
  readonly y?: number;
  readonly onRowPick?: ((index: number) => void) | undefined;
  readonly onWheelStep?: ((direction: 1 | -1) => void) | undefined;
}

/** A top rule and inset rows. Coordinates describe this surface, never its business items. */
export function ListFrame({title, columns, rows, footer, y = 0, onRowPick, onWheelStep}: ListFrameProps) {
  const width = Math.max(1, Math.floor(columns));
  const accent = useAccent();
  const inset = width < 8 ? 0 : 2;
  useMouse(event => {
    if (event.x < 0 || event.x >= width || event.y < y || event.y >= y + rows.length + 1 + (footer ? 1 : 0)) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      onWheelStep?.(event.action === 'wheel_up' ? -1 : 1);
    } else if (event.action === 'press' && event.button === 0) {
      const row = event.y - y - 1;
      if (row >= 0 && row < rows.length) onRowPick?.(row);
    }
  });
  return <Box flexDirection="column" width={width}>
    <Text wrap="truncate">{ruleRow({width, color: palette.line, title: [{text: safeText(title), color: accent}]}).segments.map((part, at) => <Text key={at} color={part.color} bold={part.bold === true}>{part.text}</Text>)}</Text>
    {rows.map((row, index) => <Box key={index} paddingLeft={inset} paddingRight={inset} width={width}><Text wrap="truncate">{row}</Text></Box>)}
    {footer && <Box height={1} paddingLeft={inset}><HintText text={clipLine(safeText(footer), Math.max(0, width - inset * 2))}/></Box>}
  </Box>;
}
