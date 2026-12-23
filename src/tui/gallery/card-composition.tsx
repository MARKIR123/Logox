import {Box, Text} from 'ink';
import {palette} from '../../config/theme-palette.js';
import {panePadding} from '../components/panel-frame.js';
import {cardSample, Specimen} from './specimens.js';
import {type CompositionProps, PreviewRule, ViewportTabs} from './composition.js';

/** Reflow the same three tools with the same selection. Never substitute a different fixture at a breakpoint. */
export function CardComposition(props: CompositionProps) {
  const {width, height, state, accent} = props;
  const padding = panePadding(width);
  const room = Math.max(1, width - 2 * padding);
  const sizes = [room, Math.min(room, 80), Math.min(room, 38)];
  const cells = sizes[state]!;
  const gap = height >= 19 ? 1 : 0;
  const size = {width: cells, height: Math.max(0, height - 3 - 2 * gap), name: 'Cards', state: 1, accent};
  const {lines, columns, totalRows, visibleRows} = cardSample(size);
  const summary = `${cells} cols · ${columns} across · ${visibleRows}/${totalRows} rows`;
  return <Box height={height} width={width} flexDirection="column" overflow="hidden">
    <ViewportTabs {...props} sizes={sizes}/>
    <Box paddingX={padding} flexDirection="column" marginY={gap}>
      <PreviewRule width={cells}/>
      <Text color={palette.muted} wrap="truncate">{summary}</Text>
      <Specimen {...size} lines={lines}/>
    </Box>
  </Box>;
}
