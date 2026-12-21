/**
 * The plan board of one session: the plan files of the project (`<project>/.logox/plans/<id>.md`, for people to read and edit), the plans of this
 * session held in memory (a session never inherits a plan of another one; their files stay on disk untouched), and what each reader has been told.
 * The session is a sequence of plans, at most one open (`active` or `done`) at a time; the current plan is the open one, else the latest closed one. Everything that changes a plan goes through `apply()` (the `Plan` tool, the `/tasks` pages, the hub)
 * or `link()` (a dispatch carrying a node); both write the file atomically. Disk edits are merged on `refresh()`, `plans()`, `describe()`, `active()` and
 * `changesForRequest()`, so a person's edit is honoured, and when a runtime change meets a change made on disk the two are merged field by field (`mergePlans()`), never one over the other.
 *
 * Statuses are not stored: `plans()` derives them from the work records the application supplies (`derivePlan()`), memoised on the work revision.
 */
import {createHash} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync} from 'node:fs';
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {applyPlanOps, derivePlan, pathAndSubtree, planChanges, planDigest, renderOutline, type DerivedNode, type DerivedPlan, type Plan, type PlanLink, type PlanNode, type PlanOp, type PlanWork} from '../runtime/plan.js';
import {mergePlans, parsePlan, renderPlan} from '../runtime/plan-file.js';
import {PLAN_EMPTY_CALL, planChangesHeader, planFileGone, planUnknownLinkNode} from '../prompts/runtime/plan.js';
import {replaceFile} from './replace-file.js';
import {withFileLock} from './file-lock.js';

export interface PlanBoardOptions {
  readonly cwd: string;
  readonly sessionId: string;
  /** The work records nodes link to (`projectDelegations()` of the session). */
  readonly work: () => readonly PlanWork[];
  /** Changes whenever `work()` may answer differently (e.g. the team projection revision); it keys the memo of derived plans. */
  readonly workRevision?: () => number;
  /** Actor ids an owner may name. */
  readonly knownOwners?: () => readonly string[];
  /** The evidence the runtime can read from a node's finished linked work, for an `accept` without evidence. */
  readonly evidence?: (node: PlanNode) => Promise<readonly string[]>;
  /** Raised once per distinct problem with a plan file (an unreadable line, a deleted file, a failed write). */
  readonly notice?: (text: string) => void;
  /** Called after the whole plan is abandoned and written. Only its links identify assigned work. */
  readonly onAbandon?: (plan: Plan) => void;
  readonly now?: () => number;
}
export type PlanApply =
  | {readonly ok: true; readonly lines: readonly string[]; readonly plan: DerivedPlan; readonly touched: readonly string[]}
  | {readonly ok: false; readonly error: string};
/** What a dispatch without a node was attached to: the open plan (made now when `created`) and one top-level node per task, in task order. */
export type PlanAttach =
  | {readonly ok: true; readonly planId: string; readonly created: boolean; readonly nodes: readonly string[]}
  | {readonly ok: false; readonly error: string};

interface Entry {plan: Plan; /** The plan as last read from or written to the file. */ base: Plan; /** The file's text then; undefined while the file does not exist yet. */ text: string | undefined; readonly path: string}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class PlanBoard {
  readonly dir: string;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly told = new Set<string>();
  private readonly seen = new Map<string, Map<string, string>>();
  private readonly peeked = new Map<string, Map<string, Map<string, string>>>();
  private readonly memo = new Map<string, {key: string; plan: DerivedPlan}>();
  private writes: Promise<void> = Promise.resolve();
  private chain: Promise<unknown> = Promise.resolve();
  private counter = 0;
  /** Bumped by every change of a plan's content (not by the progress of linked work, which `signature()` covers). */
  revision = 0;
  constructor(private readonly options: PlanBoardOptions) {
    this.dir = join(options.cwd, '.logox', 'plans');
  }
  private now(): number {return this.options.now?.() ?? Date.now();}
  private notify(text: string): void {
    if (this.told.has(text)) return;
    this.told.add(text);
    this.options.notice?.(text);
  }
  private changed(): void {
    this.revision++;
    for (const listener of [...this.listeners]) listener();
  }
  subscribe(listener: () => void): () => void {this.listeners.add(listener); return () => {this.listeners.delete(listener);};}

  // ------------------------------------------------------------------------------------------------------------------------------ files
  private diskText(path: string): string | undefined {
    try {return readFileSync(path, 'utf8');} catch {return undefined;}
  }
  /** Reads the plans of this session from the project folder; call once when the session starts or resumes. */
  async load(): Promise<void> {
    let names: string[] = [];
    try {names = (await readdir(this.dir)).filter(name => name.endsWith('.md'));} catch {return;}
    for (const name of names.sort()) {
      const path = join(this.dir, name);
      let text: string;
      try {text = await readFile(path, 'utf8');} catch {continue;}
      const parsed = parsePlan(text, name, this.now());
      for (const issue of parsed.issues) this.notify(issue);
      if (!parsed.plan || parsed.plan.sessionId !== this.options.sessionId || this.entries.has(parsed.plan.id)) continue;
      const entry: Entry = {plan: parsed.plan, base: parsed.plan, text, path};
      this.entries.set(parsed.plan.id, entry);
      // The Director starts from what the plan already says: only later changes are news.
      this.baseline(DIRECTOR_ID, this.derive(parsed.plan));
      if (parsed.normalized) void this.write(entry);
    }
    this.changed();
  }
  /**
   * Reconciles one entry with its file: an edit on disk is read, a runtime change not yet written is kept, both are merged. True when the file differs
   * from the merged plan and should be written.
   */
  private reconcile(entry: Entry, disk: string | undefined): boolean {
    if (disk === entry.text) return false;
    if (disk === undefined) return false;
    const parsed = parsePlan(disk, entry.path, this.now());
    for (const issue of parsed.issues) this.notify(issue);
    entry.text = disk;
    if (!parsed.plan) return false;
    const disc = parsed.plan;
    const merged = mergePlans(entry.base, entry.plan, {...disc, id: entry.plan.id, sessionId: entry.plan.sessionId});
    const differs = !same(merged, entry.plan);
    entry.plan = merged;
    entry.base = disc;
    if (differs) this.changed();
    return !same(merged, disc) || parsed.normalized;
  }
  /** Reads the files again before a use: edits made by people since the last use are honoured. */
  refresh(): void {
    for (const [id, entry] of [...this.entries]) this.applyFile(id, entry, this.diskText(entry.path));
  }
  private applyFile(id: string, entry: Entry, disk: string | undefined): void {
    if (entry.text !== undefined && disk === undefined) {
      this.entries.delete(id);
      this.notify(planFileGone(id));
      this.changed();
    } else if (this.reconcile(entry, disk)) void this.write(entry);
  }
  /** Keep request assembly responsive. A concurrent write or refresh wins over a stale read. */
  async changesForRequest(actor: string) {
    if (!isDirector(actor)) return undefined;
    const files = await Promise.all([...this.entries].map(async ([id, entry]) => {
      const text = entry.text;
      try {return {id, entry, text, disk: await readFile(entry.path, 'utf8')};}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {id, entry, text, disk: undefined};
        return undefined;
      }
    }));
    for (const file of files) {
      if (file && this.entries.get(file.id) === file.entry && file.entry.text === file.text) this.applyFile(file.id, file.entry, file.disk);
    }
    return this.changes(actor, this.inMemory());
  }
  private write(entry: Entry): Promise<void> {
    const run = this.writes.then(async () => {
      await mkdir(this.dir, {recursive: true});
      for (let attempt = 0; attempt < 4; attempt++) {
        this.reconcile(entry, this.diskText(entry.path));
        const body = renderPlan(entry.plan);
        if (body === entry.text) return;
        const temporary = `${entry.path}.${process.pid}.${++this.counter}.tmp`;
        await writeFile(temporary, body, 'utf8');
        // Somebody wrote the file while the temporary one was prepared: read that edit, merge, and render again.
        if (this.diskText(entry.path) !== entry.text) {await rm(temporary, {force: true}); continue;}
        await replaceFile(temporary, entry.path);
        entry.text = body;
        entry.base = parsePlan(body, entry.path, this.now()).plan ?? entry.plan;
        return;
      }
    });
    this.writes = run.catch(error => {this.notify('Could not write plan file ' + entry.path + ': ' + (error instanceof Error ? error.message : String(error)));});
    return this.writes;
  }
  /** Resolves when every write started so far has reached the disk. */
  flush(): Promise<void> {return this.writes;}

  // ------------------------------------------------------------------------------------------------------------------------------ reading
  private workCache?: {revision: number; byId: ReadonlyMap<string, PlanWork>};
  private picture?: {key: string; signature: string};
  private derive(plan: Plan): DerivedPlan {
    const revision = this.options.workRevision?.();
    const key = this.revision + ':' + (revision ?? 'x') + ':' + plan.updatedAt;
    const hit = this.memo.get(plan.id);
    if (hit?.key === key) return hit.plan;
    const byId = revision !== undefined && revision === this.workCache?.revision ? this.workCache.byId
      : new Map(this.options.work().map(item => [item.id, item]));
    if (revision !== undefined) this.workCache = {revision, byId};
    const linked: PlanWork[] = [];
    for (const node of plan.nodes) for (const link of node.links) {
      const item = byId.get(link.activityId ?? link.automaJob ?? '');
      if (item) linked.push(item);
    }
    const derived = derivePlan(plan, linked);
    this.memo.set(plan.id, {key, plan: derived});
    return derived;
  }
  /** The plans of this session, oldest first, with statuses derived from the linked work. */
  plans(): DerivedPlan[] {
    this.refresh();
    return this.inMemory();
  }
  inMemory(): DerivedPlan[] {
    return [...this.entries.values()].map(entry => entry.plan).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(plan => this.derive(plan));
  }
  /** Only reference a readable file matching the closed plan, including its session, root and evidence. */
  async evidencePath(plan: DerivedPlan): Promise<string | undefined> {
    const entry = this.entries.get(plan.id);
    if (!entry || plan.status !== 'closed' || plan.sessionId !== this.options.sessionId || !plan.root) return;
    const name = basename(entry.path);
    if (!/^[\w.-]+\.md$/.test(name)) return;
    try {
      if (await readFile(entry.path, 'utf8') === renderPlan(plan)) return '.logox/plans/' + name;
    } catch { /* Fall back to inline evidence when the file isn't available. */ }
    return;
  }
  /** The plan still open: `active`, or `done` and awaiting its close. */
  private openEntry(): Entry | undefined {
    return [...this.entries.values()].filter(entry => entry.plan.status === 'active' || entry.plan.status === 'done').sort((a, b) => b.plan.updatedAt - a.plan.updatedAt || b.plan.id.localeCompare(a.plan.id, undefined, {numeric: true}))[0];
  }
  /** The newest plan of the session that was not abandoned (the one `add` reopens when it is closed). */
  private latestEntry(): Entry | undefined {
    return [...this.entries.values()].filter(entry => entry.plan.status !== 'abandoned').sort((a, b) => b.plan.createdAt - a.plan.createdAt || b.plan.id.localeCompare(a.plan.id, undefined, {numeric: true}))[0];
  }
  /** The plan an op applies to: the open one, else the latest closed one. */
  private currentEntry(): Entry | undefined {return this.openEntry() ?? this.latestEntry();}
  /** The open plan of the session (`active`, or `done` and awaiting its close); undefined when none is open (a closed plan is not open). */
  active(): DerivedPlan | undefined {
    this.refresh();
    const entry = this.openEntry();
    return entry ? this.derive(entry.plan) : undefined;
  }
  /**
   * The plan the sidebar draws: the open plan, else the session's latest one that was not abandoned (a closed plan stays readable, with its status). Unlike `active()` it never
   * reads the plan files, so a view may call it on every store change; derived statuses are memoised on the work revision. Edits made on disk reach it with the
   * next `refresh()` (any `Plan` call, the Programme page, or the sidebar being opened).
   */
  peek(): DerivedPlan | undefined {
    const entry = this.currentEntry();
    return entry ? this.derive(entry.plan) : undefined;
  }
  /** What `Plan` with no arguments answers: the current plan (the open one, else the latest closed) as an outline. */
  describe(): string {
    this.refresh();
    const entry = this.currentEntry();
    return entry ? renderOutline(this.derive(entry.plan)) : PLAN_EMPTY_CALL;
  }
  /** A signature of everything a viewer of the plans shows (statuses included); it changes when and only when the picture does. */
  signature(): string {
    if (!this.entries.size) return '[]';
    const key = this.revision + ':' + (this.options.workRevision?.() ?? 'x');
    if (this.picture?.key === key) return this.picture.signature;
    const signature = JSON.stringify(this.inMemory().map(plan => [plan.id, plan.title, plan.status, plan.nodes.map(node => [node.id, node.title, node.owner, node.status, node.accepted ? 1 : 0, node.links.length, node.after.join(',')])]));
    this.picture = {key, signature};
    return signature;
  }
  /** A single unambiguous match only. Never substitute the most recent plan for a past act. */
  forRoot(root: string): DerivedPlan | undefined {
    let match: Plan | undefined;
    for (const {plan} of this.entries.values()) {
      if (plan.root !== root || plan.status === 'abandoned') continue;
      if (match) return undefined;
      match = plan;
    }
    return match && this.derive(match);
  }
  /** A plan of this session by id with live statuses, or undefined (it never reads files or the disk). */
  mine(id: string): DerivedPlan | undefined {
    const entry = this.entries.get(id);
    return entry ? this.derive(entry.plan) : undefined;
  }

  // ------------------------------------------------------------------------------------------------------------------------------ changing
  private nextPlanId(): string {
    let max = 0;
    const take = (name: string) => {const match = /^p(\d+)(?:\.md)?$/.exec(name); if (match) max = Math.max(max, Number(match[1]));};
    for (const id of this.entries.keys()) take(id);
    try {for (const name of readdirSync(this.dir)) take(name);} catch {}
    return 'p' + (max + 1);
  }
  /**
   * Applies ops for `actor`, atomically, and writes the file. `accept` without evidence is given the evidence the runtime reads from the node's linked work.
   * The Director (and the person) own what they changed: it is not reported back to them later.
   */
  apply(ops: readonly PlanOp[], actor: string, options: {readonly root?: string | undefined} = {}): Promise<PlanApply> {
    const run = this.chain.then(() => this.applyNow(ops, actor, options.root));
    this.chain = run.catch(() => {});
    return run;
  }
  /**
   * What a Director dispatch without a `node` hangs on: one top-level node per task (title and owner) of the open plan, which is created first (titled
   * `planTitle`) when none is open, all in one step of the chain so two dispatches never create two plans.
   */
  attach(items: readonly {title: string; owner: string}[], planTitle: string, root?: string): Promise<PlanAttach> {
    const run = this.chain.then(async (): Promise<PlanAttach> => {
      this.refresh();
      const created = !this.openEntry();
      const nodes = items.map(item => ({title: item.title, owner: item.owner}));
      const result = await this.applyNow([created ? {op: 'create', title: planTitle, nodes} : {op: 'add', nodes}], DIRECTOR_ID, root);
      return result.ok ? {ok: true, planId: result.plan.id, created, nodes: result.touched} : result;
    });
    this.chain = run.catch(() => {});
    return run;
  }
  /** The root of the open plan (`active` or `done`): what a human message joins. Undefined when no plan is open or an old plan has no root. */
  openPlanRoot(): string | undefined {return this.openEntry()?.plan.root;}
  private applyNow(ops: readonly PlanOp[], actor: string, root?: string): Promise<PlanApply> {
    // The board queue is per session, but plan filenames are allocated across the whole project.
    const apply = () => this.applyAndWrite(ops, actor, root);
    return ops.some(op => op.op === 'create') ? withFileLock(join(this.dir, 'allocate'), apply) : apply();
  }
  private async applyAndWrite(ops: readonly PlanOp[], actor: string, root?: string): Promise<PlanApply> {
    this.refresh();
    const entry = this.currentEntry();
    const derived = entry ? this.derive(entry.plan) : undefined;
    const evidence = new Map<string, readonly string[]>();
    if (entry) for (const op of ops) if (op.op === 'accept' && !op.evidence?.length) {
      const node = entry.plan.nodes.find(item => item.id === op.id);
      if (node && this.options.evidence) evidence.set(node.id, await this.options.evidence(node).catch(() => []));
    }
    const byId = new Map((derived?.nodes ?? []).map(node => [node.id, node] as const));
    const result = applyPlanOps(entry?.plan, ops, actor, {now: this.now(), sessionId: this.options.sessionId, planId: () => this.nextPlanId(), ...(root ? {root} : {}),
      ...(this.options.knownOwners ? {knownOwners: this.options.knownOwners()} : {}),
      status: id => byId.get(id)?.status, evidence: id => evidence.get(id), active: id => byId.get(id)?.work.filter(item => item.phase === 'running' || item.phase === 'waiting').map(item => item.id) ?? []});
    if (!result.ok) return result;
    const target: Entry = this.entries.get(result.plan.id) ?? {plan: result.plan, base: result.plan, text: undefined, path: join(this.dir, result.plan.id + '.md')};
    target.plan = result.plan;
    this.entries.set(result.plan.id, target);
    this.changed();
    await this.write(target);
    const next = this.derive(target.plan);
    this.acknowledge(actor, next, result.touched);
    if (result.plan.status === 'abandoned' && ops.some(op => op.op === 'abandon' && op.id === undefined)) this.options.onAbandon?.(result.plan);
    return {ok: true, lines: result.lines, plan: next, touched: result.touched};
  }
  /** The refusal (with its fix) for a dispatch that names a node the open plan does not have, else undefined. */
  check(nodeId: string): string | undefined {
    this.refresh();
    const entry = this.openEntry();
    if (entry?.plan.nodes.some(node => node.id === nodeId)) return undefined;
    return planUnknownLinkNode(nodeId, entry ? entry.plan.nodes.map(node => node.id) : []);
  }
  /** The node of the open plan that `activityId` is linked to (a continuation looks for the node of the activity it continues), else undefined. */
  nodeOfActivity(activityId: string): string | undefined {
    return this.active()?.nodes.find(node => node.links.some(link => link.activityId === activityId))?.id;
  }
  /** Records the work a dispatch started for a node; the node's status follows it from then on. */
  link(nodeId: string, link: PlanLink): void {
    const entry = this.openEntry();
    const node = entry?.plan.nodes.find(item => item.id === nodeId);
    if (!entry || !node) return;
    const token = link.automaJob ?? link.activityId;
    if (node.links.some(existing => (existing.automaJob ?? existing.activityId) === token)) return;
    entry.plan = {...entry.plan, updatedAt: this.now(), nodes: entry.plan.nodes.map(item => item.id === nodeId ? {...item, links: [...item.links, link]} : item)};
    this.changed();
    void this.write(entry);
  }

  // ------------------------------------------------------------------------------------------------------------------------------ what readers know
  private baseline(actor: string, plan: DerivedPlan): Map<string, string> {
    const key = actor + '\0' + plan.id;
    const known = this.seen.get(key);
    if (known) return known;
    const digest = planDigest(plan);
    this.seen.set(key, digest);
    return digest;
  }
  /** The actor wrote these nodes itself: what it changed is not news to it. */
  private acknowledge(actor: string, plan: DerivedPlan, touched: readonly string[]): void {
    const known = this.baseline(actor, plan), now = planDigest(plan);
    for (const id of touched) {const signature = now.get(id); if (signature === undefined) known.delete(id); else known.set(id, signature);}
  }
  /**
   * What others changed in the plans of this session since the Director last looked: one block of changed nodes, or nothing. The text is a
   * proposal; `commit()` with its token records that it reached the model, so building the same request twice tells nothing twice.
   */
  peekChanges(actor: string): {readonly text: string; readonly token: string} | undefined {
    if (!isDirector(actor)) return undefined;
    return this.changes(actor, this.plans());
  }
  private changes(actor: string, plans: readonly DerivedPlan[]) {
    const blocks: string[] = [], pending = new Map<string, Map<string, string>>();
    for (const plan of plans) {
      if (plan.status === 'abandoned') continue;
      const known = this.baseline(actor, plan);
      const lines = planChanges(plan, known);
      if (!lines.length) continue;
      blocks.push([planChangesHeader(plan.id, plan.title), ...lines].join('\n'));
      pending.set(plan.id, planDigest(plan));
    }
    if (!blocks.length) return undefined;
    const text = blocks.join('\n\n'), token = createHash('sha1').update(text).digest('hex').slice(0, 12);
    this.peeked.set(actor + '\0' + token, pending);
    if (this.peeked.size > 16) this.peeked.delete(this.peeked.keys().next().value!);
    return {text, token};
  }
  /** The model has the update `peekChanges()` returned under `token`. */
  commit(actor: string, token: string): void {
    const pending = this.peeked.get(actor + '\0' + token);
    if (!pending) return;
    this.peeked.delete(actor + '\0' + token);
    for (const [planId, digest] of pending) this.seen.set(actor + '\0' + planId, digest);
  }
  /** One node of the open plan, as derived now. */
  node(id: string): DerivedNode | undefined {return this.active()?.nodes.find(node => node.id === id);}
  /** The `Plan context:` block of a dispatch on `nodeId`: its path from the root and its own subtree, nothing else. */
  contextFor(nodeId: string): string | undefined {
    const plan = this.active();
    return plan?.nodes.some(node => node.id === nodeId) ? pathAndSubtree(plan, nodeId) : undefined;
  }
}
