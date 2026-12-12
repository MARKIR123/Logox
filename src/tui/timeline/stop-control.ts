// The one `■ Stop` control (docs/DESIGN-PRINCIPLES.md principles 1 and 3): the simple tool card and the actor card both draw it through `stopControl`, which returns the
// segment and the hit region from the same numbers, so the drawn text and the click region cannot drift apart (nothing searches the finished row for the label).
import {displayWidth as stringWidth} from '../terminal/text.js';
import {hoverStyle} from '../appearance/hover.js';
import {palette} from '../appearance/theme.js';
import type {SceneSegment} from './scene.js';

export const STOP_LABEL = '■ Stop';
export const STOPPING_LABEL = 'Stopping…';

export interface StopState {
  /** A stop was already requested: the label reads `Stopping…` and the control is inert. */
  readonly disabled: boolean;
  readonly focused: boolean;
  readonly hovered: boolean;
}

export interface StopControl {
  readonly label: string;
  /** Cells the label takes. */
  readonly width: number;
  readonly segment: SceneSegment;
  /** Terminal columns of the hit region (`startCol` inclusive, `endCol` exclusive) on the row that carries the label docked at the right edge of its frame. */
  readonly region: {readonly startCol: number; readonly endCol: number};
}

/**
 * The control docked at the right edge of a frame: `gutterCols` is the column where the frame's inner area starts, `innerWidth` its width. At rest the label is muted;
 * focused or hovered it takes the one hover look (`hoverStyle`: `windowColor`, bold) — the window colour of the surface hosting the card.
 */
export function stopControl(stop: StopState, windowColor: string | undefined, selectionKey: string, frame: {gutterCols: number; innerWidth: number}): StopControl {
  const label = stop.disabled ? STOPPING_LABEL : STOP_LABEL, width = stringWidth(label);
  const look = hoverStyle(stop.focused || stop.hovered, windowColor, {color: palette.muted});
  const startCol = frame.gutterCols + frame.innerWidth - width;
  return {label, width, segment: {text: label, ...look, selectionKey, selectionOffset: 0}, region: {startCol, endCol: startCol + width}};
}
