import {relative, resolve} from 'node:path';
import {shellWords} from '../../../permissions/shell.js';
import {ownsPath, patternsOverlap} from '../../ownership.js';
import {canonicalPath, within} from './paths.js';
import {chooseStyle, type AutomaProfile, type WorkerRoute} from './preset.js';
import {resolveAfter} from './graph.js';
import {nameProblem, nameTaken, nameTwice, refKey} from './names.js';

/**
 * What one job may do beyond the baseline (read whatever the dispatcher can read, run commands the permission engine allows,
 * write the dispatcher's own scratchpad): the workspace paths it may edit. It only narrows; the permission engine still judges every call.
 */
export interface JobGrant {
  /** If supplied, every use() in this worker must load a listed revision. */
  readonly pins?: readonly {readonly name: string; readonly revision: string}[];
  /** Workspace-relative paths or globs the job may edit. */
  readonly writes: readonly string[];
  /** Command prefixes that run one at a time across jobs (shared build artifacts). */
  readonly exclusive: readonly string[];
  /** Narrows the tools offered to the worker; absent means all of them. Only runtime-built jobs (the brief check) set it, never a dispatcher. */
  readonly tools?: readonly string[];
  /** Confines Read, Glob and Grep to the project root (used by the brief check). */
  readonly confineToRoot?: boolean;
}

const TOOLS = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Edit', 'Write', 'Shell'] as const;

export function grantTools(grant: JobGrant): readonly string[] {
  return grant.tools ?? TOOLS;
}

function matchesCommand(prefix: string, command: string): boolean {
  const parsed = shellWords(command);
  if (parsed.compound || parsed.dynamic) return false;
  return shellWords(prefix).words.every((word, index) => word.toLowerCase() === parsed.words[index]?.toLowerCase());
}

export function isExclusiveCommand(grant: JobGrant, command: string): boolean {
  return grant.exclusive.some(prefix => matchesCommand(prefix, command));
}

export interface GrantPath {
  /** The requested path (absolute) and the same path after resolving links. */
  readonly lexical: string;
  readonly canonical: string;
  /** The workspace root. */
  readonly root: string;
  /** The dispatcher's own scratchpad subdirectory: the one place outside `writes` where a worker may write. */
  readonly scratch?: string;
}

/** Only workspace writes are scoped: reads and commands go to the permission engine under the dispatcher's name. */
export function pathDenial(tool: string, grant: JobGrant, path: GrantPath): string | undefined {
  if (tool !== 'Edit' && tool !== 'Write') return undefined;
  // Every spelling is canonicalised (links, 8.3 names, case, slashes) before it is compared with a scope.
  const forms = [path.lexical, path.canonical].map(item => canonicalPath(item));
  if (path.scratch && forms.every(form => within(path.scratch!, form))) return undefined;
  const root = canonicalPath(path.root);
  if (forms.every(form => within(root, form) && ownsPath(grant.writes, form, root))) return undefined;
  const scratchHint = path.scratch ? ` Scratch scripts and notes go in your scratchpad ${path.scratch}.` : '';
  return `Not written: ${path.lexical} is outside this job's writes (${grant.writes.length ? grant.writes.join(', ') : 'none: a read-only job'}).${scratchHint} Report the change under "Not verified" instead of making it.`;
}

export interface AutomaJobArgs {
  /** Selects a model binding. Never grants a tool or a path. */
  readonly route?: WorkerRoute | undefined;
  readonly title?: string | undefined;
  /** Optional short handle (lowercase kebab-case, 1-24 characters) that later calls may use instead of the id; unique among the dispatcher's live and parked workers. */
  readonly name?: string | undefined;
  readonly brief: string;
  /** How open the problem is; absent counts as `bounded`. */
  readonly scope?: 'exact' | 'bounded' | 'open' | undefined;
  /** The checks that define done; shown to the worker and beside its claims in the result. */
  readonly acceptance?: readonly string[] | undefined;
  /** Workspace paths or globs this job may edit; absent means read-only. */
  readonly writes?: readonly string[] | undefined;
  readonly pins?: JobGrant['pins'];
  /** Accepted for compatibility and ignored: every finished worker can be continued. */
  readonly keep?: boolean | undefined;
  /** Id of a finished worker of this dispatcher's current task to continue; a closed or unknown id refuses the call. */
  readonly continue?: string | undefined;
  /** The job must look at images: it runs on a model that can see them (the worker model, else the vision fallback) or is refused. */
  readonly vision?: boolean | undefined;
  /** The jobs this one follows: ids of this call (`T1`), `#n` positions, exact titles, or finished workers of this dispatcher. It starts when they are all done. */
  readonly after?: readonly string[] | undefined;
  /** The plan node this job carries out (`Plan`); the runtime links the job to it when the dispatch starts. */
  readonly node?: string | undefined;
  /** The job runs as a copy of its dispatcher with the dispatcher's whole context (a fork) instead of a worker with a brief. */
  readonly fork?: boolean | undefined;
}

export interface RetainedGrant {
  readonly route?: WorkerRoute | undefined;
  readonly id: string;
  readonly name?: string | undefined;
  readonly grant: JobGrant;
  readonly system: string;
  /** A finished fork: its continue stays a fork. */
  readonly fork?: boolean | undefined;
}

export interface PlannedJob {
  /** The readable id (`T1`, `K2`): given when the job is dispatched, kept by a continued job. */
  readonly id?: string | undefined;
  readonly job: AutomaJobArgs & {readonly title: string};
  readonly grant: JobGrant;
  readonly model?: string | undefined;
  /** The worker's full system prompt (base contract plus style flavour). */
  readonly system: string;
  readonly denial?: string | undefined;
  /** Resolved `after`: positions of the jobs of this call it follows, and ids of finished workers it follows (`graph.ts`). */
  readonly needs?: readonly number[] | undefined;
  readonly needsWorkers?: readonly string[] | undefined;
  /** A fork: it runs as a copy of the dispatcher (`fork.ts`), on the dispatcher's own model; `system` and `model` are not used. */
  readonly fork?: boolean | undefined;
}

const WORKSPACE_WIDE = /^(?:\.\/?|\*+|\*\*\/\*+|\.\/\*+|\.\/\*\*\/\*+|\/)$/;

export function titleFrom(brief: string): string {
  const line = brief.trim().split(/\r?\n/)[0]!.replace(/\s+/g, ' ');
  return line.length <= 60 ? line : line.slice(0, 59).trimEnd() + '…';
}

type Normalized = {kind: 'write'; pattern: string} | {kind: 'scratch'} | {kind: 'outside'} | {kind: 'wide'};

/** One `writes` entry as a workspace-relative pattern; any spelling of a path inside the dispatcher's scratchpad counts as scratch. */
export function normalizeWrite(entry: string, cwd: string, scratch: string | undefined): Normalized {
  const text = entry.trim().replaceAll('\\', '/');
  if (WORKSPACE_WIDE.test(text)) return {kind: 'wide'};
  const segments = text.split('/');
  const wild = segments.findIndex(segment => /[*?]/.test(segment));
  const fixed = (wild < 0 ? segments : segments.slice(0, wild)).join('/'), tail = wild < 0 ? '' : segments.slice(wild).join('/');
  // A bare glob such as `*.css` or `**/*.ts` matches anywhere in the workspace.
  if (wild === 0) return {kind: 'write', pattern: text};
  const root = canonicalPath(cwd), target = canonicalPath(resolve(cwd, fixed || '.'));
  if (scratch && within(scratch, target)) return {kind: 'scratch'};
  if (!within(root, target)) return {kind: 'outside'};
  const pattern = [relative(root, target).replaceAll('\\', '/'), tail].filter(Boolean).join('/');
  return pattern ? {kind: 'write', pattern} : {kind: 'wide'};
}

/** Validates a dispatch against the principal's profile. Fixable mistakes are normalised with a note; only a few shapes are refused, each with its fix. */
export function planDispatch(input: {
  readonly jobs: readonly AutomaJobArgs[];
  readonly style?: string | undefined;
  readonly release: readonly string[];
  readonly profile: AutomaProfile;
  readonly cwd: string;
  /** The dispatcher's own scratchpad subdirectory. */
  readonly scratch?: string | undefined;
  /** The finished workers of this dispatcher's current task the call names (to continue, release or follow). */
  readonly retained: readonly RetainedGrant[];
  /** The ids each job will carry (`T4`, a continued worker's own id), in call order; `after` entries may name them. Absent: only `#n` and titles resolve. */
  readonly ids?: readonly string[] | undefined;
  /** Workers named by `after` that belong to another dispatcher, with their owner. */
  readonly foreign?: ReadonlyMap<string, string> | undefined;
  /** Lower-case name of every live or parked worker (and running background job) of this dispatcher, with its id: a new job may not reuse one. */
  readonly taken?: ReadonlyMap<string, string> | undefined;
  /** Lower-case name to id of this dispatcher's finished workers that `after` may name. */
  readonly aliases?: ReadonlyMap<string, string> | undefined;
  /** Most jobs one call may carry (`[automa] max_per_dispatch`). */
  readonly maxJobs: number;
  /** Who currently holds a write pattern, when it is not the principal. */
  readonly holder: (pattern: string) => string | undefined;
  /** The base worker system prompt; the style flavour is appended. */
  readonly system: string;
}): {ok: true; jobs: readonly PlannedJob[]; style: string; parallel?: number; /** Ids this dispatch really releases. */ release: readonly string[]; note?: string} | {ok: false; error: string} {
  const {profile, cwd} = input;
  const refuse = (error: string) => ({ok: false as const, error});
  const live = new Set(input.retained.map(item => item.id));
  const notes: string[] = [];
  if (input.jobs.length > input.maxJobs) return refuse(`Too many jobs: ${input.jobs.length}. This setup allows ${input.maxJobs} per call (\`[automa] max_per_dispatch\`). Send the first ${input.maxJobs} now and the rest in a second call, or merge related slices into one job.`);
  // A continued job names a finished worker of this dispatcher's current task; a closed or unknown id is refused so the brief is never sent to a worker that does not exist.
  const continuing = new Set<string>();
  for (const job of input.jobs) {
    if (!job.continue) continue;
    if (!live.has(job.continue)) return refuse(`Worker ${job.continue} is closed or unknown; dispatch a new job. Supply a brief and omit jobs[].continue, or use a live worker ID from your last receipt.`);
    if (job.fork === true && !input.retained.find(item => item.id === job.continue)?.fork) return refuse(`Worker ${job.continue} is a worker, not a fork. Fix: omit \`fork\` to continue it, or dispatch a new job with \`fork: true\`.`);
    if (continuing.has(job.continue)) return refuse(`Worker ${job.continue} is continued by two jobs of this call; continue it once, with one brief.`);
    continuing.add(job.continue);
  }
  const resolved = input.jobs.map(job => ({job, resume: job.continue}));
  if (input.jobs.some(job => job.keep)) notes.push('keep is no longer needed: every finished worker can be continued.');
  const release = [...new Set(input.release)].filter(id => {
    if (!live.has(id)) {notes.push(`Release ignored: "${id}" is not a live worker of yours.`); return false;}
    if (continuing.has(id)) {notes.push(`Release of "${id}" ignored: it is continued in this dispatch.`); return false;}
    return true;
  });
  // Names: valid, unique within the call, and not held by a live or parked worker of this dispatcher (a worker released by this very call frees its name).
  const given = new Set<string>();
  for (const job of input.jobs) {
    if (job.name === undefined || job.continue) continue;
    const problem = nameProblem(job.name);
    if (problem) return refuse(problem);
    const key = refKey(job.name);
    if (given.has(key)) return refuse(nameTwice(job.name));
    given.add(key);
    const holder = input.taken?.get(key);
    if (holder && !release.includes(holder)) return refuse(nameTaken(job.name, holder));
  }
  const fresh = resolved.filter(item => !item.resume);
  const choice = chooseStyle(profile, input.style, fresh.some(item => item.job.writes?.length));
  if (choice.note) notes.push(choice.note);
  const style = profile.styles[choice.name]!;
  const system = input.system + (style.flavor ? '\n\nStyle: ' + style.flavor : '');
  const planned: PlannedJob[] = [];
  const heldBy = (files: readonly string[]) => files.flatMap(pattern => {
    const holder = input.holder(pattern);
    return holder ? [`${pattern} is held by ${holder}`] : [];
  });
  const coordinate = (held: readonly string[]) => held.length ? {denial: held.join('; ') + '. Coordinate with its owner, then dispatch again.'} : {};
  for (const {job: raw, resume} of resolved) {
    const {continue: _requested, ...base} = raw;
    const job = {...base, title: raw.title ?? titleFrom(raw.brief)};
    if (job.route && (job.fork || resume && input.retained.find(item => item.id === resume)?.fork)) {
      return refuse('A fork uses the dispatcher model. Omit route or dispatch a fresh worker without fork.');
    }
    if (job.pins && new Set(job.pins.map(pin => pin.name)).size !== job.pins.length) return refuse('Duplicate program pin. Specify one revision per name.');
    if (resume) {
      if (job.pins) return refuse('Continuations inherit program pins. Omit pins or start a new worker.');
      const instance = input.retained.find(item => item.id === resume)!;
      if (!job.route && instance.route) job.route = instance.route;
      if (job.writes) notes.push(`Worker "${resume}" keeps the writes it was created with; \`writes\` on "${job.title}" was ignored.`);
      if (job.name !== undefined && refKey(job.name) !== refKey(instance.name ?? '')) notes.push(`Worker "${resume}" keeps ${instance.name ? `its name "${instance.name}"` : 'no name'}; \`name\` on "${job.title}" was ignored.`);
      const {writes: _writes, keep: _keep, name: _name, ...rest} = job;
      const {fork: _fork, ...continued} = rest;
      planned.push({job: {...continued, ...(instance.name ? {name: instance.name} : {}), continue: resume}, grant: instance.grant, system: instance.system, ...(instance.fork ? {fork: true} : {}), ...coordinate(heldBy(instance.grant.writes))});
      continue;
    }
    const writes: string[] = [];
    for (const entry of job.writes ?? []) {
      const found = normalizeWrite(entry, cwd, input.scratch);
      if (found.kind === 'wide') return refuse(`\`writes\` on "${job.title}" names the whole workspace (${entry}). Name the specific files or directories the job edits (for example "src/parser/**"), or remove \`writes\` if the job only reads.`);
      if (found.kind === 'scratch') continue;
      if (found.kind === 'outside') {notes.push(`\`writes\` entry "${entry}" on "${job.title}" is outside the workspace and was dropped (your scratchpad is always writable without a grant).`); continue;}
      if (!writes.includes(found.pattern)) writes.push(found.pattern);
    }
    const {writes: _given, keep: _keep, fork, ...rest} = job;
    const grant: JobGrant = {writes, exclusive: profile.exclusive ?? [], ...(job.pins ? {pins: job.pins} : {})};
    planned.push({job: {...rest, ...(fork ? {fork: true} : {}), ...(writes.length ? {writes} : {})}, grant, system, ...(fork ? {fork: true} : {model: style.model ?? profile.model}), ...coordinate(heldBy(writes))});
  }
  const sequence = resolveAfter(planned.map((item, index) => ({id: input.ids?.[index] ?? '#' + (index + 1), title: item.job.title, name: item.job.name, after: item.job.after})),
    {live, ...(input.aliases ? {aliases: input.aliases} : {}), ...(input.foreign ? {foreign: input.foreign} : {})});
  if (!sequence.ok) return refuse(sequence.error);
  const graph = sequence.graph;
  const ordered = planned.map((item, index) => graph.needs[index]!.length || graph.workers[index]!.length ? {...item, needs: graph.needs[index]!, needsWorkers: graph.workers[index]!} : item);
  // Only jobs that can run at the same time must write disjoint paths: jobs ordered by `after` take turns.
  for (let left = 0; left < planned.length; left++) {
    for (let right = left + 1; right < planned.length; right++) {
      if (graph.ordered(left, right)) continue;
      for (const a of planned[left]!.grant.writes) for (const b of planned[right]!.grant.writes) {
        if (patternsOverlap(a, b, cwd)) return refuse(`Jobs "${planned[left]!.job.title}" and "${planned[right]!.job.title}" have overlapping writes: ${a} and ${b}. Give each job a disjoint set, or merge them into one job.`);
      }
    }
  }
  return {ok: true, jobs: ordered, style: choice.name, ...(style.parallel ? {parallel: style.parallel} : {}), release, ...(notes.length ? {note: notes.join('\n')} : {})};
}
