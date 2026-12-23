import {useCursor} from 'ink';

/**
 * The text caret, drawn by whatever is being typed in and by nothing else: render it beside the line while that line takes the keys.
 * A leaf on purpose. Ink keeps one position per component and a parent writes its own after its children, so a host that held
 * the cursor would put its last position back over every page and every choice. No `Caret` on screen means no caret.
 */
export function Caret({at}: {readonly at: {readonly x: number; readonly y: number}}): null {
  useCursor().setCursorPosition({x: Math.max(0, at.x), y: Math.max(0, at.y)});
  return null;
}
