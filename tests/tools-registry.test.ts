import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {builtins, builtinToolRegistrations, schemas, isReadOnlyTool} from '../src/tools/catalog.js';
import {canonicalToolName, toolAliases} from '../src/tools/types.js';
import {ToolRegistry} from '../src/tools/registry.js';
import type {ToolDefinition} from '../src/runtime/messages.js';

test('built-in names, validation, batching and model definitions agree on the local contract', () => {
  const registrations = builtinToolRegistrations();
  assert.deepEqual(new Set(registrations.map(r => r.metadata.name)), new Set(Object.values(toolAliases)));
  assert.equal(registrations.length, Object.keys(builtins).length);
  for (const [name, {metadata, definition, schema}] of Object.entries(builtins)) {
    assert.equal(canonicalToolName(name), name);
    assert.equal(metadata.name, name);
    assert.equal(definition.name, name);
    assert.deepEqual(definition.parameters, z.toJSONSchema(schema, {io: 'input'}), name);
    assert.ok(definition.description.trim(), name);
    assert.equal(isReadOnlyTool(name), metadata.readOnly === true);
    assert.equal(Reflect.get(schemas, name), name === 'SendMessage' ? undefined : schema, name);
  }
});

test('ToolRegistry filters tools for director vs worker vs custom actor', () => {
  const registry = new ToolRegistry(process.cwd());

  // Director (logox) has access to core, orchestration, and protocol
  const logoxTools = registry.getToolsForActor('logox');
  const logoxNames = logoxTools.map((t: ToolDefinition) => t.name);
  assert.ok(logoxNames.includes('Read'));
  assert.ok(logoxNames.includes('Actor'));
  assert.ok(logoxNames.includes('CancelActor'));
  assert.equal(logoxNames.includes('_FinishRound'), false, 'the retired round tool is not offered');

  // Worker (techne) has access to core and protocol, but NEVER orchestration (Actor, CancelActor)
  const techneTools = registry.getToolsForActor('techne');
  const techneNames = techneTools.map((t: ToolDefinition) => t.name);
  assert.ok(techneNames.includes('Read'));
  assert.equal(techneNames.includes('_FinishRound'), false);
  assert.equal(techneNames.includes('Actor'), false);
  assert.equal(techneNames.includes('CancelActor'), false);

  // Any newly defined dynamic actor automatically gets worker permissions
  const dynamicTools = registry.getToolsForActor('my-new-scout-actor');
  const dynamicNames = dynamicTools.map((t: ToolDefinition) => t.name);
  assert.ok(dynamicNames.includes('Read'));
  assert.ok(dynamicNames.includes('Grep'));
  assert.equal(dynamicNames.includes('_FinishRound'), false);
  assert.equal(dynamicNames.includes('Actor'), false);
});

test('ToolRegistry reports terminalVisibility correctly (silent for _GitStatus)', () => {
  const registry = new ToolRegistry(process.cwd());
  assert.equal(registry.getTerminalVisibility('Read'), 'card');
  assert.equal(registry.getTerminalVisibility('Shell'), 'card');
  assert.equal(registry.getTerminalVisibility('_GitStatus'), 'silent');
});

test('ToolRegistry loads and applies user overrides from .logox/tools.json', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'logox-tools-override-'));
  const dotLogox = join(tempDir, '.logox');
  await mkdir(dotLogox, {recursive: true});

  // Override Read to be silent, and Actor to be available to techne
  await writeFile(
    join(dotLogox, 'tools.json'),
    JSON.stringify({
      Read: {terminalVisibility: 'silent'},
      Actor: {roles: ['logox', 'techne']},
    }),
    'utf8'
  );

  try {
    const registry = new ToolRegistry(tempDir, tempDir);
    await registry.reloadUserConfigs();

    assert.equal(registry.getTerminalVisibility('Read'), 'silent');

    const techneTools = registry.getToolsForActor('techne');
    assert.ok(techneTools.some((t: ToolDefinition) => t.name === 'Actor'));
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('ToolRegistry formats all deferred contracts under category descriptions', () => {
  const registry = new ToolRegistry(process.cwd());
  const promptSection = registry.formatExplicitPromptSection('logox');
  assert.match(promptSection, /  - protocol\/:/);
  assert.doesNotMatch(promptSection, /    - _FinishRound:/);
  assert.match(promptSection, /  - orchestration\/:/);
  assert.match(promptSection, /    - CraftActor:/);
});

test('ToolRegistry discovery omits eager tools and includes every eligible deferred tool', () => {
  const registry = new ToolRegistry(process.cwd());
  const text = registry.formatTieredToolsPrompt('logox');
  assert.match(text, /LoadTools/);
  assert.doesNotMatch(text, /^\s*(?:- )?(Read|Grep|Shell|_FinishRound):/m);
  assert.match(text, /^  - protocol\/:/m);
  assert.match(text, /^    - _GitStatus: /m);
  assert.match(text, /^  - orchestration\/:/m);
  assert.match(text, /^    - CraftActor: /m);
  assert.doesNotMatch(text, /^    - (Actor|ListActors|ReadActor|CancelActor|SendMessage): /m, 'the Director has its orchestration tools without loading them');
  const workerText = registry.formatTieredToolsPrompt('new-worker');
  assert.doesNotMatch(workerText, /^\s*(?:- )?(Read|_FinishRound):/m);
  assert.match(workerText, /^    - _GitStatus: /m);
  assert.doesNotMatch(workerText, /^    - SendMessage: /m, 'SendMessage is offered directly to everyone');
  assert.doesNotMatch(workerText, /UpdateTaskProgress/, 'the retired UpdateTaskProgress tool is gone');
  assert.doesNotMatch(workerText, /^    - (Actor|CancelActor): /m);
});
