import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {readOnboardingPrefs} from '../src/config/onboarding-preferences.js';
import {ConnectionError, routeName, runFirstRun, shortlist, type FirstRunDeps} from '../src/providers/first-run.js';
import type {WizardAnswer, WizardProviderRow, WizardQuestion} from '../src/providers/login-wizard.js';
import {InputRejected} from '../src/runtime/input-rejected.js';

const rows: readonly WizardProviderRow[] = [
  {name: 'deepseek', custom: false, saved: false, baseUrl: 'https://api.deepseek.com', kind: 'openai_compat'},
  {name: 'openai-auth', custom: false, saved: false, baseUrl: 'https://api.openai.com/v1', account: true},
];
type Reply = string | null | ((question: WizardQuestion) => string | null);
/** Answers the pages in order; null is Esc. A string that is an option's id chooses it, any other is typed. */
function script(replies: readonly Reply[], over: Partial<FirstRunDeps> = {}) {
  const asked: WizardQuestion[] = [], log: string[] = []; let model = '', provider = '', look = 'moonlight', on = true, next = 0;
  const deps: FirstRunDeps = {
    ask: async (question): Promise<WizardAnswer> => {
      asked.push(question);
      assert.ok(next < replies.length, 'unexpected page: ' + question.question);
      const reply = replies[next++]!, value = typeof reply === 'function' ? reply(question) : reply;
      if (value === null) return {status: 'cancelled'};
      return {status: 'answered', value, selected: question.options?.some(item => item.id === value) ? [value] : []};
    },
    hold: (_wait, work) => work(new AbortController().signal),
    name: () => undefined, saveName: async name => {log.push('name ' + name);},
    rows: async () => rows, template: name => name === 'deepseek' ? {label: 'DeepSeek', starters: ['deep-pro']} : name === 'openai-auth' ? {label: 'ChatGPT account', starters: []} : undefined,
    current: () => ({provider, model}),
    models: async () => ['deep-flash', 'deep-pro'], facts: () => ({window: 1_000_000}),
    connect: async choice => {provider = choice.record.name; model = choice.model; log.push(`connect ${choice.record.name} ${choice.record.base_url} ${choice.key ?? '-'} ${choice.model} ${choice.window ?? '-'}`);},
    signIn: async () => true,
    look: {current: () => look, show: name => {log.push('show ' + name);}, keep: async name => {look = name; log.push('look ' + name);}},
    critters: {shown: () => on, show: () => {}, keep: async value => {on = value; log.push('critters ' + value);}},
    ...over,
  };
  return {asked, log, run: async () => {const outcome = await runFirstRun(deps); assert.equal(next, replies.length, 'every reply is used'); return outcome;}};
}

test('four numbered pages: a name, a model that answered, and the look', async () => {
  const f = script(['小林', 'deepseek', 'sk-1', question => question.options![0]!.id, 'morning', 'on']);
  assert.equal(await f.run(), 'connected');
  assert.deepEqual(f.log, ['name 小林', 'connect deepseek https://api.deepseek.com sk-1 deep-pro -', 'look morning', 'critters true']);
  assert.deepEqual(f.asked.map(question => question.step?.at), [1, 2, 2, 3, 4, 4]);
  assert.ok(f.asked.every(question => question.step?.of === 4));
  assert.match(f.asked[2]!.detail!, /api\.deepseek\.com only/, 'the person reads where the key goes before pasting it');
});

test('the name can be skipped, and without a model the look is still asked', async () => {
  const f = script(['', '__later', 'moonlight', 'off']);
  assert.equal(await f.run(), 'later');
  assert.deepEqual(f.log, ['look moonlight', 'critters false']);
});

test('Esc is one page back, and on the first page it puts the setup off', async () => {
  const f = script(['', 'deepseek', null, 'deepseek', 'k', null, null, null]);
  assert.equal(await f.run(), 'closed');
  assert.deepEqual(f.asked.map(question => question.question).slice(-3), ['Which model should Logox start with?', 'Where do your models come from?', 'What should Logox call you?']);
  assert.deepEqual(f.log, [], 'nothing is saved before a model is chosen');
  assert.deepEqual(f.asked[3]!.defaultSelected, ['deepseek'], 'the list is where the person left it');
});

test('a refused key, a silent address and a service without a list are told apart', async () => {
  const problems = [new ConnectionError('key', 401), new ConnectionError('address'), new ConnectionError('list', 503)];
  const f = script(['', 'deepseek', 'bad', 'good', 'good', 'good', 'deep-pro', 'moonlight', 'on'], {models: async () => {const problem = problems.shift(); if (problem) throw problem; return ['deep-pro'];}});
  assert.equal(await f.run(), 'connected');
  const again = f.asked.slice(3, 6);
  assert.match(again[0]!.error!, /does not accept this key/); assert.equal(again[0]!.keepDraft, false, 'a refused key is not offered again');
  assert.match(again[1]!.error!, /No answer from api\.deepseek\.com/); assert.equal(again[1]!.keepDraft, true);
  assert.match(again[2]!.error!, /HTTP 503/);
});

test('another service: a port is enough, no key is fine, and an unknown reading size is asked for', async () => {
  const f = script(['', '__other', 'nonsense', '8045', 'completions', '', 'my-model', 'lots', '64k', 'moonlight', 'on'],
    {models: async () => {throw new ConnectionError('list', 404);}, facts: () => ({})});
  assert.equal(await f.run(), 'connected');
  assert.ok(f.log.includes('connect local-8045 http://127.0.0.1:8045/v1  my-model 64000'), f.log.join('\n'));
  assert.match(f.asked[3]!.error!, /Not an address/);
  assert.match(f.asked[6]!.detail!, /does not list its models/, 'nothing is claimed that was not checked');
  assert.match(f.asked[8]!.error!, /Not a size/);
});

test('a typed model has to exist when the service said what it has', async () => {
  const f = script(['', 'deepseek', 'k', 'deep-pr', 'deep-flash', 'moonlight', 'on']);
  assert.equal(await f.run(), 'connected');
  assert.match(f.asked[4]!.error!, /no model called deep-pr/);
});

test('leaving the look by Esc shows the old one again', async () => {
  const f = script(['', '__later', question => {question.onHighlight!('morning'); return null;}, null, null]);
  assert.equal(await f.run(), 'closed');
  assert.deepEqual(f.log, ['show morning', 'show moonlight']);
});

test('the first list is short: recommended, then newest, without variants or models that do not talk', () => {
  const ids = ['gpt-4o', 'gpt-5', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.2-sol-healthcare', 'text-embedding-3-large', 'gpt-5.6-sol', 'gpt-6-luna', 'whisper-1', 'gpt-4o-2024-08-06'];
  assert.deepEqual(shortlist(ids, ['gpt-9', 'gpt-6.2-sol']), ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5']);
  assert.deepEqual(shortlist(['b', 'a'], []), ['b', 'a'], 'a short list keeps the order of the service');
});

test('a service is named after its address', () => {
  assert.equal(routeName('https://api.moonshot.cn/v1', []), 'moonshot');
  assert.equal(routeName('http://127.0.0.1:8045/v1', []), 'local-8045');
  assert.equal(routeName('https://openrouter.ai/api/v1', ['openrouter']), 'openrouter-2');
});

async function fixture(fetcher: typeof fetch) {
  const home = await mkdtemp(join(tmpdir(), 'logox-first-run-'));
  const config = await loadConfig(home, {permissions: {mode: 'default'}}, {}, home, home);
  const app = await createApplication({cwd: home, config, resourceOptions: {home, boundary: home}, env: {}, authPath: join(home, 'auth.json'), fetcher});
  let key = -1;
  const page = async () => {
    for (let i = 0; i < 400; i++) {
      const wizard = app.authentication.getSnapshot()?.wizard;
      if (wizard && wizard.key !== key && wizard.wait === undefined) {key = wizard.key; return wizard.questions[0]!;}
      await delay(5);
    }
    throw new Error('no page');
  };
  return {home, app, page, choose: (id: string) => app.authentication.answerWizard({selected: [id]}), write: (custom: string) => app.authentication.answerWizard({selected: [], custom}),
    json: async (name: string) => JSON.parse(await readFile(join(home, '.logox', name), 'utf8')),
    close: async () => {await app.close(); await rm(home, {recursive: true, force: true});}};
}

test('/setup in the application saves a service that works, and the sheet never closes between its pages', {timeout: 20_000}, async () => {
  const seen: string[] = [];
  const f = await fixture(async (input, init) => {
    seen.push(String(input) + ' ' + (new Headers(init?.headers).get('authorization') ?? '-'));
    return new Headers(init?.headers).get('authorization') === 'Bearer sk-good' ? new Response(JSON.stringify({data: [{id: 'moon-large'}, {id: 'moon-small'}]})) : new Response('{}', {status: 401});
  });
  try {
    await assert.rejects(f.app.submit('hello'), (error: unknown) => error instanceof InputRejected && /Run \/setup/.test(error.message), 'a message without a model stays in the composer');
    await f.app.submit('/setup');
    let gaps = 0;
    const stop = f.app.authentication.subscribe(() => {if (!f.app.authentication.getSnapshot()) gaps++;});
    await f.page(); f.write('Ada');
    await f.page(); f.choose('__other');
    await f.page(); f.write('https://api.moonshot.test/v1');
    await f.page(); f.choose('completions');
    await f.page(); f.write('sk-bad');
    const refused = await f.page(); assert.match(refused.error!, /does not accept this key/); assert.equal(f.app.authentication.wizardDraft(), undefined);
    f.write('sk-good');
    assert.deepEqual((await f.page()).options!.map(option => option.id), ['moon-large', 'moon-small']);
    assert.ok(!JSON.stringify(f.app.authentication.getSnapshot()).includes('sk-good'));
    f.choose('moon-small');
    assert.match((await f.page()).question, /How much can moon-small read/); f.choose('200000');
    assert.match((await f.page()).question, /Night or day/); f.choose('morning');
    assert.match((await f.page()).question, /critters/);
    assert.equal(gaps, 0); f.choose('off');
    for (let i = 0; i < 200 && f.app.authentication.getSnapshot(); i++) await delay(5);
    stop();
    for (let i = 0; i < 200 && !readOnboardingPrefs(f.home).completed; i++) await delay(5);
    assert.equal(readOnboardingPrefs(f.home).completed, true);
    const preference = await f.json('model-preferences.json');
    assert.equal(preference.provider, 'moonshot'); assert.equal(preference.model, 'moon-small');
    assert.equal((await f.json('model-overrides.json')).models['moonshot/moon-small'].context_window, 200_000);
    assert.equal((await f.json('custom-providers.json')).moonshot.base_url, 'https://api.moonshot.test/v1');
    const look = await f.json('ui-preferences.json'); assert.equal(look.retroTheme, 'morning'); assert.equal(look.theater, 'off');
    assert.equal((await f.json('user-profile.json')).name, 'Ada');
    assert.ok(seen.every(line => line.startsWith('https://api.moonshot.test/v1/models ')), 'keys go to the address the person gave, and nowhere else');
    const welcomes = f.app.store.getSnapshot().messages.filter(message => message.systemPresentation === 'welcome');
    assert.match(welcomes.at(-1)!.text, /moonshot\/moon-small/);
  } finally {await f.close();}
});

test('Esc stops a check that takes too long, and closing the application ends the setup', {timeout: 20_000}, async () => {
  const f = await fixture((_input, init) => new Promise((_resolve, reject) => {init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));}));
  try {
    await f.app.submit('/setup');
    await f.page(); f.write('');
    await f.page(); f.choose('deepseek');
    await f.page(); f.write('sk-slow');
    for (let i = 0; i < 200 && !f.app.authentication.getSnapshot()?.wizard?.wait; i++) await delay(5);
    assert.match(f.app.authentication.getSnapshot()!.wizard!.wait!, /Connecting to api\.deepseek\.com/);
    f.app.authentication.back();
    const again = await f.page(); assert.equal(again.error, undefined, 'the person stopped it, nothing went wrong');
    assert.equal(f.app.authentication.wizardDraft()?.custom, 'sk-slow', 'the key is still there');
    f.app.authentication.cancel();
    for (let i = 0; i < 100 && f.app.authentication.getSnapshot(); i++) await delay(5);
    assert.equal(f.app.authentication.getSnapshot(), null);
  } finally {await f.close();}
});
