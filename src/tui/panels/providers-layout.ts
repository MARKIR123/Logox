import type {ProviderRow} from '../../runtime/command-surface.js';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, displayWidth, wrapCells} from '../terminal/text.js';

export const wrap = (text: string, width: number) => wrapCells(text.replace(/\s+/g, ' '), Math.max(1, width), {trim: true});
export function providerActions(p?: ProviderRow) {
  if (!p) return [{id: 'connect', label: 'c Connect'}];
  const base = [{id: 'test', label: 't Test'}, {id: 'refresh', label: 'r Refresh models'}];
  const key = {id: 'key', label: 'k Replace key'};
  if (!p.account) {
    if (p.state === 'error') base.unshift(key);
    else base.push(key);
  }
  return [...base, {id: 'login', label: p.account ? 'l Accounts' : 'l Manage'}, {id: 'logout', label: 'x Log out'}];
}
export function indicator(p: ProviderRow) {
  switch (p.state) {
    case 'busy': return {text: '◌', color: palette.accent};
    case 'ok': return {text: '●', color: palette.success};
    case 'error': return {text: '●', color: palette.error};
    default: return {text: '○', color: palette.muted};
  }
}

interface Button {index: number; x: number; text: string}
interface Line {text: string; color: string; bold?: boolean; buttons?: Button[]; model?: number; current?: boolean;
  prefix?: {length: number; color: string}; suffix?: {length: number; color: string}}
const fit = (value: string, width: number) => {
  const label = clipEllipsis(value, width);
  return label + ' '.repeat(Math.max(0, width - displayWidth(label)));
};

/** A row and its hit targets share one cell budget, including the two-cell focus column. */
export function providerDetails(p: ProviderRow | undefined, width: number, accent: string, roomy = true) {
  const lines: Line[] = [];
  const add = (text = '', color = palette.fg, bold = false) => lines.push({text, color, bold});
  const field = (key: string, value: string, color = palette.fg) => {
    const indent = width >= 44 ? 12 : 0;
    if (!indent) add(key, palette.muted);
    for (const [i, text] of wrap(value, width - (indent || 2)).entries()) {
      add((indent ? fit(i ? '' : key, indent) : '  ') + text, color);
      if (indent && !i) lines.at(-1)!.prefix = {length: indent, color: palette.muted};
    }
  };
  if (roomy) add();
  if (p) {
    const dot = indicator(p);
    const status = dot.text + ' ' + p.status.replace(/^[●○◌]\s*/, ''), current = '◆ In use for Logox';
    const inline = p.current && displayWidth(status + current) + 4 <= width;
    for (const [i, text] of wrap(status, width).entries()) {
      add(text, palette.fg, true);
      if (!i) lines.at(-1)!.prefix = {length: 1, color: dot.color};
    }
    if (inline) {
      lines.at(-1)!.text += '    ' + current;
      lines.at(-1)!.suffix = {length: current.length, color: accent};
    }
    else if (p.current) add(current, accent);
    if (roomy) add();
    field('Endpoint', p.baseUrl);
    if (p.auth) field('Auth', p.auth);
    field('Checked', p.checkedAt ? new Date(p.checkedAt).toLocaleString('en-GB', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : 'Never', palette.muted);
    if (p.lastError) field('Last error', p.lastError, palette.error);
  } else {
    add('Connect a provider', palette.strong, true);
    for (const text of wrap('Open /login to choose a provider and sign in.', width)) add(text, palette.muted);
  }
  add();
  let buttons: Button[] = [], x = 0;
  providerActions(p).forEach(({label}, index) => {
    const text = clipEllipsis(label, width - 2);
    if (!x || x + 2 + displayWidth(text) > width) {
      buttons = []; x = 0;
      lines.push({text: '', color: palette.fg, buttons});
    }
    buttons.push({index, x, text});
    x += displayWidth(text) + 2;
  });
  if (!p) return lines;
  add();
  if (roomy) add();
  const models = p.models;
  add('Models · ' + models.length, palette.strong, true);
  if (!p.current && width >= 64 && models.length) {
    const hint = '   Enter on one switches Logox to it';
    lines.at(-1)!.text += hint;
    lines.at(-1)!.suffix = {length: hint.length, color: palette.muted};
  }
  if (!models.length) {
    for (const text of wrap('No models cached. Press r to refresh.', width)) add(text, palette.muted);
    return lines;
  }
  const space = width - 2;
  const idWidth = models.reduce((n, m) => Math.max(n, displayWidth(m.name) + (m.offline ? 10 : 0)), 18);
  const levelWidth = models.reduce((n, m) => Math.max(n, displayWidth(m.thinking)), 10);
  const name = Math.min(idWidth, 36, Math.floor(space * .43)), thinking = Math.min(levelWidth, 36, space - name - 19);
  const columns = (id: string, window: string, levels: string, marks: string) =>
    fit(id, name) + '  ' + fit(window, 8) + '  ' + fit(levels, thinking) + '  ' + marks;
  if (space >= 52) add('  ' + columns('Model', 'Context', 'Thinking', 'Marks'), palette.muted);
  models.forEach((model, index) => {
    const title = model.name + (model.offline ? ' [offline]' : '');
    const row = (text: string, first: boolean, color = palette.fg) => lines.push({text: '  ' + text, color,
      model: index, current: first && !!model.current, bold: first && !!model.current});
    const color = model.current ? accent : model.offline ? palette.warning : palette.fg;
    if (space >= 52) {
      const ids = wrap(title, name), levels = wrap(model.thinking, thinking), marks = wrap(model.marks, space - name - thinking - 14);
      for (let i = 0; i < Math.max(ids.length, levels.length, marks.length); i++) {
        row(columns(ids[i] ?? '', i ? '' : model.window, levels[i] ?? '', marks[i] ?? ''), !i);
        if (ids[i]) lines.at(-1)!.prefix = {length: 2 + ids[i]!.length, color};
      }
    } else {
      wrap(title, space).forEach((text, i) => row(text, !i, color));
      for (const text of wrap([model.window, model.marks, 'Thinking: ' + model.thinking].filter(Boolean).join(' · '), space)) row(text, false, palette.muted);
    }
  });
  return lines;
}
