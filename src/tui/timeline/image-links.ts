import {pastedImageTag, validAttachments, type ImageAttachment} from '../../context/images.js';
import {imageLinkStyle} from '../appearance/hover.js';
import {palette} from '../appearance/theme.js';
import {displayWidth, safeText} from '../terminal/text.js';
import type {FrameWrap, RowBuilder, SceneAction, SceneRow, SceneSegment} from './scene.js';

/** Body and sticky links use the final, visible cell spans, never a search for a matching label. */
export function imageHits(parts: readonly SceneSegment[], column = 0) {
  const hits = [];
  for (const part of parts) {
    const endCol = column + displayWidth(part.text);
    if (part.imageLink) hits.push({startCol: column, endCol, action: part.imageLink});
    column = endCol;
  }
  return hits;
}

/** The plane decorates only the hovered attachment, after sticky glow and without invalidating cached layouts. */
export function hoverImageLink(row: SceneRow, hovered?: string | null): SceneRow {
  if (!hovered || !row.segments || !row.hits?.some(hit => hit.action.imageNumber !== undefined && hit.action.foldId === hovered)) return row;
  return {...row, segments: row.segments.map(s => s.imageLink?.foldId === hovered ? {...s, ...imageLinkStyle(true)} : s)};
}

export function pushImageProse(builder: RowBuilder, id: string, text: string, attachments: readonly ImageAttachment[], rail: string, frame?: FrameWrap) {
  // Map original UTF-16 offsets through the same transformations used by pushProse and wrap-ansi.
  const plain = (value: string) => safeText(value).replaceAll('\t', '    ').normalize();
  const links = [];
  let source = 0, body = '';
  for (const ref of validAttachments(text, attachments)) {
    if (ref.start < source) continue;
    body += plain(text.slice(source, ref.start));
    const start = body.length;
    const action: SceneAction = {kind: 'open_image', imageNumber: ref.number, foldId: `${id}:image:${ref.start}`};
    body += pastedImageTag(ref.number);
    links.push({start, end: body.length, action});
    source = ref.start + body.length - start;
  }
  const first = builder.rows.length;
  builder.pushProse(id, body + plain(text.slice(source)), rail, 'body', frame);
  let next = 0;
  for (let i = first; i < builder.rows.length && next < links.length; i++) {
    const row = builder.rows[i]!, from = row.sourceStart!, to = row.sourceEnd!;
    if (links[next]!.start >= to) continue;
    const parts: SceneSegment[] = [];
    let cursor = 0;
    const prose = (end: number) => {if (end > cursor) parts.push({text: row.text.slice(cursor, end), color: palette.fg});};
    while (next < links.length && links[next]!.start < to) {
      const {start, end, action} = links[next]!;
      const left = Math.max(0, start - from);
      prose(left);
      cursor = Math.min(end, to) - from;
      parts.push({text: row.text.slice(left, cursor), imageLink: action, ...imageLinkStyle(false)});
      if (end > to) break;
      next++;
    }
    prose(row.text.length);
    builder.rows[i] = {...row, segments: [...row.prefixSegments ?? [], ...parts, ...row.suffixSegments ?? []], hits: imageHits(parts, row.gutterCols)};
  }
}
