/**
 * Interactive per-model configuration (`/model` -> `Ctrl+E`, or `/model config [model]`).
 * Lets the user inherit another built-in model's profile (`alias`) or override parameters directly
 * (`context_window`, `max_output_tokens`, `thinking_protocol`, `thinking_levels`). Saved atomically to
 * `~/.logox/model-overrides.json` and applied live to the running session with no restart.
 */
import type {Config} from '../config/config.js';
import {ModelOverrideStore, parseTokenCount, type ModelOverridePatch, type ThinkingProtocol} from '../config/model-overrides.js';
import {displayModelName, formatContextWindow, type ThinkingEffort} from '../config/model-preferences.js';
import type {Receipt} from '../app/state.js';
import type {ModelPool} from '../providers/model-pool.js';
import {modelTable} from '../providers/model-table.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {CommandResult, PickerItem} from '../runtime/command-surface.js';
import type {Tools} from '../tools/tools.js';
import {modelDetails} from './model-details.js';
import type {CommandSurfaces} from './surfaces.js';

export interface ModelConfigDeps {
  readonly config: Config;
  readonly registry: ProviderRegistry;
  readonly modelPool: ModelPool;
  readonly tools: Tools;
  readonly homeDir: string;
  readonly surfaces: CommandSurfaces;
  readonly receipt: Receipt;
  readonly onOverrideChanged?: (() => void) | undefined;
}

const CLEAR_ID = '__clear__';
const WINDOW_PRESETS: readonly number[] = [65_536, 131_072, 200_000, 262_144, 272_000, 400_000, 524_288, 1_000_000, 1_048_576, 2_000_000];
const OUTPUT_PRESETS: readonly number[] = [8_192, 16_384, 32_768, 65_536, 128_000, 131_072, 262_144, 384_000];
const LEVEL_PRESETS: readonly {readonly id: string; readonly label: string; readonly description: string; readonly levels: readonly ThinkingEffort[]}[] = [
  {id: 'deepseek', label: 'DeepSeek', description: 'auto / off / low / high / max', levels: ['auto', 'off', 'low', 'high', 'max']},
  {id: 'standard', label: 'Standard', description: 'auto / off / low / medium / high', levels: ['auto', 'off', 'low', 'medium', 'high']},
  {id: 'full', label: 'Full', description: 'auto / off / low / medium / high / max', levels: ['auto', 'off', 'low', 'medium', 'high', 'max']},
  {id: 'minimal', label: 'Minimal', description: 'auto / off / high', levels: ['auto', 'off', 'high']},
  {id: 'off', label: 'Disabled', description: 'off only', levels: ['off']},
];

function parseChosenTokens(choice: string, min: number): number | undefined {
  if (choice.startsWith('value:') || choice.startsWith('custom:')) {
    const parsed = parseTokenCount(choice.slice(choice.indexOf(':') + 1));
    if (parsed !== undefined && parsed >= min) return parsed;
  }
  return undefined;
}

export async function openModelConfig(
  deps: ModelConfigDeps,
  provider: string,
  model: string,
  onBack?: () => void | Promise<void>,
  focus?: string,
): Promise<void> {
  const {config, registry, modelPool, tools, homeDir, surfaces, receipt, onOverrideChanged} = deps;
  const store = ModelOverrideStore.inHome(homeDir);
  const saved = store.getSync(provider, model);
  const shown = displayModelName(model);
  const title = 'Configure ' + provider + ' / ' + shown;

  let settings: ReturnType<ProviderRegistry['configuredSettings']> | undefined;
  try {settings = registry.configuredSettings(provider, model);} catch {}
  let capacity: ReturnType<ProviderRegistry['capacity']> | undefined;
  try {capacity = registry.capacity(provider, model);} catch {}
  const hit = modelTable.resolve(provider, model, {catalogs: config.catalogs, baseUrl: settings?.baseUrl});

  const applyAndReopen = async (patch: ModelOverridePatch | 'reset', focusRow: string, message: string): Promise<CommandResult> => {
    const next = patch === 'reset'
      ? (await store.clear(provider, model), undefined)
      : await store.patch(provider, model, patch);
    registry.applyModelOverride(provider, model, next, config);
    for (const markStore of new Set([tools.marks, modelPool.marks])) markStore.configure({catalogs: config.catalogs});
    onOverrideChanged?.();
    receipt(message, 'status');
    await openModelConfig(deps, provider, model, onBack, focusRow);
    return {};
  };

  const openAliasPicker = async () => {
    const catalogModels = modelTable.allModels();
    const items: PickerItem[] = [
      {id: CLEAR_ID, label: 'None (clear inherited profile)', description: 'Stop inheriting from a built-in model'},
      ...catalogModels.map(entry => {
        const id = entry.catalog + '/' + entry.id;
        const details = [
          entry.catalog,
          formatContextWindow(entry.window),
          ...(entry.maxOutput ? [formatContextWindow(entry.maxOutput) + ' out'] : []),
          ...(entry.levels.length ? ['✦ ' + entry.levels.join('/')] : []),
        ].join(' · ');
        return {id, label: entry.id, description: details};
      }),
    ];
    await surfaces.replacePicker({
      title: 'Inherit profile for ' + shown,
      description: 'Search any built-in catalog model to inherit its window, max output, thinking and pricing · Esc goes back',
      current: saved?.alias ?? CLEAR_ID,
      items,
    }, async () => ({items}), async choice => {
      if (choice === CLEAR_ID) return applyAndReopen({alias: undefined}, 'alias', 'Cleared inherited profile for ' + provider + '/' + shown);
      return applyAndReopen({alias: choice}, 'alias', provider + '/' + shown + ' now inherits profile ' + choice);
    }, undefined, () => openModelConfig(deps, provider, model, onBack, 'alias'));
  };

  const openTokenPicker = async (field: 'context_window' | 'max_output_tokens', presets: readonly number[], min: number, currentValue: number | undefined) => {
    const label = field === 'context_window' ? 'Context window' : 'Max output tokens';
    const items: PickerItem[] = [
      {id: CLEAR_ID, label: 'Reset to default', description: 'Use inherited profile or built-in value'},
      ...presets.map(value => ({
        id: 'value:' + value,
        label: formatContextWindow(value) + ' (' + value.toLocaleString('en-US') + ')',
        description: value.toLocaleString('en-US') + ' tokens',
      })),
    ];
    await surfaces.replacePicker({
      title: label + ' for ' + shown,
      description: 'Pick a preset or type any number (e.g. 163840, 256k, 1M) and press Enter · Esc goes back',
      current: currentValue !== undefined ? 'value:' + currentValue : CLEAR_ID,
      customNumber: 'tokens',
      items,
    }, async () => ({items}), async choice => {
      if (choice === CLEAR_ID) return applyAndReopen({[field]: undefined}, field, 'Reset ' + label.toLowerCase() + ' for ' + provider + '/' + shown);
      const parsed = parseChosenTokens(choice, min);
      if (parsed === undefined) throw new Error(label + ' must be an integer >= ' + min);
      return applyAndReopen({[field]: parsed}, field, label + ' for ' + provider + '/' + shown + ' set to ' + parsed.toLocaleString('en-US'));
    }, undefined, () => openModelConfig(deps, provider, model, onBack, field));
  };

  const openProtocolPicker = async () => {
    const kind = settings?.kind ?? 'openai_compat';
    const options: readonly {readonly id: ThinkingProtocol; readonly label: string; readonly description: string}[] = kind === 'anthropic'
      ? [
          {id: 'anthropic-adaptive', label: 'anthropic-adaptive', description: 'Claude adaptive thinking (effort via output_config)'},
          {id: 'anthropic-budget', label: 'anthropic-budget', description: 'Claude budget_tokens thinking'},
        ]
      : [
          {id: 'deepseek', label: 'deepseek', description: 'DeepSeek thinking object + reasoning_effort (no medium)'},
          {id: 'reasoning-effort', label: 'reasoning-effort', description: 'OpenAI-compatible reasoning_effort field'},
        ];
    const items: PickerItem[] = [
      {id: CLEAR_ID, label: 'Auto (default)', description: 'Infer from model name or inherited profile'},
      ...options,
    ];
    await surfaces.replacePicker({
      title: 'Thinking protocol for ' + shown,
      description: 'Filtered to protocols compatible with ' + kind + ' · Esc goes back',
      current: saved?.thinking_protocol ?? CLEAR_ID,
      items,
    }, async () => ({items}), async choice => {
      if (choice === CLEAR_ID) return applyAndReopen({thinking_protocol: undefined}, 'thinking_protocol', 'Reset thinking protocol for ' + provider + '/' + shown);
      return applyAndReopen({thinking_protocol: choice as ThinkingProtocol}, 'thinking_protocol', 'Thinking protocol for ' + provider + '/' + shown + ' set to ' + choice);
    }, undefined, () => openModelConfig(deps, provider, model, onBack, 'thinking_protocol'));
  };

  const openLevelsPicker = async () => {
    const currentKey = saved?.thinking_levels ? LEVEL_PRESETS.find(preset => preset.levels.join(',') === saved.thinking_levels!.join(','))?.id ?? '' : CLEAR_ID;
    const items: PickerItem[] = [
      {id: CLEAR_ID, label: 'Auto (default)', description: 'Use protocol or inherited profile default levels'},
      ...LEVEL_PRESETS.map(preset => ({id: preset.id, label: preset.label, description: preset.description})),
    ];
    await surfaces.replacePicker({
      title: 'Thinking levels for ' + shown,
      description: 'Choose the effort tiers offered for this model · Esc goes back',
      current: currentKey,
      items,
    }, async () => ({items}), async choice => {
      if (choice === CLEAR_ID) return applyAndReopen({thinking_levels: undefined}, 'thinking_levels', 'Reset thinking levels for ' + provider + '/' + shown);
      const preset = LEVEL_PRESETS.find(item => item.id === choice);
      if (!preset) throw new Error('Unknown thinking level preset');
      return applyAndReopen({thinking_levels: preset.levels}, 'thinking_levels', 'Thinking levels for ' + provider + '/' + shown + ' set to ' + preset.description);
    }, undefined, () => openModelConfig(deps, provider, model, onBack, 'thinking_levels'));
  };

  const aliasSummary = saved?.alias
    ? saved.alias + ' (override)'
    : hit ? hit.model.catalog + '/' + hit.model.id + ' (' + hit.confidence + ')' : 'None';
  const windowSummary = capacity
    ? formatContextWindow(capacity.window) + ' (' + capacity.window.toLocaleString('en-US') + ')' + (saved?.context_window ? ' · override' : hit ? ' · ' + hit.confidence : '')
    : '? · unknown (set profile or window)';
  const outputSummary = capacity?.maxOutput
    ? formatContextWindow(capacity.maxOutput) + ' (' + capacity.maxOutput.toLocaleString('en-US') + ')' + (saved?.max_output_tokens ? ' · override' : hit ? ' · ' + hit.confidence : '')
    : 'Default';
  const protocolSummary = settings?.thinkingProtocol
    ? settings.thinkingProtocol + (saved?.thinking_protocol ? ' · override' : ' · auto')
    : 'None';
  const levelsSummary = settings?.thinkingLevels?.length
    ? settings.thinkingLevels.filter(level => level !== 'auto').join(' / ') + (saved?.thinking_levels ? ' · override' : ' · auto')
    : 'None';

  const items: PickerItem[] = [
    {id: 'details', label: 'Model details', description: 'Limits, pricing, cache and parameters'},
    {id: 'alias', label: 'Inherit profile', description: aliasSummary},
    {id: 'context_window', label: 'Context window', description: windowSummary, ...(!capacity ? {valueTone: 'warning' as const} : {})},
    {id: 'max_output_tokens', label: 'Max output tokens', description: outputSummary},
    {id: 'thinking_protocol', label: 'Thinking protocol', description: protocolSummary},
    {id: 'thinking_levels', label: 'Thinking levels', description: levelsSummary},
    {id: 'reset', label: 'Reset all overrides', description: saved ? 'Clear saved profile and parameter overrides for this model' : 'No saved overrides', disabled: !saved},
  ];

  await surfaces.replacePicker({
    title,
    description: 'Inherit a built-in model profile or edit parameters directly · saved to ~/.logox/model-overrides.json · takes effect immediately',
    current: '',
    focus: focus ?? 'alias',
    items,
  }, async () => ({items}), async choice => {
    if (choice === 'details') {
      const tab = modelDetails(registry.modelProfile(provider, model));
      surfaces.close();
      surfaces.openPage('Model details', [tab], tab.id, {
        onSaveToggles: () => ({}),
        onBack: () => openModelConfig(deps, provider, model, onBack, 'details'),
      });
      return {};
    }
    if (choice === 'alias') {await openAliasPicker(); return {};}
    if (choice === 'context_window') {await openTokenPicker('context_window', WINDOW_PRESETS, 256, saved?.context_window); return {};}
    if (choice === 'max_output_tokens') {await openTokenPicker('max_output_tokens', OUTPUT_PRESETS, 1, saved?.max_output_tokens); return {};}
    if (choice === 'thinking_protocol') {await openProtocolPicker(); return {};}
    if (choice === 'thinking_levels') {await openLevelsPicker(); return {};}
    if (choice === 'reset') return applyAndReopen('reset', 'alias', 'Reset all overrides for ' + provider + '/' + shown);
    return {};
  }, undefined, onBack);
}
