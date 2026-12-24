import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Box, Text, useInput, usePaste} from 'ink';
import stringWidth from 'string-width';
import {familyPart} from '../appearance/family.js';
import {accentFor} from '../appearance/accent.js';
import type {RuleLight} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {TabDividerRule} from '../components/panel-frame.js';
import {ruleRow} from '../components/rule-row.js';
import {chosenInk, pointerOnRow} from '../appearance/selection.js';
import {safeText, clipLine, wrapCells} from '../terminal/text.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {Caret} from '../terminal/caret.js';
import {toggleColor, toggleMarker} from '../components/toggle-marker.js';
import {graphemes, insert, erase, move, moveToLineEdge, type Draft} from '../input/editor.js';
import {questionActionAt, type QuestionInput, type QuestionLayout} from './question-shell.js';
import {questionTabNavigation, tabHeaderRows, type QuestionTab, type RowTarget} from './tab-bar.js';
export type {QuestionTab} from './tab-bar.js';

/** A status badge right-aligned on the option's first row; each segment is drawn in the colour of its tone. */
export interface PanelBadgeSegment {readonly text: string; readonly tone: 'success' | 'warning' | 'info' | 'dim'}
export interface PanelOption {readonly label: string; readonly description?: string; readonly badge?: readonly PanelBadgeSegment[]}
export interface PanelQuestion {
  readonly question: string;
  /** What Esc does on this panel, as shown in the hint line (`Cancel` by default; a multi-page form says `Back`). */
  readonly escLabel?: string;
  readonly header?: string;
  readonly detail?: string;
  readonly link?: string;
  readonly options?: readonly PanelOption[];
  readonly multiSelect?: boolean;
  readonly hideCustomInput?: boolean;
  readonly defaultSelected?: readonly string[];
  readonly secret?: boolean;
  readonly inputLabel?: string;
  readonly allowEmpty?: boolean;
  /** The words of the empty input row, where a shell shows any. */
  readonly placeholder?: string;
  readonly enterLabel?: string;
  /** Typed words are an answer of their own, never a note on the marked option. */
  readonly ownWords?: boolean;
  /** The detail explains the page; it is not what is being asked about. */
  readonly quietDetail?: boolean;
  /** The keys in the hint can be clicked. */
  readonly keyHits?: boolean;
  /** Answered: the page stands still and says what it waits for. It takes no keys but Esc. */
  readonly wait?: string | undefined;
}
export interface QuestionSelection {readonly selected: readonly string[]; readonly custom?: string}
export interface QuestionPanelProps {
  readonly question: PanelQuestion;
  readonly position: number;
  readonly total: number;
  readonly answered: number;
  readonly width: number;
  readonly height: number;
  readonly y?: number;
  readonly initialDraft?: QuestionSelection;
  readonly onAnswer: (answer: QuestionSelection) => void;
  readonly onDraftChange?: ((draft: QuestionSelection) => void) | undefined;
  readonly onCancel: () => void;
  readonly onBack?: ((draft: QuestionSelection) => void) | undefined;
  readonly onForward?: ((draft: QuestionSelection) => void) | undefined;
  readonly collapsed?: boolean;
  readonly onToggleFold: () => void;
  readonly readClipboard?: (() => Promise<string | null>) | undefined;
  /** Tabs of a multi-question form, drawn as a tab bar; a click on one calls `onJump` with its index (the question count is Submit). */
  readonly tabs?: readonly QuestionTab[] | undefined;
  readonly onJump?: ((index: number) => void) | undefined;
  readonly motion?: boolean;
  readonly initialError?: string | undefined;
  /** The host lays the page out and paints it on the plane; the panel keeps the keys, the clicks and the caret. */
  readonly float?: PanelFloat | undefined;
}
export interface FloatingPage {readonly input: QuestionInput; readonly pointer?: {readonly x: number; readonly y: number} | undefined}
export interface PanelFloat {
  readonly show: (page: FloatingPage | undefined) => void;
  /** What the host drew, and where; undefined until the first page is laid out. */
  readonly drawn?: {readonly layout: QuestionLayout; readonly x: number; readonly y: number} | undefined;
}
/** `lead`: the cursor and checkbox lead of a selectable row; hover lights the label after it, never this part. */
interface Segment {text: string; color: string; bold?: boolean; lead?: boolean}
export interface QuestionRow {segments: readonly Segment[]; action?: 'fold' | 'input' | 'submit' | number;
  /** Clickable column ranges on this row (the tab bar): each jumps to a question, or to Submit. */
  targets?: readonly RowTarget[];
  /** Specular hairline lights for a tab-bar divider row (drives 180 ms gliding in live panels). */
  tabLights?: readonly RuleLight[]}
export interface QuestionRowsInput {
  readonly question: PanelQuestion;
  readonly position: number;
  readonly total: number;
  readonly width: number;
  readonly height: number;
  readonly y: number;
  readonly focus: number;
  readonly checked: readonly number[];
  readonly text: string;
  readonly cursor: number;
  readonly attached?: string | null;
  /** Masked parts retain grapheme boundaries for the one-row editor. */
  readonly displayParts?: readonly string[];
  readonly error?: string;
  readonly bodyOffset?: number;
  readonly canNavigate?: boolean;
  readonly foldAction?: boolean;
  readonly hint?: string;
  /** The actor colour of the window showing the panel: the selected option takes it (default: the theme accent). */
  readonly windowColor?: string | undefined;
  /** One tab per question of a multi-question form; the tab bar replaces the title line when there are two or more. */
  readonly tabs?: readonly QuestionTab[] | undefined;
  /** The tab bar owns the keyboard: its active tab takes the `❯ ` cursor (never shown while the bar is not drawn). */
  readonly tabFocused?: boolean | undefined;
  /** Pointer column over the tab bar row, for secondary specular hover highlight. */
  readonly hoveredTabX?: number | undefined;
}

function row(text: string, color: string, action?: QuestionRow['action']): QuestionRow {
  return {segments: [{text, color}], ...(action === undefined ? {} : {action})};
}
/** `info` is a reminder rather than a state, so it takes the informational link colour (not success, not warning). */
const badgeColors = {success: () => palette.success, warning: () => palette.warning, info: () => palette.link, dim: () => palette.muted} as const;
/**
 * The first row of an option with a badge: the name on the left (clipped before the badge ever is), the badge flush right.
 * On a narrow row the origin part of the badge goes first, then the badge itself is clipped.
 */
/** An option row: the lead (cursor and checkbox, not lit by hover) and the label. */
function optionRow(lead: string, text: string, color: string, action: number): QuestionRow {
  return {segments: [{text: lead, color, lead: true}, {text, color}], action};
}
/** Where words start: Classic beside its rule, Retro Modern on the column after the `❯`, title and keys included. */
const textInset = familyPart(1, 2);
/** What an option means: Classic lights it with its label; Retro Modern lights the label alone. */
const detailInk = familyPart((label: string) => label, () => palette.muted);
function badgedRow(option: PanelOption, marker: string, color: string, width: number, action: number): QuestionRow {
  let badge: Segment[] = option.badge!.map(part => ({text: safeText(part.text), color: badgeColors[part.tone]()}));
  const measure = (parts: readonly Segment[]) => parts.reduce((sum, part) => sum + stringWidth(part.text), 0);
  const room = Math.max(1, width - stringWidth(marker) - 2);
  if (measure(badge) > room && badge.length > 2) badge = badge.slice(2);
  if (measure(badge) > room) {
    const last = badge.at(-1)!;
    badge = [{...last, text: clipLine(last.text, Math.max(1, room))}];
  }
  const nameWidth = Math.max(1, width - stringWidth(marker) - measure(badge) - 1);
  const name = clipLine(option.label, nameWidth);
  return {segments: [{text: marker, color, lead: true}, {text: name + ' '.repeat(Math.max(0, nameWidth - stringWidth(name))) + ' ', color}, ...badge], action};
}
/** Content sections are budgeted before rendering; this function owns no mutable interaction state. */
export function buildQuestionRows(input: QuestionRowsInput): {rows: QuestionRow[]; caret?: {x: number; y: number}; bodyMaxOffset: number} {
  const {question, focus, checked} = input;
  const width = Math.max(1, Math.floor(input.width)), height = Math.max(1, Math.floor(input.height));
  const options = question.options ?? [];
  const hasInput = !question.hideCustomInput || !options.length;
  const title = safeText(question.header ?? 'Question');
  const counter = `${input.position}/${input.total}`;
  const fullTitle = ` ${title} · Question ${counter} `;
  const compactTitle = ` ${title} ${counter} `;
  const heading = stringWidth(fullTitle) + 2 <= width ? fullTitle : stringWidth(compactTitle) + 2 <= width ? compactTitle : ` ${counter} `;
  const inset = textInset(), head = accentFor(input.windowColor);
  const header: QuestionRow = {segments: inset > 1 ? [{text: clipLine(' '.repeat(inset) + heading.trim(), width), color: head, bold: true}] : ruleRow({width, color: head, title: heading.trim()}).segments, ...(input.foldAction === false ? {} : {action: 'fold' as const})};
  if (height === 1) return {rows: [row('─'.repeat(width), palette.line)], bodyMaxOffset: 0};
  // A click on the tab bar outside every tab folds the panel, like a click on the title line.
  const tabs = input.tabs;
  const tabBarShown = !!tabs && tabs.length > 1 && height >= 5;
  const inBar = tabBarShown && input.tabFocused;
  const headerRows: QuestionRow[] = tabBarShown
    ? tabHeaderRows(tabs, input.position - 1, width, input.windowColor, input.hoveredTabX, input.tabFocused === true).map((item, at) => at === 1 && input.foldAction !== false ? {...item, action: 'fold' as const} : item) : [header];
  const body = [question.question, question.detail, question.link].filter((value): value is string => !!value).flatMap(value => wrapCells(value, Math.max(1, width - 2)));
  const chosen = chosenInk()(input.windowColor) ?? accentFor(input.windowColor);
  const optionRows = options.map((option, index) => {
    const active = !inBar && focus === index;
    const color = toggleColor(checked.includes(index), active, false, chosen);
    const marker = `${active ? '❯' : ' '} ${toggleMarker(checked.includes(index))} `;
    return {
      label: option.badge?.length ? [badgedRow(option, marker, color, width, index)]
        : wrapCells(option.label, Math.max(1, width - 6)).map((line, at) => optionRow(at ? '      ' : marker, clipLine(line, Math.max(1, width - 6)), color, index)),
      detail: option.description ? wrapCells(option.description, Math.max(1, width - 6)).map(line => optionRow('      ', clipLine(line, Math.max(1, width - 6)), detailInk()(color), index)) : [],
    };
  });
  // A drawn tab bar moves the question keys there, so the hint names the bar instead of implying ← / → work in the text.
  const navigate = input.canNavigate ? (tabBarShown ? ' · ↑ Bar · ←/→ Question' : ' · ←/→ Question') : '';
  const hint = input.error || input.hint || question.wait && `${question.wait} · Esc ${question.escLabel}` || `${question.multiSelect ? 'Space Toggle · ' : ''}Enter Submit${navigate} · Ctrl+K Fold · Esc ${question.escLabel ?? 'Cancel'}`;
  const inputName = question.inputLabel ?? (question.secret ? 'Input' : 'My view');
  const attachment = input.attached ? ` (${safeText(input.attached)})` : '';
  // The input is a one-row, cursor-following viewport. Newlines remain intact in its draft.
  const editing = !inBar && focus === options.length;
  let prefix = `${editing ? '❯' : ' '} ${inputName}${attachment}: `;
  if (stringWidth(prefix) >= width) prefix = `${editing ? '❯' : ' '} ${inputName}: `;
  prefix = clipLine(prefix, Math.max(0, width - 1));
  const displayParts = input.displayParts ?? graphemes(input.text).map(part => question.secret ? '•'.repeat(Array.from(part).length) : part.replace(/\n/g, ' '));
  const cursor = Math.max(0, Math.min(displayParts.length, input.cursor));
  const textBudget = Math.max(0, width - stringWidth(prefix));
  let first = 0;
  while (first < cursor && stringWidth(displayParts.slice(first, cursor).join('')) >= textBudget && textBudget > 0) first++;
  const text = clipLine(displayParts.slice(first).join(''), textBudget);
  const inputRow = row(prefix + text, editing ? chosen : palette.fg, 'input');
  const targetOption = Math.max(0, Math.min(options.length - 1, focus < options.length ? focus : checked[0] ?? 0));

  // Roomy surfaces retain the section rhythm before spending rows on secondary text.
  // Compact surfaces instead spend their budget on controls rather than separators.
  let spacing = true, descriptions = true, detailLimit = Infinity, bodyCount = body.length, optionCount = options.length;
  const selectedStart = () => Math.max(0, Math.min(options.length - optionCount, targetOption - Math.floor(optionCount / 2)));
  const optionBlock = (index: number) => descriptions
    ? [...optionRows[index]!.label, ...optionRows[index]!.detail.slice(0, detailLimit)]
    : [optionRows[index]!.label[0]!];
  const measure = () => headerRows.length + 1 + bodyCount + (hasInput ? 1 : 0) + (height >= 4 ? 1 : 0)
    + Array.from({length: optionCount}, (_, index) => optionBlock(selectedStart() + index).length).reduce((sum, length) => sum + length, 0)
    + (spacing ? optionCount + (hasInput ? 1 : 0) + (height >= 4 ? 1 : 0) : 0);
  if (height >= 16 && measure() > height) {
    detailLimit = 1;
    while (measure() > height && bodyCount > 1) bodyCount--;
    if (measure() > height) descriptions = false;
  }
  if (measure() > height) spacing = false;
  if (measure() > height) descriptions = false;
  while (measure() > height && bodyCount > 1) bodyCount--;
  while (measure() > height && optionCount > 1) optionCount--;
  while (measure() > height && bodyCount > 0) bodyCount--;
  if (measure() > height) optionCount = 0;
  const bodyMaxOffset = Math.max(0, body.length - bodyCount);
  const bodyOffset = Math.max(0, Math.min(bodyMaxOffset, input.bodyOffset ?? 0));
  const rows: QuestionRow[] = [...headerRows];
  for (const line of body.slice(bodyOffset, bodyOffset + bodyCount)) rows.push(row(clipLine(' '.repeat(inset) + line, width), palette.fg));
  const blank = () => {if (spacing) rows.push(row('', palette.muted));};
  for (let index = selectedStart(); index < selectedStart() + optionCount; index++) {blank(); rows.push(...optionBlock(index));}
  let caret: {x: number; y: number} | undefined;
  if (hasInput && rows.length < height - 1) {
    blank();
    if (editing) caret = {x: Math.min(width - 1, stringWidth(prefix) + stringWidth(displayParts.slice(first, cursor).join(''))), y: Math.max(0, input.y + rows.length)};
    rows.push(inputRow);
  }
  if (height >= 4 && rows.length < height - 1) {blank(); rows.push(row(clipLine((inset > 1 ? ' '.repeat(inset) : '') + hint, width), input.error ? accentFor(input.windowColor) : palette.muted, 'submit'));}
  // A caller may offer fewer rows than the minimum editing surface; never exceed it.
  const trimmed = rows.slice(0, height - 1);
  trimmed.push(row('─'.repeat(width), palette.line));
  return {rows: trimmed, ...(caret && caret.y < input.y + trimmed.length - 1 ? {caret} : {}), bodyMaxOffset};
}

interface LocalAnswer {draft: Draft; checked: number[]; focus: number; error: string; bodyOffset: number}
function initialAnswer(question: PanelQuestion, initial?: QuestionSelection, error = ''): LocalAnswer {
  const options = question.options ?? [];
  const selected = initial?.selected ?? question.defaultSelected ?? [];
  let checked = options.flatMap((option, index) => selected.includes(option.label) ? [index] : []);
  const text = initial?.custom ?? '';
  if (!question.multiSelect && options.length && !checked.length && !(question.ownWords && text)) checked = [0];
  return {draft: {text, cursor: graphemes(text).length}, checked, focus: checked[0] ?? (options.length && !text ? 0 : options.length), error, bodyOffset: 0};
}

/** Standalone controller. Production hosts can call the pure planner while retaining keyboard ownership. */
export function QuestionPanel({question, position, total, width, height, y = 0, initialDraft, onAnswer, onDraftChange,
  onCancel, onBack, onForward, collapsed = false, onToggleFold, readClipboard, tabs, onJump, motion = true, initialError, float}: QuestionPanelProps) {
  const [local, setLocal] = useState(() => initialAnswer(question, initialDraft, initialError));
  /** The tab bar owns the keyboard: set by ↑ on the content's first row, cleared by ↓, Enter or any other key. */
  const [tabFocus, setTabFocus] = useState(false);
  const current = useRef(local); current.current = local;
  const identity = useRef({question, position});
  const clipboardEpoch = useRef(0);
  const live = useRef(true);
  const options = question.options ?? [];
  const hasInput = !question.hideCustomInput || !options.length;
  const inputIndex = options.length;
  /** A host that offers two or more tabs navigates between questions through the bar, never with the caret's arrows. */
  const hasTabs = !!tabs && tabs.length > 1;
  const selection = (state = current.current): QuestionSelection => ({selected: state.checked.map(index => options[index]!.label),
    ...(question.ownWords && state.checked.length ? {} : state.draft.text || !options.length || question.allowEmpty ? {custom: state.draft.text} : {})});
  const change = (state: LocalAnswer) => {current.current = state; setLocal(state); onDraftChange?.(selection(state));};
  useEffect(() => {
    if (identity.current.question !== question || identity.current.position !== position) {
      // The tab bar keeps the keyboard across its own tabs, as it does in the docked host; only a bar that disappears drops it.
      clipboardEpoch.current++; live.current = true;
      identity.current = {question, position};
      const next = initialAnswer(question, initialDraft); current.current = next; setLocal(next);
    }
  }, [question, position, initialDraft]);
  useEffect(() => () => {live.current = false; clipboardEpoch.current++;}, []);
  useEffect(() => {if (collapsed) {clipboardEpoch.current++; setTabFocus(false);}}, [collapsed]);
  const invalidate = () => {clipboardEpoch.current++;};
  const waiting = question.wait !== undefined;
  /** Words of one's own stand in the place of a choice. */
  const toInput = (state: LocalAnswer): LocalAnswer => ({...state, focus: inputIndex, ...(question.ownWords && !question.multiSelect ? {checked: []} : {})});
  const submit = () => {
    const value = selection();
    if (!value.selected.length && !value.custom?.trim() && !question.allowEmpty) {
      change({...current.current, error: 'Type an answer or select an option'}); return;
    }
    invalidate(); onAnswer(value);
  };
  const type = (text: string) => {
    if (!hasInput || waiting) return;
    const next = insert(current.current.draft, text);
    if (Array.from(next.text).length > 8000) {change({...current.current, error: 'Answer maximum 8000 characters'}); return;}
    change({...question.ownWords ? toInput(current.current) : current.current, draft: next, error: ''});
  };
  const focusOption = (index: number, toggle = false) => {
    const state = current.current;
    const checked = question.multiSelect ? toggle ? state.checked.includes(index) ? state.checked.filter(value => value !== index) : [...state.checked, index].sort((a, b) => a - b) : state.checked : [index];
    change({...state, focus: index, checked, error: ''});
  };
  const navigate = (forward: boolean) => {invalidate(); (forward ? onForward : onBack)?.(selection());};
  usePaste(text => {type(text);}, {isActive: !collapsed});
  useInput((text, key) => {
    if (key.eventType === 'release') return;
    if (key.ctrl && text.toLowerCase() === 'k') {invalidate(); onToggleFold(); return;}
    if (collapsed) return;
    if (key.escape) {invalidate(); live.current = waiting; onCancel(); return;}
    if (waiting) return;
    if ((key.ctrl || key.meta) && text.toLowerCase() === 'v' && readClipboard) {
      const epoch = ++clipboardEpoch.current;
      void readClipboard().then(value => {
        if (live.current && epoch === clipboardEpoch.current && value !== null) type(value);
      }).catch(() => {if (live.current && epoch === clipboardEpoch.current) change({...current.current, error: 'Clipboard unavailable'});});
      return;
    }
    const state = current.current;
    // The question bar is a focus stop only while it is drawn: ↑ on the first row reaches it, ↓ or Enter returns to the
    // content, and ← / → change question only there. Any other key leaves it, so typing, Tab, Enter and Esc keep working.
    const step = tabBar ? questionTabNavigation(key, tabFocus, state.focus === 0) : undefined;
    if (step === 'tabs') {setTabFocus(true); return;}
    if (step === 'body') {setTabFocus(false); return;}
    if (step === 'stay') return;
    if (step === 'prev' || step === 'next') {navigate(step === 'next'); return;}
    if (tabFocus) setTabFocus(false);
    if (key.return) {submit(); return;}
    if (key.tab) {
      if (hasInput && state.focus < options.length) change(toInput(state));
      else if (options.length) focusOption(state.checked[0] ?? 0);
      return;
    }
    if (key.upArrow || key.downArrow) {
      const direction = key.downArrow ? 1 : -1;
      if (key.meta) {change({...state, bodyOffset: Math.max(0, Math.min(layout.bodyMaxOffset, state.bodyOffset + direction))}); return;}
      const next = Math.max(0, Math.min(options.length - (hasInput ? 0 : 1), state.focus + direction));
      if (next < options.length) focusOption(next); else change(toInput(state));
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      const forward = !!key.rightArrow;
      // A tabbed form changes question in the bar only, so ← / → stay in the text and never leave a draft mid-edit.
      // A host without tabs (the login wizard, a single question) keeps its boundary shortcut.
      if (!hasTabs && (state.focus < options.length || (forward ? state.draft.cursor === graphemes(state.draft.text).length : state.draft.cursor === 0))) {
        navigate(forward); return;
      }
      if (state.focus === inputIndex) change({...state, draft: move(state.draft, forward ? 1 : -1)});
      return;
    }
    if (key.home || key.end) {
      change({...state, draft: key.ctrl ? {...state.draft, cursor: key.end ? graphemes(state.draft.text).length : 0} : moveToLineEdge(state.draft, !!key.end, Math.max(1, width - 12))}); return;
    }
    if (key.backspace || key.delete) {change({...state, draft: erase(state.draft, !!key.backspace), error: ''}); return;}
    if (text === ' ' && question.multiSelect && state.focus < options.length) {focusOption(state.focus, true); return;}
    if (text && !key.ctrl && !key.meta && !/\[<\d+;/.test(text)) type(text);
  });
  const state = identity.current.question === question && identity.current.position === position ? local : initialAnswer(question, initialDraft);
  const pointer = usePointer(), hoverColor = useAccent();
  const drawn = float?.drawn, show = float?.show;
  // The host only needs to know which target the pointer is on.
  const over = drawn && pointer ? drawn.layout.hits.find(hit => pointer.x - drawn.x >= hit.x && pointer.x - drawn.x < hit.x + hit.width && pointer.y - drawn.y >= hit.y && pointer.y - drawn.y < hit.y + hit.height) : undefined;
  const overX = over?.x, overY = over?.y;
  useLayoutEffect(() => {
    show?.({input: {question, position, total, focused: true, cursor: state.draft.cursor,
      draft: {selected: state.focus, checked: state.checked, text: state.draft.text, error: waiting ? '' : state.error}},
    pointer: overX === undefined || overY === undefined || waiting ? undefined : {x: overX, y: overY}});
  }, [show, question, position, total, waiting, state.draft, state.focus, state.checked, state.error, overX, overY]);
  useLayoutEffect(() => () => show?.(undefined), [show]);
  const hoveredTabX = pointer && pointer.y === y + 1 ? pointer.x : undefined;
  const layout = buildQuestionRows({question, position, total, width, height, y, tabs, focus: state.focus, checked: state.checked,
    text: state.draft.text, cursor: state.draft.cursor, attached: !question.multiSelect && state.focus < options.length && state.draft.text ? options[state.focus]?.label ?? null : null,
    error: state.error, bodyOffset: state.bodyOffset, canNavigate: !!onBack || !!onForward, windowColor: hoverColor, hoveredTabX,
    tabFocused: tabFocus});
  // The bar is a keyboard stop only while its row is drawn (two or more tabs and enough rows for it).
  const tabBar = hasTabs && layout.rows.some(line => line.targets !== undefined && line.targets.length > 0);
  useEffect(() => {if (!tabBar && tabFocus) setTabFocus(false);}, [tabBar, tabFocus]);
  useMouse(event => {
    if (float) {
      if (!drawn || event.x < drawn.x || event.y < drawn.y || event.y >= drawn.y + drawn.layout.height) return;
      const action = questionActionAt(drawn.layout, event.x - drawn.x, event.y - drawn.y);
      if (collapsed) {if (event.action === 'press' && event.button === 0) {invalidate(); onToggleFold();} return;}
      if (action === 'cancel' && event.action === 'press' && event.button === 0) {invalidate(); live.current = waiting; onCancel(); return;}
      if (waiting) return;
      const state = current.current;
      if (event.action === 'wheel_up' || event.action === 'wheel_down') {
        if (options.length) focusOption(Math.max(0, Math.min(options.length - 1, state.focus + (event.action === 'wheel_up' ? -1 : 1))));
        return;
      }
      if (event.action !== 'press' || event.button !== 0) return;
      // The first click chooses, a click on what is chosen already goes on with it.
      if (typeof action === 'number') {if (!question.multiSelect && state.focus === action) submit(); else focusOption(action, !!question.multiSelect);}
      else if (action === 'input') change(toInput(state));
      else if (action === 'submit') submit();
      return;
    }
    if (waiting) return;
    if (event.x < 0 || event.x >= width || event.y < y || event.y >= y + (collapsed ? 1 : layout.rows.length)) return;
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      if (collapsed) return;
      const direction = event.action === 'wheel_up' ? -1 : 1;
      // Over the options (or with no body text to scroll) the wheel steps through them like the arrow keys, so a long list scrolls; elsewhere it scrolls the body text.
      if (options.length && (typeof layout.rows[event.y - y]?.action === 'number' || layout.bodyMaxOffset === 0)) {
        const state = current.current;
        if (state.focus < options.length || direction < 0) focusOption(Math.max(0, Math.min(options.length - 1, state.focus + direction)));
      } else change({...current.current, bodyOffset: Math.max(0, Math.min(layout.bodyMaxOffset, current.current.bodyOffset + direction))});
      return;
    }
    if (event.action !== 'press' || event.button !== 0) return;
    const target = collapsed ? undefined : layout.rows[event.y - y]?.targets?.find(item => event.x >= item.start && event.x < item.end);
    if (target) {onJump?.(target.index); return;}
    const action = collapsed ? 'fold' : layout.rows[event.y - y]?.action;
    if (typeof action === 'number') focusOption(action, !!question.multiSelect);
    else if (action === 'fold') {invalidate(); onToggleFold();}
    else if (action === 'submit') submit();
    else if (action === 'input') change(toInput(current.current));
  });
  if (float) return drawn?.layout.caret && !waiting && !collapsed ? <Caret at={{x: drawn.x + drawn.layout.caret.x, y: drawn.y + drawn.layout.caret.y}}/> : null;
  if (collapsed) return <Text color={palette.muted} wrap="truncate">{clipLine('Waiting for your answer · Ctrl+K Expand', Math.max(1, width))}</Text>;
  return <Box flexDirection="column" width={Math.max(1, width)}>
    {layout.rows.map((line, index) => {
      if (line.tabLights) return <TabDividerRule key={index} columns={Math.max(1, width)} color={hoverColor} lights={line.tabLights} motion={motion}/>;
      const hovered = line.action !== undefined && !line.targets && pointerOnRow(pointer, y + index, width);
      return <Box key={index} height={1} flexShrink={0} width={Math.max(1, width)}>
      <Text wrap="truncate">{line.segments.some(segment => segment.text.length > 0)
        ? line.segments.map((segment, at) => <Text key={at} color={hovered && !segment.lead ? hoverColor : segment.color} bold={!!segment.bold || hovered && !segment.lead}>{segment.text}</Text>)
        : ' '}</Text>
    </Box>;})}
    {layout.caret && <Caret at={layout.caret}/>}
  </Box>;
}
