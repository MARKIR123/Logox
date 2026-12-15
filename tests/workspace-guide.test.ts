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

test('an empty project can load the installed workspace guide and run both examples verbatim', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-guide-')));
  const home = join(root, 'home'), cwd = join(root, 'project');
  await mkdir(home);
  await mkdir(cwd);
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'default'},
    provider: {model: 'fixture', context_window: 131072}}, {}, home, root);
  const requests: ModelRequest[] = [];
  let code = '';
  const provider = finalizingProvider({async respond(request) {
    requests.push(request);
    const call = (name: string, args: object) => ({id: 'guide' + requests.length, name, arguments: JSON.stringify(args)});
    const tool = requests.length === 1 ? call('Skill', {action: 'load', name: 'extend-logox'})
      : code ? call('Script', {description: 'Count source files', code}) : undefined;
    code = '';
    return tool ? {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [tool]}}
      : {stop: 'complete', message: {role: 'assistant', text: 'Checked.'}};
  }});
  // A resource boundary at the project would deliberately hide the installed skills.
  let app = await createTerminalApplication({cwd, config, provider, sessionId: 'first', resourceOptions: {home},
    env: {}, authPath: join(home, 'auth.json')});
  t.after(async () => {try {await app.close();} finally {await rm(root, {recursive: true, force: true});}});
  async function run(prompt: string) {
    const before = requests.length;
    await app.activeSession().ensemble.dispatch('logox', prompt, 'direct', {inputKind: 'human'}).done;
    assert.equal(requests.length, before + 2);
    const result = requests.at(-1)!.messages.find(m => m.role === 'tool' && m.callId === 'guide' + (before + 1));
    assert.ok(result?.role === 'tool' && !result.isError, result?.text);
    return result.text;
  }
  const guide = await run('How do I extend Logox?');
  const system = requests[0]!.system;
  assert.equal(system.match(/^- extend-logox: .+$/gm)?.length, 1);
  assert.doesNotMatch(system, /api\.registerCommand|count-source-files/);
  assert.equal(existsSync(join(home, '.logox', 'skills', 'public', 'extend-logox.reference.md')), false);
  const blocks = [...guide.matchAll(/^```js\r?\n([\s\S]*?)^```/gm)].map(m => m[1]!);
  assert.equal(blocks.length, 3, guide);
  const programs = join(cwd, '.logox', 'programs');
  await mkdir(programs, {recursive: true});
  await writeFile(join(programs, 'count-source-files.js'), blocks[0]!);
  assert.equal(blocks[1]!.trim(), 'return use("count-source-files");');
  await mkdir(join(cwd, 'src'));
  code = blocks[1]!;
  assert.match(await run('Count the files.'), /"count":0,"limited":false/);
  await writeFile(join(cwd, 'src', 'index.ts'), 'export {};');
  await writeFile(join(cwd, 'src', 'notes.md'), 'Notes');
  code = blocks[1]!;
  assert.match(await run('Count the files again.'), /"count":1,"limited":false/);
  const override = guide.match(/`(return use\("count-source-files", [^`]+;)`/);
  assert.ok(override, 'the guide includes a narrower call');
  code = override[1]!;
  assert.match(await run('Count only UI files.'), /"count":0,"limited":false/);
  const installed = join(home, '.logox', 'terminal-extensions');
  await mkdir(installed, {recursive: true});
  await writeFile(join(installed, 'session-id.mjs'), blocks[2]!);
  app = (await loadTerminalExtensions(app, home, {})).application;
  for (const change of [false, true]) {
    if (change) await app.submit('/new');
    const session = app.activeSession();
    if (change) assert.notEqual(session.sessionId, 'first');
    const notice = t.mock.method(session, 'systemNotice', () => {});
    await app.submit('/session-id');
    assert.equal(notice.mock.calls.at(-1)?.arguments[0], session.sessionId);
  }
  assert.equal(requests.length, 8);
});
