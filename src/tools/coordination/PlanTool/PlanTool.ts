import {defineTool} from '../../metadata.js';
import {PLAN_DESCRIPTION} from './prompt.js';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {ToolResult} from '../../types.js';
import {PLAN_DONE_HINT, PLAN_UNAVAILABLE, planAddAmbiguousFields, planBadOp} from '../../../prompts/runtime/plan.js';
import {isDirector} from '../../../runtime/director-id.js';
import {renderOutline, type NewNode, type PlanOp} from '../../../runtime/plan.js';
import type {PlanApply} from '../../../store/plans.js';
import {dropEmpty, isDict, isEmptyValue, onlyFields, type Dict} from '../../filler.js';

const leaf = z.strictObject({
  title: z.string().trim().min(1).max(160),
  owner: z.string().trim().min(1).optional().describe('Actor id, or "automa"; defaults to you'),
  after: z.array(z.string().trim().min(1)).max(8).optional().describe('Prerequisites to accept first'),
  acceptance: z.array(z.string().trim().min(1).max(400)).max(12).optional(),
});
const child = leaf.extend({nodes: z.array(leaf).max(12).optional()});
const node = leaf.extend({nodes: z.array(child).max(12).optional()});

const fields = {
  title: z.string().trim().min(1).max(160).optional().describe('create: the plan title; update: the new node title'),
  nodes: z.array(node).max(20).optional().describe('Top-level nodes for create, new nodes under parent for add'),
  parent: z.string().trim().min(1).optional().describe('add: node id to add under; omit for top level (Director)'),
  id: z.string().trim().min(1).optional().describe('update, remove, accept, reopen, abandon: the node id'),
  owner: z.string().trim().min(1).optional().describe('update: the new owner'),
  after: z.array(z.string().trim().min(1)).max(8).optional().describe('update: replaces the prerequisites'),
  acceptance: z.array(z.string().trim().min(1).max(400)).max(12).optional().describe('update: replaces the acceptance checks'),
  note: z.string().max(1000).optional().describe('update: a note on the node; empty clears it'),
  evidence: z.array(z.string().trim().min(1).max(400)).max(20).optional().describe('accept: what shows it is done; omit to use the record of the linked work'),
};
const OPS = ['create', 'add', 'update', 'remove', 'accept', 'reopen', 'abandon', 'close'] as const;
export const planOpSchema = z.strictObject({op: z.enum(OPS).describe('create, add, update, remove, accept, reopen, abandon (the whole plan without id) or close (Director: every node settled, no work running)'), ...fields});
export const planSchema = z.strictObject({
  op: z.enum(OPS).optional().describe('One op; omit op and ops to read the current plan'),
  ...fields,
  ops: z.array(planOpSchema).max(20).optional().describe('Several ops applied in order, all or none'),
});
export type PlanArgs = z.infer<typeof planSchema>;

/**
 * The one table of which fields each op uses; every other field of a call is ignored, whatever its value. Mirrors `toPlanOp()`.
 * Normalization (`normalizePlanInput`, idempotent) also handles lenient `add` forms:
 * - An `ops` item without `op` that has `title` and no `id` is read as `add` (and a bare top-level `op` matching every item in `ops` is dropped).
 * - `add` without `nodes` but with `title` builds one node from op-level `title/owner/after/acceptance`.
 * - `add` with exactly one node and op-level node fields merges them into that node (the node's own value wins); with several nodes they stay so `toPlanOp()` refuses with a clear fix.
 */
export const PLAN_OP_FIELDS = {
  create: ['title', 'nodes'],
  add: ['parent', 'nodes', 'title', 'owner', 'after', 'acceptance'],
  update: ['id', 'title', 'owner', 'after', 'acceptance', 'note'],
  remove: ['id'],
  accept: ['id', 'evidence'],
  reopen: ['id'],
  abandon: ['id'],
  close: [],
} as const satisfies Record<typeof OPS[number], readonly string[]>;
const NODE_FIELDS = ['title', 'owner', 'after', 'acceptance', 'nodes'] as const;
const ADD_NODE_FIELDS = ['title', 'owner', 'after', 'acceptance'] as const;
/** Update fields where an empty value is a real request (clear the note, drop the prerequisites or checks) when nothing else is being changed. */
const CLEARABLE = ['note', 'after', 'acceptance'] as const;

const normalNodes = (value: unknown): unknown => Array.isArray(value)
  ? value.map(item => {
    if (!isDict(item)) return item;
    const next = dropEmpty(onlyFields(item, NODE_FIELDS));
    if (next.nodes !== undefined) next.nodes = normalNodes(next.nodes);
    return next;
  })
  : value;

/** One op without its filler: only the fields its op uses, and only those with a value. An unknown op is left for the schema to refuse. */
function normalOp(item: unknown, inOps = false): unknown {
  if (!isDict(item)) return item;
  let op: unknown = typeof item.op === 'string' ? item.op.trim() : item.op;
  if (inOps && isEmptyValue(op) && !isEmptyValue(item.title) && isEmptyValue(item.id)) op = 'add';
  if (typeof op !== 'string' || !Object.hasOwn(PLAN_OP_FIELDS, op)) return dropEmpty(item);
  const allowed = PLAN_OP_FIELDS[op as keyof typeof PLAN_OP_FIELDS];
  const next = dropEmpty(onlyFields(item, allowed));
  if (op === 'update' && !['title', 'owner', 'after', 'acceptance', 'note'].some(key => next[key] !== undefined)) {
    for (const key of CLEARABLE) if (item[key] === '' || (Array.isArray(item[key]) && !(item[key] as unknown[]).length)) next[key] = item[key];
  }
  if (next.nodes !== undefined) next.nodes = normalNodes(next.nodes);
  if (op === 'add') {
    const lifted = onlyFields(next, ADD_NODE_FIELDS);
    const hasLifted = Object.keys(lifted).length > 0;
    if (next.nodes === undefined) {
      if (lifted.title !== undefined) return {op, ...(next.parent !== undefined ? {parent: next.parent} : {}), nodes: [lifted]};
      return {op, ...next};
    }
    if (Array.isArray(next.nodes) && next.nodes.length === 1 && hasLifted && isDict(next.nodes[0])) {
      const merged = {...lifted, ...next.nodes[0]};
      return {op, ...(next.parent !== undefined ? {parent: next.parent} : {}), nodes: [merged]};
    }
  }
  return {op, ...next};
}

/**
 * Plan input as the model meant it: empty values (`[]`, `""`, `null`) are absent, `ops: []` is absent, lenient `add` shapes normalize to
 * `{op: 'add', nodes: [...]}`, and each op keeps only its own fields (`PLAN_OP_FIELDS`), so filler in an unused field never refuses a call. Idempotent.
 */
export function normalizePlanInput(input: unknown): unknown {
  if (!isDict(input)) return input;
  const top = dropEmpty(input);
  const ops = Array.isArray(top.ops) ? top.ops.map(item => normalOp(item, true)) : top.ops;
  if (top.op === undefined) return ops === undefined ? top : {...top, ops};
  if (Array.isArray(ops) && ops.length > 0 && typeof top.op === 'string') {
    const topOp = top.op.trim();
    const otherKeys = Object.keys(top).filter(key => key !== 'op' && key !== 'ops');
    if (otherKeys.length === 0 && ops.every(item => isDict(item) && item.op === topOp)) return {ops};
  }
  const single = normalOp(input, false) as Dict; // from the raw input: a bare update may mean "clear" with an empty value
  // A model filling every schema field may echo the first operation outside the batch.
  // Compare normalized operations, including evidence and explicit clears. Never merge conflicting edits.
  if (Array.isArray(ops) && ops.length && isDeepStrictEqual(single, ops[0])) return {ops};
  return ops === undefined ? single : {...single, ops};
}

/** Minimal valid Plan call matching the caller's apparent intent, for schema-refusal messages. */
function planExampleFor(input: unknown): string {
  if (isDict(input) && Array.isArray(input.ops)) {
    const hasId = input.ops.some(item => isDict(item) && !isEmptyValue(item.id));
    return hasId
      ? '{"ops":[{"op":"update","id":"1","title":"New title"}]}'
      : '{"ops":[{"op":"add","nodes":[{"title":"Step","owner":"techne"}]}]}';
  }
  if (isDict(input) && input.op === 'add') return '{"op":"add","nodes":[{"title":"Step","owner":"techne"}]}';
  if (isDict(input) && input.op === 'accept') return '{"op":"accept","id":"1","evidence":["Visible result verified"]}';
  if (isDict(input) && input.op === 'update') return '{"op":"update","id":"1","title":"Updated step"}';
  return '{"op":"create","title":"My plan","nodes":[{"title":"First step","owner":"techne"}]}';
}

/** One plain sentence plus one minimal correct example when Plan schema validation fails (never raw Zod text). */
export function formatPlanValidationError(issues: readonly z.ZodIssue[], input?: unknown): string {
  const issue = issues[0];
  const example = planExampleFor(input);
  if (!issue) return `Plan arguments did not match the expected format. Example: ${example}`;
  if (issue.code === 'unrecognized_keys') {
    const keys = (issue as {keys?: readonly string[]}).keys ?? [];
    if (keys.length) {
      return `Plan does not accept ${keys.length === 1 ? `the field "${keys[0]}"` : `fields ${keys.map(key => `"${key}"`).join(', ')}`}. Example: ${example}`;
    }
  }
  const path = issue.path.filter((part): part is string => typeof part === 'string');
  const last = path.at(-1);
  if (last === 'op') {
    return path[0] === 'ops'
      ? `Every item in Plan "ops" needs a valid op (create, add, update, remove, accept, reopen, abandon, or close). Example: ${example}`
      : `Plan "op" must be create, add, update, remove, accept, reopen, abandon, or close. Example: ${example}`;
  }
  if (last === 'title' && path.includes('nodes')) {
    return `Every Plan node needs a non-empty title string. Example: ${example}`;
  }
  if (last === 'after' || path.includes('after')) {
    return 'Plan "after" must be a list of node ids or sibling titles. Example: {"op":"add","nodes":[{"title":"Step","owner":"techne","after":["1"]}]}';
  }
  if (last === 'nodes') {
    return `Plan "nodes" must be a list of nodes, each with a title. Example: ${example}`;
  }
  if (last === 'acceptance' || path.includes('acceptance')) {
    return 'Plan "acceptance" must be a list of short outcome strings. Example: {"op":"add","nodes":[{"title":"Step","acceptance":["Visible result"]}]}';
  }
  if (last === 'evidence' || path.includes('evidence')) {
    return 'Plan "evidence" must be a list of strings. Example: {"op":"accept","id":"1","evidence":["tests pass"]}';
  }
  if (last === 'ops') {
    return 'Plan "ops" must be a list of plan operations. Example: {"ops":[{"op":"add","nodes":[{"title":"Step","owner":"techne"}]}]}';
  }
  if (last) {
    return `Plan received an invalid "${last}" value. Example: ${example}`;
  }
  return `Plan arguments must be an object describing an operation or an empty object to read the plan. Example: ${example}`;
}

const nodes = (items: readonly z.infer<typeof node>[]): NewNode[] => items.map(item => ({title: item.title, owner: item.owner, after: item.after, acceptance: item.acceptance,
  ...(item.nodes ? {nodes: nodes(item.nodes as z.infer<typeof node>[])} : {})}));

/** One op as written in the tool call; a string is the refusal with its fix. */
export function toPlanOp(input: z.infer<typeof planOpSchema>): PlanOp | string {
  switch (input.op) {
    case 'create': return input.title ? {op: 'create', title: input.title, ...(input.nodes ? {nodes: nodes(input.nodes)} : {})} : planBadOp('create', 'title');
    case 'add': {
      if (!input.nodes?.length) return planBadOp('add', 'nodes');
      if (input.nodes.length > 1) {
        const extra = ADD_NODE_FIELDS.filter(key => input[key] !== undefined);
        if (extra.length) return planAddAmbiguousFields(extra, input.nodes.length);
      }
      return {op: 'add', parent: input.parent, nodes: nodes(input.nodes)};
    }
    case 'update': return input.id ? {op: 'update', id: input.id, title: input.title, owner: input.owner, after: input.after, acceptance: input.acceptance, note: input.note} : planBadOp('update', 'id');
    case 'remove': return input.id ? {op: 'remove', id: input.id} : planBadOp('remove', 'id');
    case 'accept': return input.id ? {op: 'accept', id: input.id, evidence: input.evidence} : planBadOp('accept', 'id');
    case 'reopen': return input.id ? {op: 'reopen', id: input.id} : planBadOp('reopen', 'id');
    case 'abandon': return {op: 'abandon', id: input.id};
    case 'close': return {op: 'close'};
  }
}

/** What the tool needs of the board: the outline of the plan, and applying ops as an actor. */
export interface PlanToolHost {
  describe(): string;
  apply(ops: readonly PlanOp[], actor: string, options?: {readonly root?: string | undefined}): Promise<PlanApply>;
}

export async function executePlan(args: PlanArgs, context: {caller: string; /** The caller's root: stored on a plan the call creates or reopens. */ root?: string | undefined; board: PlanToolHost | undefined}): Promise<ToolResult> {
  const {board} = context;
  if (!board) return {text: PLAN_UNAVAILABLE, isError: true};
  const {ops, ...single} = normalizePlanInput(args) as PlanArgs;
  if (ops && single.op) return {text: `Send either op or ops, not both: op is "${single.op}" and ops holds ${ops.length} op${ops.length === 1 ? '' : 's'}. Fix: delete op and put every op, including this one, in ops.`, isError: true};
  if (!single.op && !ops) {
    const given = Object.keys(single);
    if (given.length) return {text: `${planBadOp('(none)', 'op')} Fields received without op: ${given.map(key => `${key}=${JSON.stringify(single[key as keyof typeof single])}`).join(', ').slice(0, 300)}.`, isError: true};
    return {text: board.describe(), isError: false};
  }
  const list = ops ?? [{...single, op: single.op!}];
  const planned: PlanOp[] = [];
  for (const [index, item] of list.entries()) {
    const parsed = toPlanOp(item);
    if (typeof parsed === 'string') return {text: (list.length > 1 ? `Op ${index + 1} (${item.op}): ` : '') + parsed, isError: true};
    planned.push(parsed);
  }
  const result = await board.apply(planned, context.caller, {root: context.root});
  if (!result.ok) return {text: result.error, isError: true};
  const outline = renderOutline(result.plan);
  if (planned.some(op => op.op === 'create' || op.op === 'update')) return {text: outline, isError: false};
  // The last node was just settled: the Director is told once to close (a contract; nothing enforces it).
  const settling = result.plan.status === 'done' && isDirector(context.caller) && planned.some(op => op.op === 'accept' || (op.op === 'abandon' && op.id !== undefined));
  const {id, status, progress} = result.plan;
  const count = `${progress.accepted}/${progress.total}`;
  let receipt: string;
  if (planned.every(op => op.op === 'accept' || op.op === 'close')) {
    const ids = planned.flatMap(op => op.op === 'accept' ? [op.id] : []);
    receipt = `${ids.length ? `Accepted ${ids.join(', ')}; ` : ''}${id} ${status} · ${count} top-level accepted.`;
  } else {
    receipt = [...result.lines, `Plan ${id} is ${status}: ${count} top-level nodes accepted.`].join('\n');
  }
  return {
    text: settling ? `${receipt}\n${PLAN_DONE_HINT}` : receipt,
    isError: false,
    planOutline: outline,
  };
}

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'Plan', category: 'coordination', loading: 'eager', roles: 'all', terminalVisibility: 'card', description: 'Maintain the plan for the current request'};
export const tool = defineTool({metadata, schema: planSchema, description: PLAN_DESCRIPTION});
