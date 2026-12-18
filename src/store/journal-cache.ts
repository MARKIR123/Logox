import {statSync, type BigIntStats} from 'node:fs';
import type {ContextState, RoundRecord} from '../context/contracts.js';
import {historySnapshot, historySnapshotAsync} from '../context/budget.js';
import type {HistoryEntry} from './journal.js';

// Include file identity for atomic replacements and ctime for same-size edits.
export function fileInfo(file: string): BigIntStats | undefined {
  return statSync(file, {throwIfNoEntry: false, bigint: true});
}

export function stamp(file: string | BigIntStats | undefined): string {
  const info = typeof file === 'string' ? fileInfo(file) : file;
  return info ? `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}` : '';
}

export function freezeTree<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

export class RecentFiles<T> {
  private readonly files = new Map<string, T>();
  constructor(private readonly limit = 32) {}
  get(file: string): T | undefined {
    const value = this.files.get(file);
    if (value) this.set(file, value);
    return value;
  }
  set(file: string, value: T): void {
    this.files.delete(file);
    this.files.set(file, value);
    if (this.files.size > this.limit) this.files.delete(this.files.keys().next().value!);
  }
}

export interface ArchiveStamp {file: string; stamp: string}
export interface HistoryView {
  readonly branch: string;
  readonly entries: readonly HistoryEntry[];
  readonly raw: readonly HistoryEntry[];
  readonly indices?: number[];
  rounds?: {stamp: string; records: RoundRecord[]};
  context?: {stamp: string; state: ContextState; archives: ArchiveStamp[]};
}

export class Ledger {
  view?: HistoryView;
  constructor(readonly version: string, readonly size: number, readonly raw: readonly HistoryEntry[]) {}

  append(version: string, size: number, entry: HistoryEntry): Ledger {
    const raw = historySnapshot([entry], this.raw);
    const next = new Ledger(version, size, raw);
    // Local appends cannot change a previously validated source range. Carry its
    // sidecars forward only on this path, never after an external change or fork.
    if (this.view) {
      const {indices, entries} = this.view;
      next.view = {...this.view, raw, entries: indices ? historySnapshot([entry], entries) : raw,
        ...(indices ? {indices: [...indices, this.raw.length]} : {})};
    }
    return next;
  }

  async projectAsync(branch: string, hidden: readonly number[]): Promise<HistoryView> {
    if (this.view?.branch === branch) return this.view;
    const raw = this.raw;
    if (!hidden.length) return this.view = {branch, raw, entries: raw};
    if (hidden.some(index => index >= raw.length)) throw new Error('Branch line number exceeds the raw ledger');
    const removed = new Set(hidden);
    const indices = raw.flatMap((_, index) => removed.has(index) ? [] : [index]);
    const entries = await historySnapshotAsync(indices.map(index => raw[index]!));
    return this.view = {branch, raw, indices, entries};
  }
}
