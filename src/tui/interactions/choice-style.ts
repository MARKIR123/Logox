import stringWidth from 'string-width';
import {palette} from '../appearance/theme.js';
import {toggleColor, toggleMarker} from '../components/toggle-marker.js';

export interface QuestionDraft {questionIndex: number; selected: number; text: string; error: string; checked?: readonly number[]; /** Approval cards: the inline denial note is open. */ noting?: boolean;
  /** Question requests with 2+ questions: the final review page is showing (`selected` is the review row; the last row is Submit). */ review?: boolean;
  /** Set while a question reopened from the review page is answered: its Enter returns to the review. */ returnToReview?: boolean}

/** Focus, committed checks and ordinary text keep distinct semantic colors; `accent` is the window colour (selection takes it, with the `❯ ` lead). */
export function choiceStyle(selected: boolean, accent = palette.accent, textColor = palette.fg, mutedColor = palette.muted, checked?: boolean) {
  const marked = checked ?? selected;
  const marker = (selected ? '❯ ' : '  ') + toggleMarker(marked) + ' ';
  const indent = stringWidth(marker), multiColor = toggleColor(marked, selected, false, accent);
  return {marker, indent, markerColor: checked !== undefined ? multiColor : marked ? accent : mutedColor,
    color: checked !== undefined ? multiColor : selected ? accent : textColor,
    descriptionColor: checked !== undefined ? multiColor : selected ? accent : mutedColor};
}
