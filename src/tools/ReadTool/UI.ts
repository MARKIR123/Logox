import {resolve} from 'node:path';
import type {ToolUI} from '../ui-types.js';
import type {ReadFact, ToolFacts} from '../facts.js';
import {messageToolCall, createToolUI} from '../../tui/timeline/tool-ui.js';
import {cardTitle, keyValueLines, receiptBody, renderToolCard, resultView, summaryPiece, type ToolBody, type ToolView} from '../../tui/timeline/tool-card.js';
import {codeLines, markdownLines} from '../../tui/timeline/tool-code.js';
import {callArgs, formatByteSize, stageText} from '../ui-format.js';
import {imageThumbnailLines} from '../../tui/timeline/image-thumb.js';

/** Only the interactive preview uses the current file. Dimensions and size belong to the original read. */
function imageView(path: string, messageId: string, image?: Extract<ReadFact, {kind: 'image'}>): ToolView {
  const full = resolve(path);
  const dimensions = image?.width && image.height ? `${image.width} × ${image.height}` : '';
  return {
    ...(image ? {summary: [summaryPiece(['image', dimensions, formatByteSize(image.bytes)].filter(Boolean).join(' · '))]} : {}),
    body: {head: width => imageThumbnailLines(full, messageId, width), lines: keyValueLines([
      ['Path', full],
      ...(image ? [['Format', image.mimeType.replace(/^image\//, '').toUpperCase()] as const] : []),
      ...(dimensions ? [['Dimensions', `${dimensions} pixels`] as const] : []),
      ...(image ? [['Size', `${formatByteSize(image.bytes)} (${image.bytes.toLocaleString('en-US')} bytes)`] as const] : []),
    ])},
  };
}

/** The offset and count describe the delivered page, not the requested limit or today's file. */
export function readView(path: string, result: string, messageId: string, facts?: ToolFacts, width = Infinity): ToolView {
  const read = facts?.read;
  if (read?.kind === 'image' || (!read && !facts?.indexed && /\.(png|jpe?g|gif|webp)$/i.test(path))) return imageView(path, messageId, read);
  if (!read) return {body: receiptBody(result)};
  const {offset, lines, nextOffset, reused} = read;
  const source = facts?.indexed ? 'indexed' : reused ? 'reused' : '';
  const range = offset === 1 && !nextOffset ? `${lines} line${lines === 1 ? '' : 's'}`
    : !lines ? '0 lines' : lines === 1 ? `line ${offset}` : `lines ${offset}–${offset + lines - 1}`;
  const summary = [source, range, nextOffset ? `next ${nextOffset}` : ''].filter(Boolean).join(' · ');
  const body: ToolBody = source ? receiptBody(result) : !lines ? {lines: [], empty: offset === 1 ? 'Empty file' : 'Offset past EOF'} : {
    lines: room => {
      const page = result.split('\n', lines).map(row => row.replace(/^\d+: ?/, ''));
      return /\.(md|markdown)$/i.test(path) ? markdownLines(page.join('\n'), room) : codeLines(page, offset, path);
    },
  };
  return resultView(body, summary, source || (nextOffset ? `next ${nextOffset}` : range), width);
}

export const UI: ToolUI = {
  ...createToolUI(['file_path', 'path']),
  stageLabel: (call, cwd) => stageText('Reading', callArgs(call).file_path ?? callArgs(call).path, undefined, cwd),
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    const args = callArgs(call);
    const path = String(args.file_path ?? args.path ?? '');
    renderToolCard(context, {title: cardTitle(context, call), view: result => readView(path, result, context.message.id,
      context.message.step?.facts, context.frame?.innerWidth ?? context.builder.contentWidth)});
  },
};
