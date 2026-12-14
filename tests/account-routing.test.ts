import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage, type OAuthToken} from '../src/providers/auth.js';
import {CustomProviderStorage} from '../src/providers/custom-storage.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {createProvider} from '../src/providers/http.js';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {modelTable} from '../src/providers/model-table.js';

const signal = () => new AbortController().signal;
const token: OAuthToken = {access_token: 'eyJfixture-access', refresh_token: 'fixture-refresh', expires_at: Date.now() + 3_600_000, account_id: 'acct'};
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-accounts-')));
  const auth = new AuthStorage(join(root, 'auth.json')), customStorage = new CustomProviderStorage(join(root, 'custom-providers.json'));
  await auth.saveOAuth('openai-auth', token, signal());
  await customStorage.save({name: 'openai-auth', base_url: 'https://api.openai.com/v1', kind: 'openai_compat', catalog: true, models: ['gpt-5.5'], default_model: 'gpt-5.5'});
  return {root, auth, customStorage, done: () => rm(root, {recursive: true, force: true})};
}

test('account and API-key providers can be signed in at once and each resolves its own settings', async () => {
  const f = await fixture();
  try {
    await f.auth.save('openai', 'sk-openai-fixture', signal());
    const config = await loadConfig(f.root, {permissions: {mode: 'default'}, provider: {name: 'deepseek', model: 'deepseek-flash'}}, {}, f.root, f.root);
    const registry = new ProviderRegistry(config, {}, async () => {throw new Error('No real network');}, f.auth, f.customStorage);
    await registry.syncCustom();
    await registry.customStorage.save({name: 'openai', base_url: 'https://api.openai.com/v1', kind: 'openai_compat', catalog: true}); await registry.syncCustom();
    assert.ok(registry.names().includes('openai') && registry.names().includes('openai-auth'));
    const key = await registry.candidate('openai', 'gpt-5.5').settings(), account = await registry.candidate('openai-auth', 'gpt-5.5').settings();
    assert.equal(key.key, 'sk-openai-fixture'); assert.equal(account.key, token.access_token);
    assert.equal(key.baseUrl, account.baseUrl);
    assert.equal(key.thinkingProtocol, 'reasoning-effort'); assert.equal(account.thinkingProtocol, 'reasoning-effort', 'the account provider shares the OpenAI reasoning protocol');
    assert.deepEqual(registry.capacity('openai-auth', 'gpt-5.5'), {...registry.capacity('openai', 'gpt-5.5'), identity: registry.capacity('openai-auth', 'gpt-5.5').identity});
    assert.equal(modelTable.catalogsFor('openai-auth', {oauth: true, baseUrl: 'https://api.openai.com/v1'})[0], 'openai-codex', 'the account provider prefers the subscription catalog');
    assert.ok(registry.tableHit('openai-auth', 'gpt-5.5'));
    // The account always speaks streaming Responses; the key provider keeps Chat Completions.
    const urls: string[] = [];
    const respond = async (settings: typeof key) => {
      await createProvider(settings, async input => {
        urls.push(String(input));
        return new Response('data: ' + JSON.stringify({type: 'response.output_text.delta', delta: 'Ready'}) + '\n\n' + 'data: ' + JSON.stringify({type: 'response.completed', response: {status: 'completed'}}) + '\n\ndata: [DONE]\n\n');
      }).respond({system: '', messages: [{role: 'user', text: 'Fixture'}], tools: []}, () => {}, signal()).catch(() => undefined);
    };
    await respond(account); await respond(key);
    assert.match(urls[0]!, /\/responses$/); assert.match(urls[1]!, /\/chat\/completions$/);
    // Signing the account out leaves the key provider alone, and the account provider then fails explicitly.
    await f.auth.remove('openai-auth');
    await assert.rejects(registry.candidate('openai-auth', 'gpt-5.5').settings(), /not logged in/);
    assert.equal((await registry.candidate('openai', 'gpt-5.5').settings()).key, 'sk-openai-fixture');
  } finally {await f.done();}
});

test('a stale openai reference without its own key fails explicitly instead of falling back to the account', async () => {
  const f = await fixture();
  try {
    const config = await loadConfig(f.root, {permissions: {mode: 'default'}, provider: {name: 'openai', model: 'gpt-5.5'}}, {}, f.root, f.root);
    const registry = new ProviderRegistry(config, {}, async () => {throw new Error('No real network');}, f.auth, f.customStorage);
    await registry.syncCustom();
    await assert.rejects(registry.settings(), error => error instanceof Error && /Provider openai is not logged in/.test(error.message));
    assert.equal((await registry.candidate('openai-auth', 'gpt-5.5').settings()).key, token.access_token);
  } finally {await f.done();}
});

test('starting a project does not rewrite credentials or provider names', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-accounts-')));
  try {
    const dir = join(root, '.logox');
    await mkdir(dir);
    const path = join(dir, 'auth.json'), auth = new AuthStorage(path);
    await auth.saveOAuth('openai', token, signal());
    const original = await readFile(path);
    const app = await createApplication({cwd: root, resourceOptions: {home: root, boundary: root}, env: {}, authPath: path});
    await app.close();
    assert.deepEqual(await readFile(path), original);
  } finally {await rm(root, {recursive: true, force: true});}
});
