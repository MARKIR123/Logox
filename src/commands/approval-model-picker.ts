/**
 * `/model approval`: binds the model that reviews risky actions in `auto` mode (`APPROVAL_MODEL_KEY`) with the model list every dedicated-model picker shows.
 * Approval runs with thinking off, so no row offers an effort; the first row clears the binding (the session model reviews).
 */
import type {Receipt} from '../app/state.js';
import {detectEffortLevels} from '../config/model-grouping.js';
import type {ModelPool} from '../providers/model-pool.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {PickerItem} from '../runtime/command-surface.js';
import type {Tools} from '../tools/tools.js';
import {APPROVAL_MODEL_KEY} from '../tools/tool-models.js';
import {INHERIT_CHOICE, MARKS_HINT, bindingChoices, type ChoiceModel} from './model-choices.js';
import type {CommandSurfaces} from './surfaces.js';

export interface ApprovalPickerDeps {
  tools: Tools; modelPool: ModelPool; registry: ProviderRegistry; surfaces: CommandSurfaces; signal: AbortSignal; receipt: Receipt;
  /** Resolves and validates a typed model name (throws for an unknown one). */
  bind(text: string): {provider: string; model: string};
}

export function createApprovalPicker(deps: ApprovalPickerDeps) {
  const {tools, modelPool, registry, surfaces, signal, receipt} = deps;
  const said = (bound: {provider: string; model: string} | undefined) => 'Approval model set to' + (bound ? ': ' + bound.provider + '/' + bound.model : ' the session model');
  const save = async (bound: {provider: string; model: string} | undefined, source?: string) => {
    await tools.modelStorage.save(APPROVAL_MODEL_KEY, bound, signal);
    receipt(said(bound), 'status', undefined, source);
  };
  const open = async (): Promise<void> => {
      const marks = modelPool.marks, choices = bindingChoices(tools.modelStorage.get(APPROVAL_MODEL_KEY), marks);
      modelPool.loadCacheSync();
      const poolModels = modelPool.snapshot();
      const list = (models: readonly ChoiceModel[]): PickerItem[] => choices.items(models).map(item => item.id === INHERIT_CHOICE
        ? {...item, label: 'Use session model', description: 'Default'} : {...item, effort: undefined, effortLevels: undefined});
      if (surfaces.getSnapshot()) surfaces.close();
      await surfaces.openPicker({
        title: 'Select Approval Model',
        description: 'Reviews risky actions in auto mode, thinking off; Esc to go back · ' + MARKS_HINT,
        current: choices.current,
        ...(poolModels.length > 0 ? {items: list(poolModels)} : {}),
      }, async pickerSignal => {
        let models: readonly ChoiceModel[] = poolModels, warning: string | undefined;
        if (!models.length) {
          const result = await registry.modelCatalog(pickerSignal);
          warning = result.issues.join('; ');
          models = result.models.map(m => ({provider: m.provider, id: m.id, thinkingLevels: [...detectEffortLevels(m.id, m.provider)]}));
        }
        return {items: list(models), ...(warning ? {warning} : {})};
      }, async choice => {
        const chosen = choices.resolve(choice, undefined);
        if (chosen === null) throw new Error('Invalid model selection');
        await save(chosen ? {provider: chosen.provider, model: chosen.model} : undefined);
        return {};
      }, undefined, undefined, marks.pickerMarks());
  };
  return {
    open,
    /** `/model approval [<model>|session]`: no argument opens the picker. */
    command: async (text: string, source: string): Promise<void> => {
      if (!text) return open();
      if (['session', 'auto', 'inherit'].includes(text.toLowerCase())) return save(undefined, source);
      return save(deps.bind(text), source);
    },
  };
}
