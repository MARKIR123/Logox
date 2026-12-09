// The pending list directly above the composer: queued messages (`Queued · Send now  ×`), mailbox rows (`Held · Send now`) and the inline bodies of open
// rows. Lines, hit regions and the scroll window come from `pending-list.ts`; `App` decides what is shown and how tall; this file only draws.
import {Box, Text} from 'ink';
import {palette} from '../appearance/theme.js';
import {presentedSegments, railCell} from '../timeline/row-presentation.js';
import type {PendingControl, PendingLine} from './pending-list.js';

export interface PendingRowsProps {
  shown: readonly PendingLine[];
  height: number;
  hover: {id: string; control: PendingControl} | null;
}

export function PendingRows({shown, height, hover}: PendingRowsProps) {
  return <Box height={height} flexShrink={0} flexDirection="column" overflow="hidden">
      {shown.map((line, index) => <Box key={index} height={1} flexShrink={0} overflow="hidden">{line.row
        ? <BodyLine line={line} index={index} hover={hover}/>
        : <Text wrap="truncate">{line.segments.map((segment, i) =>
          <Text key={i} color={segment.color} bold={Boolean(segment.bold)} underline={Boolean(segment.underline)}>{segment.text}</Text>)}</Text>}
      </Box>)}
    </Box>;
}

function BodyLine({line, index, hover}: {line: PendingLine; index: number; hover: PendingRowsProps['hover']}) {
  const row = line.row!, rail = railCell(row);
  return <>
    {row.gutterCols > 0 && <Text {...(rail.color ? {color: rail.color} : {})} bold={Boolean(rail.bold)}>{rail.text}</Text>}
    <Text wrap="truncate">{presentedSegments(row, index, null, hover?.control === 'fold' && row.hover?.foldId === hover.id).map((seg, i) =>
      <Text key={i} color={seg.color ?? palette.fg} {...(seg.bg ?? row.bg ? {backgroundColor: seg.bg ?? row.bg} : {})} bold={Boolean(seg.bold)} italic={Boolean(seg.italic)} underline={Boolean(seg.underline)}>{seg.text}</Text>)}</Text>
  </>;
}
