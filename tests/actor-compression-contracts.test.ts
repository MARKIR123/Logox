import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {builtinActors} from '../src/actors/builtins.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';

const grammar = 'T<number>|<title>|<summary>|<start>-<end>';
test('each actual role request receives one common memory contract and one resident focus', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-compression-contract-'));
  const seen: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    seen.push(request);
    return {stop: 'complete', message: {role: 'assistant', text: 'Normal response'}};
  }};
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const app = await createApplication({cwd, sessionId: 's', config, env: {}, provider, authPath: join(cwd, 'auth.json'), resourceOptions: {home: cwd, boundary: cwd}});
  try {
    for (const role of builtinActors) {
      await app.ensemble.dispatch(role.id, 'Explain normally', 'direct', {inputKind: 'human'}).done;
      const request = seen.at(-1)!;
      assert.equal(request.system.split(grammar).length - 1, 1, role.id);
      assert.equal(request.system.split(role.compression).length - 1, 1, role.id);
      assert.ok(!request.tools.some(tool => tool.name === '_FinishRound'));
      assert.ok(!request.system.includes('[Round Summary]') && !request.system.includes('250 words') && !request.system.includes('Exports & Changes'));
      assert.doesNotMatch(request.system, /When you finish this assignment/, 'the report contract arrives with a formal assignment, not in the system prompt');
      assert.ok(!role.compression.includes('_FinishRound') && !role.compression.includes(grammar));
      const priorities = {logox: /global|dependencies|acceptance/i, techne: /implementation|test commands|blockers/i, aletheia: /facts|hypotheses|evidence/i, kalon: /design|visual verification|tokens/i};
      assert.match(role.compression, priorities[role.id as keyof typeof priorities]);
    }
    assert.equal(seen.length, 4);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('catalog loading leaves persona, configuration, custom focus and model bindings byte-identical', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-compression-catalog-'));
  try {
    const actors = join(root, '.logox', 'actors');
    const before = new Map<string, string>();
    for (const role of builtinActors) {
      const directory = join(actors, role.id);
      await mkdir(directory, {recursive: true});
      const config = `id: ${role.id}\nname: ${role.name}\ntitle: Custom title\ndescription: Custom description\ncolor: "#123456"\nsymbol: ${role.symbol}\n`;
      const persona = 'Custom persona ' + role.id + '\n';
      for (const [name, content] of [['config.yaml', config], ['persona.md', persona]]) {
        const path = join(directory, name!); before.set(path, content!); await writeFile(path, content!);
      }
      await writeFile(join(directory, 'compression.md'), role.id === 'kalon' ? 'Custom design memory' : role.compression!);
    }
    const modelPath = join(root, '.logox', 'actor-models.json');
    await writeFile(modelPath, JSON.stringify({techne: {provider: 'fixture', model: 'custom'}}));
    const models = await readFile(modelPath, 'utf8');
    const catalog = new ActorCatalog(root, {home: root});
    const snapshot = await catalog.load();
    assert.deepEqual(snapshot.issues, []);
    for (const role of builtinActors) {
      const expected = role.id === 'kalon' ? 'Custom design memory' : role.compression;
      assert.equal(catalog.find(role.id)?.compression, expected);
      assert.equal((await readFile(join(actors, role.id, 'compression.md'), 'utf8')).trim(), expected);
    }
    for (const [path, text] of before) assert.equal(await readFile(path, 'utf8'), text);
    assert.equal(await readFile(modelPath, 'utf8'), models);
  } finally {await rm(root, {recursive: true, force: true});}
});
