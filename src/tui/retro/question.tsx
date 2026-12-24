/**
 * A member asks: the sheet of glass the command menu uses, dyed in the colour of whoever asks. What is asked stands on top in full strength, the choices lie
 * below as rows of the menu do, and the person's own words are one more choice. Layout only: it never sees who may approve what.
 */
import {Text} from 'ink';
import {palette} from '../appearance/theme.js';
import {accentFor} from '../appearance/accent.js';
import {mixHex} from '../appearance/colors.js';
import {graphemes} from '../input/editor.js';
import type {QuestionAction, QuestionArea, QuestionFacts, QuestionHit, QuestionLayout, QuestionShell} from '../interactions/question-shell.js';
import {clipEllipsis, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {glassLook, glassSheet, type Ink, type Inlay, type SheetRow} from './sheet.js';
import {lightOver, tabLight} from './tab-light.js';

export const MARGIN = 2, GAP = 3;
export interface Row {readonly inks: readonly Ink[]; readonly inlays?: readonly Inlay[]; readonly action?: QuestionAction | undefined; /** Narrower targets inside the row. */ readonly hits?: readonly {readonly x: number; readonly width: number; readonly action: QuestionAction}[]; readonly on?: boolean}
export const blank: Row = {inks: []};
export const flat = (text: string) => safeText(text).replace(/\s+/g, ' ').trim();

/** The questions of one request side by side, with `Review` at the end; a strip that does not fit becomes `Name   2 of 3`. */
function tabs(facts: QuestionFacts, width: number, accent: string): {readonly names: Row; readonly line: Row} {
  const list = [...facts.tabs ?? [], {header: 'Review', answered: false}], current = facts.review ? list.length - 1 : facts.position - 1;
  const names = list.map(tab => (tab.answered ? '✓ ' : '') + flat(tab.header)), inks: Ink[] = [], hits: NonNullable<Row['hits']>[number][] = [];
  const under = (from: number, to: number) => {
    const lit = tabLight({level: lightOver(from, to), width, color: accent, focused: facts.focused && facts.tabFocused});
    return {names: {inks, hits, inlays: lit.pool}, line: {inks: lit.line}};
  };
  if (names.reduce((sum, name) => sum + displayWidth(name) + GAP, 0) - GAP > width - MARGIN * 2) {
    const place = `${Math.min(current + 1, facts.total)} of ${facts.total}`, right = width - MARGIN - displayWidth(place) - 4;
    const room = Math.max(1, right - MARGIN - GAP);
    const name = clipEllipsis(names[current] ?? '', room);
    inks.push({x: MARGIN, text: name, color: palette.strong, bold: true}, {x: right, text: '‹ ' + place + ' ›', color: palette.muted});
    if (current > 0) hits.push({x: right, width: 2, action: {jump: current - 1}});
    if (current < list.length - 1) hits.push({x: width - MARGIN - 2, width: 2, action: {jump: current + 1}});
    return under(MARGIN, MARGIN + displayWidth(name));
  }
  let x = MARGIN, open = MARGIN, end = MARGIN;
  names.forEach((name, index) => {
    const own = index === current;
    if (own) {open = x; end = x + displayWidth(name);}
    inks.push({x, text: name, color: own ? palette.strong : palette.muted, bold: own});
    hits.push({x, width: displayWidth(name), action: {jump: index}}); x += displayWidth(name) + GAP;
  });
  return under(open, end);
}

function choices(facts: QuestionFacts, width: number, details: 'full' | 'line' | 'none'): Row[][] {
  const {question, selected, checked, tabFocused} = facts, options = question.options ?? [], start = question.multiSelect ? 6 : 4;
  const widest = Math.max(0, ...options.map(option => displayWidth(flat(option.label)))), tab = start + widest + GAP, beside = width >= 64 && tab <= width * 0.5;
  return options.map((option, index): Row[] => {
    const on = !tabFocused && selected === index, ink = on ? palette.user : palette.fg, room = Math.max(1, (beside ? tab - GAP : width - MARGIN) - start);
    const lead: Ink[] = [...on ? [{x: MARGIN, text: '❯', color: palette.user, bold: true}] : [], ...question.multiSelect ? [{x: 4, text: checked.includes(index) ? '✓' : '·', color: checked.includes(index) ? palette.success : palette.muted, bold: true}] : []];
    const label = wrapCells(flat(option.label), room, {trim: true}).slice(0, details === 'none' ? 1 : 3), about = details === 'none' || !option.description ? [] : wrapCells(flat(option.description), Math.max(1, width - MARGIN - (beside ? tab : start)), {trim: true});
    const said = details === 'line' && about.length > 1 ? [clipEllipsis(about.join(' '), Math.max(1, width - MARGIN - (beside ? tab : start)))] : about;
    const badge = option.badge?.map(part => part.text).join('') ?? '', rows: Ink[][] = label.map((text, at) => [...at ? [] : lead, {x: start, text, color: ink, bold: true}]);
    said.forEach((text, at) => {
      const words: Ink = {x: beside ? tab : start, text, color: on ? palette.fg : palette.muted};
      if (beside) (rows[at] ??= []).push(words); else rows.push([words]);
    });
    // What state the choice is in stands at the right, if the words leave room for it. The origin goes first, then the state.
    const free = width - MARGIN - GAP - Math.max(...rows[0]!.map(ink => ink.x + displayWidth(ink.text))), state = option.badge?.at(-1)?.text ?? '';
    const shown = [badge, state].find(text => text && displayWidth(text) <= free);
    if (shown) rows[0]!.push({x: width - MARGIN - displayWidth(shown), text: shown, color: option.badge?.at(-1)?.tone === 'success' ? palette.success : palette.muted});
    return rows.map(inks => ({inks, action: index, on}));
  });
}

/** One line to type in, its caret always in view. */
export function typed({text, cursor: at, secret, hint, on}: {readonly text: string; readonly cursor: number; readonly secret?: boolean | undefined; readonly hint: string; readonly on: boolean}, width: number): {readonly row: Row; readonly caret?: number} {
  const start = 4, room = Math.max(1, width - MARGIN - start - 1);
  const parts = secret ? [...text].map(() => '•') : graphemes(text).map(part => part === '\n' ? '⏎' : part), cursor = Math.min(at, parts.length);
  let first = 0;
  while (first < cursor && displayWidth(parts.slice(first, cursor).join('')) > room) first++;
  let shown = '';
  for (const part of parts.slice(first)) {if (displayWidth(shown + part) > room) break; shown += part;}
  const inks: Ink[] = [...on ? [{x: MARGIN, text: '❯', color: palette.user, bold: true}] : [], shown ? {x: start, text: shown, color: palette.fg, bold: on} : {x: start, text: clipEllipsis(flat(hint), room), color: palette.muted}];
  return {row: {inks, action: 'input', on}, ...(on ? {caret: Math.min(width - 1, start + displayWidth(parts.slice(first, cursor).join('')))} : {})};
}
function own(facts: QuestionFacts, width: number) {
  const count = facts.question.options?.length ?? 0;
  return typed({text: facts.text, cursor: facts.cursor, secret: facts.question.secret, hint: facts.question.placeholder ?? facts.question.inputLabel ?? (count ? 'Or type your own answer' : 'Type your answer'), on: !facts.tabFocused && facts.selected === count && facts.question.wait === undefined}, width);
}

/** The keys belong to the input box until the person comes over, by Tab or by a click. */
export const AWAY = 'Tab answer here';
/** One place has the keys: until the person comes over nothing here is marked, the choice only rests on a paler row. */
const waiting = (row: Row): Row => row.on ? {...row, inks: row.inks.filter(ink => ink.text !== '❯').map(ink => ink.color === palette.user ? {...ink, color: palette.fg} : ink)} : row;
export interface Plan {readonly rows: readonly Row[]; readonly caret?: {readonly x: number; readonly y: number}}
function plan(facts: QuestionFacts, width: number, height: number, accent: string): Plan {
  const {question, error} = facts, count = question.options?.length ?? 0, several = (facts.tabs?.length ?? 0) > 1, inner = Math.max(1, width - MARGIN * 2);
  const place = facts.total > 1 ? `${facts.position} of ${facts.total}` : '';
  const strip = several && height >= 5 ? tabs(facts, width, accent) : undefined, under = strip?.line ?? blank;
  const head: Row = strip ? strip.names
    : {inks: [{x: MARGIN, text: clipEllipsis(flat(question.header ?? (facts.review ? 'Review' : 'Question')), Math.max(1, inner - (place ? displayWidth(place) + GAP : 0))), color: accent, bold: true}, ...place && !facts.review ? [{x: width - MARGIN - displayWidth(place), text: place, color: palette.muted}] : []]};
  const words = (text: string, color: string): Row => ({inks: [{x: MARGIN, text: clipEllipsis(text, inner, {collapse: false}), color, ...(error ? {bold: true} : {})}]});
  if (facts.review) {
    const items = facts.review, tab = Math.min(Math.round(width * 0.45), 4 + Math.max(8, ...items.map(item => displayWidth(flat(item.header)))) + GAP);
    const list = items.map((item, index): Row => {
      const on = !facts.tabFocused && facts.selected === index;
      return {action: index, on, inks: [...on ? [{x: MARGIN, text: '❯', color: palette.user, bold: true}] : [], {x: 4, text: clipEllipsis(flat(item.header), Math.max(1, tab - GAP - 4)), color: on ? palette.user : palette.fg, bold: true},
        {x: tab, text: clipEllipsis(flat(item.answer ?? 'Not answered yet'), Math.max(1, width - MARGIN - tab)), color: item.answer ? palette.fg : palette.highlight}]};
    });
    const on = !facts.tabFocused && facts.selected >= items.length, send: Row = {action: 'submit', on, inks: [...on ? [{x: MARGIN, text: '❯', color: palette.user, bold: true}] : [], {x: 4, text: 'Send the answers', color: on ? palette.user : palette.fg, bold: true}]};
    const airy = height >= list.length + 6, room = Math.max(1, height - (airy ? 6 : height >= 4 ? 3 : 2)), from = Math.max(0, Math.min(list.length - room, Math.min(facts.selected, list.length - 1) - Math.floor(room / 2)));
    const rows = [head, ...airy ? [under] : [], ...list.slice(from, from + room), ...airy ? [blank] : [], send, ...airy ? [blank] : [], ...height >= 4 ? [words(error || (facts.focused ? '↑↓ choose   Enter open or send   Esc later' : AWAY), error ? palette.error : palette.muted)] : []];
    return {rows: rows.slice(0, height)};
  }
  const asked = wrapCells(safeText(question.question), inner, {trim: true}).map((text): Row => ({inks: [{x: MARGIN, text, color: palette.strong, bold: true}]}));
  const about = [question.detail, question.link].filter((value): value is string => !!value).flatMap((value, index) => wrapCells(safeText(value), inner, {trim: true}).map((text): Row => ({inks: [{x: MARGIN, text, color: value === question.link ? palette.link : question.quietDetail ? mixHex(palette.fg, palette.muted, 0.55) : palette.fg}]})));
  const input = !question.hideCustomInput || !count && question.wait === undefined ? own(facts, width) : undefined;
  // Too long for the row: the least needed goes first, never half a word of the last.
  const keys = [several ? '↑ to the questions' : '', count ? '↑↓ choose' : '', question.multiSelect ? 'Space tick' : ''].filter(Boolean), waits = question.wait || undefined, does = 'Enter ' + (question.enterLabel ?? 'answer'), leaves = 'Esc ' + (question.escLabel ?? 'later').toLowerCase(), always = waits ? [waits, leaves] : [does, leaves];
  if (waits) keys.length = 0;
  const said = () => [...keys.filter(key => !key.startsWith('↑ ')), ...keys.filter(key => key.startsWith('↑ ')), ...always].join('   ');
  while (keys.length && displayWidth(said()) > width - 4) keys.shift();
  const foot0 = error || (facts.focused ? said() : AWAY), keyHit = (text: string, action: QuestionAction) => {
    const at = foot0.lastIndexOf(text);
    return at < 0 ? [] : [{x: MARGIN + displayWidth(foot0.slice(0, at)), width: displayWidth(text), action}];
  };
  const hint: Row = {...words(foot0, error ? palette.error : palette.muted), ...(question.keyHits && !error ? {hits: [...waits ? [] : keyHit(does, 'submit'), ...keyHit(leaves, 'cancel')]} : {})};
  // Give up space in this order: air, long descriptions, descriptions, the detail, the hint, then choices far from the current one. The question and its current choice stay.
  let airs = 3, body = [...asked, ...about], details: 'full' | 'line' | 'none' = 'full', list = choices(facts, width, details), foot = true;
  const size = () => 1 + body.length + list.reduce((sum, rows) => sum + rows.length, 0) + (input ? 1 : 0) + (foot ? 1 : 0) + airs;
  while (airs > (height >= 12 ? 2 : 0) && size() > height) airs--;
  if (size() > height) {details = 'line'; list = choices(facts, width, details);}
  while (airs && size() > height) airs--;
  if (size() > height && !(width >= 64)) {details = 'none'; list = choices(facts, width, details);}
  if (size() > height && body.length > asked.length) {const over = size() - height, kept = Math.max(asked.length, body.length - over); body = body.slice(0, kept); if (kept > asked.length) body[kept - 1] = more(body[kept - 1]!, inner);}
  if (size() > height && details !== 'none') list = choices(facts, width, 'none');
  if (size() > height && height < 6) foot = false;
  if (size() > height && body.length > 2) {const kept = Math.max(2, body.length - (size() - height)); body = body.slice(0, kept); body[kept - 1] = more(body[kept - 1]!, inner);}
  const target = Math.max(0, Math.min(count - 1, facts.selected)); let from = 0, to = list.length;
  while (size() > height && to - from > 1) {if (target - from > to - 1 - target) from++; else to--; list = choices(facts, width, 'none').slice(from, to);}
  if (size() > height) body = body.slice(0, Math.max(0, body.length - (size() - height)));
  const rows: Row[] = [head, ...airs >= 1 ? [under] : [], ...body, ...airs >= 2 && (list.length || input) ? [blank] : [], ...list.flat()];
  const at = rows.length; if (input) rows.push(input.row);
  if (airs >= 3) rows.push(blank);
  if (foot) rows.push(hint);
  return {rows: rows.slice(0, height), ...(input?.caret !== undefined && at < height ? {caret: {x: input.caret, y: at}} : {})};
}
const more = (row: Row, width: number): Row => ({inks: row.inks.map(ink => ({...ink, text: clipEllipsis(ink.text + ' …', width)}))});

/** The finished pane: rows on glass in the asker's colour, with what each of them does. */
export function askingSheet(inner: Plan, focused: boolean, area: QuestionArea): QuestionLayout {
  const width = Math.max(1, Math.floor(area.width)), accent = accentFor(area.windowColor);
  // With room to spare the lit edge of the pane keeps a row to itself.
  const edge = area.height >= 10 ? 1 : 0, drawn = focused ? inner.rows : inner.rows.map(waiting), rows = edge ? [blank, ...drawn] : drawn, caret = inner.caret && {x: inner.caret.x, y: inner.caret.y + edge};
  const hits = rows.flatMap((row, y): QuestionHit[] => [...(row.hits ?? []).map(hit => ({x: hit.x, y, width: hit.width, height: 1, action: hit.action})), ...row.action === undefined ? [] : [{x: 0, y, width, height: 1, action: row.action}]]);
  const {pointer} = area, over = pointer && pointer.x >= 0 && pointer.x < width ? rows[pointer.y]?.action : undefined;
  const sheet = rows.map((row): SheetRow => ({inks: row.inks, ...(row.inlays ? {inlays: row.inlays} : {}), light: row.on ? focused ? 1 : 0.4 : row.action !== undefined && row.action === over ? 0.5 : 0}));
  const paint: NonNullable<QuestionLayout['paint']> = behind => glassSheet(behind, {x: 0, y: 0, width}, sheet, glassLook('frosted', 'medium', accent));
  // Without a plane there is nothing behind the pane to show: the same sheet over the bare page.
  const content = paint(() => undefined).map((row, y) => <Text key={y} wrap="truncate">{row.map((part, x) =>
    <Text key={x} {...(part.color ? {color: part.color} : {})} {...(part.bg ? {backgroundColor: part.bg} : {})} bold={!!part.bold}>{part.text}</Text>)}</Text>);
  return {height: rows.length, ...(caret ? {caret} : {}), hits, content, paint};
};

/** Put aside: one row of the same glass, at the foot of the page, that opens again with a click. */
export function retroFolded(title: string, area: QuestionArea): QuestionLayout {
  const accent = accentFor(area.windowColor), name = clipEllipsis(flat(title), Math.max(1, area.width - MARGIN * 2 - 18));
  return askingSheet({rows: [{action: 'submit', inks: [{x: MARGIN, text: name, color: accent, bold: true}, {x: MARGIN + displayWidth(name) + GAP, text: 'Ctrl+K open', color: palette.muted}]}]}, true, {...area, height: 1});
}

export const retroQuestion: QuestionShell = (facts, area) => {
  const width = Math.max(1, Math.floor(area.width)), height = Math.max(1, Math.floor(area.height));
  return askingSheet(plan(facts, width, height - (height >= 10 ? 1 : 0), accentFor(area.windowColor)), facts.focused, {...area, height});
};
