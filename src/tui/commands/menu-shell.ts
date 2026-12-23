import type {CommandSuggestion} from './completion.js';
import type {Backdrop} from '../retro/glass.js';
import type {SideSegment} from '../terminal/terminal-plane.js';

export interface MenuModel {
  readonly items: readonly CommandSuggestion[];
  readonly selected: number;
  readonly query: string;
}

/** The offer spans the main pane through the row above the composer, including the scroll rail and Inbox. All coordinates, including hits, are absolute terminal cells. */
export interface MenuOffer {readonly width: number; readonly height: number; readonly accent: string}
export interface MenuLayer {
  readonly x: number; readonly y: number; readonly width: number; readonly height: number;
  /** Index in model.items. The frame consumes the pointer but has no item. */
  hit(x: number, y: number): number | undefined;
  paint(backdrop: Backdrop, hovered: number | undefined): readonly (readonly SideSegment[])[];
}
/** Return undefined for a small window: use the inline command menu instead. */
export type MenuShell = (model: MenuModel, offer: MenuOffer) => MenuLayer | undefined;
