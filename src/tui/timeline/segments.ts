import {displayWidth as stringWidth, safeText, segmenter} from '../terminal/text.js';
import type {SceneSegment} from './scene.js';

export function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

// Preserve segment styling while wrapping at display-cell boundaries.
export function wrapSegments(segments: readonly SceneSegment[], width: number, preferWords = false): SceneSegment[][] {
  const lines: SceneSegment[][] = [[]];
  let used = 0;
  const pushMerged = (line: SceneSegment[], segment: SceneSegment, text: string, selectionOffset: number) => {
    const last = line.length > 0 ? line[line.length - 1] : undefined;
    if (last && last.color === segment.color && last.bg === segment.bg && last.bold === segment.bold && last.italic === segment.italic && last.underline === segment.underline && last.separator === segment.separator && last.selectionKey === segment.selectionKey) {
      (last as {text: string}).text += text;
    } else line.push({...segment, text, selectionOffset});
  };
  for (const segment of segments) {
    const clean = safeText(segment.text);
    if (!clean) continue;
    let offset = segment.selectionOffset ?? 0;
    if (!clean.includes('\n')) {
      const segWidth = stringWidth(clean);
      if (used + segWidth <= width) {
        pushMerged(lines[lines.length - 1]!, segment, clean, offset);
        used += segWidth;
        continue;
      }
      if (isPrintableAscii(clean)) {
        let pos = 0;
        while (pos < clean.length) {
          if (used >= width && used > 0) {lines.push([]); used = 0;}
          const room = Math.max(1, width - used);
          let take = Math.min(room, clean.length - pos);
          // Keep short words intact in multi-line headings, retaining the space for selection.
          if (preferWords && pos + take < clean.length && clean[pos + take] !== ' ') {
            const space = clean.lastIndexOf(' ', pos + take - 1);
            if (space > pos) take = space - pos + 1;
          }
          pushMerged(lines[lines.length - 1]!, segment, clean.slice(pos, pos + take), offset + pos);
          used += take;
          pos += take;
          if (pos < clean.length) {lines.push([]); used = 0;}
        }
        continue;
      }
    }
    for (const {segment: part} of segmenter.segment(clean)) {
      if (part === '\n') {
        lines.push([]); used = 0;
        offset += part.length;
        continue;
      }
      const partWidth = stringWidth(part);
      if (used > 0 && used + partWidth > width) {
        lines.push([]); used = 0;
      }
      pushMerged(lines[lines.length - 1]!, segment, part, offset);
      offset += part.length;
      used += partWidth;
    }
  }
  return lines;
}
