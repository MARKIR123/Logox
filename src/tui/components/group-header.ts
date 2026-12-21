import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';

/** A section label in the shared `Label · qualifier` form. Use the visible span for a clickable section. Drop the count before clipping the label. */
export function planGroupHeader({label, count, active, width, windowColor}: {
  label: string; count?: number; active?: boolean; width: number; windowColor?: string;
}) {
  const title = clipEllipsis(label, width);
  const suffix = count === undefined ? '' : ' · ' + count;
  const text = displayWidth(title + suffix) <= width ? title + suffix : title;
  // `Label · qualifier`: the label is the strong anchor (the window colour when active), the count a muted qualifier.
  const shown = text.slice(0, title.length);
  const segments = [{text: shown, color: active ? accentFor(windowColor) : palette.strong, bold: true},
    ...(text.length > shown.length ? [{text: text.slice(shown.length), color: palette.muted, bold: false}] : [])];
  return {segments, region: {y: 0, x0: 0, x1: displayWidth(text)}};
}
