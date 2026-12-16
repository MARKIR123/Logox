import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {AuthStorage} from '../src/providers/auth.js';

async function fixture(t: TestContext, options: Record<string, unknown>, body?: unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'logox-profile-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const config = await loadConfig(dir, options, {}, dir, dir);
  return new ProviderRegistry(config, {OPENAI_API_KEY: 'never reveal'}, async () => Response.json(body), new AuthStorage(join(dir, 'auth.json')));
}

test('a local server may reuse a commercial id without inheriting its window, prices or lifetime', async t => {
  const registry = await fixture(t, {provider: {name: 'openai', model: 'gpt-6.3-astra', base_url: 'http://localhost:8888/v1'}});
  assert.throws(() => registry.capacity(), /unknown/);
  const profile = registry.modelProfile('openai');
  assert.deepEqual([profile.context, profile.output, profile.cache, profile.prices, profile.catalog], [{}, {}, undefined, undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(profile), /never reveal|localhost/);
});

test('account metadata, selected limits and the API catalog remain separate', async t => {
  const model = 'gpt-6.3-astra';
  const registry = await fixture(t, {provider: {name: 'openai-auth', model, context_window: 64000, max_tokens: 32768}},
    {models: [{slug: model, context_window: 128000, max_output_tokens: 4000, parameter_count: 7000000000}]});
  await registry.availableModels('openai-auth', new AbortController().signal, false);
  const p = registry.modelProfile();
  assert.deepEqual(p.context, {nominal: 272000, configured: 64000, server: 128000, effective: 64000, source: 'config'});
  assert.deepEqual(p.output, {nominal: 128000, server: 4000, effective: 4000, source: 'server'});
  assert.deepEqual([p.parameters, p.parameterSource, p.explicitMaxTokens, p.maxTokens], [7000000000, 'server', 32768, 4000]);
  assert.equal((await registry.settings(false)).maxTokens, p.maxTokens);
  assert.equal(registry.capacity().window, p.context.effective);
  assert.deepEqual([p.catalog?.name, p.prices?.subscription, p.prices?.cache_read, p.prices?.cache_write], ['openai-codex', true, 0.4, 0]);
  assert.equal(p.cache?.confidence, 'estimated');
  const api = registry.modelProfile('openai', model);
  assert.deepEqual([api.context.effective, api.prices?.tiers?.[0]?.above, api.prices?.subscription], [1050000, 272000, false]);
});

test('local overrides do not mix currencies or erase free and unknown fields; bad optional metadata is isolated', async t => {
  const registry = await fixture(t, {provider: {name: 'proxy', model: 'new', base_url: 'http://localhost:7000/v1'}, models: {'proxy/new': {
    prices: {currency: 'CNY', input: 0, cache_read: 0, cache_write_1h: 1}, parameters: 10000000, cache_ttl_seconds: 90}}},
    {data: [{id: 'new', context_length: 8192, max_output_tokens: 0, parameters: 'unknown'}, {id: 'other', context_window: 0}]});
  assert.deepEqual(await registry.models(new AbortController().signal), ['new', 'other']);
  const p = registry.modelProfile();
  assert.deepEqual([p.context.server, p.output.effective, p.parameters, p.parameterSource], [8192, undefined, 10000000, 'config']);
  assert.deepEqual(p.prices, {source: 'config', subscription: false, currency: 'CNY', input: 0, cache_read: 0, cache_write_1h: 1});
  assert.deepEqual(p.cache, {source: 'config', confidence: 'known', ms: 90000});
});

test('explicit mappings use dated cards but unrelated namespaces and variants do not borrow them', async t => {
  const registry = await fixture(t, {provider: {name: 'proxy', model: 'new', base_url: 'http://localhost:8000/v1'},
    catalogs: {proxy: {mirror: 'google', aliases: {new: 'gemini-4-argon'}}}});
  const price = (at: number) => registry.modelProfile('proxy', 'new', {at}).prices?.input;
  assert.deepEqual([price(0), price(Date.UTC(2026, 11, 2))], [2, 4]);
  for (const id of ['gemini-4-argon:unknown', 'wrong/gemini-4-argon', 'gpt-6.3-astra']) {
    assert.equal(registry.modelProfile('proxy', id).prices, undefined);
  }
});


test('qualified aliases select the declared catalog, never a normalized sibling in a mirror', async t => {
  const registry = await fixture(t, {provider: {name: 'proxy', model: 'new', base_url: 'http://localhost:8000/v1'},
    catalogs: {proxy: {mirror: 'openai', aliases: {new: 'openai-codex/gpt-6.3-astra', bad: 'typo/gpt-6.3-astra'}}}});
  assert.equal(registry.modelProfile().catalog?.name, 'openai-codex');
  assert.equal(registry.modelProfile('proxy', 'bad').prices, undefined);
});

test('cache request policy and configured TTL are distinct; no inferred parameter count from a model name', async t => {
  const registry = await fixture(t, {provider: {name: 'anthropic', model: 'claude-sonnet-4-5'}});
  const p = registry.modelProfile('anthropic', 'claude-sonnet-4-5', {cacheRetention: {role: 'long'}});
  assert.deepEqual(p.cache, {source: 'request', confidence: 'known', ms: 3600000});
  assert.equal(registry.modelProfile('anthropic', 'something-7b').parameters, undefined);
});
