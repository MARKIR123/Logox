import stringWidth from 'string-width';
import type {PermissionRuleItem, PermissionsPageData} from '../../runtime/command-surface.js';
import {ageLabel, validateRuleInput} from '../../permissions/rule-input.js';
import {palette} from '../appearance/theme.js';
import {SELECT_BLANK, SELECT_LEAD, selectionLook} from '../appearance/selection.js';
import {safeText, clipLine, wrapCells} from '../terminal/text.js';

/** One styled cell of a page row; the page draws rows and never interprets them. */
export interface EditorCell {readonly text: string; readonly color: string; readonly bold?: boolean; readonly bg?: string; /** The `❯` cursor slot of a selectable row: hover never lights it. */ readonly lead?: true; /** What a click does; cells sharing one object hover together. */ readonly hit?: EditorClick}
/** Pointer intents of the page. Hit regions are derived from the rendered cells, never from separate geometry. */
export type EditorClick =
  | {readonly kind: 'mode'; readonly id: string}
  | {readonly kind: 'save-mode'}
  | {readonly kind: 'rule'; readonly index: number}
  | {readonly kind: 'delete'; readonly index: number}
  | {readonly kind: 'confirm'; readonly yes: boolean}
  | {readonly kind: 'add'}
  | {readonly kind: 'field'; readonly field: number; readonly delta?: number}
  | {readonly kind: 'submit'}
  | {readonly kind: 'cancel'};
export type EditorRow = readonly EditorCell[];
const DECISIONS = ['allow', 'ask', 'deny'] as const;
const SCOPES = ['project', 'user', 'session'] as const;
export interface RuleForm {readonly field: number; readonly decision: number; readonly tool: string; readonly pattern: string; readonly scope: number; readonly error: string}
export interface PermissionsUi {
  readonly draftMode?: string | undefined;
  /** -1 is Mode; nonnegative indices identify rules, ordered visually by scope. */
  readonly selected: number;
  /** Rule id waiting for an inline y/n. */
  readonly confirmDelete?: string | undefined;
  readonly form?: RuleForm | undefined;
  readonly error: string;
}
export const initialPermissionsUi: PermissionsUi = {selected: -1, error: ''};
export interface EditorKey {readonly return?: boolean; readonly escape?: boolean; readonly tab?: boolean; readonly shift?: boolean; readonly upArrow?: boolean; readonly downArrow?: boolean;
  readonly leftArrow?: boolean; readonly rightArrow?: boolean; readonly delete?: boolean; readonly backspace?: boolean; readonly ctrl?: boolean; readonly meta?: boolean}
export interface EditorStep {readonly ui: PermissionsUi; /** Action for `onAction` (`set_mode:`, `delete_rule:`, `add_rule:`). */ readonly action?: string; /** The key was consumed (Esc is not when nothing is open). */ readonly handled: boolean}
const cycle = (value: number, length: number, delta: number) => (value + delta + length) % length;
/** Preserve the provider's first scope and keep keyboard neighbours in the same order as the displayed groups. */
function ruleGroups(data: PermissionsPageData) {
  const groups = new Map<PermissionRuleItem['scope'], number[]>();
  data.rules.forEach((rule, index) => {
    const group = groups.get(rule.scope);
    if (group) group.push(index); else groups.set(rule.scope, [index]);
  });
  return groups;
}
const scopesFor = (data: PermissionsPageData) => SCOPES.filter(scope => scope !== 'user' || data.userScope);
const newForm = (): RuleForm => ({field: 0, decision: 0, tool: '', pattern: '', scope: 0, error: ''});
/** The rule currently selected, clamped to the list. */
export const selectedRule = (data: PermissionsPageData, ui: PermissionsUi): PermissionRuleItem | undefined => data.rules[Math.min(ui.selected, data.rules.length - 1)];
const FIELD_COUNT = 4;

/** Keyboard model of the /permissions page; pure so that every behaviour is testable without a terminal. */
export function reducePermissions(data: PermissionsPageData, ui: PermissionsUi, input: string, key: EditorKey): EditorStep {
  const form = ui.form;
  // Tool and pattern are literal text; never translate their letters into movement.
  if (!key.ctrl && !key.meta && !ui.confirmDelete && (!form || form.field === 0 || form.field === 3)) {
    const letter = input.toLowerCase();
    key = {...key, upArrow: !!key.upArrow || letter === 'w', downArrow: !!key.downArrow || letter === 's',
      leftArrow: !!key.leftArrow || letter === 'a', rightArrow: !!key.rightArrow || letter === 'd'};
  }
  if (form) {
    const scopes = scopesFor(data);
    if (key.escape) return {ui: {...ui, form: undefined}, handled: true};
    if (key.return) {
      const checked = validateRuleInput({decision: DECISIONS[form.decision]!, tool: form.tool, pattern: form.pattern, scope: scopes[form.scope] ?? 'project'}, data.userScope);
      if (!checked.ok) return {ui: {...ui, form: {...form, error: checked.error}}, handled: true};
      return {ui: {...ui, form: undefined, error: ''}, action: 'add_rule:' + JSON.stringify(checked.rule), handled: true};
    }
    const move = (delta: number): EditorStep => ({ui: {...ui, form: {...form, field: key.tab ? cycle(form.field, FIELD_COUNT, delta) : Math.max(0, Math.min(FIELD_COUNT - 1, form.field + delta)), error: ''}}, handled: true});
    if (key.tab) return move(key.shift ? -1 : 1);
    if (key.downArrow) return move(1);
    if (key.upArrow) return move(-1);
    const choice = form.field === 0 || form.field === 3;
    if (choice && (key.leftArrow || key.rightArrow || input === ' ')) {
      const delta = key.leftArrow ? -1 : 1;
      const next = (at: number, length: number) => input === ' ' ? cycle(at, length, delta) : Math.max(0, Math.min(length - 1, at + delta));
      return {ui: {...ui, form: form.field === 0 ? {...form, decision: next(form.decision, DECISIONS.length), error: ''} : {...form, scope: next(form.scope, scopes.length), error: ''}}, handled: true};
    }
    if (!choice) {
      const name = form.field === 1 ? 'tool' : 'pattern';
      if (key.backspace || key.delete) return {ui: {...ui, form: {...form, [name]: [...form[name]].slice(0, -1).join(''), error: ''}}, handled: true};
      if (input && !key.ctrl && !key.meta && !key.leftArrow && !key.rightArrow) {
        const text = (form[name] + input.replace(/[\r\n\t]/g, '')).slice(0, 2000);
        return {ui: {...ui, form: {...form, [name]: text, error: ''}}, handled: true};
      }
    }
    return {ui, handled: true};
  }
  if (ui.confirmDelete) {
    if (input === 'y' || input === 'Y' || key.return) return {ui: {...ui, confirmDelete: undefined, error: ''}, action: 'delete_rule:' + ui.confirmDelete, handled: true};
    return {ui: {...ui, confirmDelete: undefined}, handled: true};
  }
  const ids = data.mode.options.map(option => option.id), shown = ui.draftMode ?? data.mode.current;
  const step = key.leftArrow ? -1 : key.rightArrow || input === ' ' || input === 'm' || input === 'M' ? 1 : 0;
  if (step && ids.length && !selectedRule(data, ui)) {
    const at = Math.max(0, ids.indexOf(shown));
    const next = ids[key.leftArrow || key.rightArrow ? Math.max(0, Math.min(ids.length - 1, at + step)) : cycle(at, ids.length, step)]!;
    return {ui: {...ui, draftMode: next === data.mode.current ? undefined : next, error: ''}, handled: true};
  }
  if (key.return) return !selectedRule(data, ui) && ui.draftMode && ui.draftMode !== data.mode.current ? {ui, action: 'set_mode:' + ui.draftMode, handled: true} : {ui, handled: true};
  if (key.upArrow || key.downArrow) {
    const order = [...ruleGroups(data).values()].flat();
    const at = order.indexOf(Math.min(ui.selected, order.length - 1));
    const next = Math.max(-1, Math.min(order.length - 1, at + (key.upArrow ? -1 : 1)));
    return {ui: {...ui, selected: order[next] ?? -1}, handled: true};
  }
  if (input === 'n' || input === 'N') return {ui: {...ui, form: newForm(), error: ''}, handled: true};
  const rule = selectedRule(data, ui);
  if ((input === 'x' || input === 'X' || key.delete) && rule) {
    return {ui: {...ui, confirmDelete: rule.id, error: ''}, handled: true};
  }
  return {ui, handled: false};
}

/** Mouse model of the page: each click maps onto the same transitions the keyboard takes. */
export function reduceClick(data: PermissionsPageData, ui: PermissionsUi, click: EditorClick): EditorStep {
  const none: EditorStep = {ui, handled: true};
  if (click.kind === 'submit') return reducePermissions(data, ui, '', {return: true});
  if (click.kind === 'cancel') return reducePermissions(data, ui, '', {escape: true});
  if (click.kind === 'confirm') return ui.confirmDelete ? reducePermissions(data, ui, click.yes ? 'y' : 'n', {}) : none;
  if (ui.form) {
    if (click.kind !== 'field') return none;
    const form = {...ui.form, field: click.field, error: ''};
    if (!click.delta) return {ui: {...ui, form}, handled: true};
    const scopes = scopesFor(data);
    return {ui: {...ui, form: click.field === 0 ? {...form, decision: cycle(form.decision, DECISIONS.length, click.delta)}
      : click.field === 3 ? {...form, scope: cycle(form.scope, scopes.length, click.delta)} : form}, handled: true};
  }
  const base: PermissionsUi = {...ui, confirmDelete: undefined};
  switch (click.kind) {
    case 'mode': return {ui: {...base, selected: -1, draftMode: click.id === data.mode.current ? undefined : click.id, error: ''}, handled: true};
    case 'save-mode': return reducePermissions(data, {...base, selected: -1}, '', {return: true});
    case 'rule': return {ui: {...base, selected: Math.max(0, Math.min(data.rules.length - 1, click.index))}, handled: true};
    case 'delete': {
      const rule = data.rules[click.index];
      return rule ? {ui: {...base, selected: click.index, confirmDelete: rule.id, error: ''}, handled: true} : none;
    }
    case 'add': return {ui: {...base, form: newForm(), error: ''}, handled: true};
    default: return none;
  }
}

const decisionColor =(decision: PermissionRuleItem['decision']) => decision === 'allow' ? palette.success : decision === 'ask' ? palette.warning : palette.error;
function compactTokens(tokens: number): string {return tokens >= 1000 ? (tokens / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(tokens);}
const faint = () => palette.muted;
export interface EditorView {readonly rows: readonly EditorRow[]; /** Row index that must stay visible. */ readonly focusRow: number; readonly footer: string}

/** Mock section 3: mode selector, a rules list grouped by scope, and this run's approval statistics. */
/** `windowColor`: the actor colour of the window showing the page; the selected mode, rule and field take it with the `❯` cursor. */
export function permissionsView(data: PermissionsPageData, ui: PermissionsUi, columns: number, now = Date.now(), windowColor?: string, focused = true): EditorView {
  const selectedColor = selectionLook({selected: true, windowColor}).color;
  const rows: EditorRow[] = [];
  const shown = ui.draftMode ?? data.mode.current, dirty = ui.draftMode !== undefined && ui.draftMode !== data.mode.current;
  const compact = columns < 46;
  const modeFocused = focused && !ui.form && !selectedRule(data, ui);
  const modeRow: EditorCell[] = [{text: compact ? 'Mode ' : 'Mode  ', color: palette.panelLabel}, ...data.mode.options.flatMap((option, index): EditorCell[] => [
    ...(index && !compact ? [{text: '   ', color: palette.fg}] : []),
    ...(() => {
      const hit: EditorClick = {kind: 'mode', id: option.id};
      return option.id === shown ? [{text: modeFocused ? SELECT_LEAD : '◆ ', color: selectedColor, bold: true, lead: true as const, hit}, {text: option.id, color: selectedColor, bold: true, hit}]
        : [{text: SELECT_BLANK, color: palette.muted, lead: true as const, hit}, {text: option.id, color: palette.muted, hit}];
    })(),
  ])];
  rows.push(modeRow);
  if (dirty) {
    const badge: EditorCell = {text: '  unsaved', color: palette.warning, bold: true, hit: {kind: 'save-mode'}};
    if (modeRow.reduce((n, cell) => n + stringWidth(cell.text), 0) + stringWidth(badge.text) <= columns) modeRow.push(badge);
    else rows.push([badge]);
  }
  const consequence = data.mode.options.find(option => option.id === shown)?.description ?? '';
  for (const line of wrapCells(consequence, Math.min(76, columns - 6))) rows.push([{text: '      ' + line, color: palette.muted}]);
  rows.push([]);
  rows.push([{text: 'Rules', color: palette.fg, bold: true}, {text: '  ·  ' + data.rules.length, color: palette.muted}]);
  let focusRow = 0;
  rows.push([{text: '  + Add rule', color: selectedColor, hit: {kind: 'add'}}, {text: '  (n)', color: faint()}]);
  if (!data.rules.length) for (const line of wrapCells('No rules yet. Press n to add one, or choose "Always allow" on an approval card.', columns - 2)) {
    rows.push([{text: '  ' + line, color: palette.muted}]);
  }
  const selectedIndex = Math.min(ui.selected, data.rules.length - 1);
  for (const [scope, group] of ruleGroups(data)) {
    rows.push([{text: '  ' + scope, color: palette.panelLabel}]);
    for (const at of group) {
      const rule = data.rules[at]!, active = focused && !ui.form && at === selectedIndex, stats = rule.hits ? rule.hits + ' hit' + (rule.hits === 1 ? '' : 's') + ' · ' + ageLabel(rule.lastHit, now) : 'no hits';
      const confirming = ui.confirmDelete === rule.id;
      const pattern = safeText(rule.pattern), room = Math.max(8, columns - 4 - 6 - stringWidth(rule.tool) - 2 - stringWidth(stats) - 2);
      if (active) focusRow = rows.length;
      const hit: EditorClick = {kind: 'rule', index: at};
      const indentAction = active && 4 + 5 + stringWidth(rule.tool) + 2 + Math.min(room, stringWidth(pattern)) + 2 + stringWidth(stats) + (confirming ? 26 : 10) > columns;
      const line: EditorCell[] = [
        {text: '  ' + (active ? SELECT_LEAD : SELECT_BLANK), color: active ? selectedColor : palette.muted, lead: true, ...(active ? {bold: true} : {}), hit},
        {text: rule.decision.padEnd(5), color: decisionColor(rule.decision), bold: true, hit},
        {text: rule.tool + '  ', color: palette.fg, bold: active, hit},
        {text: clipLine(pattern, room), color: active ? palette.fg : palette.muted, hit},
        {text: '  ' + stats, color: faint(), hit},
      ];
      rows.push(line);
      if (!active) continue;
      const buttons: EditorCell[] = confirming ? [{text: '  Delete this rule? ', color: palette.warning, bold: true}, {text: 'y', color: palette.warning, bold: true, hit: {kind: 'confirm', yes: true} as const},
          {text: ' / ', color: palette.warning, bold: true}, {text: 'n', color: palette.warning, bold: true, hit: {kind: 'confirm', yes: false} as const}]
          : [{text: '  [Delete]', color: palette.muted, hit: {kind: 'delete', index: at} as const}];
      if (indentAction) {if (confirming) focusRow = rows.length; rows.push(buttons);}
      else line.push(...buttons);
    }
  }
  if (data.rules.length) rows.push([{text: '  Deny wins over ask, ask over allow; shell patterns match static token prefixes, paths use * ** ?.', color: faint()}]);
  const form = ui.form;
  if (form) {
    const scopes = scopesFor(data);
    rows.push([]);
    rows.push([{text: 'New rule', color: palette.fg, bold: true}]);
    const field = (at: number, label: string, value: string, choice: boolean): EditorRow => {
      const focus: EditorClick = {kind: 'field', field: at}, color = at === 0 ? decisionColor(DECISIONS[form.decision]!) : palette.fg;
      return [
        {text: '  ' + (form.field === at ? SELECT_LEAD : SELECT_BLANK), color: form.field === at ? selectedColor : palette.muted, lead: true, ...(form.field === at ? {bold: true} : {}), hit: focus},
        {text: label.padEnd(9), color: palette.panelLabel, hit: focus},
        ...(choice ? [{text: '‹ ', color, bold: true, hit: {kind: 'field', field: at, delta: -1} as const}, {text: value, color, bold: true, hit: {kind: 'field', field: at, delta: 1} as const},
          {text: ' ›', color, bold: true, hit: {kind: 'field', field: at, delta: 1} as const}]
          : [{text: value + (form.field === at ? '▌' : ''), color: palette.fg, bold: true, hit: focus}]),
      ];
    };
    rows.push(field(0, 'Decision', DECISIONS[form.decision]!, true));
    rows.push(field(1, 'Tool', form.tool, false));
    rows.push(field(2, 'Pattern', form.pattern, false));
    rows.push(field(3, 'Scope', scopes[form.scope] ?? 'project', true));
    focusRow = rows.length - 4 + form.field;
    if (form.error) {rows.push([{text: '    ✗ ' + form.error, color: palette.error}]); focusRow = rows.length - 1;}
    rows.push([{text: '    ', color: palette.fg}, {text: '[ Add ]', color: selectedColor, bold: true, hit: {kind: 'submit'}}, {text: '  ', color: palette.fg}, {text: '[ Cancel ]', color: palette.muted, hit: {kind: 'cancel'}}]);
  }
  rows.push([]);
  const s = data.stats;
  rows.push([{text: 'This run', color: palette.fg, bold: true}, {text: '  ·  ' + s.approvals + ' approval' + (s.approvals === 1 ? '' : 's') + '  ·  ' + s.asked + ' asked you  ·  ' + s.reviewed + ' by review model  ·  ' + compactTokens(s.tokens) + ' tokens', color: palette.muted}]);
  if (ui.error) rows.push([{text: '▲ ' + ui.error, color: palette.error}]);
  const footer = form ? columns < 66 ? '↑↓ Field · Enter Add · Esc Cancel' : 'Tab / ↑↓ Field · ←→ Choose · type to edit · Enter Add · Esc Cancel'
    : ui.confirmDelete ? 'y Delete · any other key Cancel'
    : !modeFocused ? columns < 55 ? 'n Add · x / Del Delete · Esc Back' : '↑↓ Rule · n Add · x / Del Delete · Esc Back'
    : dirty ? compact ? 'Enter Save mode · Esc Discard' : 'Enter Save mode · ←→ Change · Esc Discard'
    : columns < 55 ? '←→ Mode · n Add · Esc Back' : '←→ Mode · ↑↓ Rule · n Add · Esc Back';
  return {rows, focusRow, footer};
}
