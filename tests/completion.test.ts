import test from 'node:test';
import assert from 'node:assert/strict';
import {commandSuggestions, applyCommandSuggestion} from '../src/tui/commands/completion.js';
import {commandCatalog} from '../src/commands.js';
import {graphemes, type Draft} from '../src/tui/input/editor.js';
const context = {providers: ['deepseek', 'antigravity'], loginProviders: ['deepseek'], models: ['模型🙂', 'fixture']};
const draft = (text: string): Draft => ({text, cursor: graphemes(text).length});

test('命令目录补全现有命令、参数及中文模型，保留光标后的原文', () => {
  assert.deepEqual(commandSuggestions(draft('/'), context).map(item => item.label), commandCatalog.map(item => '/' + item.name));
  assert.equal(commandSuggestions(draft('/rena'), context)[0]?.replacement, '/rename');
  assert.deepEqual(commandSuggestions(draft('/rename Work with @tech'), context), []);
  const login = commandSuggestions(draft('/l'), context)[0]!;
  assert.deepEqual(applyCommandSuggestion(draft('/l'), login), draft('/login'));
  assert.equal(login.execute, true);
  const model = commandSuggestions(draft('/model'), context)[0]!;
  assert.equal(model.execute, true);
  assert.deepEqual(applyCommandSuggestion(draft('/model'), model), draft('/model '));
  assert.deepEqual(commandSuggestions(draft('/login '), context).map(item => item.label), ['deepseek']);
  assert.deepEqual(commandSuggestions(draft('/provider a'), context), [], 'Removed command has no argument completion');
  assert.ok(!commandCatalog.some(command => command.name === 'provider'));
  assert.ok(commandCatalog.some(command => command.name === 'providers'));
  assert.deepEqual(commandSuggestions(draft('/pro'), context).map(item => item.label), ['/providers']);
  assert.deepEqual(commandSuggestions(draft('/model 模'), context), []);
  assert.deepEqual(commandSuggestions(draft('/model '), context).map(item => item.label), ['logox', 'techne', 'kalon', 'aletheia', 'automa', 'anamnesis']);
  const modelItems = commandSuggestions(draft('/model '), context);
  assert.equal(modelItems.find(item => item.label === 'aletheia')?.description, 'Scout');
  assert.equal(modelItems.find(item => item.label === 'kalon')?.description, 'Polisher');
  assert.equal(modelItems.find(item => item.label === 'techne')?.description, 'Builder');
  assert.equal(modelItems.find(item => item.label === 'logox')?.description, 'Director');
  assert.equal(modelItems.find(item => item.label === 'automa')?.description, 'Stateless Worker');
  const actorCompletion = commandSuggestions(draft('/model a'), context).find(item => item.label === 'aletheia')!;
  assert.equal(actorCompletion.label, 'aletheia');
  assert.equal(actorCompletion.description, 'Scout');
  assert.equal(actorCompletion.execute, true);
  assert.deepEqual(applyCommandSuggestion(draft('/model a'), actorCompletion), draft('/model aletheia'));
  const middle = {text: '/proviDERS antigravity', cursor: 4};
  const provider = commandSuggestions(middle, context).find(item => item.label === '/providers')!;
  assert.deepEqual(applyCommandSuggestion(middle, provider), {text: '/providers antigravity', cursor: 10});
  for (const text of ['你好 /lo', '/unknown', '/login\n', '/cast 工作', '/provider antigravity 模型']) {
    assert.deepEqual(commandSuggestions(draft(text), context), []);
  }
});

test('@ 触发剧团角色联想补全，支持前缀筛选与制表符补全', () => {
  const atAll = commandSuggestions(draft('@'), context);
  assert.deepEqual(atAll.map(item => item.label), ['@logox', '@techne', '@kalon', '@aletheia']);
  assert.equal(atAll[0]!.execute, false);
  assert.equal(atAll.find(item => item.label === '@aletheia')?.description, 'Scout');
  assert.equal(atAll.find(item => item.label === '@kalon')?.description, 'Polisher');
  assert.equal(atAll.find(item => item.label === '@techne')?.description, 'Builder');
  assert.equal(atAll.find(item => item.label === '@logox')?.description, 'Director');

  const atTechne = commandSuggestions(draft('@t'), context);
  assert.equal(atTechne.length, 1);
  assert.equal(atTechne[0]!.label, '@techne');
  assert.deepEqual(applyCommandSuggestion(draft('@t'), atTechne[0]!), draft('@techne '));

  const atAletheia = commandSuggestions(draft('@al'), context);
  assert.equal(atAletheia.length, 1);
  assert.equal(atAletheia[0]!.label, '@aletheia');
  assert.deepEqual(applyCommandSuggestion(draft('@al'), atAletheia[0]!), draft('@aletheia '));

  const atKalon = commandSuggestions(draft('@k'), context);
  assert.equal(atKalon.length, 1);
  assert.equal(atKalon[0]!.label, '@kalon');
  assert.deepEqual(applyCommandSuggestion(draft('@k'), atKalon[0]!), draft('@kalon '));
});

import {createServer} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';

test('应用提供公开候选：模型查询缓存按提供商隔离，切换后立即更新', async () => {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({data: [{id: 'queried-one'}, {id: 'queried-two'}]}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const cwd = await mkdtemp(join(tmpdir(), 'logox-completion-'));
  const base_url = 'http://127.0.0.1:' + address.port + '/v1';
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'alpha'}, providers: {
    alpha: {kind: 'openai_compat', base_url, default_model: 'alpha-default'},
    beta: {kind: 'openai_compat', base_url, default_model: 'beta-default'},
  }}, {}, cwd, cwd);
  const app = await createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, authPath: join(cwd, 'auth.json')});
  try {
    assert.ok(app.commandContext().providers.includes('alpha'));
    assert.ok(!app.commandContext().loginProviders.includes('alpha'), '无认证本地接口不加入登录菜单');
    assert.deepEqual(app.commandContext().models, ['alpha-default']);
    await app.submit('/models');
    assert.equal(app.surfaces.getSnapshot()?.kind, 'result');
    app.surfaces.cancel();
    assert.deepEqual(app.commandContext().models, ['alpha-default', 'queried-one', 'queried-two', 'alpha/queried-one', 'alpha/queried-two']);
    await app.submit('/providers beta');
    assert.deepEqual(app.commandContext().models, ['beta-default', 'alpha/queried-one', 'alpha/queried-two']);
    await app.submit('/providers alpha');
    assert.deepEqual(app.commandContext().models, ['alpha-default', 'queried-one', 'queried-two', 'alpha/queried-one', 'alpha/queried-two']);
    await app.submit('/help');
    const page = app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'result');
    assert.ok(page.text.includes('/login [provider]') || page.text.includes('/login [提供商]'));
  } finally {
    await app.close(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, {recursive: true, force: true});
  }
});
