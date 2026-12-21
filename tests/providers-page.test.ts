import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import type {Provider} from '../src/runtime/messages.js';
import {createProvidersPage, type ProvidersPageDeps} from '../src/commands/providers-page.js';

test('named provider refresh and logout remain bound to the target across reorder and busy changes', async () => {
  const names = ['a', 'openai-auth'], removed: string[] = [];
  let busy = false;
  const page = createProvidersPage({registry: {names: () => names,
    candidate: () => ({selection: () => ({baseUrl: 'https://user:pass@example.org/v1?private'})})} as unknown as ProvidersPageDeps['registry'],
    modelPool: {snapshot: () => [], async syncProvider(provider: string) {return [{provider}];}} as unknown as ProvidersPageDeps['modelPool'],
    management: {providerUsers: () => ({session: false, actors: [], automa: false}), usersLabel: () => [],
      async removeProvider(name) {removed.push(name);}},
    commandOwner: () => 'logox', selection: () => ({provider: 'a', model: 'test'}),
    login: async () => 'cancelled', saveSelection: async () => {}, signal: new AbortController().signal,
    isEnsembleBusy: () => busy, refreshPage() {}});
  await page.action('refresh:openai-auth');
  const rows = page.rows();
  assert.equal(rows[0]?.current, true); assert.equal(rows[1]?.current, false);
  assert.equal(rows[1]?.baseUrl, 'https://example.org/v1'); assert.match(rows[1]!.status, /1 models synced/);
  const {confirm} = await page.action('logout:openai-auth');
  assert.ok(confirm); assert.match(confirm.prompt, /ALL saved ChatGPT logins/);
  names.reverse(); busy = true;
  assert.equal((await page.action(confirm.action)).kind, 'command_error');
  assert.deepEqual(removed, []);
  busy = false; await page.action(confirm.action);
  assert.deepEqual(removed, ['openai-auth']);
});

test('browsing a cached model does not choose it or certify a connection', async () => {
  const selected: string[] = [];
  const page = createProvidersPage({
    registry: {names: () => ['local'], candidate: (_p: string, model: string) => ({selection: () => ({model, baseUrl: 'https://example.invalid/v1'})})} as unknown as ProvidersPageDeps['registry'],
    modelPool: {snapshot: () => [{provider: 'local', id: 'abc:latest'}], marks: {marks: () => ({tier: 1})},
      async syncProvider() {throw new Error('offline');}} as unknown as ProvidersPageDeps['modelPool'],
    management: {providerUsers: () => ({session: false, actors: [], automa: false}), usersLabel: () => [], async removeProvider() {}},
    commandOwner: () => 'logox', selection: () => ({provider: 'local', model: ''}),
    login: async () => 'cancelled', saveSelection: async candidate => {selected.push(candidate.selection().model);},
    signal: new AbortController().signal, isEnsembleBusy: () => false, refreshPage() {}});
  assert.equal((await page.action('refresh:local')).kind, 'command_error');
  assert.equal(page.rows()[0]?.state, 'error');
  assert.equal(page.rows()[0]?.lastError, 'Request failed');
  assert.equal(page.rows()[0]?.current, false);
  assert.equal((await page.action('use:local:stale')).kind, 'command_error');
  assert.deepEqual(selected, []);
  await page.action('use:local:abc:latest');
  assert.deepEqual(selected, ['abc:latest']);
});

test('Application /providers tab opens Providers page with actions support', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-providers-tab-'));
  try {
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'openai', model: 'gpt-4o'}}, {}, cwd, cwd);
    const mockProvider: Provider = {
      async respond() {
        return {message: {role: 'assistant', text: 'LOGOX_PROVIDER_READY'}, stop: 'complete'};
      },
    };

    const app = await createApplication({
      cwd,
      config,
      provider: mockProvider,
      sessionId: 'test-providers-session', env: {}, authPath: join(cwd, 'auth.json'),
      resourceOptions: {home: cwd, boundary: cwd},
    });

    try {
      // 1. Submit /providers opens the page on 'providers' tab
      await app.submit('/providers');
      const snapshot = app.surfaces.getSnapshot();
      assert.equal(snapshot?.kind, 'page');
      if (snapshot?.kind === 'page') {
        assert.equal(snapshot.initialTab, 'providers');
        const provTab = snapshot.tabs.find(t => t.id === 'providers');
        assert.ok(provTab, 'Providers tab should exist in tabs list');
        assert.ok(provTab.rows?.some(row => row.kind === 'provider' && row.name === 'openai' && row.current));
        assert.ok(provTab.lines.some(l => l.includes('Provider:')), 'Should display provider details');
        assert.ok(provTab.lines.some(l => l.includes('Models')), 'Should display models section');
      }

      // 2. Trigger test action
      if (snapshot?.kind === 'page') {
        await app.surfaces.triggerTabAction(snapshot.id, 'providers', 'test:openai');
        const updated = app.surfaces.getSnapshot();
        if (updated?.kind === 'page') {
          const updatedTab = updated.tabs.find(t => t.id === 'providers')!;
          assert.ok(updatedTab.lines.some(l => l.includes('Connected') || l.includes('Connection failed')), 'Status should reflect connection test');
        }
      }
    } finally {
      await app.close();
    }
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('/provider is removed, including parameter forms; /providers remains the management page', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-provider-status-'));
  try {
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'openai', model: 'gpt-4o'}}, {}, cwd, cwd);
    const mockProvider: Provider = {
      async respond() {
        return {message: {role: 'assistant', text: 'LOGOX_PROVIDER_READY'}, stop: 'complete'};
      },
    };
    const app = await createApplication({
      cwd,
      config,
      provider: mockProvider,
      sessionId: 'test-provider-status-session',
      authPath: join(cwd, 'auth.json'),
      resourceOptions: {home: cwd, boundary: cwd},
    });
    try {
      for (const command of ['/provider', '/provider deepseek', '/provider check', '/provider logout openai']) {
        await assert.rejects(app.submit(command), /Unknown command/);
        assert.equal(app.surfaces.getSnapshot(), null);
      }
      assert.equal(app.store.getSnapshot().activities.length, 0, 'Removed commands cannot invoke a model');
      await app.submit('/help');
      const help = app.surfaces.getSnapshot(); assert.ok(help?.kind === 'result');
      const lines = help.text;
      assert.doesNotMatch(lines, /\/provider(?=\s|$)/);
      assert.match(lines, /\/providers\b/);
      app.surfaces.cancel();
      await app.submit('/providers');
      const surface = app.surfaces.getSnapshot();
      assert.equal(surface?.kind, 'page');
      if (surface?.kind !== 'page') throw new Error('Providers page expected');
      assert.equal(surface.initialTab, 'providers');
    } finally {
      await app.close();
    }
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});
