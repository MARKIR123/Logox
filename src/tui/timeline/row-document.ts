import type {Row} from './viewport.js';
import type {SceneRow} from './scene.js';
import {isFoldRow, unseenMessageId} from './fold-id.js';

/** Zero-based blocks, half-open row intervals. Slot zero of the tree is unused. */
export class FenwickTree {
  private heights = new Int32Array(0);
  private tree = new Int32Array(1);
  private size = 0;

  constructor(heights: ArrayLike<number> = []) {
    this.reset(heights);
  }

  get length() {return this.size;}

  private reserve(length: number) {
    if (length <= this.heights.length) return;
    const capacity = Math.max(length, 2 * this.heights.length, 8);
    const heights = new Int32Array(capacity);
    heights.set(this.heights);
    this.heights = heights;
    const tree = new Int32Array(capacity + 1);
    tree.set(this.tree);
    this.tree = tree;
  }

  reset(heights: ArrayLike<number>) {
    this.reserve(heights.length);
    this.size = heights.length;
    this.heights.set(heights);
    this.rebuild();
  }

  private rebuild() {
    this.tree.set(this.heights.subarray(0, this.size), 1);
    for (let i = 1; i <= this.size; i++) {
      const parent = i + (i & -i);
      if (parent <= this.size) this.tree[parent]! += this.tree[i]!;
    }
  }

  rescale(ratio: number) {
    for (let i = 0; i < this.size; i++) {
      const h = this.heights[i]!;
      this.heights[i] = h === 0 ? 0 : Math.max(1, Math.round(h * ratio));
    }
    this.rebuild();
  }

  /** New tree nodes can cover old leaves, even when capacity already suffices. */
  grow(length = this.size + 1, height = 0) {
    this.reserve(length);
    while (this.size < length) {
      const i = this.size + 1;
      this.heights[this.size] = height;
      this.tree[i] = height + this.prefixSum(this.size) - this.prefixSum(i - (i & -i));
      this.size = i;
    }
  }

  truncate(length: number) {
    if (length < 0 || length > this.size) throw new RangeError('Invalid block count');
    this.size = length;
  }

  totalHeight() {return this.prefixSum(this.size);}

  prefixSum(blockIndex: number): number {
    let sum = 0;
    for (let i = Math.min(this.size, blockIndex); i > 0; i -= i & -i) sum += this.tree[i]!;
    return sum;
  }

  heightAt(index: number): number {
    return index < this.size ? this.heights[index] ?? 0 : 0;
  }

  setHeight(index: number, height: number) {
    if (index < 0 || index >= this.size || height < 0) throw new RangeError('Invalid block or height');
    const delta = height - this.heights[index]!;
    if (!delta) return;
    this.heights[index] = height;
    for (let i = index + 1; i <= this.size; i += i & -i) this.tree[i]! += delta;
  }

  /** Binary lifting skips empty blocks. The end position is (length, 0). */
  blockAtRow(rowY: number) {
    let index = 0, offset = Math.max(0, rowY);
    if (!this.size) return {blockIndex: 0, offsetInBlock: 0};
    for (let step = 1 << (31 - Math.clz32(this.size)); step > 0; step >>>= 1) {
      const next = index + step;
      if (next <= this.size && this.tree[next]! <= offset) {
        offset -= this.tree[next]!;
        index = next;
      }
    }
    return {blockIndex: index, offsetInBlock: index === this.size ? 0 : offset};
  }
}

export interface TimelineBlock {
  readonly id: string;
  readonly messageId: string;
  readonly roundIndex: number;
  readonly turnStart?: boolean;
  readonly foldHead?: boolean;
  readonly speaker?: boolean;
  readonly live?: boolean;
  readonly foldId?: string;
  /** Messages drawn inside this block: a jump finds them before the block has ever been laid out. */
  readonly contains?: readonly string[];
  readonly estimatedHeight: number;
  measuredHeight?: number;
  measuredWidth?: number;
  readonly materialize: (width: number) => readonly SceneRow[];
}

export const MAX_MATERIALIZED_BLOCKS = 400;

export class RowDocument {
  private readonly items: TimelineBlock[];
  private readonly first = new Map<string, number>();
  private readonly last = new Map<string, number>();
  private readonly repeated = new Map<string, number[]>();
  private readonly turns: number[] = [];
  private readonly speakers: number[] = [];
  private readonly folds: number[] = [];
  private readonly foldEnds = new Map<number, number>();
  private readonly localFolds = new WeakMap<readonly SceneRow[], Map<number, number>>();
  private unseen?: {from: number; count: number};
  private readonly aliases = new Map<string, number>();
  private readonly aliasKeys = new Map<number, string[]>();
  private readonly contained = new Map<string, number>();
  revision = 0;
  /** Earliest block whose content grew since the reader followed the end. */
  changedFrom = Infinity;
  private readonly cache = new Map<number, readonly SceneRow[]>();
  private repaint = false;
  readonly bit: FenwickTree;
  get blocks(): readonly TimelineBlock[] {return this.items;}
  get blockByMessageId(): ReadonlyMap<string, number> {return this.first;}
  get lastBlockByMessageId(): ReadonlyMap<string, number> {return this.last;}
  get roundStartBlocks(): readonly number[] {return this.turns;}
  get foldHeadBlocks(): readonly number[] {return this.folds;}
  get materializedCount() {return this.cache.size;}
  get length() {return this.bit.totalHeight();}

  constructor(blocks: readonly TimelineBlock[], private width: number) {
    this.items = blocks.slice();
    const heights = new Int32Array(blocks.length);
    for (let i = 0; i < blocks.length; i++) heights[i] = this.index(i);
    this.bit = new FenwickTree(heights);
  }

  private index(i: number) {
    const block = this.items[i]!;
    const prior = this.last.get(block.messageId);
    if (prior === undefined) this.first.set(block.messageId, i);
    else {
      let indices = this.repeated.get(block.messageId);
      if (!indices) this.repeated.set(block.messageId, indices = [prior]);
      indices.push(i);
    }
    this.last.set(block.messageId, i);
    if (block.contains) for (const id of block.contains) this.contained.set(id, i);
    if (block.turnStart) this.turns.push(i);
    if (block.speaker) this.speakers.push(i);
    if (block.foldHead) this.folds.push(i);
    const head = this.folds.at(-1);
    if (head !== undefined && (head === i || (!block.turnStart && this.foldEnds.get(head) === i - 1 &&
        isFoldRow(block.messageId, this.items[head]!.messageId)))) this.foldEnds.set(head, i);
    return block.measuredHeight ?? block.estimatedHeight;
  }

  /** Keep the measured prefix and its cached rows when a stream replaces its suffix. */
  replaceTail(from: number, blocks: readonly TimelineBlock[]) {
    this.bit.truncate(from);
    delete this.unseen;
    while (this.items.length > from) {
      const {messageId, turnStart} = this.items.pop()!;
      this.invalidate(this.items.length);
      if (this.speakers.at(-1) === this.items.length) this.speakers.pop();
      if (turnStart) this.turns.pop();
      if (this.folds.at(-1) === this.items.length) this.foldEnds.delete(this.folds.pop()!);
      const indices = this.repeated.get(messageId);
      if (!indices) {
        this.first.delete(messageId);
        this.last.delete(messageId);
      } else {
        indices.pop();
        this.last.set(messageId, indices.at(-1)!);
        if (indices.length === 1) this.repeated.delete(messageId);
      }
    }
    const head = this.folds.at(-1);
    if (head !== undefined && this.foldEnds.get(head)! >= from) this.foldEnds.set(head, from - 1);
    for (const block of blocks) {
      this.items.push(block);
      this.bit.grow(this.items.length, this.index(this.items.length - 1));
    }
  }

  invalidate(index: number, contentChanged = false) {
    if (contentChanged) this.changedFrom = Math.min(index, this.changedFrom);
    this.invalidateBlockAppearance(index);
    for (const key of this.aliasKeys.get(index) ?? []) this.aliases.delete(key);
    this.aliasKeys.delete(index);
  }

  /** Hover changes paint only. Nested anchors need their host before rows are materialized again. */
  invalidateBlockAppearance(index: number) {
    this.cache.delete(index);
    this.revision++;
  }

  clearMaterialized() {
    this.cache.clear();
    this.revision++;
  }

  /** Colour changes preserve geometry, so only redraw the visible cells on this frame. */
  invalidateAppearance() {
    this.clearMaterialized();
    this.repaint = true;
  }

  viewportOverscan() {
    const rows = this.repaint ? 0 : 80;
    this.repaint = false;
    return rows;
  }

  /** Nested controls keep their originating block even after LRU eviction. */
  blockFor(id: string) {
    const known = this.first.get(id) ?? this.aliases.get(id);
    if (known !== undefined) return known;
    // A replaced tail leaves old entries behind: trust one only while its block still says so.
    const index = this.contained.get(id);
    return index !== undefined && this.items[index]?.contains?.includes(id) ? index : undefined;
  }

  /** Most messages own a single block. Split cards need only their own parts. */
  messageBlocks(id: string): readonly number[] {
    const first = this.blockFor(id);
    return first === undefined ? [] : this.repeated.get(id) ?? [first];
  }

  /** Width and theme changes do not change the set of new messages. */
  unseenFrom(from: number): number {
    if (from >= this.items.length) return 0;
    if (this.unseen?.from === from) return this.unseen.count;
    const seen = new Set<string>();
    for (let i = from; i < this.items.length; i++) {
      const id = this.items[i]!.messageId;
      if (!id.startsWith('spacer-')) seen.add(unseenMessageId(id));
    }
    this.unseen = {from, count: seen.size};
    return seen.size;
  }

  /** Carry nested anchor locations across a fold or structural publication, never the old rows. */
  inheritAnchors(previous: RowDocument) {
    this.changedFrom = previous.changedFrom;
    for (const [oldIndex, keys] of previous.aliasKeys) {
      const index = this.first.get(previous.items[oldIndex]!.messageId);
      if (index === undefined) continue;
      this.aliasKeys.set(index, keys.slice());
      for (const key of keys) this.aliases.set(key, index);
    }
  }

  preceding(index: number, kind: 'turn' | 'speaker' | 'fold') {
    const list = kind === 'turn' ? this.turns : kind === 'speaker' ? this.speakers : this.folds;
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]! <= index) lo = mid + 1;
      else hi = mid;
    }
    return list[lo - 1];
  }

  foldAt(start: number) {
    const {blockIndex, offsetInBlock} = this.bit.blockAtRow(start);
    if (blockIndex >= this.items.length) return -1;
    if (offsetInBlock) {
      const local = this.localFolds.get(this.blockRows(blockIndex))?.get(offsetInBlock);
      if (local !== undefined) return this.bit.prefixSum(blockIndex) + local;
    }
    const head = this.preceding(blockIndex, 'fold');
    return head !== undefined && head < blockIndex && this.foldEnds.get(head)! >= blockIndex
      ? this.bit.prefixSum(head) : -1;
  }

  rescaleForWidth(nextWidth: number) {
    nextWidth = Math.max(1, nextWidth);
    if (nextWidth === this.width) return;
    this.bit.rescale(this.width / nextWidth);
    this.width = nextWidth;
    this.repaint = false;
    this.clearMaterialized();
  }

  blockRows(i: number): readonly SceneRow[] {
    let rows = this.cache.get(i);
    if (rows) this.cache.delete(i);
    else {
      const block = this.items[i]!;
      rows = block.materialize(this.width);
      block.measuredHeight = rows.length;
      block.measuredWidth = this.width;
      if (rows.length !== this.bit.heightAt(i)) {
        this.bit.setHeight(i, rows.length);
        this.revision++;
      }
      const register = (id?: string) => {
        if (!id || id === block.messageId || this.aliases.has(id)) return;
        this.aliases.set(id, i);
        let keys = this.aliasKeys.get(i);
        if (!keys) this.aliasKeys.set(i, keys = []);
        keys.push(id);
      };
      let fold = -1;
      let offsets: Map<number, number> | undefined;
      for (let j = 0; j < rows.length; j++) {
        const row = rows[j]!;
        if (fold >= 0 && isFoldRow(row.messageId, rows[fold]!.messageId)) (offsets ??= new Map()).set(j, fold);
        else fold = -1;
        if (row.foldHead) fold = j;
        else if (row.turnStart) fold = -1;
        if (row.tone !== 'spacer') register(row.messageId);
        register(row.hover?.foldId);
        register(row.action?.foldId);
        for (const hit of row.hits ?? []) register(hit.action.foldId);
      }
      if (offsets) this.localFolds.set(rows, offsets);
      if (this.cache.size >= MAX_MATERIALIZED_BLOCKS) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(i, rows);
    return rows;
  }

  /**
   * Walk outwards from a stable block and line, consuming actual heights. This
   * also fills gaps left by overestimates. Add the returned delta to startRow.
   * Following the tail uses (length, 0, height + overscan) to pin the end.
   */
  materializeWindow(startRow: number, viewportHeight: number, overscan = 80): number {
    const {blockIndex, offsetInBlock} = this.bit.blockAtRow(startRow);
    const anchor = blockIndex < this.items.length ? this.blockRows(blockIndex).length : 0;
    const offset = Math.min(offsetInBlock, Math.max(0, anchor - 1));
    let before = offset, after = anchor - offset;
    for (let i = blockIndex - 1; i >= 0 && before < overscan; i--) before += this.blockRows(i).length;
    for (let i = blockIndex + 1; i < this.items.length && after < viewportHeight + overscan; i++) after += this.blockRows(i).length;
    return this.bit.prefixSum(blockIndex) + offset - startRow;
  }

  rowAt(y: number): SceneRow | undefined {
    if (y < 0 || y >= this.length) return undefined;
    const {blockIndex, offsetInBlock} = this.bit.blockAtRow(y);
    const row = this.blockRows(blockIndex)[offsetInBlock];
    return row ? positioned(row, y) : undefined;
  }

  sliceRows(startRow: number, count: number): readonly SceneRow[] {
    const result: SceneRow[] = [];
    const {blockIndex, offsetInBlock} = this.bit.blockAtRow(startRow);
    for (let i = blockIndex; i < this.items.length && result.length < count; i++) {
      const rows = this.blockRows(i);
      for (let j = i === blockIndex ? offsetInBlock : 0; j < rows.length && result.length < count; j++) result.push(positioned(rows[j]!, startRow + result.length));
    }
    return result;
  }

  /** Explicit navigation can search for arbitrary controls, including nested tools. */
  findIndex(predicate: (row: SceneRow) => unknown) {
    for (let i = 0; i < this.items.length; i++) {
      const offset = this.blockRows(i).findIndex(predicate);
      if (offset >= 0) return this.bit.prefixSum(i) + offset;
    }
    return -1;
  }
}

// Builder-generated spacer ids follow the final timeline position, including after reflow.
function positioned(row: SceneRow, y: number) {
  return row.tone === 'spacer' && /^spacer-\d+$/.test(row.messageId) && row.messageId !== 'spacer-' + y
    ? {...row, messageId: 'spacer-' + y} : row;
}

export type RowSource = readonly Row[] | RowDocument;
export const rowAt = (rows: RowSource, y: number) => rows instanceof RowDocument ? rows.rowAt(y) : rows[y];
export const sliceRows = (rows: RowSource, start: number, count: number) =>
  rows instanceof RowDocument ? rows.sliceRows(start, count) : rows.slice(start, start + count);
