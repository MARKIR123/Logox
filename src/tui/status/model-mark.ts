import {displayModelName} from '../../config/model-preferences.js';

// The original single-cell robot is available in older Nerd Fonts too.
export const genericModelMark = '\uf4b8';

// Nerd Fonts 3.5 cod-openai / cod-claude. The whale is a two-cell Unicode mark.
// Model ids can be namespaced by a router. Transport (e.g. OpenAI-compatible) is not identity.
export function modelMark(model?: string, mode: 'generic' | 'brand' = 'generic'): string {
  if (mode !== 'brand') return genericModelMark;
  const name = displayModelName(model ?? '').split('/').at(-1) ?? '';
  if (/^(?:gpt(?:[-.\d]|$)|chatgpt(?:-|$)|o[134](?:-|$)|codex(?:-|$))/i.test(name)) return '\uec81';
  if (/^(?:[a-z]+\.)?anthropic\.claude(?:[-.:]|$)|^claude(?:[-.:]|$)/i.test(name)) return '\uec82';
  if (/^deepseek(?:[-.:]|$)/i.test(name)) return '🐋';
  if (/^gemini(?:[-.:]|$)/i.test(name)) return '✦';
  return genericModelMark;
}
