import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';

/** Use the visible span for a clickable section. Drop the count before clipping the label. */
export function planGroupHeader({label, count, active, width, windowColor}: {
  label: string; count?: number; active?: boolean; width: number; windowColor?: string;
}) {
  const title = clipEllipsis(label, width);
  const suffix = count === undefined ? '' : ' · ' + count;
  const text = displayWidth(title + suffix) <= width ? title + suffix : title;
  const segments = [{text, color: active ? accentFor(windowColor) : palette.muted, bold: !!active}];
  return {segments, region: {y: 0, x0: 0, x1: displayWidth(text)}};
}
