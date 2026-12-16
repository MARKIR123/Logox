import type {Config} from '../config/config.js';
import type {Resolution} from './model-table.js';
import {modelCapacities} from './model-capacities.js';
import {isOpenAiReasoningModel} from '../config/model-preferences.js';

export interface ServerModel {window?: number; maxOutput?: number; parameters?: number}
export interface ModelLimit {
  nominal?: number; server?: number; configured?: number; effective?: number;
  source?: 'config' | 'server' | 'catalog' | 'snapshot' | 'estimate';
}
function limit(configured?: number, server?: number, catalog?: number, snapshot?: number, estimate?: number): ModelLimit {
  const nominal = catalog || snapshot; // A zero catalog output means unknown, not a zero-token request.
  const effective = configured ?? server ?? nominal ?? estimate;
  return {...(configured ? {configured} : {}), ...(server ? {server} : {}), ...(nominal ? {nominal} : {}),
    ...(effective ? {effective, source: configured ? 'config' : server ? 'server' : catalog ? 'catalog' : snapshot ? 'snapshot' : 'estimate'} : {})};
}
/** Only the original template endpoint gets the pre-existing family fallback. It is never a nominal specification. */
export function modelLimits(config: Config, model: string, family: string | undefined, hit?: Resolution, live?: ServerModel) {
  const {provider} = config, own = config.models[provider.name + '/' + model];
  const base = family && !hit ? modelCapacities[family + '/' + model] : undefined;
  const id = model.toLowerCase();
  const gpt = family === 'openai' && isOpenAiReasoningModel(id);
  const gpt4 = family === 'openai' && id.startsWith('gpt-4');
  const claude = (family === 'anthropic' || family === 'antigravity') && id.startsWith('claude-');
  const gemini = family === 'antigravity' && id.startsWith('gemini-');
  const million = family === 'antigravity' || /^claude-(opus|sonnet)-4-6/.test(id);
  return {
    context: limit(provider.context_window ?? own?.context_window, live?.window, hit?.model.window, base?.window,
      gpt ? 272_000 : gpt4 ? 128_000 : claude || gemini ? million ? 1_000_000 : 200_000 : undefined),
    output: limit(provider.max_output_tokens ?? own?.max_output_tokens, live?.maxOutput, hit?.model.maxOutput, base?.maxOutput,
      gpt || claude && family === 'antigravity' ? 128_000 : gpt4 ? 16_384 : claude || gemini ? 64_000 : undefined),
  };
}
