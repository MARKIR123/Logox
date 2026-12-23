import type {ReactElement, ReactNode} from 'react';
import {familyPart} from '../appearance/family.js';
import {retroEditor} from '../retro/editor.js';
import {classicEditor} from './classic-editor.js';

/** One control of the full-screen editor, in cells of the editor. */
export interface EditorHit {readonly x: number; readonly y: number; readonly width: number}
export interface EditorGeometry {
  readonly width: number; readonly height: number;
  /** Column of the first letter, and how many columns a line may take. */
  readonly padding: number; readonly columns: number;
  readonly bodyY: number; readonly bodyHeight: number;
  readonly collapseHit?: EditorHit | undefined; readonly sendHit?: EditorHit | undefined;
}
export interface EditorPaint<G extends EditorGeometry = EditorGeometry> {
  readonly geometry: G;
  readonly title: string;
  /** Who will read the words. */
  readonly to?: {readonly name: string; readonly symbol?: string | undefined} | undefined;
  readonly notice: string;
  readonly accent: string;
  readonly hover: 'collapse' | 'send' | undefined;
  readonly canSend: boolean;
  readonly empty: boolean;
  readonly motion: boolean;
  /** First line shown, the caret's line and how many there are. */
  readonly start: number; readonly row: number; readonly total: number;
  readonly caret: ReactNode;
  readonly lines: (selectionBg?: string) => readonly ReactElement[];
}
/** Where the pieces of the full-screen editor lie and how they look. Keys, selection and scrolling stay in `fullscreen-editor.tsx`. */
export interface EditorShell<G extends EditorGeometry = EditorGeometry> {
  layout(width: number, height: number): G;
  View(paint: EditorPaint<G>): ReactElement;
  /** The conversation goes on behind the page. */
  readonly glass?: boolean;
}
export const editorShell = familyPart<EditorShell>(classicEditor, retroEditor);
