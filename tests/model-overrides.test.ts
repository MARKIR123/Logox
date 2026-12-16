import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {loadConfig, modelSettings} from '../src/config/config.js';
import {MODEL_OVERRIDES_FILE, ModelOverrideStore, parseTokenCount} from '../src/config/model-overrides.js';

test('parseTokenCount accepts raw numbers, k/M shorthands and rejects invalid input', () => {
  assert.equal(parseTokenCount('1048576'), 1048576);
  assert.equal(parseTokenCount('1,048,576'), 1048576);
  assert.equal(parseTokenCount('1M'), 1_000_000);
  assert.equal(parseTokenCount('1.05m'), 1_050_000);
  assert.equal(parseTokenCount('256k'), 256_000);
  assert.equal(parseTokenCount('128K'), 128_000);
  assert.equal(parseTokenCount('0'), undefined);
  assert.equal(parseTokenCount('-100'), undefined);
  assert.equal(parseTokenCount('abc'), undefined);
  assert.equal(parseTokenCount(''), undefined);
});

test('ModelOverrideStore persists overrides atomically and loadConfig applies aliases and parameters across restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-model-overrides-')), home = join(root, 'home'), cwd = join(root, 'project');
  try {
    await mkdir(join(home, '.logox'), {recursive: true});
    await mkdir(cwd, {recursive: true});
    await writeFile(join(home, '.logox', 'custom-providers.json'), JSON.stringify({
      workbuddy: {
        name: 'workbuddy',
        base_url: 'http://127.0.0.1:7864/v1',
        kind: 'openai_compat',
        models: ['global:opaque-model', 'global:deepseek-v4.1-flash-sg'],
      },
    }));
    const store = ModelOverrideStore.inHome(home);
    await store.patch('workbuddy', 'global:opaque-model', {alias: 'deepseek/deepseek-flash'});
    await store.patch('workbuddy', 'global:deepseek-v4.1-flash-sg', {
      alias: 'openrouter/deepseek/deepseek-v4.1-flash',
      context_window: 500_000,
      max_output_tokens: 64_000,
      thinking_protocol: 'deepseek',
      thinking_levels: ['auto', 'off', 'high'],
    });
    const loaded = await loadConfig(cwd, {provider: {name: 'workbuddy', model: 'global:opaque-model'}}, {}, home, cwd);
    assert.equal(loaded.catalogs.workbuddy?.aliases['global:opaque-model'], 'deepseek/deepseek-flash');
    // Inheriting a DeepSeek model infers the DeepSeek thinking protocol even for an opaque custom model name.
    const opaqueSettings = modelSettings(loaded, {});
    assert.equal(opaqueSettings.thinkingProtocol, 'deepseek');
    assert.deepEqual(opaqueSettings.thinkingLevels, ['auto', 'off', 'low', 'high', 'max']);

    const explicit = await loadConfig(cwd, {provider: {name: 'workbuddy', model: 'global:deepseek-v4.1-flash-sg'}}, {}, home, cwd);
    assert.equal(explicit.models['workbuddy/global:deepseek-v4.1-flash-sg']?.context_window, 500_000);
    assert.equal(explicit.models['workbuddy/global:deepseek-v4.1-flash-sg']?.max_output_tokens, 64_000);
    assert.deepEqual(modelSettings(explicit, {}).thinkingLevels, ['auto', 'off', 'high']);

    // Clearing all fields drops the entry cleanly.
    await store.clear('workbuddy', 'global:opaque-model');
    assert.equal(store.getSync('workbuddy', 'global:opaque-model'), undefined);
  } finally {await rm(root, {recursive: true, force: true});}
});

test('/model Ctrl+E and /model config let the user inherit a built-in profile or set custom parameters live without restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-model-config-ui-')), home = join(root, 'home'), cwd = join(root, 'project');
  try {
    await mkdir(join(home, '.logox'), {recursive: true});
    await mkdir(cwd, {recursive: true});
    await writeFile(join(home, '.logox', 'custom-providers.json'), JSON.stringify({
      workbuddy: {
        name: 'workbuddy',
        base_url: 'http://127.0.0.1:7864/v1',
        kind: 'openai_compat',
        models: ['global:deepseek-v4.1-flash-sg'],
      },
    }));
    await writeFile(join(home, '.logox', 'models-store.json'), JSON.stringify({
      version: 1,
      updatedAt: 1,
      models: [{provider: 'workbuddy', id: 'global:deepseek-v4.1-flash-sg'}],
    }));
    const config = await loadConfig(cwd, {provider: {name: 'workbuddy', model: 'global:deepseek-v4.1-flash-sg'}}, {}, home, cwd);
    const app = await createApplication({cwd, config, env: {}, authPath: join(home, 'auth.json'), resourceOptions: {home, boundary: cwd}});
    try {
      // Initially unknown: status has no window and `/model` picker shows `?`.
      assert.equal(app.status('logox').modelInfo?.window, undefined);

      // 1. Open /model picker and trigger Ctrl+E (editItem) on the model row.
      await app.submit('/model');
      let surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker');
      assert.equal(surface.editLabel, 'Details & settings');
      const row = surface.items.find(item => item.group === 'workbuddy')!;
      assert.ok(row && row.editable);
      assert.ok(row.description?.startsWith('? · '), row.description);
      await app.surfaces.editItem(surface.id, row.id);

      // 2. Inherit profile -> pick openrouter/deepseek/deepseek-v4.1-flash.
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.title.includes('Configure workbuddy'));
      assert.equal(surface.focus, 'alias');
      await app.surfaces.choose(surface.id, 'details');
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'page' && surface.title === 'Model details');
      assert.match(JSON.stringify(surface.tabs), /Unknown/);
      assert.doesNotMatch(JSON.stringify(surface.tabs), /127.0.0.1/);
      app.surfaces.cancel();
      await Promise.resolve();
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.focus === 'details');
      await app.surfaces.choose(surface.id, 'alias');
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.title.includes('Inherit profile'));
      await app.surfaces.choose(surface.id, 'openrouter/deepseek/deepseek-v4.1-flash');

      // Takes effect immediately with zero restart: status, live config, and tier marks update at once.
      assert.equal(app.status('logox').modelInfo?.window, 1048576);
      assert.equal(app.tools.marks.marks('workbuddy', 'global:deepseek-v4.1-flash-sg').tier, 1);

      // 3. Direct custom context_window override via `custom:<n>`.
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.title.includes('Configure workbuddy'));
      await app.surfaces.choose(surface.id, 'context_window');
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.customNumber === 'tokens');
      await app.surfaces.choose(surface.id, 'custom:300000');
      assert.equal(config.models['workbuddy/global:deepseek-v4.1-flash-sg']?.context_window, 300000);

      // Persisted on disk in ~/.logox/model-overrides.json.
      const disk = JSON.parse(await readFile(join(home, '.logox', MODEL_OVERRIDES_FILE), 'utf8'));
      assert.equal(disk.models['workbuddy/global:deepseek-v4.1-flash-sg'].alias, 'openrouter/deepseek/deepseek-v4.1-flash');
      assert.equal(disk.models['workbuddy/global:deepseek-v4.1-flash-sg'].context_window, 300000);

      // 4. Esc returns to /model picker showing the live updated window (300k).
      app.surfaces.cancel();
      await new Promise(resolve => setImmediate(resolve));
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.title.includes('Select Model'));
      const refreshed = surface.items.find(item => item.group === 'workbuddy')!;
      assert.ok(refreshed.description?.startsWith('300k · '), refreshed.description);
      app.surfaces.cancel();

      // 5. `/model config` opens the Configure picker directly for the current model; Reset clears overrides live.
      await app.submit('/model config');
      surface = app.surfaces.getSnapshot();
      assert.ok(surface?.kind === 'picker' && surface.title.includes('Configure workbuddy'));
      await app.surfaces.choose(surface.id, 'reset');
      assert.equal(config.models['workbuddy/global:deepseek-v4.1-flash-sg'], undefined);
      assert.equal(config.catalogs.workbuddy?.aliases['global:deepseek-v4.1-flash-sg'], undefined);
      assert.equal(app.status('logox').modelInfo?.window, undefined);
      app.surfaces.cancel();
    } finally {await app.close();}
  } finally {await rm(root, {recursive: true, force: true});}
});
