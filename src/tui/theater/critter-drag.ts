export interface StagePoint {readonly x: number; readonly y: number}
export interface CritterBox extends StagePoint {readonly id: string; readonly cols: number; readonly rows: number}
export interface DragBounds {readonly cols: number; readonly edge: number}

export interface CritterPress {
  readonly origin: StagePoint;
  readonly actor: CritterBox;
  readonly pointer: StagePoint;
  readonly dragging: boolean;
}
export interface CritterStack {
  /** Horizontal center as a fraction of the current timeline width. */
  readonly center: number;
  /** From the floor to the top. */
  readonly members: readonly string[];
}
export type CritterArrangement = readonly CritterStack[];

const DRAG_DISTANCE = 2;
const MAX_STACK = 3;
const GAP = 2;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const centerOf = (box: CritterBox) => box.x + box.cols / 2;

export function pressCritter(actor: CritterBox, pointer: StagePoint): CritterPress {
  return {actor, origin: pointer, pointer, dragging: false};
}

export function moveCritter(press: CritterPress, pointer: StagePoint): CritterPress {
  const {origin} = press;
  const distance = Math.max(Math.abs(pointer.x - origin.x), Math.abs(pointer.y - origin.y));
  return {...press, pointer, dragging: press.dragging || distance >= DRAG_DISTANCE};
}

export function carriedBox(press: CritterPress, bounds: DragBounds): CritterBox {
  const {origin, actor, pointer} = press;
  return {...actor,
    x: clamp(actor.x + pointer.x - origin.x, 0, bounds.cols - actor.cols),
    y: clamp(actor.y + pointer.y - origin.y, 1, bounds.edge - actor.rows)};
}

function represent(natural: readonly CritterBox[], arrangement: CritterArrangement, columns: number): CritterStack[] {
  const known = new Set(arrangement.flatMap(stack => stack.members));
  return [...arrangement, ...natural.filter(box => !known.has(box.id))
    .map(box => ({center: centerOf(box) / columns, members: [box.id]}))].sort((a, b) => a.center - b.center);
}

export function placeCritters(natural: readonly CritterBox[], arrangement: CritterArrangement | undefined, bounds: DragBounds): CritterBox[] {
  if (!arrangement) return [...natural];
  const boxes = new Map(natural.map(box => [box.id, box]));
  const groups = represent(natural, arrangement, bounds.cols).flatMap(stack => {
    const members = stack.members.flatMap(id => {
      const box = boxes.get(id);
      return box ? [box] : [];
    });
    if (!members.length) return [];
    // A shorter view may temporarily be too small for a pile made in another view.
    const inView: CritterBox[][] = [[]];
    let rows = 0;
    for (const member of members) {
      if (rows + member.rows >= bounds.edge && rows > 0) {inView.push([]); rows = 0;}
      inView.at(-1)!.push(member);
      rows += member.rows;
    }
    return inView.map(members => ({center: stack.center, members, cols: Math.max(...members.map(box => box.cols))}));
  });
  const footprints = groups.reduce((sum, group) => sum + group.cols, 0);
  const gap = groups.length > 1 ? Math.min(GAP, Math.max(0, Math.floor((bounds.cols - footprints) / (groups.length - 1)))) : 0;
  const placed: CritterBox[] = [];
  let left = 0, right = bounds.cols - footprints - Math.max(0, groups.length - 1) * gap;
  for (const group of groups) {
    const x = clamp(Math.round(group.center * bounds.cols - group.cols / 2), left, right);
    let edge = bounds.edge;
    for (const box of group.members) {
      edge -= box.rows;
      placed.push({...box, x: x + Math.floor((group.cols - box.cols) / 2), y: edge});
    }
    left = x + group.cols + gap;
    right += group.cols + gap;
  }
  return placed;
}

export function dropCritter(press: CritterPress, natural: readonly CritterBox[], arrangement: CritterArrangement | undefined,
  bounds: DragBounds): {readonly arrangement: CritterArrangement; readonly surprised?: string} {
  const held = carriedBox(press, bounds);
  const boxes = placeCritters(natural, arrangement, bounds);
  const groups = represent(natural, arrangement ?? [], bounds.cols).flatMap(group => {
    const members = group.members.filter(id => id !== held.id);
    if (!members.length) return [];
    const visible = boxes.filter(box => members.includes(box.id));
    const center = visible.length ? (Math.min(...visible.map(box => box.x)) +
      Math.max(...visible.map(box => box.x + box.cols))) / (2 * bounds.cols) : group.center;
    return [{center, members}];
  });
  const {x, y} = press.pointer;
  // The top half of a critter accepts stacking. The row next to the perch is for reordering.
  const target = y < bounds.edge - 1 && boxes.findLast(box => box.id !== held.id &&
    x >= box.x && x < box.x + box.cols && y >= box.y - 1 && y < box.y + Math.ceil(box.rows / 2));
  if (target) {
    const index = groups.findIndex(group => group.members.includes(target.id));
    const group = groups[index];
    if (group && group.members.length < MAX_STACK) {
      const pile = boxes.filter(box => group.members.includes(box.id));
      if (pile.reduce((height, box) => height + box.rows, held.rows) < bounds.edge) {
        groups[index] = {...group, members: [...group.members, held.id]};
        return {arrangement: groups, surprised: pile.at(-1)?.id ?? target.id};
      }
    }
  }
  groups.push({center: centerOf(held) / bounds.cols, members: [held.id]});
  return {arrangement: groups.sort((a, b) => a.center - b.center)};
}

export const DROP_MS = 300;
export const LAND_MS = 200;
export interface CritterDrop {
  readonly started: number;
  readonly actor: string;
  readonly from: ReadonlyMap<string, StagePoint>;
  readonly surprised?: string;
}

export function animateDrop(box: CritterBox, drop: CritterDrop | undefined, now: number, motion: boolean): CritterBox {
  const from = motion && drop?.from.get(box.id);
  if (!from || !drop) return box;
  const progress = clamp((now - drop.started) / DROP_MS, 0, 1);
  const vertical = box.id === drop.actor && box.y > from.y ? progress ** 2 : progress;
  return {...box, x: Math.round(from.x + (box.x - from.x) * progress),
    y: Math.round(from.y + (box.y - from.y) * vertical)};
}
