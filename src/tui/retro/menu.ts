/**
 * The command menu: a sheet of glass that rises from the composer and lies over the end of the conversation. It fills the row and shows the colours behind it.
 * There is no title: the draft already says `/` or `@`.
 */
import {palette} from '../appearance/theme.js';
import type {MenuShell} from '../commands/menu-shell.js';
import {clipEllipsis, displayWidth, safeText} from '../terminal/text.js';
import {glassLook, glassSheet, type Ink, type SheetRow} from './sheet.js';

const NAME_AT = 2, MARGIN = 2;
/** One free row above the first choice; the slab's own edge closes the sheet below. */
const HEAD = 1, VISIBLE = 8;

export const retroMenu: MenuShell = (model, offer) => {
  const {items} = model, {width} = offer, room = offer.height - HEAD - 1;
  if (!items.length || width < 24 || room < 1) return undefined;
  const count = Math.min(items.length, VISIBLE, room), selected = Math.max(0, Math.min(items.length - 1, model.selected));
  const start = Math.max(0, Math.min(items.length - count, selected - Math.floor(count / 2)));
  const shown = items.slice(start, start + count), height = HEAD + count, y = offer.height - height;
  const longest = Math.max(...items.map(item => displayWidth(safeText(item.label))));
  const names = Math.min(longest, Math.floor((width - NAME_AT - MARGIN) * 0.45)), textAt = NAME_AT + names + 3;
  return {
    x: 0, y, width, height,
    hit: (x, row) => x >= 0 && x < width && row >= y + HEAD && row < y + height ? start + row - y - HEAD : undefined,
    paint(behind, hovered) {
      const more = items.length > count ? `${selected + 1} of ${items.length}` : '';
      const rows: SheetRow[] = [{inks: more ? [{x: width - MARGIN - more.length, text: more, color: palette.muted}] : []}];
      shown.forEach((item, index) => {
        const on = start + index === selected, over = start + index === hovered, inks: Ink[] = [];
        if (on) inks.push({x: 0, text: '❯', color: palette.user, bold: true});
        inks.push({x: NAME_AT, text: clipEllipsis(safeText(item.label), names), color: on ? palette.user : palette.fg, bold: true});
        const text = clipEllipsis(safeText(item.description), Math.max(0, width - textAt - MARGIN));
        if (text) inks.push({x: textAt, text, color: on || over ? palette.fg : palette.muted});
        rows.push({inks, light: on ? 1 : over ? 0.5 : 0});
      });
      return glassSheet(behind, {x: 0, y, width}, rows, glassLook());
    },
  };
};
