import type {ScriptCall} from '../../runtime/contracts.js';
import {clipEllipsis, displayWidth} from '../../tui/terminal/text.js';
import {FOLD_MARK_COLS} from '../../tui/timeline/fold-mark.js';
import {TOOL_MARK} from '../../tui/timeline/scene.js';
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
  reference: string;
}

export interface FlowRow {
  nodes: FlowNode[];
  line?: string;
}

const labels = new WeakMap<ScriptCall['call'], string>();
function label({call}: ScriptCall): string {
  if (call.name !== 'mcp') return clipEllipsis(call.name, 24) || 'Tool';
  let text = labels.get(call);
  if (!text) {
    const args = callArgs(call);
    const action = (typeof args.tool === 'string' ? args.tool : 'MCP').replace(/^browser_/, '').replace(/[_\s]+/g, ' ').trim();
    text = clipEllipsis(action.charAt(0).toUpperCase() + action.slice(1), 24) || 'MCP';
    labels.set(call, text);
  }
  return text;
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
function node(calls: readonly ScriptCall[], first: number, last: number, room: number, serial = false): FlowNode {
  const fixed = displayWidth(TOOL_MARK + ' ') + FOLD_MARK_COLS;
  const count = last - first + 1;
  const name = label(calls[first]!);
  const range = calls.slice(first, last + 1);
  const same = range.every(row => label(row) === name);
  const failed = range.filter(row => row.state === 'failed').length;
  const denied = range.filter(row => row.disposition === 'denied').length;
  const active = range.find(row => row.state === 'waiting' || row.state === 'running' || row.state === 'queued');
  const status = active?.state ?? (range.some(row => row.state === 'cancelled') ? 'cancelled' : '');
  let text = count === 1 ? name : serial ? name + ' · ' + count + ' in sequence' :
    same ? name + ' ×' + count : count + ' in parallel';
  let failure = count > 1 && failed ? failed + (denied === failed ? ' denied' : ' failed') : denied ? 'Denied' : failed ? 'Failed' : '';
  if (status) text += ' · ' + status;
  if (failed && serial && !denied && displayWidth(text) + failure.length + fixed + 2 > room) {
    text = name;
    failure = failed + ' of ' + count + ' failed';
  }
  const free = Math.max(0, room - fixed);
  failure = failure ? clipEllipsis('  ' + failure, free, {collapse: false}) : '';
  text = clipEllipsis(text, Math.max(0, free - displayWidth(failure)));
  return {first, last, label: text, failure, allFailed: failed === count, col: 0, width: fixed + displayWidth(text) + displayWidth(failure), sources: [], reference: ''};
}

function position(nodes: FlowNode[]): number {
  let col = 0;
  for (const item of nodes) {
    item.col = col;
    col += item.width + gap;
  }
  return col - gap;
}

// A bus only joins nodes that actually share a source. Other edges are exposed by
// selecting the node, never by crossing unrelated branches with a misleading line.
function connect(previous: FlowNode[], nodes: FlowNode[]): string | undefined {
  const linked = nodes.filter(n => n.sources.length);
  if (!linked.length || !linked.every(n => n.sources.join() === linked[0]!.sources.join())) return;
  const from = previous.filter(n => n.first === n.last && linked[0]!.sources.includes(n.first));
  if (from.length !== linked[0]!.sources.length || from.length > 1 && linked.length > 1) return;
  const top = new Set(from.map(n => n.col)), bottom = new Set(linked.map(n => n.col));
  const start = Math.min(...top, ...bottom), end = Math.max(...top, ...bottom);
  if (start === end) return ' '.repeat(start) + '│';
  let line = ' '.repeat(start);
  for (let x = start; x <= end; x++) {
    const up = top.has(x), down = bottom.has(x);
    if (x === start) line += up && down ? '├' : up ? '╰' : '╭';
    else if (x === end) line += up && down ? '┤' : up ? '╯' : '╮';
    else line += up && down ? '┼' : up ? '┴' : down ? '┬' : '─';
  }
  return line;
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
    let nodes: FlowNode[] = [];
    if (parallel) {
      // Preserve individual branches when the row fits. If it does not, first
      // combine adjacent calls of the same kind, then fall back to one list.
      for (let j = i; j <= end; j++) nodes.push(node(calls, j, j, width));
      if (position(nodes) > width || nodes.length > 4) {
        nodes = [];
        for (let j = i; j <= end;) {
          let last = j;
          while (last < end && label(calls[j]!) === label(calls[last + 1]!)) last++;
          nodes.push(node(calls, j, last, width));
          j = last + 1;
        }
        if (position(nodes) > width) nodes = [];
      }
    }
    if (!nodes.length) nodes.push(node(calls, i, end, width, !parallel));
    for (const item of nodes) {
      const ids = calls[item.first]!.dependsOn ?? [];
      // A folded batch only inherits dependencies shared by every member.
      const common = ids.filter(id => calls.slice(item.first + 1, item.last + 1).every(c => c.dependsOn?.includes(id)));
      item.sources = [...new Set(common.flatMap(id => owners.get(id) ?? []))];
    }
    for (let j = i; j <= end; j++) if (calls[j]!.state === 'completed') owners.set(calls[j]!.call.id, j);
    rows.push({nodes});
    i = end + 1;
  }
  // Non-adjacent links and ambiguous buses get numbered endpoints, only
  // where the entire reference fits. Adding labels can move a later column.
  const referenced = new Set<number>();
  for (const [i, row] of rows.entries()) {
    const previous = rows[i - 1]?.nodes ?? [];
    if (!previous.some(n => calls.slice(n.first, n.last + 1).some(c => c.state === 'waiting')) && connect(previous, row.nodes)) {
      row.line = '│';
    } else for (const item of row.nodes) for (const index of item.sources) referenced.add(index);
  }
  for (const [i, row] of rows.entries()) {
    let room = width - position(row.nodes);
    for (const item of row.nodes) {
      const refs = [];
      for (let j = item.first; j <= item.last; j++) if (referenced.has(j)) refs.push('#' + (j + 1));
      if (!row.line) for (const index of item.sources) refs.push('←#' + (index + 1));
      if (!refs.length) continue;
      const reference = ' ' + refs.join(' '), size = displayWidth(reference);
      if (size <= room) {item.reference = reference; item.width += size; room -= size;}
    }
    position(row.nodes);
    if (row.line) row.line = connect(rows[i - 1]!.nodes, row.nodes)!;
  }
  return rows;
}
