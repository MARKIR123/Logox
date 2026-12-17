import type {SceneRow} from './scene.js';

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
      this.heights[i] = Math.max(1, Math.round(h * ratio));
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
  readonly foldId?: string;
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
  private readonly previous = new Map<number, number>();
  private readonly turns: number[] = [];
  private readonly cache = new Map<number, readonly SceneRow[]>();
  readonly bit: FenwickTree;
  get blocks(): readonly TimelineBlock[] {return this.items;}
  get blockByMessageId(): ReadonlyMap<string, number> {return this.first;}
  get lastBlockByMessageId(): ReadonlyMap<string, number> {return this.last;}
  get roundStartBlocks(): readonly number[] {return this.turns;}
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
    else this.previous.set(i, prior);
    this.last.set(block.messageId, i);
    if (block.turnStart) this.turns.push(i);
    return block.measuredHeight ?? block.estimatedHeight;
  }

  /** Keep the measured prefix and its cached rows when a stream replaces its suffix. */
  replaceTail(from: number, blocks: readonly TimelineBlock[]) {
    this.bit.truncate(from);
    while (this.items.length > from) {
      const {messageId, turnStart} = this.items.pop()!;
      this.cache.delete(this.items.length);
      if (turnStart) this.turns.pop();
      const prior = this.previous.get(this.items.length);
      if (prior === undefined) {
        this.first.delete(messageId);
        this.last.delete(messageId);
      } else {
        this.previous.delete(this.items.length);
        this.last.set(messageId, prior);
      }
    }
    for (const block of blocks) {
      this.items.push(block);
      this.bit.grow(this.items.length, this.index(this.items.length - 1));
    }
  }

  clearMaterialized() {this.cache.clear();}

  rescaleForWidth(nextWidth: number) {
    nextWidth = Math.max(1, nextWidth);
    if (nextWidth === this.width) return;
    this.bit.rescale(this.width / nextWidth);
    this.width = nextWidth;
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
      this.bit.setHeight(i, rows.length);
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
    return this.sliceRows(y, 1)[0];
  }

  sliceRows(startRow: number, count: number): readonly SceneRow[] {
    const result: SceneRow[] = [];
    const {blockIndex, offsetInBlock} = this.bit.blockAtRow(startRow);
    for (let i = blockIndex; i < this.items.length && result.length < count; i++) {
      const rows = this.blockRows(i);
      for (let j = i === blockIndex ? offsetInBlock : 0; j < rows.length && result.length < count; j++) result.push(rows[j]!);
    }
    return result;
  }
}
