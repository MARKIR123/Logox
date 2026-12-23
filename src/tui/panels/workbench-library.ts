import {capabilityCards} from '../../commands/workbench.js';
import {workbenchActivity} from '../../commands/workbench-activity.js';
import type {TeamWorkbenchSnapshot} from '../../commands/workbench-model.js';
import {DIRECTOR_ID} from '../../runtime/director-id.js';
import {ownerColor} from '../appearance/actor-style.js';
import {familyPart} from '../appearance/family.js';
import {litRuleSegments} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {compactTabStep, tabRow, tabRowLights} from '../components/tab-row.js';
import {inRegion, type Pointer} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth, safeText} from '../terminal/text.js';
import type {Seg} from './settings-layout.js';
import {workbenchGrid} from './workbench-grid.js';
import {workbenchInsights} from './workbench-insights.js';

type Library = 'skills' | 'tools';
export interface Bookmark {cursor?: string; offset?: number; category?: string}
export interface LibraryPosition extends Bookmark {
  pinned?: number | undefined;
  focus?: string | undefined;
  from?: (Bookmark & {focus: string}) | undefined;
}
const name = (key: string) => safeText(key[0]!.toUpperCase() + key.slice(1));

/** Retro Modern shows the skills of the whole team in one cabinet, a piece for every owner; the strip above names the owner the cursor is with. */
export const wholeCabinet = familyPart(false, true);
/** Derive once per scope. Hover and category changes never re-read resources or recompute activity. */
export function libraryScope(snapshot: TeamWorkbenchSnapshot, actorId: string | null, tab: Library, pinned?: number) {
  const actor = snapshot.actors.find(a => a.actorId === actorId);
  const kind = tab === 'skills' ? 'skill' : 'tool';
  const whole = actorId === null && tab === 'skills' && wholeCabinet();
  const activity = workbenchActivity(snapshot, actorId, kind, pinned, whole);
  const items = capabilityCards(snapshot, actorId, tab, whole).map(card => whole ? {...card, category: card.owner ?? 'Shared'} : card);
  const hints = kind === 'tool' ? snapshot.toolCategories : actor?.categories ?? snapshot.categories;
  const buckets = new Map<string, typeof items>();
  for (const card of items) {
    const bucket = buckets.get(card.category);
    if (bucket) bucket.push(card); else buckets.set(card.category, [card]);
  }
  const member = (id: string) => whole ? snapshot.actors.findIndex(a => a.actorId === id) : -1;
  const order = (id: string) => member(id) >= 0 ? member(id) - snapshot.actors.length : id === 'Shared' ? 2 : id.toLowerCase() === 'core' ? 0 : 1;
  const categories = [...buckets].sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b)).map(([id, cards]) => ({
    id, cards, label: (whole ? id === 'Shared' ? 'Everyone' : snapshot.actors[member(id)]?.name ?? name(id) : name(id)) + ' ' + cards.length,
    hint: member(id) >= 0 ? snapshot.actors[member(id)]!.role : id === 'Shared' ? 'Public skills available to the whole team.' : hints?.find(h => h.category === id)?.description,
  }));
  const initial = actor && tab === 'skills' ? categories.filter(c => order(c.id) === 1)
    .sort((a, b) => b.cards.length - a.cards.length)[0] : undefined;
  const find = (id?: string) => id ? items.find(c => c.id === id) : undefined;
  return {tab, actorId, activity, categories, ...(whole ? {whole: categories.flatMap(c => c.cards)} : {}), initial: initial ?? categories[0], find, actorName: actor?.name};
}

type Scope = ReturnType<typeof libraryScope>;
export function planLibrary(scope: Scope, pos: LibraryPosition, columns: number, rows: number, accent: string, pointer: Pointer | null, focused = true) {
  const {categories, tab, activity, actorName, find} = scope;
  const key = find(pos.cursor)?.category ?? pos.category;
  const category = categories.find(c => c.id === key) ?? scope.initial;
  if (!category) return;
  const cards = scope.whole ?? category.cards, start = scope.whole ? Math.max(0, cards.indexOf(category.cards[0]!)) : 0;
  // A cabinet has the colours of its owners, on a member's page as well.
  const who = scope.whole ? category.cards[0]!.owner : scope.actorId, own = who && wholeCabinet() ? ownerColor(who) : accent;
  const width = Math.min(188, columns - 1), inset = Math.floor((columns - 1 - width) / 2);
  const mouse = pointer && {x: pointer.x - inset, y: pointer.y};
  const roomy = rows >= 24, guide = rows >= 17 && width >= 50;
  const headroom = Math.max(0, Math.min(22, rows - (roomy ? 10 : guide ? 8 : 5), Math.ceil(rows * .58)));
  const insights = workbenchInsights({activity, width, height: headroom, pointer: mouse, actorName,
    kind: tab === 'skills' ? 'skill' : 'tool', windowColor: accent, focus: focused ? pos.focus : undefined, pinned: pos.pinned});
  const selected = insights.targets.find(t => t.key === pos.focus);
  const peek = (mouse && insights.hit(mouse.x, mouse.y)) ?? selected;
  const hint = peek?.kind === 'asset' ? find(peek.assetId)?.category : undefined;
  const head: Seg[][] = [...insights.lines];
  if (roomy && head.length) head.push([]);
  const y = head.length;
  const categoryFocus = pos.focus === 'category' && rows > 1 && categories.length > 1;
  const strip = tabRow({tabs: categories, focused: focused && categoryFocus, active: category.id, width, y, windowColor: own, pointer: mouse});
  const span = strip.regions.find(r => r.id === hint)?.region;
  if (rows > 1) {
    const segments = [...strip.segments];
    const end = segments.reduce((n, s) => n + displayWidth(s.text), 0);
    if (span) {
      let x = 0;
      for (const s of segments) {
        if (x >= span.x0 && x < span.x1) {s.color = accent; s.bold = true;}
        x += displayWidth(s.text);
      }
    }
    if (!guide && width > end) segments.push({text: '─'.repeat(width - end), color: palette.line});
    head.push(segments);
    if (guide) head.push(litRuleSegments({width, color: own, lights: [...tabRowLights(strip),
      ...(span ? [{x0: span.x0 + 2, x1: span.x1 - 2, intensity: .75}] : [])]}));
    if (guide && category.hint) head.push([{text: clipEllipsis(safeText(category.hint).replace(/\s+/g, ' '), width), color: palette.muted}]);
    if (roomy || (rows >= 12 && !guide)) head.push([]);
  }
  // A cabinet ends in a straight edge, which needs air below it.
  const gridY = head.length, height = rows - gridY - Number(roomy && wholeCabinet());
  const grid = workbenchGrid({kind: tab, items: tab === 'skills' ? cards : cards.map(({title, description}) => ({title, description, owner: scope.actorId ?? DIRECTOR_ID})), selected: Math.max(start, cards.findIndex(c => c.id === pos.cursor)), offset: pos.offset,
    dimmed: !focused || categoryFocus || !!selected, width, height, windowColor: accent, pointer: mouse && {x: mouse.x, y: mouse.y - gridY}});
  const track = wholeCabinet() ? grid.lines.length : height;
  const thumb = scrollThumb({rows: track, total: track * grid.totalRows / grid.visibleRows, offset: track * grid.offset / grid.visibleRows});
  const lines = [...head, ...grid.lines];
  const step = (delta: number) => categories[(categories.indexOf(category) + delta + categories.length) % categories.length]!.id;
  function hit(x: number, row: number) {
    x -= inset;
    const target = insights.hit(x, row);
    if (target) return {target};
    const part = strip.regions.find(r => inRegion({x, y: row}, r.region));
    if (part && rows > 1) return {category: part.id || step(compactTabStep(part, x))};
    const index = grid.hit(x, row - gridY);
    return index === undefined ? undefined : {index};
  }
  const bookmark = {category: category.id, cursor: cards[grid.selected]!.id, offset: grid.offset};
  const context = peek?.kind === 'day' ? (peek.day === pos.pinned ? 'Esc to restore the 7-day ranking' : 'Select a UTC day to filter the ranking') :
    peek ? peek.label + (hint ? '  →  ' + name(hint) + (peek === selected ? ' · Enter to locate' : ' · Click to locate') : '') :
    (scope.whole ? category.label.replace(/ \d+$/, '') : name(category.id)) + ' ' + (grid.selected - start + 1) + '/' + category.cards.length + ' · ' + cards[grid.selected]!.title + (pos.from ? '   Esc to return' : '');
  const neighbour = (delta: number) => categories[categories.indexOf(category) + delta]?.id;
  return {categoryFocus, neighbour, lines, thumb, inset, width, gridY, grid, cards, insights, selected, step, hit, context, bookmark, categoryY: y};
}
