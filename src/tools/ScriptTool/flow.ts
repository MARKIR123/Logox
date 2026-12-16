import type {ScriptCall} from '../../runtime/contracts.js';
import {clipEllipsis, displayWidth} from '../../tui/terminal/text.js';
import {FOLD_MARK_COLS} from '../../tui/timeline/fold-mark.js';
import {TOOL_MARK} from '../../tui/timeline/scene.js';
import {toolTarget} from '../../tui/timeline/tool-groups.js';
import {callArgs} from '../ui-format.js';

export interface FlowNode {
  first: number;
  last: number;
  label: string;
  failure: string;
  allFailed: boolean;
  col: number;
  width: number;
  sources: number[];
}

export interface FlowRow {
  nodes: FlowNode[];
  line?: string;
  side?: '╭─ ' | '│  ' | '╰→ ';
}

function label({call}: ScriptCall): string {
  return call.name === 'mcp' ? toolTarget(call) || 'MCP' : call.name || 'Tool';
}

function settled(call: ScriptCall): boolean {
  return call.state === 'completed' || call.state === 'failed' || call.state === 'cancelled';
}

function receipt({facts}: ScriptCall): string {
  const stats = facts?.file?.stats;
  if (stats) return '+' + stats.added + ' −' + stats.removed;
  if (facts?.command?.exitCode === 0) return 'ok';
  if (facts?.search) return facts.search.files + (facts.search.files === 1 ? ' file' : ' files');
  return '';
}

const edits = new WeakMap<ScriptCall['call'], string>();
function editPath({call}: ScriptCall): string {
  if (call.name !== 'Edit') return '';
  if (!edits.has(call)) {
    const args = callArgs(call), path = args.file_path ?? args.path;
    edits.set(call, typeof path === 'string' ? path.trim() : '');
  }
  return edits.get(call)!;
}

const gap = 2;
// A range is consecutive in the ledger. The first call stays the anchor on resize.
function node(calls: readonly ScriptCall[], first: number, last: number, room: number, serial: boolean, complete: boolean, showFacts: boolean): FlowNode {
  const fixed = displayWidth(TOOL_MARK + ' ') + FOLD_MARK_COLS;
  const count = last - first + 1;
  const name = label(calls[first]!);
  const range = calls.slice(first, last + 1);
  const same = range.every(row => label(row) === name);
  const failed = range.filter(row => row.state === 'failed').length;
  const denied = range.filter(row => row.disposition === 'denied').length;
  const child = calls[first]!;
  const free = Math.max(0, room - fixed);
  const code = count === 1 ? child.facts?.command?.exitCode : undefined;
  const saved = range.filter(row => row.facts?.file).length;
  // Keep parallel targets stationary until every sibling has settled.
  const active = serial && range.find(row => !settled(row));
  const title = count > 1 && !same ? count + ' in parallel' : name;
  let suffix = count === 1 ? '' : serial ? ' · ' + count + ' in sequence' : same ? ' ×' + count : '';
  if (active) suffix += ' · ' + active.state;
  let failure = count > 1 && failed ? failed + (denied === failed ? ' denied' : ' failed') :
    denied ? 'Denied' : code ? 'exit ' + code : failed ? 'Failed' : '';
  if (!complete && !serial) failure = '';
  if (complete && !failure && range.some(row => row.state === 'cancelled')) failure = 'Cancelled';
  if (failure && displayWidth(title + suffix + '  ' + failure) > free) {
    suffix = '';
    if (count > 1 && serial && !denied && failed) failure = failed + ' of ' + count + ' failed';
  }
  failure = failure ? clipEllipsis('  ' + failure, free, {collapse: false}) : '';
  const available = free - displayWidth(failure);
  // A failed follow-up must not obscure a successful save.
  const effect = saved && (failure || count > 1 || !child.facts?.file?.stats) ? (count === 1 ? 'Saved' : saved + ' saved') : '';
  if (effect && (complete || serial) && displayWidth(title + suffix + ' · ' + effect) <= available) suffix += ' · ' + effect;
  let text = title + suffix;
  if ((count === 1 && child.call.name !== 'mcp') || (count > 1 && serial)) {
    const target = toolTarget(child.call);
    const cols = available - displayWidth(text) - 1;
    if (target && cols > 0) text = title + ' ' + clipEllipsis(target, cols) + suffix;
  }
  if (showFacts && count === 1) {
    const fact = receipt(child);
    if (fact && displayWidth(text + ' · ' + fact) <= available) text += ' · ' + fact;
  }
  text = clipEllipsis(text, available);
  return {first, last, label: text, failure, allFailed: failed === count, col: 0, width: fixed + displayWidth(text) + displayWidth(failure), sources: []};
}

// Align only the new row. A later receipt must not move earlier tools.
function position(nodes: FlowNode[], previous?: FlowNode[]): number {
  let col = 0;
  for (const item of nodes) {
    const source = col > 0 && item.sources.length === 1 && previous?.find(p => p.first === p.last && p.first === item.sources[0]);
    item.col = source ? Math.max(col, source.col) : col;
    col = item.col + item.width + gap;
  }
  return col - gap;
}

// Each set of targets gets its own interval. Crossing or touching intervals
// cannot share a line without implying a false junction.
function connect(previous: FlowNode[], nodes: FlowNode[]): string | undefined {
  const groups = new Map<string, FlowNode[]>();
  for (const item of nodes) if (item.sources.length) {
    const key = item.sources.join();
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  let line = '';
  for (const linked of groups.values()) {
    const part = branch(previous, linked);
    if (!part) continue;
    if (line && part.start <= line.length) return;
    line = line.padEnd(part.start) + part.text;
  }
  return line || undefined;
}

function branch(previous: FlowNode[], linked: FlowNode[]) {
  const from = previous.filter(n => n.first === n.last && linked[0]!.sources.includes(n.first));
  if (from.length !== linked[0]!.sources.length || from.length > 1 && linked.length > 1) return;
  const top = new Set(from.map(n => n.col)), bottom = new Set(linked.map(n => n.col));
  const start = Math.min(...top, ...bottom), end = Math.max(...top, ...bottom);
  if (start === end) return {start, text: '↓'};
  let line = '';
  for (let x = start; x <= end; x++) {
    const up = top.has(x), down = bottom.has(x);
    if (x === start) line += up && down ? '├' : up ? '╰' : '╭';
    else if (x === end) line += up && down ? '┤' : up ? '╯' : '╮';
    else line += up && down ? '┼' : up ? '┴' : down ? '┬' : '─';
  }
  return {start, text: line};
}

export function scriptFlow(calls: readonly ScriptCall[], width: number): FlowRow[] {
  const rows: FlowRow[] = [];
  const owners = new Map<string, number>();
  const used = new Set(calls.flatMap(c => c.dependsOn ?? []));
  const wave = (i: number) => calls[i]?.wave;
  const single = (i: number) => wave(i) !== undefined && wave(i) !== wave(i - 1) && wave(i) !== wave(i + 1);
  for (let i = 0; i < calls.length;) {
    let end = i;
    if (wave(i) !== undefined) while (end + 1 < calls.length && wave(end + 1) === wave(i)) end++;
    const parallel = end > i;
    const path = !parallel && single(i) ? editPath(calls[i]!) : '';
    if (path) {
      while (end + 1 < calls.length && single(end + 1) && !used.has(calls[end]!.call.id) && !used.has(calls[end + 1]!.call.id)
        && !calls[end + 1]!.dependsOn?.length && editPath(calls[end + 1]!) === path
        && ![calls[end], calls[end + 1]].some(c => c!.state === 'waiting' || c!.disposition === 'denied')) end++;
    }
    const complete = calls.slice(i, end + 1).every(settled);
    const previous = rows.at(-1)?.nodes;
    const build = (first: number, last: number, showFacts = complete) => {
      const item = node(calls, first, last, width, !parallel, complete, showFacts);
      const ids = calls[first]!.dependsOn;
      if (ids?.length && calls.slice(first + 1, last + 1).every(c => c.dependsOn?.join() === ids.join())) {
        item.sources = [...new Set(ids.flatMap(id => owners.get(id) ?? []))];
      }
      return item;
    };
    let nodes: FlowNode[] = [];
    if (parallel && end - i < 4) for (let j = i; j <= end; j++) nodes.push(build(j, j));
    // Give up receipts before merging separate controls in a crowded wave.
    if (complete && nodes.length && position(nodes, previous) > width) {
      nodes = nodes.map(n => build(n.first, n.last, false));
    }
    if (parallel && (!nodes.length || position(nodes, previous) > width)) {
      // Keep distinct sources separate even when their targets are all Reads.
      nodes = [];
      for (let j = i; j <= end;) {
        let last = j;
        while (last < end && label(calls[j]!) === label(calls[last + 1]!)
          && calls[j]!.dependsOn?.join() === calls[last + 1]!.dependsOn?.join()) last++;
        nodes.push(build(j, last));
        j = last + 1;
      }
      if (position(nodes, previous) > width && position(nodes) > width) nodes = [];
    }
    if (!nodes.length) {
      nodes = [build(i, end)];
      if (position(nodes, previous) > width) position(nodes);
    }
    const row: FlowRow = {nodes};
    if (previous && nodes.some(n => n.sources.length)) {
      const waiting = previous.some(n => calls.slice(n.first, n.last + 1).some(c => c.state === 'waiting'));
      const line = !waiting && connect(previous, nodes);
      if (line) row.line = line;
      else position(nodes);
    }
    for (let j = i; j <= end; j++) if (calls[j]!.state === 'completed') owners.set(calls[j]!.call.id, j);
    rows.push(row);
    i = end + 1;
  }
  if (!used.size) return rows;
  // One side lane for non-overlapping spans of single calls. No crossings,
  // forks or extra wrapping: if it cannot fit, keep the relation in the receipt.
  if (rows.some(r => r.nodes.some(n => n.col + n.width + 3 > width))) return rows;
  const available = new Map<number, number>();
  for (const [i, row] of rows.entries()) {
    const head = row.nodes[0]!;
    if (row.nodes.length !== 1 || head.first !== head.last || row.line || rows[i + 1]?.line) {
      available.clear();
      continue;
    }
    const from = head.sources.length === 1 ? available.get(head.sources[0]!) : undefined;
    if (from === undefined || from >= i - 1) {
      available.set(head.first, i);
      continue;
    }
    rows[from]!.side = '╭─ ';
    for (let j = from + 1; j < i; j++) rows[j]!.side = '│  ';
    row.side = '╰→ ';
    available.clear();
  }
  return rows;
}
