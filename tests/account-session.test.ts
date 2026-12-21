import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AuthStorage} from '../src/providers/auth.js';
import {SessionAccount} from '../src/providers/session-account.js';
import {LoginFlow} from '../src/providers/login.js';
import {oauthPrincipal} from '../src/providers/oauth.js';
import {providerFailure, responseFailure, isRateLimitFailure} from '../src/providers/http.js';
import {createSessionHub} from '../src/session-hub.js';
import {loadConfig} from '../src/config/config.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {waitFor} from './wait-for.js';

const signal = new AbortController().signal;
async function setup() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-session-account-')));
  const root = join(cwd, '.logox'); await mkdir(root);
  const auth = new AuthStorage(join(root, 'auth.json'));
  const a = await auth.addOAuthProfile({access_token: 'oauth-fake-one', principal: 'first'}, signal, 'Personal');
  const b = await auth.addOAuthProfile({access_token: 'oauth-fake-two', principal: 'second'}, signal, 'Work');
  return {cwd, auth, a, b, cleanup: () => rm(cwd, {recursive: true, force: true})};
}

test('account selection crosses a tool call, not session or restart boundaries', {timeout: 30000}, async () => {
  const {cwd, auth, a, b, cleanup} = await setup();
  const config = await loadConfig(cwd, {provider: {name: 'openai-auth', model: 'gpt-5.5'}, kernel: {max_retries: 0}}, {}, cwd, cwd);
  const requests: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(ready => {release = ready;});
  const hub = await createSessionHub({cwd, config, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: auth.path,
    fetcher: async (url, init) => {
      if (String(url).endsWith('/models')) return Response.json({data: [{id: 'gpt-5.5'}]});
      assert.match(String(url), /\/responses$/);
      requests.push(new Headers(init?.headers).get('authorization')!);
      const first = requests.length === 1;
      if (first) await blocked;
      const reply = first ? {type: 'response.output_item.done', output_index: 0, item: {type: 'function_call', name: 'ListActors', call_id: 'call_1', arguments: '{}'}}
        : {type: 'response.output_text.delta', delta: 'OK\n\n' + synopsisBlock({title: 'Finished', summary: 'Checked.'})};
      return new Response([reply, {type: 'response.completed', response: {status: 'completed'}}].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n');
    }});
  const send = async (id: string) => {
    const app = hub.application(id)!;
    await hub.submit(id, 'Please check');
    await waitFor(() => app.isBusy(), busy => !busy, {label: 'task settled'});
  };
  try {
    const one = await hub.create(), two = await hub.create();
    const app = hub.application(one.id)!, flow = app.authentication;
    await hub.submit(one.id, 'Check the roster');
    await waitFor(() => requests.length, n => n > 0, {label: 'entered mock network'});
    const panel = app.submit('/login openai-auth', 'logox', {mode: 'queue'});
    // Account-only changes are allowed, not provider-wide deletion.
    await waitFor(flow.getSnapshot, s => !!s?.accounts, {label: 'select while busy'});
    assert.equal(flow.getSnapshot()?.accounts?.selected, a);
    assert.equal(flow.getSnapshot()?.accounts?.locked, true);
    await flow.accountAction({kind: 'delete'});
    assert.equal(flow.getSnapshot()?.phase, 'accounts');
    assert.doesNotMatch(JSON.stringify(flow.getSnapshot()), /oauth-fake-|principal|first|second/);
    await flow.accountAction({kind: 'use', id: b}); await panel;
    assert.deepEqual(app.status('logox').account, {label: 'Personal', next: 'Work'});
    assert.deepEqual(requests, ['Bearer oauth-fake-one']);
    release();
    await waitFor(() => app.isBusy(), busy => !busy, {label: 'tool result delivered'});
    assert.deepEqual(requests, ['Bearer oauth-fake-one', 'Bearer oauth-fake-one']);
    await send(one.id); assert.equal(requests.at(-1), 'Bearer oauth-fake-two');
    await send(two.id); assert.equal(requests.at(-1), 'Bearer oauth-fake-one');
    const manage = app.submit('/login openai-auth', 'logox', {mode: 'queue'});
    await waitFor(flow.getSnapshot, s => !!s?.accounts, {label: 'change default'});
    await flow.accountAction({kind: 'default', id: b}); flow.back(); await manage;
    await send(two.id); assert.equal(requests.at(-1), 'Bearer oauth-fake-one');
    const three = await hub.create(); await send(three.id); assert.equal(requests.at(-1), 'Bearer oauth-fake-two');
    await hub.stopSession(two.id); await hub.open(two.id);
    await send(two.id); assert.equal(requests.at(-1), 'Bearer oauth-fake-one');
    const saved = await hub.application(two.id)!.journal.load(two.id, 'logox');
    assert.doesNotMatch(JSON.stringify(saved), /oauth-fake-one|oauth-fake-two|Personal/);
    await assert.rejects(app.submit('/providers logout openai-auth', 'logox', {mode: 'queue'}), /removing all/);
    await auth.removeOAuthProfile(a);
    const before = requests.length;
    await send(two.id); assert.equal(requests.length, before, 'no default fallback');
    assert.equal(hub.application(two.id)!.store.getSnapshot().activities.at(-1)?.status, 'failed');
  } finally {release(); await hub.shutdown(); await cleanup();}
});

test('child queued under one turn retains that identity; the next queued human uses the new selection', async () => {
  const {auth, a, b, cwd, cleanup} = await setup();
  try {
    let saved = false;
    const session = await new SessionAccount(auth, cwd, () => saved).open();
    saved = true; await session.persist();
    const start = session.capture(true);
    await start('logox', async () => {
      const child = session.capture(false), human = session.capture(true);
      await session.select(b);
      await child('actor', async () => {assert.equal(session.current(), a);});
      await human('other', async () => {assert.equal(session.current(), b);});
      assert.equal(session.current(), a);
    });
    assert.deepEqual(JSON.parse(await readFile(join(cwd, 'account.json'), 'utf8')), {id: b});
  } finally {await cleanup();}
});

test('late rotations cannot undo sign-out, overwrite reauthorization, or migrate to another profile', async () => {
  const {auth, a, b, cleanup} = await setup();
  try {
    for (const remove of [false, true]) {
      await auth.reauthorizeOAuthProfile(a, {principal: 'first', access_token: 'old', expires_at: 1}, signal);
      const task = auth.refreshOAuth('openai-auth', async () => {
        await auth.setDefaultOAuthProfile(b);
        if (remove) await auth.removeOAuthProfile(a);
        else await auth.reauthorizeOAuthProfile(a, {principal: 'first', access_token: 'newer'}, signal);
        return {access_token: 'delayed'};
      }, a);
      if (remove) await assert.rejects(task, /no longer/); else assert.equal((await task).access_token, 'newer');
      assert.equal(await auth.key('openai-auth'), 'oauth-fake-two');
    }
    await auth.removeOAuthProfile(b);
    await writeFile(auth.path, JSON.stringify({'openai-auth': {type: 'oauth', access_token: 'original'}}));
    const [original] = await auth.oauthProfiles();
    await auth.addOAuthProfile({access_token: 'added'}, signal);
    assert.equal(await auth.key('openai-auth'), 'original');
    await assert.rejects(auth.reauthorizeOAuthProfile(original!.id, {access_token: 'other'}, signal));
  } finally {await cleanup();}
});

test('new browser sign-in adds without selecting; wrong reauthorization cannot repoint an existing session', async () => {
  const {auth, a, cwd, cleanup} = await setup();
  try {
    // New session: adopt the default before opening the add-account flow.
    const accounts = await new SessionAccount(auth, cwd, () => false).open();
    const token = {access_token: 'another', principal: 'different'};
    const flow = new LoginFlow(auth, () => assert.fail('must not change models'), fetch,
      async () => ({authUrl: 'https://example.invalid/', waitForToken: async () => token, cancel() {}}), accounts);
    const pending = flow.chooseAccount();
    await waitFor(flow.getSnapshot, state => !!state?.accounts, {label: 'chooser'});
    await flow.accountAction({kind: 'add'});
    assert.equal(flow.getSnapshot()?.accounts?.items.length, 3);
    assert.equal(accounts.current(), a);
    await flow.accountAction({kind: 'reauth', id: a});
    assert.match(flow.getSnapshot()!.error, /verify/);
    assert.equal(await auth.key('openai-auth'), 'oauth-fake-one');
    flow.cancel(); assert.equal(await pending, 'closed');
    const jwt = (user: string) => 'x.' + Buffer.from(JSON.stringify({sub: user})).toString('base64url') + '.x';
    assert.notEqual(oauthPrincipal(jwt('one'), ''), oauthPrincipal(jwt('two'), ''));
    assert.equal(oauthPrincipal(null, 'opaque'), undefined);
  } finally {await cleanup();}
});

test('a missing default or unbound history never borrows another login', async () => {
  const {auth, a, b, cwd, cleanup} = await setup();
  try {
    await auth.removeOAuthProfile(a);
    assert.equal(await auth.credential('openai-auth'), undefined);
    assert.equal((await new SessionAccount(auth, cwd, () => false).open()).current(), null);
    await auth.setDefaultOAuthProfile(b);
    const reopened = await new SessionAccount(auth, cwd, () => true).open();
    assert.equal(reopened.current(), null);
    await reopened.select(b);
    await auth.removeOAuthProfile(b);
    await auth.addOAuthProfile({access_token: 'unrelated'}, signal);
    assert.equal((await new SessionAccount(auth, cwd, () => true).open()).current(), b);
    assert.equal(await auth.credential('openai-auth', b), undefined);
  } finally {await cleanup();}
});

test('the uncoded ChatGPT Subscription Sharing limit stops retries without overriding other errors', () => {
  const message = 'The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.';
  for (const error of [responseFailure({message}), responseFailure({type: 'error', code: null, message}), providerFailure(429, {error: {message}})]) {
    assert.equal(error.category, 'quota'); assert.equal(error.retryable, false);
    assert.equal(error.diagnostic?.code, 'usage_limit_reached'); assert.equal(error.diagnostic?.resetAt, undefined);
    assert.equal(isRateLimitFailure(error), false);
  }
  for (const code of ['rate_limit_exceeded', 'server_error', 'unknown']) assert.equal(responseFailure({code, message}).retryable, true);
  assert.equal(responseFailure({type: 'invalid_request_error', message}).category, 'protocol');
  assert.equal(providerFailure(401, {error: {message}}).category, 'authentication');
  assert.equal(providerFailure(503, {error: {message}}).category, 'temporary');
  for (const text of ['Usage limit reached', 'Subscription Sharing usage limit', 'Example: ' + message]) {
    assert.equal(responseFailure({message: text}).retryable, true);
  }
});

test('a retry delay or invalid timestamp is not an account reset time', () => {
  for (const resets_at of [undefined, 1, -1, Infinity, 4102444800.5, '4102444800', 4102444800000]) {
    const error = providerFailure(429, {error: {code: 'usage_limit_reached', resets_at}}, 5000);
    assert.equal(error.diagnostic?.resetAt, undefined); assert.doesNotMatch(error.message, /Reset:/);
  }
});

test('explicit usage limits are not transient 429s and preserve a known reset time', () => {
  for (const status of [200, 429]) {
    const error = providerFailure(status, {error: {type: 'usage_limit_reached', resets_at: 4102444800}});
    assert.equal(error.category, 'quota'); assert.equal(error.retryable, false);
    assert.equal(isRateLimitFailure(error), false); assert.match(error.message, /2100-01-01/);
    assert.equal(error.diagnostic?.resetAt, 4102444800000);
  }
  assert.equal(providerFailure(429, {error: {code: 'rate_limit_exceeded'}}).retryable, true);
});
