import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createApplication, createSessionApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {themeRevision} from '../src/config/theme-palette.js';
import {userLabel} from '../src/config/user-profile.js';
import {createSharedServices} from '../src/host/shared-services.js';
import {ProjectHost} from '../src/project-host.js';
import {ProviderRegistry} from '../src/providers/registry.js';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'logox-shared-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = join(root, 'home'), a = join(root, 'a'), b = join(root, 'b');
  await Promise.all([mkdir(join(home, '.logox'), {recursive: true}), mkdir(a), mkdir(b)]);
  return {home, a, b, root};
}

test('shared stores propagate committed permissions and stay usable after either project closes', async t => {
  const {home, a, b, root} = await fixture(t);
  let replays = 0;
  const unused = async (): Promise<never> => {throw new Error('Unexpected eval operation');};
  const config = await loadConfig(a, {permissions: {mode: 'default'}}, {}, home, root);
  const shared = await createSharedServices({home, config, interactive: false, evalRunner: () => ({
    estimate: unused, start: unused, status: unused, cancel: unused,
    async replay() {replays++; return {ok: true, details: []};},
  })});
  const open = (cwd: string) => ProjectHost.open({cwd, shared, env: {}, resourceOptions: {boundary: root}}, createSessionApplication);
  const first = await open(a);
  try {
    const revision = themeRevision();
    await first.ui.saveName('Ada');
    const second = await open(b);
    try {
      assert.equal(themeRevision(), revision);
      assert.equal(userLabel(), 'Ada');
      assert.equal(first.ui, second.ui);
      assert.equal(first.evals, second.evals);
      assert.equal(first.registry.auth, second.registry.auth);
      assert.equal(first.registry.customStorage, second.registry.customStorage);
      assert.notEqual(first.registry, second.registry);
      assert.equal(first.statusbar, second.statusbar);
      assert.equal(first.actors.modelStorage, second.actors.modelStorage);
      const actor = first.actors.list()[0]!.id, original = second.actors.find(actor)!.defaultModel;
      const override = {provider: 'fixture', model: 'shared'};
      await first.actors.modelStorage.save(actor, override);
      assert.deepEqual(second.actors.find(actor)!.defaultModel, override);
      await first.actors.modelStorage.save(actor, undefined);
      assert.deepEqual(second.actors.find(actor)!.defaultModel, original);
      const provider = first.registry.selection().provider;
      first.modelPool.setMockModels([{provider, id: 'shared'}]);
      assert.ok(second.modelPool.snapshot().some(model => model.id === 'shared'));
      second.modelPool.forget(provider);
      assert.equal(first.modelPool.snapshot().length, 0);
      const transport = shared.transports.get({HTTP_PROXY: 'http://LOCALHOST:80', NO_PROXY: 'b,a'});
      assert.equal(transport, shared.transports.get({http_proxy: 'http://localhost/', no_proxy: 'a, b'}));
      assert.notEqual(transport, shared.transports.get({http_proxy: 'http://localhost/', no_proxy: 'b'}));
      const left = first.permissions, right = second.permissions;
      assert.equal(right.mode, 'default');
      const changes: string[] = [];
      right.subscribe(change => changes.push(change.scope));
      await left.setMode('auto');
      assert.equal(right.mode, 'auto');
      assert.equal(shared.permissionMode.get(), 'auto');
      assert.equal(JSON.parse(await readFile(join(home, '.logox', 'permission-mode.json'), 'utf8')).mode, 'auto');
      const rule = await left.add({scope: 'user', decision: 'deny', tool: 'shell', pattern: 'npm test'});
      const target = {tool: 'shell', command: 'npm test', paths: [], risky: false};
      assert.equal(right.evaluate(target).decision, 'deny');
      assert.equal(left.evaluate(target).decision, 'deny');
      await Promise.all([right.flushStats(), left.flushStats()]);
      assert.equal(left.snapshot().find(item => item.id === rule.id)?.hits, 2);
      assert.deepEqual(changes, ['mode', 'user']);
      await right.revoke(rule.id);
      assert.equal(left.evaluate(target).decision, 'allow');
      await Promise.all([left, right].map((engine, i) => engine.add({scope: 'user', decision: 'deny', tool: 'shell', pattern: 'test' + i})));
      assert.deepEqual(left.snapshot(), right.snapshot());
      assert.equal(left.snapshot().length, 2);
      await left.add({scope: 'project', decision: 'deny', tool: 'shell', pattern: 'npm test'});
      assert.equal(right.evaluate(target).decision, 'allow');
      await writeFile(join(home, '.logox', 'user-permissions.json'), JSON.stringify({version: 1, rules: []}));
      await shared.userRules.reload();
      assert.equal(right.snapshot().length, 0);
      assert.equal(left.snapshot().length, 1);
      right.guardModeChanges(() => {throw new Error('Workspace busy');});
      await assert.rejects(left.setMode('creative'), /Workspace busy/);
      assert.equal(shared.permissionMode.get(), 'auto');
    } finally {await second.close();}
    await first.permissions.setMode('default');
    assert.equal(second.permissions.mode, 'auto', 'a disposed engine no longer follows mode changes');
    await first.permissions.add({scope: 'user', decision: 'deny', tool: 'shell', pattern: 'git push'});
    assert.equal(second.permissions.snapshot().length, 0);
    await first.evals.actions(unused).replay('example');
    assert.equal(replays, 1);
  } finally {await first.close(); await shared.close();}
});

test('live sessions follow display name changes without reopening a host', async t => {
  const {home, a, b, root} = await fixture(t);
  const shared = await createSharedServices({home, interactive: false});
  const open = (cwd: string) => createApplication({cwd, shared, env: {}, interactive: false, resourceOptions: {boundary: root}});
  const first = await open(a);
  try {
    const second = await open(b);
    try {
      await first.submit('/name Ada');
      await second.submit('/name');
      assert.match(second.store.getSnapshot().messages.at(-1)!.text, /Preferred name: Ada/);
      await second.submit('/name --reset');
      await first.submit('/name');
      assert.match(first.store.getSnapshot().messages.at(-1)!.text, /No preferred name set/);
    } finally {await second.close();}
  } finally {await first.close(); await shared.close();}
});

test('two registries share one OAuth refresh through durable token rotation and can retry a failure', async t => {
  const {home, a, root} = await fixture(t);
  const shared = await createSharedServices({home, interactive: false});
  const config = await loadConfig(a, {provider: {name: 'openai-auth', model: 'test'}}, {}, home, root);
  let calls = 0;
  const fetcher: typeof fetch = async (_url, init) => {
    calls++;
    assert.match(String(init?.body), /refresh_token=previous/);
    return Response.json({access_token: 'renewed', refresh_token: 'rotated', expires_in: 3600});
  };
  const make = () => new ProviderRegistry(config, {}, fetcher, shared.authStorage, shared.customProviders);
  const one = make(), two = make();
  try {
    const auth = shared.authStorage;
    await auth.saveOAuth('openai-auth', {access_token: 'old', refresh_token: 'previous', expires_at: 1}, new AbortController().signal);
    const fail = () => auth.refreshOAuth('openai-auth', async () => {throw new Error('Refresh failed');});
    const pending = fail();
    assert.equal(pending, fail());
    await assert.rejects(pending, /Refresh failed/);
    const settings = await Promise.all([one.settings(), two.settings()]);
    assert.equal(calls, 1);
    assert.deepEqual(settings.map(item => item.key), ['renewed', 'renewed']);
    const saved = await auth.credential('openai-auth');
    assert.ok(saved?.type === 'oauth');
    assert.equal(saved.refresh_token, 'rotated');
    assert.equal((await two.settings()).key, 'renewed');
    assert.equal(calls, 1);
  } finally {await one.close(); await two.close(); await shared.close();}
});

test('workspace capacity in config.toml has strict integer defaults and bounds', async t => {
  const {home, a, root} = await fixture(t);
  async function read(body: string) {
    await writeFile(join(home, '.logox', 'config.toml'), body);
    return (await loadConfig(a, {}, {}, home, root)).workspace;
  }
  assert.deepEqual(await read(''), {maxActiveHosts: 4, idleEvictMs: 600000});
  assert.deepEqual(await read('[workspace]\nmaxActiveHosts = 8\nidleEvictMs = 60000'), {maxActiveHosts: 8, idleEvictMs: 60000});
  assert.deepEqual(await read('[workspace]\nmaxActiveHosts = 1'), {maxActiveHosts: 1, idleEvictMs: 600000});
  for (const bad of ['maxActiveHosts = 0', 'maxActiveHosts = 9', 'maxActiveHosts = 1.5', 'idleEvictMs = 59999',
    'idleEvictMs = 60000.5', 'maxActiveHosts = "4"', 'unknown = 1']) await assert.rejects(read('[workspace]\n' + bad));
});
