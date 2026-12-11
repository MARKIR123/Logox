import test from 'node:test';
import assert from 'node:assert/strict';
import {groupModelsForProvider, resolveActualModel, isConversationalModel, groupModelFamilies} from '../src/config/model-grouping.js';
import {displayModelName, displayModelNames, modelLabel} from '../src/config/model-preferences.js';
import {bindingChoices} from '../src/commands/model-choices.js';
import {ModelPool} from '../src/providers/model-pool.js';

test('模型折叠：gemini 同族按思考强度后缀的模型自动折叠合并，左右键切换真实模型', () => {
  const models = [
    'gemini-3.8-flash',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-low',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-tiered',
    'gpt-oss-120b-medium',
  ];

  const grouped = groupModelsForProvider(models, 'antigravity', 'gemini-3.8-flash-high');

  // 1. 5 个 gemini-3.8 变体合并为一个，列表仅展示 2 个条目（gemini-3.8-flash 与 gpt-oss-120b-medium）
  assert.equal(grouped.length, 2);

  const gemini = grouped.find(g => g.baseModel === 'gemini-3.8-flash')!;
  assert.ok(gemini);
  assert.equal(gemini.isCurrent, true);
  assert.equal(gemini.currentEffort, 'high');
  assert.deepEqual(gemini.effortLevels, ['low', 'medium', 'high', 'auto']);

  // 2. 选择不同档位，自动映射回对应的真实底层模型 ID
  assert.equal(resolveActualModel(gemini, 'low').modelId, 'gemini-3.8-flash-low');
  assert.equal(resolveActualModel(gemini, 'medium').modelId, 'gemini-3.8-flash-medium');
  assert.equal(resolveActualModel(gemini, 'high').modelId, 'gemini-3.8-flash-high');
  assert.equal(resolveActualModel(gemini, 'auto').modelId, 'gemini-3.8-flash');

  // 3. 独立模型不被误合并
  const gpt = grouped.find(g => g.baseModel === 'gpt-oss-120b-medium')!;
  assert.ok(gpt);
  assert.equal(gpt.effortLevels.length, 0);
  assert.equal(resolveActualModel(gpt).modelId, 'gpt-oss-120b-medium');
});

test('模型折叠：claude-sonnet-4-6 与 claude-sonnet-4-6-thinking 合并', () => {
  const models = ['claude-sonnet-4-6', 'claude-sonnet-4-6-thinking'];
  const grouped = groupModelsForProvider(models, 'antigravity', 'claude-sonnet-4-6');

  assert.equal(grouped.length, 1);
  const claude = grouped[0]!;
  assert.equal(claude.baseModel, 'claude-sonnet-4-6');
  assert.deepEqual(claude.effortLevels, ['high', 'auto']);
  assert.equal(resolveActualModel(claude, 'high').modelId, 'claude-sonnet-4-6-thinking');
  assert.equal(resolveActualModel(claude, 'auto').modelId, 'claude-sonnet-4-6');
});

test('思考档位探测：DeepSeek 与 Claude 及 OpenAI 推理模型统一支持 6 档位，非思考模型为空', () => {
  const deepseek = groupModelsForProvider(['deepseek-chat', 'deepseek-reasoner'], 'deepseek', 'deepseek-reasoner');
  assert.equal(deepseek.length, 2);
  const reasoner = deepseek.find(m => m.baseModel === 'deepseek-reasoner')!;
  assert.ok(reasoner);
  assert.deepEqual(reasoner.effortLevels, ['auto', 'off', 'low', 'medium', 'high', 'max']);

  const anthropic = groupModelsForProvider(['claude-3-7-sonnet'], 'anthropic', 'claude-3-7-sonnet');
  assert.equal(anthropic.length, 1);
  assert.deepEqual(anthropic[0]!.effortLevels, ['auto', 'off', 'low', 'medium', 'high', 'max']);

  const openaiSol = groupModelsForProvider(['gpt-6.1-sol'], 'openai', 'gpt-6.1-sol');
  assert.equal(openaiSol.length, 1);
  assert.deepEqual(openaiSol[0]!.effortLevels, ['auto', 'off', 'low', 'medium', 'high', 'max']);

  const plain = groupModelsForProvider(['text-embedding-3-small'], 'openai', 'text-embedding-3-small');
  assert.equal(plain.length, 1);
  assert.deepEqual(plain[0]!.effortLevels, []);
});

test('groupModelFamilies: 过滤非对话模型噪声，合并带思考档位后缀的同族变体', () => {
  const rawList = [
    'antigravity/gemini-4-argon-low',
    'antigravity/gemini-4-argon-medium',
    'antigravity/gemini-4-argon-high',
    'antigravity/gemini-3.8-flash-low',
    'antigravity/gemini-3.8-flash-high',
    'antigravity/claude-opus-4-6-thinking',
    'deepseek-chat',
    'text-embedding-3-small',
    'tts-1-hd',
    'whisper-1',
    'dall-e-3',
  ];

  assert.equal(isConversationalModel('text-embedding-3-small'), false);
  assert.equal(isConversationalModel('dall-e-3'), false);
  assert.equal(isConversationalModel('deepseek-chat'), true);

  const families = groupModelFamilies(rawList, 'antigravity');
  // 嵌入、生图、语音均被过滤；gemini-4-argon (3合1), gemini-3.8-flash (2合1), claude-opus-4-6 (1), deepseek-chat (1)
  assert.equal(families.length, 4);

  const argon = families.find(f => f.baseModel === 'antigravity/gemini-4-argon')!;
  assert.ok(argon);
  assert.equal(argon.variants.length, 3);
  assert.deepEqual(argon.variants, [
    'antigravity/gemini-4-argon-low',
    'antigravity/gemini-4-argon-medium',
    'antigravity/gemini-4-argon-high',
  ]);
  assert.deepEqual(argon.effortLevels, ['low', 'medium', 'high']);
  assert.ok(argon.description.includes('low / medium / high'));
  assert.ok(argon.description.includes('3 variants'));

  const flash = families.find(f => f.baseModel === 'antigravity/gemini-3.8-flash')!;
  assert.ok(flash);
  assert.equal(flash.variants.length, 2);
  assert.deepEqual(flash.effortLevels, ['low', 'high']);

  const deepseek = families.find(f => f.baseModel === 'deepseek-chat')!;
  assert.ok(deepseek);
  assert.equal(deepseek.variants.length, 1);
  assert.deepEqual(deepseek.variants, ['deepseek-chat']);
});

test('displayModelName / displayModelNames: strips gateway routing prefixes without mangling trailing tags or collisions', () => {
  assert.equal(displayModelName('global:deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
  assert.equal(displayModelName('global:hy4flash'), 'hy4flash');
  assert.equal(displayModelName('us:east:claude-sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(displayModelName('global:deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash:free');
  assert.equal(displayModelName('deepseek/deepseek-v4.1-flash:free'), 'deepseek/deepseek-v4.1-flash:free');
  assert.equal(displayModelName('llama3:8b'), 'llama3:8b');
  assert.equal(displayModelName('qwen2.5:14b-instruct-q4_K_M'), 'qwen2.5:14b-instruct-q4_K_M');
  assert.equal(displayModelName('mistral:latest'), 'mistral:latest');
  assert.equal(modelLabel('global:deepseek-v4.1-flash', 'high'), 'deepseek-v4.1-flash · high');

  const uniqueLabels = displayModelNames(['global:deepseek-v4.1-flash', 'global:kimi-k3.1-pro']);
  assert.equal(uniqueLabels.get('global:deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
  assert.equal(uniqueLabels.get('global:kimi-k3.1-pro'), 'kimi-k3.1-pro');

  const colliding = displayModelNames(['cn:deepseek-v4.1-flash', 'global:deepseek-v4.1-flash']);
  assert.equal(colliding.get('cn:deepseek-v4.1-flash'), 'cn:deepseek-v4.1-flash');
  assert.equal(colliding.get('global:deepseek-v4.1-flash'), 'global:deepseek-v4.1-flash');

  // Picker labels drop `global:` while resolved bindings keep the raw wire model id.
  const choices = bindingChoices(undefined);
  const items = choices.items([{provider: 'workbuddy', id: 'global:deepseek-v4.1-flash', window: 1048576, thinkingLevels: ['auto', 'off', 'low', 'high', 'max']}]);
  const row = items.find(item => item.group === 'workbuddy')!;
  assert.equal(row.label, 'deepseek-v4.1-flash');
  assert.deepEqual(choices.resolve(row.id, 'high'), {provider: 'workbuddy', model: 'global:deepseek-v4.1-flash', effort: 'high'});

  // Shorthand lookup also accepts the stripped display name and returns the raw wire id.
  const pool = new ModelPool();
  pool.setMockModels([{provider: 'workbuddy', id: 'global:deepseek-v4.1-flash'}]);
  assert.deepEqual(pool.resolveShorthand('deepseek-v4.1-flash', 'openai'), {provider: 'workbuddy', model: 'global:deepseek-v4.1-flash'});
  assert.deepEqual(pool.resolveShorthand('workbuddy/deepseek-v4.1-flash', 'openai'), {provider: 'workbuddy', model: 'global:deepseek-v4.1-flash'});
});

