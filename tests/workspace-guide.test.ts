import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {loadTerminalExtensions} from '../src/terminal-extensions.js';
import type {ModelRequest} from '../src/runtime/messages.js';
import {finalizingProvider} from './runtime-fixture.js';

test('an empty project can load the installed workspace guide and run its examples verbatim', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-guide-')));
  const home = join(root, 'home'), cwd = join(root, 'project');
  await mkdir(home);
  await mkdir(cwd);
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'default'},
    provider: {model: 'fixture', context_window: 131072}}, {}, home, root);
  const requests: ModelRequest[] = [];
  let next: {name: string; args: object} | undefined;
  const provider = finalizingProvider({async respond(request) {
    requests.push(request);
    const call = (name: string, args: object) => ({id: 'guide' + requests.length, name, arguments: JSON.stringify(args)});
    const tool = next && call(next.name, next.args);
    next = undefined;
    return tool ? {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [tool]}}
      : {stop: 'complete', message: {role: 'assistant', text: 'Checked.'}};
  }});
  // A resource boundary at the project would deliberately hide the installed skills.
  let app = await createTerminalApplication({cwd, config, provider, sessionId: 'first', resourceOptions: {home},
    env: {}, authPath: join(home, 'auth.json')});
  t.after(async () => {try {await app.close();} finally {await rm(root, {recursive: true, force: true});}});
  async function run(actor: string, name: string, args: object, expectError = false) {
    next = {name, args};
    const before = requests.length;
    await app.activeSession().ensemble.dispatch(actor, 'Check the ' + name + ' example.', 'direct', {inputKind: 'human'}).done;
    assert.equal(requests.length, before + 2);
    const result = requests.at(-1)!.messages.find(m => m.role === 'tool' && m.callId === 'guide' + (before + 1));
    assert.ok(result?.role === 'tool' && !!result.isError === expectError, result?.text);
    return result.text;
  }
  const script = (actor: string, code: string, expectError = false) =>
    run(actor, 'Script', {description: 'Count source files', code}, expectError);
  const guide = await run('logox', 'Skill', {action: 'load', name: 'extend-logox'});
  const system = requests[0]!.system;
  assert.equal(system.match(/^- extend-logox: .+$/gm)?.length, 1);
  assert.doesNotMatch(system, /api\.registerCommand|count-source-files/);
  assert.equal(existsSync(join(home, '.logox', 'skills', 'public', 'extend-logox.reference.md')), false);
  const blocks = [...guide.matchAll(/^```js\r?\n([\s\S]*?)^```/gm)].map(m => m[1]!);
  assert.equal(blocks.length, 4, guide);
  const programs = join(cwd, '.logox', 'programs');
  await mkdir(programs, {recursive: true});
  const path = join(programs, 'count-source-files.js');
  await writeFile(path, blocks[0]!);
  assert.equal(blocks[1]!.trim(), 'return use("count-source-files");');
  await mkdir(join(cwd, 'src'));
  assert.match(await script('logox', blocks[1]!), /"count":0,"limited":false/);
  await writeFile(join(cwd, 'src', 'index.ts'), 'export {};');
  await writeFile(join(cwd, 'src', 'notes.md'), 'Notes');
  assert.match(await script('logox', blocks[1]!), /"count":1,"limited":false/);
  const override = guide.match(/`(return use\("count-source-files", [^`]+;)`/);
  assert.ok(override, 'the guide includes a narrower call');
  assert.match(await script('logox', override[1]!), /"count":0,"limited":false/);

  const skill = guide.match(/^```md\r?\n([\s\S]*?)^```/m)?.[1];
  assert.ok(skill);
  const skills = join(cwd, '.logox', 'skills', 'techne');
  await mkdir(skills, {recursive: true});
  await writeFile(join(skills, 'techne-source-count.md'), skill);
  await mkdir(join(programs, 'techne'));
  const name = 'techne/count-source-files';
  await writeFile(join(programs, name + '.js'), blocks[0]!.replace('count-source-files', name));
  await app.submit('/reload');
  const search = {action: 'search', query: 'techne-source-count'};
  assert.match(await run('techne', 'Skill', search), /^techne-source-count ·/);
  const loaded = await run('techne', 'Skill', {action: 'load', name: search.query});
  const code = loaded.match(/`(return use\("techne\/count-source-files"\);)`/)?.[1];
  assert.ok(code, loaded);
  await writeFile(join(cwd, 'src', 'second.ts'), 'export {};');
  const count = await script('techne', code);
  assert.match(count, /"count":2,"limited":false/);
  assert.doesNotMatch(count, /"pins"|"revision"/);
  const check = loaded.match(/^    .+$/gm)?.join('\n');
  assert.ok(check, loaded);
  const trial = JSON.parse((await script('techne', check)).split('returned · ')[1]!);
  assert.match(await run('logox', 'Skill', search), /No skill matches/);
  assert.match(await script('logox', code), /"count":2,"limited":false/);
  const history = (await app.activeSession().tools.programs.list()).filter(row => row.name === name);
  assert.deepEqual(history.map(row => row.owner).sort(), ['logox', 'techne']);
  for (const row of history) {
    assert.equal(row.returned, row.owner === 'techne' ? 2 : 1);
    assert.deepEqual(trial.pins, [{name, revision: row.revision}]);
  }

  for (const wrong of [{count: 0, limited: false}, {count: 1, limited: true}, {count: 1}]) {
    for (const [actor, file, trialCode] of [['logox', path, blocks[2]!], ['techne', join(programs, name + '.js'), check]] as const) {
      await writeFile(file, 'return ' + JSON.stringify(wrong));
      const failure = await script(actor, trialCode, true);
      assert.match(failure, /Expected one complete match/);
      assert.doesNotMatch(failure, /"pins"|"revision"|"jobs"/);
    }
  }
  assert.equal(requests.flatMap(r => r.messages).some(m => m.role === 'assistant' && m.toolCalls?.some(c => c.name === 'Automa')), false);
  const beforePlugin = requests.length;
  const installed = join(home, '.logox', 'terminal-extensions');
  await mkdir(installed, {recursive: true});
  await writeFile(join(installed, 'session-id.mjs'), blocks[3]!);
  app = (await loadTerminalExtensions(app, home, cwd, {})).application;
  for (const change of [false, true]) {
    if (change) await app.submit('/new');
    const session = app.activeSession();
    if (change) assert.notEqual(session.sessionId, 'first');
    const notice = t.mock.method(session, 'systemNotice', () => {});
    await app.submit('/session-id');
    assert.equal(notice.mock.calls.at(-1)?.arguments[0], session.sessionId);
  }
  assert.equal(requests.length, beforePlugin);
});
