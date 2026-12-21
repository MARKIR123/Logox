import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import type {ModelRequest} from '../src/runtime/messages.js';
import {commandSuggestions} from '../src/tui/commands/completion.js';
import {createTestApplication} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

test('packaged interview appears through the actor command catalog with no fixed handler', async t => {
  const {app} = await fixture(t);
  const choice = commandSuggestions({text: '/gri', cursor: 4}, app.commandContext('kalon'))[0]!;
  assert.equal(choice.replacement, '/grill ');
  assert.equal(choice.execute, false);
  await app.submit('/help', 'kalon');
  const help = app.surfaces.getSnapshot();
  assert.ok(help?.kind === 'result');
  assert.match(help.text, /\/grill \[1-5\] \[topic\]/);
});

async function fixture(t: TestContext, override = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-grill-')));
  const home = join(root, 'home'), cwd = join(root, 'project');
  await mkdir(home); await mkdir(cwd);
  if (override) {
    const dir = join(cwd, '.logox', 'skills', 'techne');
    await mkdir(dir, {recursive: true});
    await writeFile(join(dir, 'grill.md'), '# Project interview');
  }
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, home, root);
  const requests: ModelRequest[] = [];
  const app = await createTestApplication({cwd, config, resourceOptions: {home}, env: {}, authPath: join(home, 'auth.json'),
    provider: {async respond(request) {
      requests.push(request);
      if (requests.length === 1 && !override) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [
        {id: 'lookup', name: 'Skill', arguments: JSON.stringify({action: 'search', query: 'grill'})}]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }}});
  t.after(async () => {try {await app.close();} finally {await rm(root, {recursive: true, force: true});}});
  async function submit(text: string, actor: string) {
    const start = requests.length;
    await app.submit(text, actor);
    await waitFor(() => requests.length > start && !app.ensemble.isBusy(), Boolean);
    return requests.slice(start);
  }
  return {app, submit, requests, cwd};
}

const deliveries = (request: ModelRequest) => request.messages.filter(m => m.role === 'context' && m.data?.slot === 'command' && m.data.name === 'grill');

test('an installed actor gets one interview on its first request, never as the human or as a permanent mode', async t => {
  const {app, submit} = await fixture(t);
  const topic = '/grill 4 我想知道团队在做什么\n只讨论，不要记录。';
  const turns = await submit(topic, 'kalon');
  assert.equal(turns.length, 2);
  for (const request of turns) {
    assert.match(request.system, /- grill: Socratic interview/);
    assert.doesNotMatch(request.system, /Grill: protect the original need/);
    assert.equal(deliveries(request).length, 1);
    const body = deliveries(request)[0]!.text;
    assert.match(body, /grill\.reference\.md/);
    assert.match(body, /5\. Challenge/);
    assert.match(body, /no decision note/);
    assert.ok(request.messages.some(m => m.role === 'user' && m.text === topic));
  }
  assert.ok(turns[1]!.messages.some(m => m.role === 'tool' && m.text.includes('grill.reference.md')));
  const [next] = await submit('只给我列一下文件。', 'kalon');
  assert.equal(deliveries(next!).length, 1, 'history only, no new invocation');
  const [plain] = await submit('请解释 /grill 是做什么的。', 'logox');
  assert.equal(deliveries(plain!).length, 0);
  assert.equal(deliveries((await submit('/grill', 'logox'))[0]!).length, 1);
  await assert.rejects(app.submit('/grilling'), /Unknown command/);
});

test('grill respects a project override and does not leak its body to other actors', async t => {
  const {app, submit, requests} = await fixture(t, true);
  assert.ok(!app.commandContext('kalon').customCommands?.some(item => item.name === 'grill'));
  assert.ok(app.commandContext('techne').customCommands?.some(item => item.name === 'grill'));
  await assert.rejects(app.submit('/grill budget', 'kalon'), /unavailable/);
  assert.equal(requests.length, 0);
  const [request] = await submit('/grill budget', 'techne');
  assert.match(deliveries(request!)[0]!.text, /Project interview/);
});

test('a new design method needs only files; changed methods cannot masquerade as old ones or user text', async t => {
  const {app, submit, cwd, requests} = await fixture(t);
  const commands = join(cwd, '.logox', 'commands'), skills = join(cwd, '.logox', 'skills', 'public');
  await mkdir(commands, {recursive: true}); await mkdir(skills, {recursive: true});
  const entry = join(commands, 'compare-rows.md'), method = join(skills, 'compare-rows.md');
  const text = '/compare-rows lower row';
  await writeFile(entry, '---\nskill: compare-rows\ndescription: Compare original and variant\n---');
  await writeFile(method, '# Inspect both versions without changing the default.');
  const reload = async () => {await app.submit('/reload'); app.surfaces.cancel();};
  await reload();
  for (const verb of ['Inspect', 'Compare']) {
    await writeFile(method, '# ' + verb + ' both versions without changing the default.');
    await reload();
    const [first] = await submit(text, 'kalon');
    assert.equal(first!.messages.findLast(m => m.role === 'user')?.text, text);
    const note = first!.messages.findLast(m => m.role === 'context' && m.data?.name === 'compare-rows');
    assert.ok(note?.role === 'context' && note.text.includes('# ' + verb));
    assert.equal(note.data?.source, 'project');
    assert.equal(note.data?.skillRevision, app.resources.snapshot().skills.find(s => s.name === 'compare-rows')?.revision);
  }
  await rm(entry); await reload();
  assert.ok(!app.commandContext('kalon').customCommands?.some(c => c.name === 'compare-rows'));
  const before = requests.length;
  await assert.rejects(app.submit(text, 'kalon'), /Unknown command/);
  assert.equal(requests.length, before);
  const [next] = await submit('Continue.', 'kalon');
  const methods = next!.messages.filter(m => m.role === 'context' && m.data?.name === 'compare-rows');
  assert.equal(methods.length, 2);
  assert.ok(methods[0]!.text.includes('# Inspect') && methods[1]!.text.includes('# Compare'));
  assert.equal(next!.messages.filter(m => m.role === 'user' && m.text === text).length, 2);
  assert.ok(!next!.messages.some(m => m.role === 'user' && m.text.includes('changing the default')));
});

test('disable a packaged entry without removing its skill; a mention cannot invoke a slash command', async t => {
  const {app, submit, cwd} = await fixture(t);
  const [mention] = await submit('@kalon /grill budget', 'logox');
  assert.equal(deliveries(mention!).length, 0);
  const commands = join(cwd, '.logox', 'commands');
  await mkdir(commands, {recursive: true});
  const file = join(commands, 'grill.md');
  await writeFile(file, '---\ndisabled: true\n---');
  await app.submit('/reload'); app.surfaces.cancel();
  assert.ok(app.resources.skillsFor({actorId: 'kalon'}).some(s => s.name === 'grill'));
  assert.ok(!app.commandContext('kalon').customCommands?.some(c => c.name === 'grill'));
  await assert.rejects(app.submit('/grill test', 'kalon'), /Unknown command/);
  await rm(file); await app.submit('/reload'); app.surfaces.cancel();
  assert.equal(deliveries((await submit('/grill test', 'kalon'))[0]!).length, 1);
});
