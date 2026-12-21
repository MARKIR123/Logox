import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {AuthStorage} from '../src/providers/auth.js';
import {CustomProviderStorage} from '../src/providers/custom-storage.js';
import {ModelPool} from '../src/providers/model-pool.js';
import {ProviderRegistry} from '../src/providers/registry.js';

test('ModelPool resolves unique shorthand and handles ambiguous model names', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'logox-pool-test-'));
  try {
    const pool = new ModelPool(undefined, join(tempDir, 'models-cache.json'));
    pool.setMockModels([
      {provider: 'antigravity', id: 'gemini-3.8-flash', window: 1000000},
      {provider: 'antigravity', id: 'claude-sonnet-4-6', window: 1000000},
      {provider: 'anthropic', id: 'claude-sonnet-4-6', window: 200000},
      {provider: 'openai', id: 'gpt-4o', window: 128000},
    ]);

    // 1. Direct qualified format
    assert.deepEqual(pool.resolveShorthand('antigravity/claude-sonnet-4-6', 'anthropic'), {
      provider: 'antigravity',
      model: 'claude-sonnet-4-6',
    });

    // 2. Unique shorthand
    assert.deepEqual(pool.resolveShorthand('gemini-3.8-flash', 'openai'), {
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
    });
    assert.deepEqual(pool.resolveShorthand('gpt-4o', 'antigravity'), {
      provider: 'openai',
      model: 'gpt-4o',
    });

    // 3. Ambiguous shorthand matching activeProvider
    assert.deepEqual(pool.resolveShorthand('claude-sonnet-4-6', 'antigravity'), {
      provider: 'antigravity',
      model: 'claude-sonnet-4-6',
    });
    assert.deepEqual(pool.resolveShorthand('claude-sonnet-4-6', 'anthropic'), {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    });

    // 4. Ambiguous shorthand without activeProvider match -> Error
    assert.throws(
      () => pool.resolveShorthand('claude-sonnet-4-6', 'deepseek'),
      /Ambiguous model 'claude-sonnet-4-6'/
    );
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('ModelPool caches discovered models to disk and reads cache on startup', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'logox-cache-test-'));
  const cachePath = join(tempDir, 'models-cache.json');
  try {
    const pool1 = new ModelPool(undefined, cachePath);
    pool1.setMockModels([
      {provider: 'antigravity', id: 'gemini-3.8-flash', window: 1000000},
      {provider: 'openai', id: 'gpt-4o', window: 128000},
    ]);
    await pool1.saveCache();

    const pool2 = new ModelPool(undefined, cachePath);
    const cached = await pool2.loadCache();
    assert.equal(cached.length, 2);
    assert.equal(cached[0]?.id, 'gemini-3.8-flash');
    assert.equal(cached[1]?.id, 'gpt-4o');
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('ModelPool hydrates stale cached windows from registry capacity and preserves measured limits for unknown models', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'logox-pool-hydrate-'));
  const cachePath = join(tempDir, 'models-store.json');
  try {
    const config = await loadConfig(tempDir, {
      provider: {name: 'deepseek', model: 'deepseek-flash'},
      providers: {workbuddy: {base_url: 'http://127.0.0.1:7864/v1', kind: 'openai_compat'}},
      catalogs: {workbuddy: {aliases: {'global:deepseek-v4.1-flash': 'openrouter/deepseek/deepseek-v4.1-flash'}}},
    }, {}, tempDir, tempDir);
    const registry = new ProviderRegistry(config, {}, fetch, new AuthStorage(join(tempDir, 'auth.json')), new CustomProviderStorage(join(tempDir, 'custom-providers.json')));
    await writeFile(cachePath, JSON.stringify({
      version: 1,
      updatedAt: 1,
      models: [
        {provider: 'deepseek', id: 'deepseek-flash', window: 128000, maxOutput: 16384},
        {provider: 'workbuddy', id: 'global:deepseek-v4.1-flash', window: 128000, maxOutput: 16384},
        {provider: 'workbuddy', id: 'global:unknown-model', window: 128000, maxOutput: 16384},
      ],
    }));
    const pool = new ModelPool(registry, cachePath);
    const rows = pool.snapshot();
    assert.equal(rows.find(m => m.id === 'deepseek-flash')?.window, 1000000);
    assert.equal(rows.find(m => m.id === 'global:deepseek-v4.1-flash')?.window, 1048576);
    const unknown = rows.find(m => m.id === 'global:unknown-model');
    assert.deepEqual([unknown?.window, unknown?.maxOutput], [128000, 16384]);
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('shared ModelPool merges by provider so one workspace sync or refresh preserves another projects custom providers', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'logox-pool-shared-'));
  const cachePath = join(tempDir, 'models-store.json');
  const auth = new AuthStorage(join(tempDir, 'auth.json'));
  const custom = new CustomProviderStorage(join(tempDir, 'custom-providers.json'));
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    if (url.includes('127.0.0.1:4101')) return Response.json({data: [{id: 'alpha-1'}]});
    if (url.includes('127.0.0.1:4102')) return Response.json({data: [{id: 'beta-1'}]});
    if (url.includes('127.0.0.1:4103')) return Response.json({data: [{id: 'shared-1'}]});
    return Response.json({data: []});
  };
  try {
    const configA = await loadConfig(tempDir, {
      provider: {name: 'shared-gw', model: 'shared-1'},
      providers: {
        'shared-gw': {base_url: 'http://127.0.0.1:4103/v1', kind: 'openai_compat'},
        'alpha-local': {base_url: 'http://127.0.0.1:4101/v1', kind: 'openai_compat'},
      },
    }, {}, tempDir, tempDir);
    const configB = await loadConfig(tempDir, {
      provider: {name: 'shared-gw', model: 'shared-1'},
      providers: {
        'shared-gw': {base_url: 'http://127.0.0.1:4103/v1', kind: 'openai_compat'},
        'beta-local': {base_url: 'http://127.0.0.1:4102/v1', kind: 'openai_compat'},
      },
    }, {}, tempDir, tempDir);
    const registryA = new ProviderRegistry(configA, {}, fetcher, auth, custom);
    const registryB = new ProviderRegistry(configB, {}, fetcher, auth, custom);
    const shared = new ModelPool(undefined, cachePath);
    const poolA = shared.forRegistry(registryA);
    const poolB = shared.forRegistry(registryB);

    await poolA.syncProvider('alpha-local');
    await assert.rejects(poolA.syncProvider('alpha-local', AbortSignal.abort()), {name: 'AbortError'});
    assert.deepEqual(poolA.snapshot().map(m => `${m.provider}/${m.id}`), ['alpha-local/alpha-1']);
    assert.deepEqual(poolB.snapshot(), [], 'workspace B does not expose workspace A private provider');

    await poolB.syncProvider('shared-gw');
    assert.deepEqual(poolA.snapshot().map(m => `${m.provider}/${m.id}`).sort(), ['alpha-local/alpha-1', 'shared-gw/shared-1']);
    assert.deepEqual(poolB.snapshot().map(m => `${m.provider}/${m.id}`), ['shared-gw/shared-1']);

    await poolB.refresh();
    assert.deepEqual(poolB.snapshot().map(m => `${m.provider}/${m.id}`).sort(), ['beta-local/beta-1', 'shared-gw/shared-1']);
    assert.deepEqual(poolA.snapshot().map(m => `${m.provider}/${m.id}`).sort(), ['alpha-local/alpha-1', 'shared-gw/shared-1']);

    const reloadedA = new ModelPool(registryA, cachePath);
    assert.deepEqual(reloadedA.snapshot().map(m => `${m.provider}/${m.id}`).sort(), ['alpha-local/alpha-1', 'shared-gw/shared-1']);
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});
