import {palette} from '../appearance/theme.js';

/** One fixed-width marker for every boolean / single-choice / multi-choice control. */
export function toggleMarker(checked: boolean, mark: '■' | '✓' = '■'): string {
  return checked ? `[${mark}]` : '[ ]';
}

/** Focus wins (in `windowColor`, the actor colour of the window showing the control); committed checks stay white rather than looking focused. */
export function toggleColor(checked: boolean, focused: boolean, disabled = false, windowColor?: string): string {
  return disabled ? palette.muted : focused ? windowColor ?? palette.accent : checked ? palette.checkedFg : palette.muted;
}
