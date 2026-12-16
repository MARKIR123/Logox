import test from 'node:test';

import assert from 'node:assert/strict';

import {mkdtemp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';

import {tmpdir} from 'node:os';

import {join} from 'node:path';

import {PermissionEngine, shellWords} from '../src/permissions/engine.js';

import {RUNTIME_WRITE_DANGER, isMemoryRecord, pathDanger, riskyPath, searchablePath, searchExclusions} from '../src/permissions/paths.js';

import {shellImpact} from '../src/permissions/shell.js';

import {createTestApplication as createApplication, finalizingProvider} from './runtime-fixture.js';

import {loadConfig} from '../src/config/config.js';
import {projectDataDir} from '../src/config/project-data.js';

import {fork} from 'node:child_process';
import {once} from 'node:events';
import {withFileLock} from '../src/store/file-lock.js';
import {Tools} from '../src/tools/tools.js';

import {createAgent} from '../src/kernel/agent.js';

import {RuntimeStore} from '../src/runtime/store.js';

import type {ActorContext} from '../src/actors/ensemble.js';

import type {ModelMessage, ModelTurn} from '../src/runtime/messages.js';



async function fixture() {

  const cwd = await mkdtemp(join(tmpdir(), 'logox-permissions-'));

  const messages: ModelMessage[] = [], requests: string[] = [];

  const controller = new AbortController();

  const context: ActorContext = {sessionId: 's', ownerId: 'logox', activityId: 'a', history: [], signal: controller.signal,

    report() {}, say() {}, async record(message) {messages.push(message);}, async permission(request) {requests.push(request.tool); return false;},

    async ask() {return {status: 'cancelled', reason: '测试取消'};}};

  const modeFile = join(cwd, 'mode', 'permission-mode.json'), permissions = new PermissionEngine(cwd, 'default', undefined, undefined, modeFile), tools = new Tools(cwd, undefined, permissions, {home: cwd});

  return {cwd, modeFile, tools, permissions, context, controller, messages, requests, async close() {await rm(cwd, {recursive: true, force: true});}};

}

function call(name: string, args: unknown, id = name) {return {id, name, arguments: JSON.stringify(args)};}



test('真实 Tools：deny 优先、creative 普通写、敏感和链接直接阻止', async () => {

  const f = await fixture();

  try {

    await writeFile(join(f.cwd, 'a.txt'), 'hello');

    await f.permissions.add({scope: 'session', decision: 'allow', tool: 'read', pattern: '*'});

    const denied = await f.permissions.add({scope: 'session', decision: 'deny', tool: 'read', pattern: 'a.txt'});

    const blocked = await f.tools.execute(call('read', {file_path: 'a.txt'}), f.context);
    assert.match(blocked.text, /(?:denied|拒绝)/i);
    assert.equal(blocked.denial?.source, 'rule');

    await f.permissions.revoke(denied.id);

    assert.equal((await f.tools.execute(call('read', {file_path: 'a.txt'}), f.context)).isError, false);

    f.permissions.mode = 'creative';

    assert.equal((await f.tools.execute(call('write', {file_path: 'b.txt', content: 'b'}), f.context)).isError, false);

    await writeFile(join(f.cwd, '.env'), 'secret');

    assert.equal((await f.tools.execute(call('read', {file_path: '.env'}), f.context)).isError, true);

    await mkdir(join(f.cwd, '.git'));

    await writeFile(join(f.cwd, '.git', 'config'), 'private');

    await symlink(join(f.cwd, '.git'), join(f.cwd, 'link'), 'junction');

    assert.equal((await f.tools.execute(call('read', {file_path: 'link/config'}), f.context)).isError, true);

    assert.equal((await f.tools.execute(call('shell', {command: 'Get-Content link/config'}), f.context)).isError, true);

    assert.deepEqual(f.requests, []);

  } finally {await f.close();}

});



test('creative 允许写入运行目录，凭据与版本库仍阻止', async () => {

  const cwd = await mkdtemp(join(tmpdir(), 'logox-runtime-write-'));

  try {

    const decide = (mode: 'default' | 'auto' | 'creative', path: string) => {

      const danger = pathDanger(path, 'write');

      return new PermissionEngine(cwd, mode).evaluate({tool: 'write', paths: [path], effect: 'write', risky: true, ...(danger ? {danger} : {})}).decision;

    };

    assert.equal(decide('creative', join(cwd, '.logox-ts', 'skills', 'public', 'note.md')), 'allow');

    assert.equal(decide('creative', join(cwd, '.logox', 'bulletin.md')), 'allow');

    assert.equal(decide('creative', join(cwd, '.ssh', 'id_rsa')), 'deny');

    assert.equal(decide('creative', join(cwd, '.git', 'config')), 'deny');

    assert.equal(decide('default', join(cwd, '.logox', 'bulletin.md')), 'ask');

  } finally {await rm(cwd, {recursive: true, force: true});}

});

test('exactly <project>/.logox/bulletin.md is an ordinary project file for path risk, in every mode', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-bulletin-'));
  try {
    const decide = (mode: 'default' | 'auto' | 'creative', path: string, effect: 'read' | 'write' = 'write') => {
      const danger = pathDanger(path, effect, cwd);
      return new PermissionEngine(cwd, mode).evaluate({tool: effect === 'read' ? 'read' : 'write', paths: [path], effect, risky: riskyPath(path, effect, cwd), ...(danger ? {danger} : {})}).decision;
    };
    const bulletin = join(cwd, '.logox', 'bulletin.md'), plain = join(cwd, 'docs', 'note.md');
    assert.equal(pathDanger(bulletin, 'write', cwd), undefined);
    assert.equal(riskyPath(bulletin, 'write', cwd), false);
    assert.equal(pathDanger(join(cwd, '.logox', '..', '.logox', 'bulletin.md'), 'write', [cwd]), undefined, 'a normalized spelling of the same file');
    assert.equal(pathDanger('.logox/bulletin.md', 'write', cwd), undefined, 'the workspace-relative twin');
    for (const mode of ['default', 'auto', 'creative'] as const) {
      assert.equal(decide(mode, bulletin), decide(mode, plain), mode + ': a write follows the rules of any project file');
      assert.equal(decide(mode, bulletin, 'read'), decide(mode, plain, 'read'), mode + ': a read too');
    }
    assert.equal(decide('auto', bulletin), 'allow');
    // Without a known project the whole tree stays protected.
    assert.equal(pathDanger(bulletin, 'write'), RUNTIME_WRITE_DANGER);
    assert.equal(new PermissionEngine(cwd, 'auto').evaluate({tool: 'write', paths: [bulletin], effect: 'write', risky: true, danger: RUNTIME_WRITE_DANGER}).decision, 'ask');
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('a write into the project data folder under the home is still a runtime write; the project bulletin and memory exemptions stay project-relative', () => {
  const cwd = join(tmpdir(), 'logox-data-protect-project'), home = join(tmpdir(), 'logox-data-protect-home');
  const data = projectDataDir(cwd, home);
  for (const path of [join(data, 'state', 'sessions', 's', 'director.jsonl'), join(data, 'snapshots', 'a.json'), join(data, 'permissions.json')]) {
    assert.equal(pathDanger(path, 'write', cwd, home), RUNTIME_WRITE_DANGER, path);
    assert.equal(riskyPath(path, 'write', cwd, home), true, path);
    assert.equal(pathDanger(path, 'read', cwd, home), undefined, 'reads stay possible');
  }
  assert.equal(pathDanger(join(cwd, '.logox', 'bulletin.md'), 'write', cwd, home), undefined);
  assert.equal(pathDanger(join(cwd, '.logox', 'memory', 'note.md'), 'write', cwd, home), undefined);
  assert.equal(pathDanger(join(data, 'memory', 'note.md'), 'write', cwd, home), RUNTIME_WRITE_DANGER, 'no memory exemption inside the data folder');
});

test('project .logox/ narrows protection to sensitive and executable entries; plain files under <project>/.logox/ are ordinary while config, hooks, actors, skills, permissions, nested .logox, .logox-ts and <home>/.logox/** stay protected', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-bulletin-narrow-')), home = await mkdtemp(join(tmpdir(), 'logox-bulletin-home-'));
  try {
    const ordinaryPaths = [
      join(cwd, '.logox', 'bulletin.md'), join(cwd, '.logox', 'notes.md'), join(cwd, '.logox', 'rig-spec.md'), join(cwd, '.logox', 'baseline', 'shot.png'),
    ];
    for (const path of ordinaryPaths) {
      assert.equal(pathDanger(path, 'write', cwd, home), undefined, path);
      assert.equal(riskyPath(path, 'write', cwd, home), false, path);
      assert.equal(new PermissionEngine(cwd, 'auto').evaluate({tool: 'write', paths: [path], effect: 'write', risky: false}).decision, 'allow', path);
    }
    const protectedPaths = [
      join(cwd, '.logox'),
      join(cwd, '.logox', 'config.toml'), join(cwd, '.logox', 'tools.json'), join(cwd, '.logox', 'AGENTS.md'),
      join(cwd, '.logox', 'permissions.json'), join(cwd, '.logox', 'hooks', 'pre.sh'), join(cwd, '.logox', 'actors', 'x.md'),
      join(cwd, '.logox', 'skills', 'public', 'x.md'), join(cwd, '.logox', 'commands', 'x.md'), join(cwd, '.logox', 'state', 'x.json'),
      join(cwd, 'sub', '.logox', 'notes.md'), join(cwd, '.logox-ts', 'notes.md'),
      join(home, '.logox', 'notes.md'), join(home, '.logox', 'bulletin.md'), join(cwd, '..', 'sibling', '.logox', 'notes.md'),
    ];
    for (const path of protectedPaths) {
      assert.equal(pathDanger(path, 'write', cwd, home), RUNTIME_WRITE_DANGER, path);
      assert.equal(riskyPath(path, 'write', cwd, home), true, path);
      assert.equal(new PermissionEngine(cwd, 'auto').evaluate({tool: 'write', paths: [path], effect: 'write', risky: true, danger: pathDanger(path, 'write', cwd, home)!}).decision, 'ask', path);
    }
    // Credentials and .git stay protected everywhere, including inside <project>/.logox/.
    assert.equal(pathDanger(join(cwd, '.logox', 'auth.json'), 'write', cwd, home), 'Target involves credentials or private keys');
    assert.equal(pathDanger(join(cwd, '.logox', '.env'), 'write', cwd, home), 'Target involves credentials or private keys');
    assert.equal(pathDanger(join(cwd, '.git', 'config'), 'write', cwd, home), 'Target involves repository internals');
    // The shell checks agree: redirecting into or copying to plain project .logox files is not a runtime danger; sensitive/home/nested ones still are.
    assert.notEqual(shellImpact('echo note >> .logox/bulletin.md', 0, cwd).kind, 'danger');
    assert.notEqual(shellImpact('cp draft.md .logox/notes.md', 0, cwd).kind, 'danger');
    for (const command of ['echo x >> .logox/permissions.json', 'echo x >> .logox/config.toml', 'rm .logox/hooks/pre.sh', 'rm -rf .logox', 'echo x >> sub/.logox/notes.md', 'echo x >> ' + join(home, '.logox', 'notes.md').replaceAll('\\', '/'), 'rm .logox/actors/x.md']) {
      assert.equal(shellImpact(command, 0, cwd).kind, 'danger', command);
    }
    assert.equal(shellImpact('echo x >> .logox/bulletin.md').kind, 'danger', 'no project root, no exemption');
    // Glob and Grep keep hiding the runtime tree; the exclusion list is unchanged.
    assert.ok(searchExclusions(false).includes('**/.logox/**'));
    assert.equal(searchablePath(join(cwd, '.logox', 'bulletin.md'), false), false);
    assert.equal(searchablePath(join(cwd, '.logox', 'notes.md'), false), false);
  } finally {await rm(cwd, {recursive: true, force: true}); await rm(home, {recursive: true, force: true});}
});

test('real tools: plain files under <project>/.logox/ need no approval in auto mode, while sensitive runtime files and symlinked routes still ask', async () => {
  const f = await fixture(), elsewhere = await mkdtemp(join(tmpdir(), 'logox-bulletin-elsewhere-'));
  try {
    f.permissions.mode = 'auto';
    await mkdir(join(f.cwd, '.logox'));
    const written = await f.tools.execute(call('write', {file_path: '.logox/bulletin.md', content: 'first note\n'}), f.context);
    assert.equal(written.isError, false, written.text);
    assert.equal(await readFile(join(f.cwd, '.logox', 'bulletin.md'), 'utf8'), 'first note\n');
    assert.deepEqual(f.requests, [], 'no approval prompt');
    assert.equal((await f.tools.execute(call('read', {file_path: '.logox/bulletin.md'}), f.context)).isError, false);
    assert.equal((await f.tools.execute(call('edit', {file_path: '.logox/bulletin.md', old_string: 'first', new_string: 'second'}), f.context)).isError, false);
    assert.equal((await f.tools.execute(call('write', {file_path: '.logox/notes.md', content: 'plain note'}), f.context)).isError, false);
    assert.deepEqual(f.requests, [], 'plain file under <project>/.logox/ needs no approval in auto mode');
    await f.tools.execute(call('write', {file_path: '.logox/config.toml', content: 'x'}), f.context);
    assert.deepEqual(f.requests, ['write'], 'sensitive .logox/config.toml still asks');
    f.requests.length = 0;
    await f.tools.execute(call('write', {file_path: '.logox/hooks/post.sh', content: 'echo hi'}), f.context);
    assert.deepEqual(f.requests, ['write'], 'executable .logox/hooks/* still asks');
    // A directory link that routes the path to protected runtime files is judged by where it really points.
    await symlink(join(f.cwd, '.logox'), join(f.cwd, 'notes'), 'junction');
    f.requests.length = 0;
    await f.tools.execute(call('write', {file_path: 'notes/permissions.json', content: '{}'}), f.context);
    assert.deepEqual(f.requests, ['write'], 'a link to a protected runtime file is that file');
    await rm(join(f.cwd, '.logox'), {recursive: true, force: true});
    await symlink(elsewhere, join(f.cwd, '.logox'), 'junction');
    f.permissions.mode = 'default';
    f.requests.length = 0;
    await f.tools.execute(call('write', {file_path: '.logox/bulletin.md', content: 'x'}), f.context);
    assert.deepEqual(f.requests, ['write'], 'a bulletin path that really leads outside the project asks');
  } finally {await f.close(); await rm(elsewhere, {recursive: true, force: true});}
});

test('exactly a Markdown record directly inside <project>/.logox/memory or <home>/.logox/memory is a memory record; subfolders, other extensions and home files stay protected', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-memory-perm-')), home = await mkdtemp(join(tmpdir(), 'logox-memory-home-'));
  try {
    const allowed = [join(cwd, '.logox', 'memory', 'prefers-tabs.md'), join(home, '.logox', 'memory', 'who-i-am.md'), join(cwd, '.logox', 'memory', 'MEMORY.md'),
      join(cwd, '.logox', 'memory', '..', 'memory', 'x.md'), join(cwd, '.logox', 'memory', 'UPPER.MD')];
    for (const path of allowed) {
      assert.equal(isMemoryRecord(path, cwd, home), true, path);
      assert.equal(pathDanger(path, 'write', cwd, home), undefined, path);
      assert.equal(riskyPath(path, 'write', cwd, home), false, path);
    }
    assert.equal(pathDanger('.logox/memory/a.md', 'write', cwd, home), undefined, 'the workspace-relative twin');
    for (const sibling of [join(cwd, '.logox', 'memory-x', 'a.md'), join(cwd, '.logox', 'memoryx.md'), join(cwd, '.logox', 'memory.md')]) {
      assert.equal(isMemoryRecord(sibling, cwd, home), false, sibling + ' is not a memory record');
    }
    const protectedPaths = [
      join(cwd, '.logox', 'memory', 'sub', 'a.md'), join(cwd, '.logox', 'memory', 'a.txt'), join(cwd, '.logox', 'memory', 'a'), join(cwd, '.logox', 'memory', '.md'),
      join(cwd, '.logox', 'memory', '..', 'permissions.json'), join(cwd, '.logox', 'memory', '..', '..', '.logox', 'actors', 'x.md'),
      join(cwd, 'sub', '.logox', 'memory', 'a.md'), join(cwd, '.logox-ts', 'memory', 'a.md'),
      join(home, '.logox', 'auth.json'), join(home, '.logox', 'user-permissions.json'), join(home, '.logox', 'memory', 'sub', 'a.md'), join(home, '.logox', 'memory-x', 'a.md'),
      join(home, '.logox', 'memory', '..', 'auth.json'), join(home, '.logox', 'actor-models.json'), join(home, 'other', '.logox', 'memory', 'a.md'),
    ];
    for (const path of protectedPaths) {
      assert.equal(isMemoryRecord(path, cwd, home), false, path);
      assert.notEqual(pathDanger(path, 'write', cwd, home), undefined, path);
      assert.equal(riskyPath(path, 'write', cwd, home), true, path);
    }
    assert.equal(pathDanger(join(home, '.logox', 'auth.json'), 'write', cwd, home), 'Target involves credentials or private keys');
    // The home is judged only when the caller names it, and only as an absolute path.
    assert.equal(pathDanger(join(home, '.logox', 'memory', 'a.md'), 'write', cwd), RUNTIME_WRITE_DANGER);
    assert.equal(isMemoryRecord('.logox/memory/a.md', undefined, home), false);
    assert.equal(isMemoryRecord(join(home, '.logox', 'memory', 'a.md'), cwd, [join(home, 'elsewhere'), home]), true, 'several spellings of the home');
    // Glob and Grep keep hiding the runtime tree.
    assert.equal(searchablePath(join(cwd, '.logox', 'memory', 'a.md'), false), false);
    assert.ok(searchExclusions(false).includes('**/.logox/**'));
  } finally {await rm(cwd, {recursive: true, force: true}); await rm(home, {recursive: true, force: true});}
});

test('the engine allows a memory record without asking in every mode, but explicit deny and ask rules and any danger still win', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-memory-engine-'));
  try {
    const path = join(cwd, '.logox', 'memory', 'a.md');
    const target = {tool: 'write', paths: [path], effect: 'write' as const, risky: false, memoryRecord: true as const};
    for (const mode of ['default', 'auto', 'creative'] as const) {
      assert.equal(new PermissionEngine(cwd, mode).evaluate(target).decision, 'allow', mode);
      assert.equal(new PermissionEngine(cwd, mode).evaluate({...target, effect: 'read'}).decision, 'allow', mode + ' read');
      assert.notEqual(new PermissionEngine(cwd, mode).evaluate({...target, danger: 'Target involves credentials or private keys'}).decision, 'allow', mode + ' with a danger');
    }
    const {memoryRecord: _flag, ...plain} = target;
    assert.equal(new PermissionEngine(cwd, 'default').evaluate(plain).decision, 'ask', 'without the flag a default-mode write still asks');
    const engine = new PermissionEngine(cwd, 'auto');
    await engine.add({scope: 'session', decision: 'deny', tool: 'write', pattern: '**/memory/**'});
    assert.equal(engine.evaluate(target).decision, 'deny');
    const asking = new PermissionEngine(cwd, 'auto');
    await asking.add({scope: 'session', decision: 'ask', tool: 'write', pattern: '*'});
    assert.equal(asking.evaluate(target).decision, 'ask');
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('real tools: Write and Edit of memory records need no approval in any mode; subfolders, other extensions and other runtime files still ask', async () => {
  const f = await fixture(), home = await mkdtemp(join(tmpdir(), 'logox-memory-tools-home-'));
  try {
    const tools = new Tools(f.cwd, undefined, f.permissions, {home});
    const record = '---\nname: n\ndescription: d\nmetadata:\n  type: project\n---\n\nFact.\n';
    for (const mode of ['default', 'auto', 'creative'] as const) {
      f.permissions.mode = mode;
      f.requests.length = 0;
      const project = '.logox/memory/note-' + mode + '.md', user = join(home, '.logox', 'memory', 'user-' + mode + '.md');
      for (const file of [project, user]) {
        const written = await tools.execute(call('write', {file_path: file, content: record}), f.context);
        assert.equal(written.isError, false, mode + ' ' + file + ': ' + written.text);
        const edited = await tools.execute(call('edit', {file_path: file, old_string: 'Fact.', new_string: 'Changed.'}), f.context);
        assert.equal(edited.isError, false, mode + ' ' + file + ': ' + edited.text);
        assert.equal((await tools.execute(call('read', {file_path: file}), f.context)).isError, false, mode + ' read');
      }
      assert.deepEqual(f.requests, [], mode + ': no approval prompt');
      assert.match(await readFile(join(f.cwd, project), 'utf8'), /Changed\./);
      assert.match(await readFile(user, 'utf8'), /Changed\./);
    }
    f.permissions.mode = 'default';
    const asking = ['.logox/memory/sub/a.md', '.logox/memory/a.txt', '.logox/memory-x/a.md', '.logox/memory/../permissions.json', join(home, '.logox', 'auth.json'),
      join(home, '.logox', 'memory', 'sub', 'a.md'), join(home, '.logox', 'actor-models.json'), join(home, '.logox', 'memory', '..', 'auth.json')];
    for (const file of asking) {
      f.requests.length = 0;
      // A fresh Tools each time: the guard remembers denials, and these are asked about one by one.
      await new Tools(f.cwd, undefined, f.permissions, {home}).execute(call('write', {file_path: file, content: 'x'}), f.context);
      assert.deepEqual(f.requests, ['write'], file + ' still asks');
    }
    // A memory folder that is really a link to somewhere else is judged by where it points.
    const elsewhere = await mkdtemp(join(tmpdir(), 'logox-memory-elsewhere-'));
    try {
      await rm(join(f.cwd, '.logox', 'memory'), {recursive: true, force: true});
      await symlink(elsewhere, join(f.cwd, '.logox', 'memory'), 'junction');
      f.requests.length = 0;
      await tools.execute(call('write', {file_path: '.logox/memory/linked.md', content: 'x'}), f.context);
      assert.deepEqual(f.requests, ['write'], 'a linked folder leaves the exemption');
    } finally {await rm(elsewhere, {recursive: true, force: true});}
  } finally {await f.close(); await rm(home, {recursive: true, force: true});}
});

test('项目规则持久、撤销、项目身份隔离与保存失败不生效', async () => {

  const f = await fixture();

  try {

    const rule = await f.permissions.add({scope: 'project', decision: 'allow', tool: 'write', pattern: '**'});

    await f.permissions.setMode('creative');

    const loaded = new PermissionEngine(f.cwd, 'default', undefined, undefined, f.modeFile); await loaded.load(); assert.equal(loaded.mode, 'creative');

    assert.equal(loaded.snapshot()[0]?.id, rule.id);

    await loaded.revoke(rule.id);

    const next = new PermissionEngine(f.cwd); await next.load(); assert.equal(next.snapshot().length, 0);

    await assert.rejects(new PermissionEngine(tmpdir(), 'default', join(f.cwd, '.logox', 'permissions.json')).load(), /identity mismatch/);

    const blocker = join(f.cwd, 'block'); await writeFile(blocker, 'file');

    const failed = new PermissionEngine(f.cwd, 'default', join(blocker, 'rules'));

    await assert.rejects(failed.add({scope: 'project', decision: 'allow', tool: 'write', pattern: '*'}));

    assert.equal(failed.snapshot().length, 0);

  } finally {await f.close();}

});



test('Shell词元前缀与creative复合动态允许、明确危险阻止', async () => {

  const f = await fixture();

  try {

    await f.permissions.add({scope: 'session', decision: 'allow', tool: 'shell', pattern: 'git status'});

    const evaluate = (command: string) => f.permissions.evaluate({tool: 'shell', paths: [], risky: false, command}).decision;

    assert.equal(evaluate('git status --short'), 'allow'); assert.equal(evaluate('git status-other'), 'ask');

    f.permissions.mode = 'creative';

    for (const command of ['git status; echo x', 'git status | cat', 'echo $(whoami)', 'echo $HOME', 'Remove-Item a.txt', 'cat ../a']) assert.equal(evaluate(command), 'allow', command);
    for (const command of ['git reset --hard', 'cat .env']) assert.equal(evaluate(command), 'deny', command);

    assert.equal(evaluate('format C:'), 'deny');

    assert.equal(shellWords('echo "a;b"').compound, false);

    assert.equal(shellWords('echo "unterminated').dynamic, true);

    assert.equal((await f.tools.execute(call('shell', {command: 'echo x; echo y'}), f.context)).isError, false);

    assert.deepEqual(f.requests, []);

  } finally {await f.close();}

});



test('扩展所有嵌套路径经入口审核，未知工具默认审批且legacy不执行', async () => {

  const f = await fixture();

  try {

    assert.equal(await f.tools.authorizeExtension(call('mcp_read', {cwd: '.', paths: ['.env', '../outside'], nested: {file_path: '.git/config'}}), f.context), false);

    await assert.rejects(f.tools.authorizeExtension(call('mcp_read', {path: 'legacy/file'}), f.context), /legacy/);

    assert.deepEqual(f.requests, ['mcp_read']);

  } finally {await f.close();}

});



test('真实 Agent 有界只读并发、模型序落账、写工具边界与整批参数校验', async () => {

  const f = await fixture();

  try {

    let active = 0, maximum = 0; const execution: string[] = [];

    const original = f.tools.execute.bind(f.tools);

    f.tools.execute = async (item, context) => {

      execution.push(item.id); active++; maximum = Math.max(maximum, active);

      await new Promise(resolve => setTimeout(resolve, item.id === 'r1' ? 30 : 2));

      try {return await original(item, context);} finally {active--;}

    };

    await writeFile(join(f.cwd, 'a'), 'a'); f.permissions.mode = 'creative';

    const turns: ModelTurn[] = [{stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('read', {file_path: 'a'}, 'r1'), call('read', {file_path: 'a'}, 'r2'), call('read', {file_path: 'a'}, 'r3'), call('write', {file_path: 'b', content: 'b'}, 'w'), call('read', {file_path: 'b'}, 'r4')]}}, {stop: 'complete', message: {role: 'assistant', text: '完成'}}];

    const run = createAgent({cwd: f.cwd, store: new RuntimeStore(), tools: f.tools, provider: () => finalizingProvider({async respond() {return turns.shift()!;}}), iterations: 10, retries: 0, readonlyConcurrency: 2});

    await run('任务', f.context);

    assert.equal(maximum, 2); assert.deepEqual(execution, ['r1', 'r2', 'r3', 'w', 'r4']);

    assert.deepEqual(f.messages.filter(m => m.role === 'tool').map(m => m.role === 'tool' ? m.callId : ''), execution);

    turns.push({stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('write', {file_path: 'bad', content: 'x'}), call('read', {file_path: 'a', limit: -1})]}}, {stop: 'complete', message: {role: 'assistant', text: '已修正'}});

    await run('参数错误', f.context); await assert.rejects(readFile(join(f.cwd, 'bad')));

    assert.equal(execution.length, 5);

  } finally {await f.close();}

});





test('真实 Agent 扩展 schema 合法才审批；拒绝不执行；无效扩展使整批不执行', async () => {

  const f = await fixture();

  try {

    let executed = 0;

    const turns: ModelTurn[] = [{stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('mcp_test', {path: 'a'})]}}, {stop: 'complete', message: {role: 'assistant', text: '完成'}}];

    const extension = {name: 'mcp_test', description: 'test', parameters: {type: 'object', properties: {path: {type: 'string'}}, required: ['path'], additionalProperties: false}};
    const run = createAgent({cwd: f.cwd, store: new RuntimeStore(), tools: f.tools, provider: () => finalizingProvider({async respond() {return turns.shift()!;}}), iterations: 10, retries: 0,
      extraTools: [extension], extraRegistrations: [{definition: extension, metadata: {name: extension.name, category: 'extensions', roles: 'all', terminalVisibility: 'card'}}],
      async executeExtra() {executed++; return {text: 'done', isError: false};}});

    await run('扩展', f.context); assert.deepEqual(f.requests, ['mcp_test']); assert.equal(executed, 0);

    turns.push({stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('write', {file_path: 'bad', content: 'x'}), call('mcp_test', {path: 5})]}}, {stop: 'complete', message: {role: 'assistant', text: '修正'}});

    await run('无效', f.context); await assert.rejects(readFile(join(f.cwd, 'bad'))); assert.equal(f.requests.length, 1);

  } finally {await f.close();}

});

test('batched non-read-only and Playwright MCP calls run serially in call order and return results in order', async () => {
  const f = await fixture();
  try {
    let active = 0, peak = 0;
    const events: string[] = [];
    const extension = {name: 'mcp', description: 'mcp', parameters: {type: 'object', properties: {tool: {type: 'string'}}, required: ['tool'], additionalProperties: false}};
    const turns: ModelTurn[] = [
      {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [
        call('mcp', {tool: 'browser_navigate'}, 'm1'),
        call('mcp', {tool: 'browser_evaluate'}, 'm2'),
        call('mcp', {tool: 'browser_take_screenshot'}, 'm3'),
      ]}},
      {stop: 'complete', message: {role: 'assistant', text: 'done'}},
    ];
    f.permissions.mode = 'auto';
    const run = createAgent({
      cwd: f.cwd, store: new RuntimeStore(), tools: f.tools,
      provider: () => finalizingProvider({async respond() {return turns.shift()!;}}),
      iterations: 10, retries: 0, readonlyConcurrency: 4,
      extraTools: [extension],
      extraRegistrations: [{definition: extension, metadata: {name: 'mcp', category: 'extensions', roles: 'all', terminalVisibility: 'card'}}],
      extraApprovalHandled: ['mcp'],
      async executeExtra(item) {
        active++; peak = Math.max(peak, active);
        events.push('start:' + item.id);
        await new Promise(resolve => setTimeout(resolve, item.id === 'm1' ? 25 : 5));
        events.push('end:' + item.id);
        active--;
        return {text: 'ok:' + item.id, isError: false};
      },
    });
    await run('browser batch', f.context);
    assert.equal(peak, 1, 'MCP / Playwright calls must not overlap');
    assert.deepEqual(events, ['start:m1', 'end:m1', 'start:m2', 'end:m2', 'start:m3', 'end:m3']);
    assert.deepEqual(
      f.messages.filter(m => m.role === 'tool').map(m => m.role === 'tool' ? [m.callId, m.text] : []),
      [['m1', 'ok:m1'], ['m2', 'ok:m2'], ['m3', 'ok:m3']],
    );
  } finally {await f.close();}
});



test('真实 Tools 审批等待取消释放，Agent 保持工具配对', async () => {

  const f = await fixture();

  try {

    let entered!: () => void;

    const waiting = new Promise<void>(resolve => {entered = resolve;});

    f.context.permission = async () => {entered(); await new Promise<void>(resolve => f.controller.signal.addEventListener('abort', () => resolve(), {once: true})); return false;};

    const turns: ModelTurn[] = [{stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('write', {file_path: 'bad', content: 'x'}, 'w1'), call('write', {file_path: 'bad2', content: 'x'}, 'w2')]}}];

    const run = createAgent({cwd: f.cwd, store: new RuntimeStore(), tools: f.tools, provider: () => finalizingProvider({async respond() {return turns.shift()!;}}), iterations: 10, retries: 0});

    const task = run('等待', f.context); await waiting; f.controller.abort(); await assert.rejects(task);

    assert.deepEqual(f.messages.filter(message => message.role === 'tool').map(message => message.role === 'tool' ? message.callId : ''), ['w1', 'w2']);

    await assert.rejects(readFile(join(f.cwd, 'bad')));

  } finally {await f.close();}

});





test('正式应用 /permissions 页签、新增、撤销和模式重启恢复', async () => {

  const cwd = await mkdtemp(join(tmpdir(), 'logox-permission-command-'));

  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'test'}}, {}, cwd, cwd);

  const app = await createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, sessionId: 's'});

  try {

    await app.submit('/permissions'); assert.equal(app.surfaces.getSnapshot()?.kind, 'page'); app.surfaces.close();

    await app.submit('/permissions add project deny read private/**');

    const id = app.permissions.snapshot()[0]!.id;

    await app.submit('/permissions mode creative');

    await app.submit('/permissions revoke ' + id); assert.equal(app.permissions.snapshot().length, 0);

    await app.close();

    const restored = await createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, config, sessionId: 's'});

    try {assert.equal(restored.permissions.mode, 'creative'); assert.equal(restored.permissions.snapshot().length, 0);} finally {await restored.close();}

  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}

});


test('可信装配交接 MCP 审批：远端参数无效不询问，有效唯一审批；模型参数不能交接', async () => {
  const f = await fixture();
  try {
    let remoteExecutions = 0, validations = 0;
    const turns: ModelTurn[] = [];
    const outer = {name: 'mcp', description: 'MCP入口', parameters: {type: 'object', properties: {server: {type: 'string'}, tool: {type: 'string'}, arguments: {type: 'object'}}, required: ['server', 'tool', 'arguments'], additionalProperties: false}};
    const run = createAgent({cwd: f.cwd, store: new RuntimeStore(), tools: f.tools, provider: () => finalizingProvider({async respond() {return turns.shift()!;}}), iterations: 10, retries: 0,
      extraTools: [outer], extraRegistrations: [{definition: outer, metadata: {name: outer.name, category: 'extensions', roles: 'all', terminalVisibility: 'card'}}], extraApprovalHandled: ['mcp'], async executeExtra(item, context) {
        validations++;
        const raw: {arguments: {path?: unknown}} = JSON.parse(item.arguments);
        if (typeof raw.arguments.path !== 'string') return {text: '远端参数无效', isError: true};
        if (!await f.tools.authorizeExtension({id: item.id, name: 'mcp:test:read', arguments: JSON.stringify(raw.arguments)}, context)) return {text: '拒绝', isError: true};
        remoteExecutions++; return {text: '完成', isError: false};
      }});
    const turn = (args: unknown): ModelTurn => ({stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('mcp', args)]}});
    const complete: ModelTurn = {stop: 'complete', message: {role: 'assistant', text: '结束'}};
    turns.push(turn({server: 'test', tool: 'read', arguments: {path: 1}}), complete);
    await run('无效', f.context); assert.equal(validations, 1); assert.equal(f.requests.length, 0); assert.equal(remoteExecutions, 0);
    turns.push(turn({server: 'test', tool: 'read', arguments: {path: 'a'}}), complete);
    await run('有效', f.context); assert.deepEqual(f.requests, ['mcp:test:read']); assert.equal(remoteExecutions, 0);
    const unknown = {name: 'unknown', description: 'unknown', parameters: {type: 'object', additionalProperties: true}};
    const unknownRun = createAgent({cwd: f.cwd, store: new RuntimeStore(), tools: f.tools, provider: () => finalizingProvider({async respond() {return turns.shift()!;}}), iterations: 10, retries: 0,
      extraTools: [unknown], extraRegistrations: [{definition: unknown, metadata: {name: unknown.name, category: 'extensions', roles: 'all', terminalVisibility: 'card'}}], async executeExtra() {remoteExecutions++; return {text: 'bad', isError: false};}});
    turns.push({stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [call('unknown', {extraApprovalHandled: ['unknown']})]}}, complete);
    await unknownRun('模型伪造', f.context); assert.deepEqual(f.requests, ['mcp:test:read', 'unknown']); assert.equal(remoteExecutions, 0);
  } finally {await f.close();}
});

test('两个权限实例并行新增与撤销保留其他进程 deny，不复活已撤销规则', async () => {
  const f = await fixture();
  try {
    const deny = await f.permissions.add({scope: 'project', decision: 'deny', tool: 'read', pattern: 'private/**'});
    const left = new PermissionEngine(f.cwd), right = new PermissionEngine(f.cwd);
    await Promise.all([left.load(), right.load()]);
    const [a, b] = await Promise.all([left.add({scope: 'project', decision: 'allow', tool: 'write', pattern: 'a/**'}), right.add({scope: 'project', decision: 'allow', tool: 'write', pattern: 'b/**'})]);
    const check = new PermissionEngine(f.cwd); await check.load();
    assert.deepEqual(new Set(check.snapshot().map(rule => rule.id)), new Set([deny.id, a.id, b.id]));
    await Promise.all([left.load(), right.load()]);
    const [, c] = await Promise.all([left.revoke(a.id), right.add({scope: 'project', decision: 'allow', tool: 'write', pattern: 'c/**'})]);
    await check.load(); assert.deepEqual(new Set(check.snapshot().map(rule => rule.id)), new Set([deny.id, b.id, c.id]));
    assert.equal(check.evaluate({tool: 'read', paths: ['private/file'], risky: false}).decision, 'deny');
    await left.add({scope: 'session', decision: 'deny', tool: 'write', pattern: 'local/**'});
    await left.setMode('creative');
    assert.ok(left.snapshot().some(rule => rule.scope === 'session')); await check.load(); assert.ok(check.snapshot().every(rule => rule.scope === 'project'));
  } finally {await f.close();}
});

function worker(root: string, operation: string, value = '') {
  return fork(new URL('./fixtures/permission-worker.js', import.meta.url), [root, operation, value], {stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
}
async function event(child: ReturnType<typeof worker>, kind: string) {
  const [message] = await once(child, 'message');
  assert.equal(message.kind, kind, JSON.stringify(message));
}
async function stop(child: ReturnType<typeof worker>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); child.kill(); await exited;
}

test('真实两个进程并行 add/revoke：最新项目规则合并，deny 不丢失', {timeout: 10000}, async () => {
  const f = await fixture();
  const children: ReturnType<typeof worker>[] = [];
  try {
    await f.permissions.add({scope: 'project', decision: 'deny', tool: 'read', pattern: 'private/**'});
    const a = worker(f.cwd, 'add', 'a/**'), b = worker(f.cwd, 'add', 'b/**'); children.push(a, b);
    await Promise.all([event(a, 'ready'), event(b, 'ready')]);
    const done = Promise.all([event(a, 'done'), event(b, 'done')]); a.send('start'); b.send('start'); await done;
    await f.permissions.load(); assert.equal(f.permissions.snapshot().length, 3);
    const revoked = f.permissions.snapshot().find(rule => rule.pattern === 'a/**')!;
    const c = worker(f.cwd, 'revoke', revoked.id), d = worker(f.cwd, 'add', 'c/**'); children.push(c, d);
    await Promise.all([event(c, 'ready'), event(d, 'ready')]);
    const second = Promise.all([event(c, 'done'), event(d, 'done')]); c.send('start'); d.send('start'); await second;
    await f.permissions.load(); assert.deepEqual(f.permissions.snapshot().map(rule => rule.pattern).sort(), ['b/**', 'c/**', 'private/**']);
    assert.equal(f.permissions.evaluate({tool: 'read', paths: ['private/file'], risky: false}).decision, 'deny');
  } finally {await Promise.all(children.map(stop)); await f.close();}
});

test('真实持锁进程中断后两实例竞争恢复，不抢占活锁、不覆盖坏文件', {timeout: 10000}, async () => {
  const f = await fixture(); const file = join(f.cwd, '.logox', 'permissions.json');
  const child = worker(f.cwd, 'hold');
  try {
    await event(child, 'ready'); const locked = event(child, 'locked'); child.send('start'); await locked;
    await assert.rejects(f.permissions.add({scope: 'project', decision: 'deny', tool: 'read', pattern: '*'}), /Another process is saving state/);
    assert.equal(f.permissions.snapshot().length, 0);
    await stop(child);
    const other = new PermissionEngine(f.cwd);
    await Promise.all([f.permissions.add({scope: 'project', decision: 'deny', tool: 'read', pattern: 'a/**'}), other.add({scope: 'project', decision: 'deny', tool: 'read', pattern: 'b/**'})]);
    await f.permissions.load(); assert.equal(f.permissions.snapshot().length, 2);
    const before = f.permissions.snapshot(); await writeFile(file, 'broken');
    await assert.rejects(f.permissions.add({scope: 'project', decision: 'allow', tool: 'write', pattern: '*'}));
    assert.equal(await readFile(file, 'utf8'), 'broken'); assert.deepEqual(f.permissions.snapshot(), before);
    // 错误路径也应释放自己持有的锁。
    await withFileLock(file, async () => {});
  } finally {await stop(child); await f.close();}
});
