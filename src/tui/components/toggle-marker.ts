import {familyPart} from '../appearance/family.js';
import {palette} from '../appearance/theme.js';

/** One fixed-width marker for every boolean / single-choice / multi-choice control. */
export function toggleMarker(checked: boolean, mark: '■' | '✓' = '■'): string {
  return checked ? `[${mark}]` : '[ ]';
}

const switches = new Set<string>();
/** The colour with its last bit turned: nobody sees it, and Retro Modern's glass can tell a control from the same three characters in somebody's text. */
const switchInk = familyPart((color: string) => color, (color: string) => {
  if (!/^#[\da-f]{6}$/i.test(color)) return color;
  const ink = '#' + (Number.parseInt(color.slice(1), 16) ^ 1).toString(16).padStart(6, '0');
  switches.add(ink); return ink;
});
export const isSwitchInk = (color: string): boolean => switches.has(color.toLowerCase());

/** Focus wins (in `windowColor`, the actor colour of the window showing the control); committed checks stay white rather than looking focused. */
export function toggleColor(checked: boolean, focused: boolean, disabled = false, windowColor?: string): string {
  return switchInk()(disabled ? palette.muted : focused ? windowColor ?? palette.accent : checked ? palette.checkedFg : palette.muted);
}
