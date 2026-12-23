/**
 * `/anamnesis`: tabbed review page for what Anamnesis learned (Memory records and learned Skills as rounded-corner cards with unread state,
 * external-editor editing with store reload, delete/archive with confirmation, and user-initiated promote/demote), plus a Controls tab for
 * manual recap/dream, model selection and auto-harvest switches. `/anamnesis recap|dream` still starts a run directly.
 */
import type {AnamnesisApi} from '../app/anamnesis.js';
import type {Receipt} from '../app/state.js';
import type {MemoryScope} from '../anamnesis/memory.js';
import {memoryReadKey, skillReadKey} from '../anamnesis/read-state.js';
import {detectEffortLevels} from '../config/model-grouping.js';
import {modelLabel} from '../config/model-preferences.js';
import type {ModelPool} from '../providers/model-pool.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {AnamnesisControlId, AnamnesisControlRow, AnamnesisData, AnamnesisTabId} from '../runtime/anamnesis-view.js';
import type {PickerItem} from '../runtime/command-surface.js';
import {openInEditor} from './editor.js';
import {INHERIT_CHOICE, MARKS_HINT, bindingChoices, type ChoiceModel} from './model-choices.js';
import type {AnamnesisActions, CommandSurfaces} from './surfaces.js';

export const ANAMNESIS_USAGE = 'Usage: /anamnesis [recap|dream]';
export const RUN_RECEIPTS = {recap: 'Anamnesis is writing a recap.', dream: 'Anamnesis is reviewing the session.'} as const;
export const NO_RECORDS_TEXT = 'No records yet. Anamnesis saves them when a prompt cache is about to expire, and you can ask any actor to remember something.';
export const FOLLOW_LOGOX_LABEL = 'Follow Logox (default)';
type Kind = keyof typeof RUN_RECEIPTS;

export interface AnamnesisPageDeps {
  surfaces: CommandSurfaces;
  anamnesis: AnamnesisApi;
  registry: Pick<ProviderRegistry, 'names' | 'modelCatalog'>;
  /** `marks` is optional so a test double without a mark store still works; the real pool always has one. */
  modelPool: Pick<ModelPool, 'snapshot'> & {readonly marks?: ModelPool['marks'] | undefined};
  receipt: Receipt;
  /** Optional editor override (tests); defaults to `openInEditor` from `src/commands/editor.ts`. */
  editFile?: (path: string) => Promise<{readonly ok: boolean; readonly message: string}>;
  env?: NodeJS.ProcessEnv;
}

export interface OpenAnamnesisOptions {
  readonly tab?: AnamnesisTabId;
  readonly open?: string;
  readonly filterItems?: readonly string[];
  readonly notice?: string;
  readonly control?: AnamnesisControlId;
}

export function createAnamnesisCommand(deps: AnamnesisPageDeps) {
  const {surfaces, anamnesis, registry, modelPool, receipt} = deps;
  const editFile = deps.editFile ?? (path => openInEditor(path, deps.env ? {env: deps.env} : {}));

  const openPicker = async (...args: Parameters<CommandSurfaces['openPicker']>) => {
    if (surfaces.getSnapshot()) surfaces.close();
    await surfaces.openPicker(...args);
  };
  const start = (kind: Kind, source?: string): void => {
    anamnesis.runNow(kind);
    receipt(RUN_RECEIPTS[kind], 'status', undefined, source);
  };
  const modelValue = (): {text: string; warning: boolean} => {
    const model = anamnesis.anamnesisModel(), shown = model.provider + ' / ' + modelLabel(model.model, model.effort);
    if (model.inherited) return {text: 'Follows Logox (' + shown + ')', warning: false};
    return registry.names().includes(model.provider) ? {text: shown, warning: false} : {text: shown + ' · unavailable', warning: true};
  };

  const buildData = async (options?: OpenAnamnesisOptions): Promise<AnamnesisData> => {
    const [overview, memories, learnedSkills, useCounts, seen] = await Promise.all([
      anamnesis.overview(),
      anamnesis.memories(),
      anamnesis.learnedSkills(),
      anamnesis.skillUseCounts(),
      anamnesis.readSet(),
    ]);
    const settings = anamnesis.settings(), running = anamnesis.running() !== undefined, model = modelValue();
    const controls: AnamnesisControlRow[] = [
      {id: 'recap', label: 'Recap now', value: running ? 'Running…' : 'Write a note on where the work stands'},
      {id: 'dream', label: 'Dream now', value: running ? 'Running…' : 'Review the session and update memory'},
      {id: 'model', label: 'Model', value: model.text, ...(model.warning ? {warning: true} : {})},
      {id: 'auto-recap', label: 'Recap when the cache expires', value: settings.recap ? 'On' : 'Off'},
      {id: 'auto-dream', label: 'Dream when the cache expires', value: settings.dream ? 'On' : 'Off'},
    ];
    return {
      overview,
      memories: memories.map(record => ({
        id: record.scope + '/' + record.name,
        name: record.name,
        scope: record.scope,
        type: record.type,
        description: record.description,
        content: record.content,
        filePath: record.filePath ?? '',
        ...(record.learnedBy ? {actor: record.learnedBy} : {}),
        ...(record.learnedAt ? {learnedAt: record.learnedAt} : {}),
        unread: !seen.has(memoryReadKey(record.scope, record.name)),
      })),
      skills: learnedSkills.map(skill => ({
        id: skill.name,
        name: skill.name,
        scope: skill.scope,
        actor: skill.actor,
        ...(skill.category ? {category: skill.category} : {}),
        description: skill.description,
        body: skill.body,
        filePath: skill.path,
        ...(skill.learnedAt ? {learnedAt: skill.learnedAt} : {}),
        ...(skill.learnedBy ? {learnedBy: skill.learnedBy} : {}),
        uses: (skill.scope === 'project' ? useCounts.project[skill.name] : useCounts.user[skill.name]) ?? 0,
        unread: !seen.has(skillReadKey(skill.name)),
      })),
      controls,
      ...(options?.tab ? {initialTab: options.tab} : {}),
      ...(options?.open ? {initialOpen: options.open} : {}),
      ...(options?.filterItems?.length ? {initialFilterItems: options.filterItems} : {}),
      ...(options?.notice ? {initialNotice: options.notice} : {}),
      ...(options?.control ? {initialControl: options.control} : {}),
    };
  };

  const openModel = async (): Promise<void> => {
    const current = anamnesis.anamnesisModel();
    const marks = modelPool.marks;
    const choices = bindingChoices(current.inherited ? undefined : {provider: current.provider, model: current.model, ...(current.effort ? {effort: current.effort} : {})}, marks);
    const poolModels = modelPool.snapshot();
    const list = (models: readonly ChoiceModel[]): PickerItem[] => choices.items(models).map(item => item.id === INHERIT_CHOICE ? {...item, label: FOLLOW_LOGOX_LABEL} : item);
    await openPicker({title: 'Select Model for Anamnesis', description: 'Confirm to apply to Anamnesis only; Esc to go back · ' + MARKS_HINT, current: choices.current,
      ...(poolModels.length ? {items: list(poolModels)} : {})},
    async signal => {
      let models: readonly ChoiceModel[] = poolModels, warning: string | undefined;
      if (!models.length) {
        const result = await registry.modelCatalog(signal);
        warning = result.issues.join('; ');
        models = result.models.map(model => ({provider: model.provider, id: model.id, thinkingLevels: [...detectEffortLevels(model.id, model.provider)]}));
      }
      return {items: list(models), ...(warning ? {warning} : {})};
    }, async (choice, effort) => {
      const binding = choices.resolve(choice, effort);
      if (binding === null) throw new Error('Invalid model selection');
      await anamnesis.setAnamnesisModel(binding ? {provider: binding.provider, model: binding.model, ...(binding.effort ? {effort: binding.effort} : {})} : undefined);
      receipt(binding ? 'Anamnesis model saved.' : 'Anamnesis follows Logox.', 'status');
      await openPage({tab: 'controls', control: 'model'});
      return {};
    }, undefined, () => openPage({tab: 'controls', control: 'model'}), marks?.pickerMarks());
  };

  const actions: AnamnesisActions = {
    revision: target => anamnesis.revision(target),
    async restoreRevision(target, token) {
      const result = await anamnesis.restoreRevision(target, token);
      if (!result.ok) return result;
      try {return {...result, data: await buildData()};}
      catch {return {ok: true, message: result.message + ' Reopen Anamnesis to refresh.'};}
    },
    async markRead(kind, id) {
      await anamnesis.markRead(kind, id);
      return {ok: true, data: await buildData()};
    },
    async edit(kind, id) {
      if (kind === 'memory') {
        const record = (await anamnesis.memories()).find(item => item.scope + '/' + item.name === id);
        if (!record?.filePath) return {ok: false, message: id + ' no longer exists.', data: await buildData()};
        const opened = await editFile(record.filePath);
        if (opened.ok) await anamnesis.reloadMemory();
        return {ok: opened.ok, message: opened.message, data: await buildData()};
      }
      const skill = (await anamnesis.learnedSkills()).find(item => item.name === id);
      if (!skill) return {ok: false, message: id + ' no longer exists.', data: await buildData()};
      const opened = await editFile(skill.path);
      if (opened.ok) await anamnesis.reloadSkills();
      return {ok: opened.ok, message: opened.message, data: await buildData()};
    },
    async remove(kind, id) {
      if (kind === 'memory') {
        const slash = id.indexOf('/');
        if (slash <= 0) return {ok: false, message: 'Invalid memory record: ' + id};
        const scope = id.slice(0, slash) as MemoryScope, name = id.slice(slash + 1);
        if (!await anamnesis.forget(scope, name)) return {ok: false, message: id + ' no longer exists.', data: await buildData()};
        await anamnesis.reloadMemory();
        receipt('Deleted ' + id + '.', 'status');
        return {ok: true, message: 'Deleted ' + id + '.', data: await buildData()};
      }
      const skill = (await anamnesis.learnedSkills()).find(item => item.name === id);
      if (!skill) return {ok: false, message: id + ' no longer exists.', data: await buildData()};
      await anamnesis.archiveSkill(skill.name, skill.path);
      receipt('Archived skill ' + skill.name + '.', 'status');
      return {ok: true, message: 'Archived skill ' + skill.name + '. Restore from /skills.', data: await buildData()};
    },
    async promote(kind, id) {
      if (kind === 'memory') {
        const record = (await anamnesis.memories()).find(item => item.scope + '/' + item.name === id);
        if (!record) return {ok: false, message: id + ' no longer exists.', data: await buildData()};
        const outcome = record.scope === 'project' ? await anamnesis.promoteMemory(record.name) : await anamnesis.demoteMemory(record.name);
        return {ok: outcome.ok, message: outcome.message, data: await buildData()};
      }
      const skill = (await anamnesis.learnedSkills()).find(item => item.name === id);
      if (!skill) return {ok: false, message: id + ' no longer exists.', data: await buildData()};
      const outcome = skill.scope === 'project' ? await anamnesis.promoteSkill(skill.name) : await anamnesis.demoteSkill(skill.name);
      return {ok: outcome.ok, message: outcome.message, data: await buildData()};
    },
    async control(id) {
      if (id === 'recap' || id === 'dream') {
        try {anamnesis.runNow(id);}
        catch (error) {return {ok: false, close: true, message: error instanceof Error ? error.message : String(error)};}
        return {ok: true, close: true, message: RUN_RECEIPTS[id]};
      }
      if (id === 'model') {
        await openModel();
        return {ok: true};
      }
      const kind: Kind = id === 'auto-recap' ? 'recap' : 'dream';
      await anamnesis.setAuto(kind, !anamnesis.settings()[kind]);
      return {ok: true, data: await buildData()};
    },
  };

  const openPage = async (options?: OpenAnamnesisOptions): Promise<void> => {
    // Opening a specific item directly marks it read at once.
    if (options?.open && (options.tab === 'memory' || options.tab === 'skills')) {
      const kind = options.tab === 'memory' ? 'memory' : 'skill';
      if (kind === 'memory') {
        const match = (await anamnesis.memories()).find(item => item.scope + '/' + item.name === options.open || item.name === options.open);
        if (match) await anamnesis.markRead('memory', match.scope + '/' + match.name);
      } else {
        const target = options.open.toLowerCase();
        const match = (await anamnesis.learnedSkills()).find(item => item.name === target);
        if (match) await anamnesis.markRead('skill', match.name);
      }
    }
    const data = await buildData(options);
    if (surfaces.getSnapshot()) surfaces.close();
    surfaces.openAnamnesis(data, actions);
  };

  /**
   * Routes an `open-anamnesis` action (harvest notice or timeline harvest card):
   * - 1 item: opens the tab with cursor on that item and its full text open (marks read); if deleted since, opens the tab with a short status line.
   * - >1 items: opens the tab filtered to the harvest's existing items, cursor on the first; notes any items deleted since.
   */
  const openFromItems = async (tab: 'memory' | 'skills', items: readonly string[]): Promise<void> => {
    if (!items.length) {await openPage({tab}); return;}
    if (tab === 'memory') {
      const live = await anamnesis.memories();
      const resolve = (raw: string) => live.find(item => item.scope + '/' + item.name === raw || item.name === raw);
      if (items.length === 1) {
        const match = resolve(items[0]!);
        if (!match) {await openPage({tab, notice: items[0]! + ' no longer exists.'}); return;}
        await openPage({tab, open: match.scope + '/' + match.name});
        return;
      }
      const existing: string[] = [], missing: string[] = [];
      for (const raw of items) {
        const match = resolve(raw);
        if (match) existing.push(match.scope + '/' + match.name);
        else missing.push(raw);
      }
      const notice = missing.length === 1 ? missing[0]! + ' no longer exists.'
        : missing.length > 1 ? missing.length + ' memories from this harvest no longer exist.' : undefined;
      if (!existing.length) {await openPage({tab, ...(notice ? {notice} : {})}); return;}
      await openPage({tab, filterItems: existing, ...(notice ? {notice} : {})});
      return;
    }
    const live = await anamnesis.learnedSkills();
    const resolve = (raw: string) => live.find(item => item.name === raw.toLowerCase());
    if (items.length === 1) {
      const match = resolve(items[0]!);
      if (!match) {await openPage({tab, notice: items[0]! + ' no longer exists.'}); return;}
      await openPage({tab, open: match.name});
      return;
    }
    const existing: string[] = [], missing: string[] = [];
    for (const raw of items) {
      const match = resolve(raw);
      if (match) existing.push(match.name);
      else missing.push(raw);
    }
    const notice = missing.length === 1 ? missing[0]! + ' no longer exists.'
      : missing.length > 1 ? missing.length + ' skills from this harvest no longer exist.' : undefined;
    if (!existing.length) {await openPage({tab, ...(notice ? {notice} : {})}); return;}
    await openPage({tab, filterItems: existing, ...(notice ? {notice} : {})});
  };

  surfaces.anamnesisOpener = async target => {
    if (!target.edit || target.items.length !== 1) return openFromItems(target.tab, target.items);
    // Resolve the current file through the same store and editor as the page's Edit command.
    const result = await actions.edit(target.tab === 'memory' ? 'memory' : 'skill', target.items[0]!);
    if (!result.ok) throw new Error(result.message ?? 'Could not open this item.');
  };

  return {
    /** `/anamnesis` opens the tabbed page; `/anamnesis recap|dream` runs now; `/anamnesis memory|skills [id]` opens that tab/item. */
    async command(argument: string, source?: string): Promise<void> {
      const trimmed = argument.trim();
      if (!trimmed) {await openPage(); return;}
      const parts = trimmed.split(/\s+/);
      const head = parts[0]!.toLowerCase();
      if ((head === 'recap' || head === 'dream') && parts.length === 1) {start(head, source); return;}
      if ((head === 'memory' || head === 'skills') && parts.length <= 2) {
        if (parts[1]) await openFromItems(head, [parts[1]]);
        else await openPage({tab: head});
        return;
      }
      if ((head === 'overview' || head === 'controls') && parts.length === 1) {await openPage({tab: head}); return;}
      throw new Error(ANAMNESIS_USAGE);
    },
    openPage,
    openFromItems,
    /** The model picker alone (`/model anamnesis`); Esc goes back to the Anamnesis Controls tab. */
    openModel,
  };
}
export type AnamnesisCommand = ReturnType<typeof createAnamnesisCommand>;
