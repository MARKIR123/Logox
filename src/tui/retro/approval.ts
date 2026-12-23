/**
 * A member asks to act: the same sheet of glass as a member's question, dyed in the asker's colour. What it is for stands on top in full strength, the exact
 * command under it, then the choices. Put away, the request is one line on the asker's band. Layout only: it never decides who may approve what.
 */
import {palette} from '../appearance/theme.js';
import {accentFor} from '../appearance/accent.js';
import type {ApprovalDress, ApprovalPaint, ApprovalSheet, ApprovalShell} from '../interactions/approval-shell.js';
import {clipEllipsis, displayWidth, wrapCells} from '../terminal/text.js';
import {patchRow} from '../timeline/scene.js';
import {blockBand, readable} from './block.js';
import {AWAY, GAP, MARGIN, askingSheet, blank, flat, typed, type Row} from './question.js';
import type {Ink} from './sheet.js';

export const retroApproval: ApprovalShell = () => ({
  marks: {selected: '❯', risk: '!', command: '$', caret: '▌', prompt: '›', prev: '‹', next: '›'},
  accent: palette.user, text: palette.fg, muted: palette.muted, scope: palette.path, warning: palette.highlight, error: palette.error, hint: palette.muted, caret: palette.user,
} satisfies ApprovalPaint);

/** A request stands on the asker's own band, like everything others say here. Inside a dispatch block it already does. */
export const dressApproval: ApprovalDress = (rows, first, width, owner, roles) => {
  const color = blockBand(owner, roles), waits = readable(palette.highlight, color);
  for (let index = first; index < rows.length; index++) {
    const row = rows[index]!;
    rows[index] = patchRow(row, {railGlyph: ' ', band: {color, from: 0, to: width, rail: true, open: true}, segments: (row.segments ?? []).map(piece =>
      piece.text.startsWith('Awaiting approval') ? {...piece, color: waits, bold: true} : piece.color ? {...piece, color: readable(piece.color, color)} : piece)});
  }
};

/** Words that keep their own colours, wrapped as one text. */
function wrapInks(parts: readonly Ink[], start: number, room: number): Ink[][] {
  const text = parts.map(part => part.text).join(''), ends: number[] = [];
  parts.reduce((sum, part) => {ends.push(sum + part.text.length); return sum + part.text.length;}, 0);
  let at = 0;
  return wrapCells(text, room, {trim: true}).map(line => {
    const inks: Ink[] = []; let x = start;
    at = Math.max(at, text.indexOf(line, at));
    for (let from = 0; from < line.length;) {
      const part = Math.max(0, ends.findIndex(end => end > at + from)), size = Math.max(1, Math.min(line.length - from, ends[part]! - at - from)), piece = line.slice(from, from + size);
      inks.push({...parts[part]!, x, text: piece}); x += displayWidth(piece); from += size;
    }
    at += line.length;
    return inks;
  });
}

export const retroApprovalSheet: ApprovalSheet = (facts, area) => {
  const width = Math.max(1, Math.floor(area.width)), height = Math.floor(area.height), inner = width - MARGIN * 2, accent = accentFor(area.windowColor);
  if (inner < 16 || height < 4) return undefined;
  const {model, actorName, noting, focused, multi, shortcuts, error} = facts, several = multi && multi.total > 1 ? multi : undefined;
  const place = several ? `‹ ${several.index + 1} of ${several.total} ›` : '', right = width - MARGIN - displayWidth(place);
  const said = [{text: actorName, color: accent, bold: true}, {text: ' wants to run ', color: palette.muted}, {text: model.tool, color: palette.fg, bold: true}], inks: Ink[] = [];
  let x = MARGIN;
  for (const part of said) {
    const text = clipEllipsis(part.text, Math.max(0, (several ? right - GAP : width - MARGIN) - x), {collapse: false});
    if (text) inks.push({...part, x, text});
    x += displayWidth(text);
  }
  const head: Row = {inks: [...inks, ...several ? [{x: right, text: place, color: palette.muted}] : []],
    ...(several ? {hits: [{x: right, width: 2, action: {jump: (several.index + several.total - 1) % several.total}}, {x: width - MARGIN - 2, width: 2, action: {jump: (several.index + 1) % several.total}}]} : {})};
  const lines = (text: string, color: string, bold = false) => wrapCells(text, inner, {trim: true}).map((line): Row => ({inks: [{x: MARGIN, text: line, color, bold}]}));
  // Without a description the purpose only names the tool and repeats the command: then the command itself is the headline.
  const shell = model.target.kind === 'shell', repeats = !!model.target.text && model.purpose.startsWith(model.tool + ' · ');
  const target = model.target.text ? wrapCells(model.target.text, inner - (shell ? 2 : 0)).map((line, at): Row => ({inks: [...shell && !at ? [{x: MARGIN, text: '$', color: palette.muted}] : [], {x: MARGIN + (shell ? 2 : 0), text: line, color: repeats ? palette.strong : palette.fg, bold: repeats}]})) : [];
  const risk = wrapInks([{x: 0, text: '! ' + flat(model.risk), color: palette.highlight}, ...model.mode ? [{x: 0, text: '  ·  mode ' + model.mode, color: palette.muted}] : []], MARGIN, inner).map((row): Row => ({inks: row}));
  const start = 4, keys = shortcuts && !noting, label = (option: typeof model.options[number]) => option.prefix + (option.emphasis ?? '') + (option.suffix ?? '');
  const widest = Math.max(...model.options.map(option => displayWidth(label(option)))), column = Math.min(start + widest + GAP, width - MARGIN - 1);
  const list = model.options.flatMap((option, index): Row[] => {
    const on = facts.selected === index && !noting, ink = on ? palette.user : palette.fg;
    const parts: Ink[] = [{x: 0, text: option.prefix, color: ink, bold: true}, ...option.emphasis ? [{x: 0, text: option.emphasis, color: palette.path, bold: true}] : [],
      ...option.suffix ? [{x: 0, text: option.suffix, color: option.id === 'deny' ? palette.muted : ink, bold: option.id !== 'deny'}] : []];
    return wrapInks(parts, start, Math.max(1, (keys ? column - 1 : width - MARGIN) - start)).map((row, at): Row => ({action: index, on,
      inks: [...on && !at ? [{x: MARGIN, text: '❯', color: palette.user, bold: true}] : [], ...row, ...keys && !at ? [{x: column, text: option.key, color: on ? palette.user : palette.muted}] : []]}));
  });
  const note = noting ? typed({text: facts.text, cursor: facts.cursor, hint: `Tell ${actorName} why, or just press Enter`, on: true}, width) : undefined;
  const hint = error ? flat(error) : !focused ? AWAY : noting ? 'Enter deny   Esc back' : ['↑↓ choose', ...several ? ['←→ other requests'] : [], 'Enter confirm', 'Esc later'].join('   ');
  const foot: Row = {inks: [{x: MARGIN, text: clipEllipsis(hint, inner, {collapse: false}), color: error ? palette.error : palette.muted, ...(error ? {bold: true} : {})}]};
  const about = [...repeats ? [] : lines(model.purpose, palette.strong, true), ...target, ...risk], edge = height >= 10 ? 1 : 0, size = 1 + about.length + list.length + (note ? 1 : 0) + 1;
  // Nobody approves half a command: without room for all of it the whole card stays in the conversation.
  if (size + edge > height) return undefined;
  const airs = Math.min(3, height - edge - size), before = [head, ...airs >= 2 ? [blank] : [], ...about, ...airs >= 1 ? [blank] : [], ...list];
  return askingSheet({rows: [...before, ...note ? [note.row] : [], ...airs >= 3 ? [blank] : [], foot], ...(note?.caret !== undefined ? {caret: {x: note.caret, y: before.length}} : {})}, focused, {...area, height});
};
