import type {ComponentType, RefObject} from 'react';
import type {Draft, HistoryPosition, InputLayout, inputViewport} from './editor.js';
import type {ruleInset} from './composer-fade.js';
import type {echoesControl} from './echoes-control.js';
import type {PlanePane} from '../terminal/plane-backdrop.js';
import type {rulePill, RulePill} from '../timeline/timeline-overlay.js';

/** Ordered input facts, independent of the space available and the active family. */
export interface ComposerModel {
  readonly draft: Draft;
  readonly editable: boolean;
  readonly editingCustom: boolean;
  readonly canExpand: boolean;
  readonly history: HistoryPosition | undefined;
}

/** All offsets are local to the composer. Text and the native caret use the very same wrap. */
export interface ComposerLayout {
  readonly width: number;
  readonly before: number;
  readonly after: number;
  readonly inputHeight: number;
  readonly inputColumns: number;
  readonly inputLayout: InputLayout;
  readonly promptWidth: number;
  readonly promptGlyph: string;
  readonly textWidth: number;
  readonly expand?: {readonly x: number; readonly width: number; readonly row: number} | undefined;
  readonly jumpRow?: number | undefined;
  readonly echoesRow?: number | undefined;
  readonly perchRow?: number | undefined;
}

export interface ComposerPaint {
  readonly model: ComposerModel;
  readonly layout: ComposerLayout;
  readonly view: ReturnType<typeof inputViewport>;
  readonly choiceSummary: string;
  readonly accent: string;
  readonly active: boolean;
  readonly motion: boolean;
  readonly imageHover: number | undefined;
  readonly expandHovered: boolean;
  readonly paintedColor: RefObject<string>;
  readonly perchX: number | undefined;
  readonly jump: ReturnType<typeof ruleInset>;
  readonly jumpHovered: boolean;
  readonly echoes: RulePill | undefined;
  readonly echoesHovered: boolean;
}

export interface ComposerShell {
  layout(model: ComposerModel, width: number, availableRows: number): ComposerLayout;
  historyReserve(history: HistoryPosition | undefined): number | undefined;
  jump: typeof rulePill;
  /** The way back to the newest message as a pane of its own over the conversation, for a composer without a `jumpRow`. `y` is a screen row. */
  floatJump?(pill: RulePill, y: number, accent: string, hovered: boolean): PlanePane;
  echoes: typeof echoesControl;
  View: ComponentType<ComposerPaint>;
}

/** Allocate in order: the editor, then held deliveries, then suggestions. */
export function dockBudget(layout: ComposerLayout, rows: number, footerHeight: number) {
  const hairlineHeight = layout.before + layout.after;
  const left = rows - layout.inputHeight - hairlineHeight - footerHeight;
  return {hairlineHeight, pendingRoom: Math.max(0, left - 2), pendingCap: Math.floor(rows * 2 / 3),
    composerTop: Math.max(0, left),
    menuRoom: (pendingHeight: number) => Math.max(0, left - pendingHeight - (rows >= 8 ? 1 : 0))};
}

export function placeComposer(layout: ComposerLayout, top: number, start: number) {
  const {inputLayout, promptWidth, before, width, expand} = layout;
  const inputY = top + before;
  const absolute = (row: number | undefined) => row === undefined ? undefined : top + row;
  return {
    inputY, jumpY: absolute(layout.jumpRow), echoesY: absolute(layout.echoesRow), perchY: absolute(layout.perchRow),
    caret: {x: Math.min(width - 1, promptWidth + inputLayout.cursorColumn), y: inputY + inputLayout.cursorRow - start},
    atExpandButton: ({x, y}: {x: number; y: number}) => !!expand && y === top + expand.row && x >= expand.x && x < expand.x + expand.width,
  };
}
