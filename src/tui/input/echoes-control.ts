import {palette} from '../appearance/theme.js';
import {displayWidth} from '../terminal/text.js';
import type {RulePill} from '../timeline/timeline-overlay.js';

export type LowerRuleMode = 'echoes' | 'quote' | 'resume';

/** Lives on the lower rule; never competes with the perch or the jump pill. */
export function echoesControl(width: number, accent: string, mode: boolean | LowerRuleMode, hovered = false): RulePill | undefined {
  const resolved: LowerRuleMode = mode === true ? 'quote' : mode === false ? 'echoes' : mode;
  const name = resolved === 'quote' ? 'Quote' : resolved === 'resume' ? 'Resume' : 'Echoes';
  const key = resolved === 'quote' ? 'Alt+Q' : resolved === 'resume' ? 'Ctrl+R' : 'Alt+F';
  if (width < name.length + 4) return;
  const hint = width >= 24 ? ` · ${key}` : '';
  const icon = resolved === 'echoes' && width >= 12 ? '⌕ ' : '';
  const label = ' ' + icon + name;
  // Expand to the left: the name and shortcut stay under the pointer, even on hover.
  const room = width - displayWidth(label + hint + ' ') - 4;
  const help = hovered && resolved === 'echoes'
    ? [' Search conversation ·', ' Search ·'].find(text => text.length <= room) : undefined;
  const size = displayWidth((help ?? '') + label + hint + ' ');
  return {x: width - size - 2, width: size, segments: [
    ...(help ? [{text: help, color: palette.muted, hoverColor: palette.strong}] : []),
    {text: label, color: accent, hoverColor: palette.strong, hoverBold: true},
    {text: hint + ' ', color: palette.muted, hoverColor: accent},
  ]};
}
