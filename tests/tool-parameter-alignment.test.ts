import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, dirname, join} from 'node:path';
import type {ActorContext} from '../src/actors/ensemble.js';
import {Tools, schemas, toolDefinitions} from '../src/tools/tools.js';
import {validateToolCall} from '../src/tools/index.js';
import {executeGlob} from '../src/tools/GlobTool/GlobTool.js';
import {resolveRgPath, withBundledRg} from '../src/tools/GrepTool/rg-path.js';
import {executeShell} from '../src/tools/ShellTool/ShellTool.js';
import {startBackgroundProcess, waitForBackgroundJob} from '../src/tools/process.js';
import {getInteractionUI} from '../src/tools/ui-registry.js';
import type {Interaction} from '../src/runtime/contracts.js';

function context(cwd: string): ActorContext {
  return {
    sessionId: 'session',
    activityId: 'activity',
    ownerId: 'logox',
    history: [],
    signal: new AbortController().signal,
    report() {},
    say() {},
    record: async () => {},
    ask: async () => ({status: 'cancelled'}),
    permission: async () => true,
    startTool() {},
    wait() { return () => {}; },
  } as unknown as ActorContext;
}

function schemaOf(name: string) {
  return toolDefinitions.find(tool => tool.name === name)!.parameters as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

test('invalid arguments give the model concrete fields, JSON syntax, and Shell timeout units', () => {
  const error = (name: string, args: string) => {
    const result = validateToolCall({id: 'invalid', name, arguments: args});
    assert.equal(result.valid, false);
    if (result.valid) assert.fail('Expected validation to refuse this call');
    return result.error;
  };
  assert.match(error('Write', '{"file_path":"output.txt"}'), /content is missing.*Supply content as string/);
  assert.match(error('Read', '{"file_path":"input.txt",}'), /complete JSON object.*no trailing comma/);
  assert.match(error('Read', '{"file_path":"input.txt","offset":"10","unused":true}'), /offset.*wrong type.*number.*"unused".*Remove/s);
  assert.match(error('Shell', '{"command":"npm test","timeout":600000}'), /timeout.*seconds.*600.*run_in_background.*ShellJob/);
  assert.match(error('WebSearch', JSON.stringify({query: '  ' + 'x'.repeat(525) + '  '})), /query is too long .525\/512 characters/);
  for (const wait of [90, 'none']) {
    assert.match(error('ShellJob', JSON.stringify({id: 'job-1', wait})), /Omit wait to read status and output.*true.*"unlimited".*"90s"/);
  }
});

test('模型可见参数对齐 Claude Code，且不再暴露旧字段', () => {
  assert.deepEqual(schemaOf('Read').required, ['file_path']);
  assert.ok(!('path' in (schemaOf('Read').properties ?? {})));
  assert.deepEqual(schemaOf('Write').required, ['file_path', 'content']);
  assert.deepEqual(schemaOf('Edit').required, ['file_path', 'old_string', 'new_string']);
  assert.ok(!('old_text' in (schemaOf('Edit').properties ?? {})));
  assert.deepEqual(schemaOf('Grep').required, ['pattern']);
  for (const key of ['glob', 'output_mode', '-A', '-B', '-C', '-i', '-n', 'type', 'head_limit', 'multiline']) {
    assert.ok(key in (schemaOf('Grep').properties ?? {}), 'Grep 缺少参数 ' + key);
  }
  assert.ok(!('limit' in (schemaOf('Grep').properties ?? {})));
  assert.deepEqual(schemaOf('Shell').required, ['command']);
  assert.deepEqual(schemaOf('AskUserQuestion').required, ['questions']);
  assert.ok(!('title' in (schemaOf('AskUserQuestion').properties ?? {})));
});

test('旧参数别名在迁移期仍可解析', () => {
  assert.deepEqual(schemas.Read.parse({path: 'a.txt'}), {file_path: 'a.txt'});
  assert.deepEqual(schemas.Write.parse({path: 'a.txt', content: 'x'}), {file_path: 'a.txt', content: 'x'});
  assert.deepEqual(schemas.Edit.parse({path: 'a.txt', old_text: 'a', new_text: 'b'}),
    {file_path: 'a.txt', old_string: 'a', new_string: 'b'});
  assert.deepEqual(schemas.Grep.parse({pattern: 'x', limit: 5}), {pattern: 'x', head_limit: 5});
  assert.deepEqual(schemas.Grep.parse({pattern: 'x', offset: 10}), {pattern: 'x'});
});

test('内置 ripgrep 路径存在且指向 ripgrep 二进制', () => {
  const path = resolveRgPath();
  assert.ok(existsSync(path), 'ripgrep 二进制不存在：' + path);
  assert.match(path.toLowerCase(), /ripgrep|(?:^|[\\/])rg(?:\.exe)?$/);
});

test('Shell commands can run the bundled rg by name, after any rg the user installed', {timeout: 30000}, async t => {
  const rg = resolveRgPath(), folder = dirname(rg);
  assert.equal(withBundledRg({PATH: 'user'}, rg).PATH, 'user' + delimiter + folder, 'the user folder is searched first');
  const listed = {PATH: folder + delimiter + 'user'};
  assert.equal(withBundledRg(listed, rg), listed, 'never listed twice');
  for (const env of [{}, {PATH: ''}]) assert.equal(withBundledRg(env, rg), env, 'the shell default stays');
  assert.equal(withBundledRg(listed, 'rg'), listed, 'nothing to add when the binary comes from PATH');
  if (process.platform === 'win32') assert.deepEqual(withBundledRg({Path: 'user'}, rg), {Path: 'user' + delimiter + folder});

  const cwd = await mkdtemp(join(tmpdir(), 'logox-shell-rg-')), original = process.env;
  t.after(async () => {process.env = original; await rm(cwd, {recursive: true, force: true});});
  await writeFile(join(cwd, 'a.txt'), 'needle here\n');
  // Only the shell's own folder: an rg installed on this machine must not make the test pass.
  const system = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0') : '/nowhere';
  process.env = {...Object.fromEntries(Object.entries(original).filter(([key]) => key.toUpperCase() !== 'PATH')), PATH: system};
  const signal = new AbortController().signal;
  const found = await executeShell({command: 'rg -n needle', run_in_background: false}, cwd, signal);
  assert.match(found.text, /a\.txt:1:needle here/);
  assert.equal(found.isError, false);
  const job = await startBackgroundProcess(process.execPath, ['-e', 'process.stdout.write(process.env.PATH)'], cwd);
  assert.equal(await waitForBackgroundJob(job, 10000), 'exit');
  assert.equal(job.unread, system + delimiter + folder, 'background commands get the same PATH');
});

test('Grep 三种 output_mode、glob、大小写与 head_limit', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-grep-modes-'));
  try {
    await writeFile(join(cwd, 'a.js'), 'const needle = 1;\nconst other = 2;\n');
    await writeFile(join(cwd, 'b.ts'), 'const NEEDLE = 3;\nconst NEEDLE = 4;\n');
    const tools = new Tools(cwd), ctx = context(cwd);
    const run = (args: Record<string, unknown>) => tools.execute({id: 'g', name: 'Grep', arguments: JSON.stringify(args)}, ctx);

    const files = await run({pattern: 'needle'});
    assert.equal(files.isError, false);
    assert.deepEqual(files.facts?.search, {mode: 'files_with_matches', files: 1, matches: 1, context: 0, clipped: 0, limited: false, limit: 250});
    assert.match(files.text, /a\.js/);
    assert.doesNotMatch(files.text, /b\.ts/);

    const insensitive = await run({pattern: 'needle', '-i': true});
    assert.match(insensitive.text, /a\.js/);
    assert.match(insensitive.text, /b\.ts/);

    const globbed = await run({pattern: 'needle', '-i': true, glob: '*.ts'});
    assert.match(globbed.text, /b\.ts/);
    assert.doesNotMatch(globbed.text, /a\.js/);

    const content = await run({pattern: 'needle', output_mode: 'content'});
    assert.match(content.text, /a\.js:1:.*const needle = 1;/);

    const limited = await run({pattern: 'NEEDLE', output_mode: 'content', head_limit: 1});
    assert.equal(limited.text.split('\n').filter(line => line.includes('b.ts')).length, 1);
    assert.deepEqual(limited.facts?.search, {mode: 'content', files: 1, matches: 1, context: 0, clipped: 0, limited: true, limit: 1});
    assert.deepEqual(limited.scriptData, {rows: [{path: 'b.ts', line: 1, text: 'const NEEDLE = 3;'}], limited: true});

    const counted = await run({pattern: 'NEEDLE', output_mode: 'count'});
    assert.match(counted.text, /b\.ts:2/);
    assert.deepEqual(counted.scriptData, {rows: [{path: 'b.ts', count: 2}], limited: false});
    assert.deepEqual((await run({pattern: 'absent'})).scriptData, {rows: [], limited: false});
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('file search retains scope, ordering, limits and counts across full and partial batches', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-batched-files-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const tree = join(root, 'tree');
  await mkdir(tree);
  const paths = Array.from({length: 211}, (_, i) => String(i).padStart(3, '0') + '.ts');
  for (let i = 0; i < paths.length; i += 32) {
    await Promise.all(paths.slice(i, i + 32).map(name => writeFile(join(tree, name), 'needle\nneedle\n')));
  }
  for (const dir of ['dist', 'node_modules', '.git', '.logox', 'legacy']) {
    await mkdir(join(tree, dir));
    await writeFile(join(tree, dir, 'hidden.ts'), 'needle');
  }
  await writeFile(join(tree, '.env.ts'), 'needle');
  const tools = new Tools(tree), ctx = context(tree);
  const list = await tools.execute({id: 'glob', name: 'Glob', arguments: JSON.stringify({pattern: '**/*.ts'})}, ctx);
  assert.deepEqual(list.scriptData, {paths: paths.slice(0, 200), limited: true});
  assert.deepEqual(list.facts?.search, {mode: 'glob', files: 200, matches: 200, context: 0, clipped: 0, limited: true, limit: 200});
  assert.match(list.text, /Limit: 200 paths/);
  const count = await tools.execute({id: 'count', name: 'Grep', arguments: JSON.stringify({pattern: 'needle', output_mode: 'count'})}, ctx);
  assert.equal(count.isError, false);
  assert.deepEqual(count.facts?.search, {mode: 'count', files: 211, matches: 422, context: 0, clipped: 0, limited: false, limit: 250});
  assert.deepEqual(count.text.split('\n').sort(), paths.map(name => name + ':2'));
  const abort = AbortSignal.abort();
  await assert.rejects(executeGlob({pattern: '**/*.ts'}, tree, tree, abort), {name: 'AbortError'});
});

test('Glob rejects a directory link leading outside the requested root', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-glob-scope-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const tree = join(root, 'tree'), outside = join(root, 'outside');
  await mkdir(tree);
  await mkdir(outside);
  await writeFile(join(outside, 'escape.ts'), 'needle');
  await symlink(outside, join(tree, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await executeGlob({pattern: 'link/*.ts'}, tree, tree);
  assert.deepEqual(result.scriptData, {paths: [], limited: false});
});

test('Shell timeout 统一使用秒，允许小数且拒绝超过上限的值', () => {
  for (const timeout of [0.001, 0.7, 10, 600]) assert.equal(schemas.Shell.parse({command: 'x', timeout}).timeout, timeout);
  for (const timeout of [0.0009, 601, 900, 900_000]) assert.equal(schemas.Shell.safeParse({command: 'x', timeout}).success, false);
  assert.deepEqual(schemas.Shell.parse({command: 'x'}), {command: 'x'});
});

test('AskUserQuestion 完整对齐 Claude 参数并支持多选答案', () => {
  const parsed = schemas.AskUserQuestion.parse({
    questions: [{
      question: 'Which themes?',
      header: 'Themes',
      multiSelect: true,
      options: [
        {label: 'Night', description: 'Dark blue'},
        {label: 'Amber', description: 'Warm CRT'},
      ],
    }],
  });
  assert.equal(parsed.questions[0]!.options?.[0]?.label, 'Night');
  assert.equal(parsed.questions[0]!.multiSelect, true);

  // Legacy shape is still accepted and normalized.
  assert.deepEqual(schemas.AskUserQuestion.parse({
    title: 'Legacy',
    questions: [{id: 'style', header: 'Style', question: 'Pick', options: [
      {id: 'a', label: 'A', description: 'a'}, {id: 'b', label: 'B', description: 'b'},
    ]}],
  }), {
    questions: [{header: 'Style', question: 'Pick', options: [
      {label: 'A', description: 'a'}, {label: 'B', description: 'b'},
    ]}],
  });

  const request = {
    kind: 'question', requestId: 'r', sessionId: 's', activityId: 'a', ownerId: 'logox', title: 'Themes',
    status: 'pending',
    questions: [{
      id: 'q0', header: 'Themes', question: 'Which themes?', multiSelect: true,
      options: [{id: 'o0', label: 'Night', description: ''}, {id: 'o1', label: 'Amber', description: ''}],
    }],
  } as unknown as Interaction;
  let draft: import('../src/tui/interactions/choice-style.js').QuestionDraft = {questionIndex: 0, selected: 0, text: '', error: '', checked: []};
  const adapter = getInteractionUI(request)!;
  let answers: Record<string, import('../src/runtime/contracts.js').Answer> = {};
  for (const index of [0, 1]) {
    const next = adapter.reduce({request, draft, answers}, {kind: 'select', index});
    draft = next.draft;
    answers = next.answers;
  }
  const done = adapter.reduce({request, draft, answers}, {kind: 'submit'});
  assert.deepEqual(done.answers.q0, {type: 'options', optionIds: ['o0', 'o1']});
  assert.equal(done.complete, true);
});
