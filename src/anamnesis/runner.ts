/**
 * What one Anamnesis run does: read the session, ask the model once (no tools), and apply the answer.
 * A run changes nothing until the model has answered, so an aborted run leaves memory and watermarks as they were.
 */
import {promisify} from 'node:util';
import {execFile as execFileCb} from 'node:child_process';
import type {CacheClock} from '../context/cache-clock.js';
import type {Journal} from '../store/journal.js';
import type {ModelRequest, ModelTurn} from '../runtime/messages.js';
import type {MemoryRecord, MemorySnapshot, MemoryStore} from './memory.js';
import type {ResolvedModel} from './model.js';
import {applyOperations, dreamDetail, dreamStage, parseDreamAnswer, type UnsavedRecord} from './operations.js';
import {harvestMessage, harvestRequest, memoryChanges, parseHarvestAnswer, recapTitle, type HarvestParts, type HarvestSource, type MemoryChange} from './harvest.js';
import {DIRECTOR_ID} from '../runtime/director-id.js';
import type {CliffPlan} from '../context/manager.js';
import {SKILL_ACTORS, skillsDetail, type SkillResult, type SkillStore} from './skills.js';
import {DREAM_MAX_TOKENS, DREAM_SYSTEM_PROMPT, RECAP_MAX_TOKENS, RECAP_SYSTEM_PROMPT, RECORD_CONTENT_CAP} from './prompts.js';
import type {AnamnesisDriver, RunContext, RunKind, RunOutcome} from './service.js';
import {DREAM_TRANSCRIPT_CAP, RECAP_TRANSCRIPT_CAP, buildTranscript, hasNewMaterial, marksOf, writtenPathsSince, type OwnerEntries} from './transcript.js';
import type {WatermarkStore} from './watermark.js';

const execFile = promisify(execFileCb);

/**
 * How many reviews in a row may leave a memory write unsaved before the dream mark moves anyway: the material is offered again this often (so a
 * failure can be reviewed again) but never holds the mark forever; the card says when it gives up.
 */
export const MAX_HELD_REVIEWS = 2;
/**
 * An answer whose stream did not end normally (`length`: the output limit; `other`: a failed or cut stream) may be cut inside any block, so nothing of
 * it is applied and no mark moves: the material is reviewed again, exactly like an unreadable answer.
 */
function ensureEnded(turn: ModelTurn, what: string): void {
  if (turn.stop === 'length' || turn.stop === 'other')
    throw new Error('Anamnesis received an incomplete ' + what + ' answer (' + (turn.stop === 'length' ? 'output limit reached' : 'the stream did not end normally') + '); nothing was applied and this part of the session will be reviewed again.');
}

/** Branch and the first uncommitted files, in a few lines; never throws. */
export async function getGitStatus(cwd: string): Promise<string> {
  try {
    const {stdout: branch} = await execFile('git', ['branch', '--show-current'], {cwd, timeout: 5000}).catch(() => ({stdout: ''}));
    const {stdout: status} = await execFile('git', ['status', '--porcelain'], {cwd, timeout: 5000}).catch(() => ({stdout: ''}));
    const branchName = branch.trim() || 'detached';
    const lines = status.trim().split('\n').filter(Boolean);
    if (lines.length === 0) return `Branch ${branchName} (clean working tree)`;
    return `Branch ${branchName} (${lines.length} uncommitted changes):\n${lines.slice(0, 10).map(l => '  ' + l).join('\n')}${lines.length > 10 ? `\n  ... and ${lines.length - 10} more` : ''}`;
  } catch {
    return 'Git status unavailable';
  }
}

export interface RunnerDeps {
  sessionId: string;
  cwd: string;
  journal: Pick<Journal, 'load'>;
  /** Every owner with a journal in this session: the actor catalog plus the owners of the session's tasks. */
  owners(): Promise<readonly string[]>;
  memory: MemoryStore;
  /** `hold` counts reviews that left a write unsaved; without it such a review never moves the dream mark. */
  watermarks: Pick<WatermarkStore, 'marks' | 'merge' | 'save'> & Partial<Pick<WatermarkStore, 'hold' | 'held'>>;
  /** Resolved for each run, so a model chosen later is used at once. Throws the "no usable model" error. */
  model(): Promise<ResolvedModel>;
  /** Records the usage of one request under the owner `anamnesis`. */
  charge(usage: ModelTurn['usage'], identity: string): Promise<void> | void;
  cacheClock?: CacheClock;
  /** Records the usage of one harvest fork on the meter of the actor that was harvested (category `harvest`). */
  chargeHarvest?(usage: ModelTurn['usage'], identity: string, ownerId: string): Promise<void> | void;
  /** Skill operations of a harvest; without it the skills part is never asked for. */
  skills?: SkillStore;
  /** Stores the overview a harvest wrote as a pending fold of the actor's context (`context/manager.ts:ContextManager.stageFold()`); undefined when it cannot be used. */
  stageFold?(ownerId: string, plan: CliffPlan, text: string, request: ModelRequest, touchedAt: number): Promise<{before: number; after: number; window: number} | undefined>;
  /** Keeps the thought a harvest left for the actor's next request; undefined clears an undelivered one (`self-note.ts:SelfNotes.set()`). */
  keepNote?(ownerId: string, text: string | undefined): Promise<void>;
  gitStatus?(cwd: string): Promise<string>;
  /** `YYYY-MM-DD` of today. */
  today?(): string;
}

export const recapMessage = (git: string, transcript: string) => 'Working tree:\n' + git + '\n\nConversation:\n' + transcript;
const recordBlock = (record: MemoryRecord) => '## ' + record.scope + '/' + record.name + ' (' + record.type + ')\n' + record.description + '\n' + record.content.slice(0, RECORD_CONTENT_CAP);
export const dreamMessage = (today: string, records: readonly MemoryRecord[], transcript: string) =>
  'Today: ' + today + '\n\nCurrent memory records:\n' + (records.length ? records.map(recordBlock).join('\n\n') : '(none)') + '\n\nUnreviewed transcript:\n' + transcript;
/** First line of a recap is the one-sentence summary (the card title); the rest is the card body. */
export function splitRecap(text: string, title = recapTitle(text)): {stage: string; detail: string; title?: string} {
  const lines = text.replace(/<title>[\s\S]*?<\/title>/gi, '').trim().split(/\r?\n/).filter(line => !/^\s*<title>/i.test(line));
  const first = lines.findIndex(line => line.trim());
  if (first < 0) return {stage: '', detail: ''};
  return {...(title ? {title} : {}), stage: lines[first]!.trim().slice(0, 160), detail: lines.slice(first + 1).join('\n').trim().replace(/\n+(?=(?:Done|Open|Next):)/g, '\n\n')};
}

export class AnamnesisRunner implements AnamnesisDriver {
  constructor(private readonly deps: RunnerDeps) {}
  private async load(): Promise<OwnerEntries[]> {
    const ids = [...new Set(await this.deps.owners())];
    return Promise.all(ids.map(async ownerId => ({ownerId, entries: await this.deps.journal.load(this.deps.sessionId, ownerId)})));
  }
  async material(kind: RunKind): Promise<boolean> {
    return hasNewMaterial(await this.load(), await this.deps.watermarks.marks(kind));
  }
  run(context: RunContext): Promise<RunOutcome> {
    if (context.harvest) return this.harvest(context, context.harvest);
    return context.kind === 'recap' ? this.recap(context) : this.dream(context);
  }
  /**
   * The parts a harvest of one actor asks for now: each enabled part with something new to cover. The Director: recap against every journal beyond the
   * recap marks, memory and skills against its own journal beyond its dream mark. A companion: memory and skills only, against its own journal.
   * Skills follow the memory switch. Nothing true means nothing to harvest.
   */
  async harvestParts(enabled: HarvestParts, ownerId: string = DIRECTOR_ID): Promise<HarvestParts> {
    const owners = await this.load(), own = owners.filter(owner => owner.ownerId === ownerId);
    const fresh = enabled.memory && hasNewMaterial(own, await this.deps.watermarks.marks('dream'));
    return {recap: ownerId === DIRECTOR_ID && enabled.recap && hasNewMaterial(owners, await this.deps.watermarks.marks('recap')), memory: fresh, skills: fresh && Boolean(this.deps.skills)};
  }
  /** Effects of harvests of different actors never interleave: each applies its answer in turn. */
  private applying: Promise<unknown> = Promise.resolve();
  private serially<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.applying.then(work, work);
    this.applying = turn.catch(() => {});
    return turn;
  }
  /**
   * Forks one actor's last request (`harvest.ts:harvestRequest()`), reads the recap, the memory operations and the skill operations out of the one answer
   * and applies them (in turn with other harvests) only after it arrived: an abort or an unreadable answer leaves memory, skills and the watermarks alone.
   * Tool calls are never run. Each actor's harvest moves only that actor's dream mark.
   */
  private async harvest(context: RunContext, source: HarvestSource): Promise<RunOutcome> {
    const {parts} = source, ownerId = source.owner ?? DIRECTOR_ID, ownerName = source.ownerName ?? ownerId, owners = await this.load();
    const own = owners.filter(owner => owner.ownerId === ownerId);
    const retry = parts.memory ? await this.retryWindow(own) : undefined;
    const snapshot = parts.memory ? await this.deps.memory.snapshot() : undefined;
    const records = snapshot?.records ?? [];
    const git = parts.recap ? await (this.deps.gitStatus ?? getGitStatus)(this.deps.cwd) : '';
    const today = this.deps.today?.() ?? new Date().toISOString().slice(0, 10);
    const review = parts.skills && this.deps.skills ? await this.deps.skills.reviewFor(SKILL_ACTORS.includes(ownerId as never) ? ownerId : 'public') : undefined;
    const skills = review?.text ?? '';
    const compaction = parts.compaction && source.fold ? source.fold.scope + (source.fold.contract ? '\n\nRole memory focus (guidance for the overview):\n' + source.fold.contract : '') : '';
    context.signal.throwIfAborted();
    const touchedAt = Date.now();
    this.deps.cacheClock?.refresh({sessionId: this.deps.sessionId, ownerId}, touchedAt);
    const turn = await source.provider.respond(harvestRequest(source, harvestMessage(parts, {today, git, records, recordCap: RECORD_CONTENT_CAP, skills, compaction})), () => {}, context.signal);
    await this.deps.chargeHarvest?.(turn.usage, source.model, ownerId);
    ensureEnded(turn, 'harvest');
    const answer = parseHarvestAnswer(turn.message.text, parts);
    if (!answer) throw new Error('Anamnesis could not read the harvest answer; this part of the session will be reviewed again.');
    return this.serially(async () => {
      // Waiting for the turn is still abortable; once the effects begin the run finishes without yielding, so a harvest never half-applies.
      context.signal.throwIfAborted();
      const note = answer.recap ? splitRecap(answer.recap, answer.title) : undefined;
      let changes: MemoryChange[] = [], dream: Awaited<ReturnType<typeof applyOperations>> | undefined, learned: SkillResult | undefined;
      const learning = {via: 'harvest' as const, sessionId: this.deps.sessionId, actor: ownerId,
        ...(source.activityId ? {activityId: source.activityId} : {})};
      if (answer.memory && snapshot) {
        const writtenPaths = answer.memory.length ? writtenPathsSince(own, await this.deps.watermarks.marks('dream')) : [];
        dream = await applyOperations(this.deps.memory, answer.memory, undefined, {source: learning, learnedBy: ownerId, today, snapshot, writtenPaths, retry: retry?.targets});
        if (dream.saved.length || dream.deleted.length) changes = memoryChanges(records, await this.deps.memory.list(), dream);
      }
      if (!retry && review && answer.skills && this.deps.skills) learned = await this.deps.skills.apply(answer.skills, ownerId, this.deps.sessionId, review, source.activityId);
      // The overview is only staged here: it becomes the actor's view at its next real request, and only if the cache expired by then.
      let fold: {before: number; after: number; window: number} | undefined;
      if (answer.compaction && source.fold) {try {fold = await this.deps.stageFold?.(ownerId, source.fold, answer.compaction, source.request, touchedAt);} catch {fold = undefined;}}
      // A note that cannot be saved is lost, never a failed harvest.
      if (parts.memory) await this.deps.keepNote?.(ownerId, answer.note).catch(() => {});
      if (note?.stage) await this.deps.watermarks.save('recap', marksOf(owners));
      // A missing skills block is an empty one; an unreadable memory block leaves the material to be reviewed again.
      const covered = answer.memory !== undefined || (!parts.memory && answer.skills !== undefined);
      const unsaved = dream?.unsaved ?? [], conflicts = dream?.conflicts ?? [];
      const coverage = covered ? await this.cover(retry?.marks ?? marksOf(own), unsaved, snapshot, true) : '';
      const skillChanges = learned?.changes ?? [];
      const report = {at: Date.now(), recap: Boolean(note?.stage), changes, owner: ownerId, ownerName, skills: skillChanges, ...(fold ? {fold} : {}),
        ...(unsaved.length ? {unsaved} : {}), ...(conflicts.length ? {conflicts} : {})};
      const percent = (tokens: number, window: number) => Math.round(tokens / window * 100) + '%';
      const folded = fold ? 'Context compaction staged (' + percent(fold.before, fold.window) + ' to ' + percent(fold.after, fold.window) + ' of the window). It applies at the next request only if the prompt cache has expired by then; otherwise it is dropped.' : '';
      const detail = [note?.detail, dream ? dreamDetail(dream) : '', coverage, learned ? skillsDetail(learned) : '', answer.note && this.deps.keepNote ? 'Note for the next request: ' + answer.note : '', folded].filter(Boolean).join('\n\n');
      if (note?.stage) return {...note, detail, harvest: report};
      const memoryStage = dream ? dreamStage(dream) : 'Nothing new to remember';
      const learnedText = skillChanges.length ? 'learned ' + skillChanges.length + (skillChanges.length === 1 ? ' skill' : ' skills') : '';
      const stage = !learnedText ? memoryStage : memoryStage === 'Nothing new to remember' ? learnedText[0]!.toUpperCase() + learnedText.slice(1) : memoryStage + ', ' + learnedText;
      return {stage, detail, empty: !changes.length && !skillChanges.length && !(learned?.refused.length) && !fold && !unsaved.length && !conflicts.length, harvest: report};
    });
  }
  /**
   * Moves the dream mark (`move`) unless a write of this review did not land: then the mark stays, so the same material is offered to the next review,
   * at most `MAX_HELD_REVIEWS` times in a row; after that it moves anyway. Returns the card line about it ('' when everything landed).
   */
  private async cover(marks: Record<string, number>, unsaved: readonly UnsavedRecord[], snapshot: MemorySnapshot | undefined, merge = false): Promise<string> {
    const move = () => merge ? this.deps.watermarks.merge('dream', marks) : this.deps.watermarks.save('dream', marks);
    if (!unsaved.length) {await move(); return '';}
    const targets = Object.fromEntries(unsaved.map(({op, scope, name}) => {
      const file = snapshot?.records.find(r => r.scope === scope && r.name === name)?.filePath;
      return [op + ':' + scope + '/' + name, file ? snapshot?.revisions.get(file) ?? null : null];
    }));
    const count = this.deps.watermarks.hold ? await this.deps.watermarks.hold(marks, targets) : 1;
    if (count <= MAX_HELD_REVIEWS) return 'This part of the session stays unreviewed and is offered to the next review again.';
    await move();
    return 'Still not saved after ' + count + ' reviews of this part of the session; it is not offered again.';
  }
  /** One plain request: the system prompt, one user message, no tools. Thinking stays off unless the chosen model carries an effort of its own. */
  private async ask(kind: RunKind, system: string, text: string, maxTokens: number, signal: AbortSignal): Promise<string> {
    const model = await this.deps.model();
    signal.throwIfAborted();
    const turn = await model.respond.respond({system, messages: [{role: 'user', text}], tools: [], maxTokens, ...(model.effort ? {} : {thinking: false as const})}, () => {}, signal);
    await this.deps.charge(turn.usage, model.identity);
    ensureEnded(turn, kind);
    return turn.message.text;
  }
  private async recap(context: RunContext): Promise<RunOutcome> {
    const owners = await this.load();
    context.signal.throwIfAborted();
    const transcript = buildTranscript(owners, {}, RECAP_TRANSCRIPT_CAP);
    if (!transcript) return {stage: 'Nothing to recap yet', detail: ''};
    const git = await (this.deps.gitStatus ?? getGitStatus)(this.deps.cwd);
    context.signal.throwIfAborted();
    const note = splitRecap(await this.ask('recap', RECAP_SYSTEM_PROMPT, recapMessage(git, transcript), RECAP_MAX_TOKENS, context.signal));
    context.signal.throwIfAborted();
    if (!note.stage) throw new Error('Anamnesis received an empty note.');
    await this.deps.watermarks.save('recap', marksOf(owners));
    return note;
  }
  // A retry covers only previously reviewed material. Leave later input and other owners for their own review.
  private async retryWindow(owners: readonly OwnerEntries[]) {
    const held = await this.deps.watermarks.held?.(owners.map(o => o.ownerId));
    if (!held?.length) return;
    const marks = Object.fromEntries(held.map(({owner, through}) => [owner, through]));
    return {marks, targets: new Map(held.flatMap(({targets}) => Object.entries(targets)))};
  }
  private async dream(context: RunContext): Promise<RunOutcome> {
    let owners = await this.load();
    const retry = await this.retryWindow(owners);
    if (retry) owners = owners.filter(o => Object.hasOwn(retry.marks, o.ownerId))
      .map(o => ({...o, entries: o.entries.slice(0, retry.marks[o.ownerId])}));
    const from = await this.deps.watermarks.marks('dream');
    const transcript = buildTranscript(owners, from, DREAM_TRANSCRIPT_CAP);
    context.signal.throwIfAborted();
    if (!transcript) {
      await this.deps.watermarks.merge('dream', marksOf(owners));
      return {stage: dreamStage({saved: [], deleted: []}), detail: '', empty: true};
    }
    const snapshot = await this.deps.memory.snapshot();
    const today = this.deps.today?.() ?? new Date().toISOString().slice(0, 10);
    const operations = parseDreamAnswer(await this.ask('dream', DREAM_SYSTEM_PROMPT, dreamMessage(today, snapshot.records, transcript), DREAM_MAX_TOKENS, context.signal));
    if (!operations) throw new Error('Anamnesis could not read the dream answer; this part of the session will be reviewed again.');
    // The model has answered: from here the run finishes without yielding to an abort, so a dream never half-applies.
    context.signal.throwIfAborted();
    const result = await applyOperations(this.deps.memory, operations, undefined,
      {source: {via: 'dream', sessionId: this.deps.sessionId, actor: 'anamnesis'}, learnedBy: 'anamnesis', today, snapshot, writtenPaths: writtenPathsSince(owners, from), retry: retry?.targets});
    const coverage = await this.cover(marksOf(owners), result.unsaved ?? [], snapshot, Boolean(retry));
    return {stage: dreamStage(result), detail: [dreamDetail(result), coverage].filter(Boolean).join('\n\n'),
      empty: !result.saved.length && !result.deleted.length && !result.unsaved?.length && !result.conflicts?.length};
  }
}
