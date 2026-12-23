import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {ActorContext} from '../src/actors/ensemble.js';
import {programDigest, ProgramHistory} from '../src/store/program-usage.js';
import {loadConfig} from '../src/config/config.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import {stepSchema, type ScriptCall} from '../src/runtime/contracts.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {Tools, descriptions, executeScript, schemas} from '../src/tools/index.js';
import {scriptDescription, SCRIPT_TOOLS} from '../src/tools/ScriptTool/prompt.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {cleanScratchpadDir} from '../src/kernel/scratchpad.js';
import {diagnoseToolError} from '../src/tools/diagnostics.js';
import {scriptChildId, scriptCodeId, scriptOutputId} from '../src/tui/timeline/fold-id.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {useClassicStyle, createTestApplication, waitForSnapshot} from './runtime-fixture.js';
import {flowExamples} from './ui-cases.js';

function actor(): ActorContext {
  return {sessionId: 'script', ownerId: 'techne', activityId: 'work', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {throw Error('Unexpected question');}, async permission() {return false;}};
}
const ok = async () => ({text: 'hidden', isError: false});
const script = (code: string, timeout = 10) => ({description: 'Measure files', code, timeout});
async function workspace(t: test.TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-script-')));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  t.after(() => cleanScratchpadDir(cwd, 'script'));
  return cwd;
}

test('Script defaults off, follows config and has stable sorted schema declarations', async t => {
  const cwd = await workspace(t);
  assert.equal((await loadConfig(cwd, {}, {}, cwd, cwd)).tools.script, false);
  assert.ok(!new ToolRegistry(cwd, cwd).getToolsForActor('logox').some(tool => tool.name === 'Script'));
  assert.equal(descriptions.Script, scriptDescription(Object.fromEntries(Object.entries(schemas).reverse()) as typeof schemas));
  assert.deepEqual([...descriptions.Script.matchAll(/^  (\w+)\(args:/gm)].map(match => match[1]), [...SCRIPT_TOOLS].sort());
  assert.match(descriptions.Script, /"-A"\?: number/);
  assert.doesNotMatch(descriptions.Script, /run_in_background/);
  assert.equal(schemas.Script.safeParse(script('return 1', 601)).success, false);
});

test('the /settings Script switch is saved beside the TOML files and read live by the registry', async t => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, '.logox'), {recursive: true});
  await writeFile(join(cwd, '.logox', 'kernel-preferences.json'), JSON.stringify({version: 1, script: true}));
  assert.equal((await loadConfig(cwd, {}, {}, cwd, cwd)).tools.script, true);
  let enabled = false;
  const registry = new ToolRegistry(cwd, cwd, undefined, () => enabled);
  assert.ok(!registry.getToolsForActor('logox').some(tool => tool.name === 'Script'));
  enabled = true;
  assert.ok(registry.getToolsForActor('logox').some(tool => tool.name === 'Script'));
});

test('project programs compose, share one load per Script and reload on the next call', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const dir = join(cwd, '.logox', 'programs', 'techne');
  await mkdir(dir, {recursive: true});
  await writeFile(join(dir, 'sum.js'), 'const values = await Promise.all(input.map(n => use("techne/add", n)));\nreturn values.reduce((a,b) => a+b);');
  await writeFile(join(dir, 'add.js'), 'return input + 1;');
  const calls: string[] = [];
  const run = (code: string) => tools.execute({id: 's', name: 'Script', arguments: JSON.stringify(script(code))},
    {...actor(), reportScript: rows => {calls.splice(0, calls.length, ...rows.map(row => row.call.name));}});
  const result = await run('return use("techne/sum", [2,3]);');
  assert.equal(result.text, 'returned · 7');
  assert.deepEqual(calls, ['Read', 'Read']);
  assert.deepEqual((await tools.programs.list()).map(r => [r.name, r.returned]).sort(), [['techne/add', 1], ['techne/sum', 1]]);
  await writeFile(join(dir, 'add.js'), 'return input + 2;');
  assert.equal((await run('return use("techne/sum", [2,3]);')).text, 'returned · 9');
  assert.equal((await tools.programs.list()).length, 3);
  assert.match((await run('return use("../escape");')).text, /Expected a program name/);
  assert.deepEqual(calls, []);
  const elsewhere = join(cwd, '.logox', 'programs-other');
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, 'outside.js'), 'return 456;');
  await symlink(elsewhere, join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const denied = await run('return use("techne/link/outside");');
  assert.equal(denied.isError, true);
  assert.match(denied.text, /must resolve inside/);
  assert.deepEqual(calls, ['Read']);
  assert.match((await run('return (await tools.Read({file_path: ".logox/programs-other/outside.js"})).data.lines[0]')).text, /return 456/);
  await writeFile(join(dir, 'add.js'), 'return 123;\n'.repeat(2005));
  assert.match((await run('return use("techne/add");')).text, /one complete text page/);
});

test('an ordinary Automa worker can reuse a project program with its own grant and a compact receipt', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const dir = join(cwd, '.logox', 'programs');
  await mkdir(dir, {recursive: true});
  await writeFile(join(dir, 'probe.js'), 'try { await tools.Write({file_path:"outside.txt", content:"wrong"}); } catch(e) {return e.disposition;}');
  const requests: ModelRequest[] = [];
  tools.setAutomaEnvironment({workerDir: () => join(cwd, 'workers'), journalPath: () => join(cwd, 'jobs.jsonl'),
    resolveModel: (_, __, route) => ({model: 'mock/' + route, route, provider: {async respond(request) {
      requests.push(request);
      return requests.length === 1
        ? {message: {role: 'assistant', text: '', toolCalls: [{id: 'program', name: 'Script', arguments: JSON.stringify(script('return use("probe")'))}]}, stop: 'tools'}
        : {message: {role: 'assistant', text: 'checked'}, stop: 'complete'};
    }}})});
  const result = await tools.execute({id: 'dispatch', name: 'Automa', arguments: JSON.stringify({jobs: [{brief: 'probe', route: 'read', scope: 'exact'}]})}, actor());
  assert.equal(result.isError, false, result.text);
  assert.ok(requests[0]!.tools.some(item => item.name === 'Script'));
  assert.match(result.text, /Write outside.txt/);
  assert.match(requests[1]!.messages.at(-1)!.text, /returned · "denied"/);
  assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /outside.txt/);
  await assert.rejects(readFile(join(cwd, 'outside.txt')), {code: 'ENOENT'});
  const journal = await readFile(join(cwd, 'jobs.jsonl'), 'utf8');
  assert.match(journal, /"event":"script-child".*"name":"Write".*"disposition":"denied"/);
});

test('QuickJS is fresh and has no host globals, forbidden tools or background commands', async t => {
  const cwd = await workspace(t);
  let called = 0;
  const result = await executeScript(script(`
    globalThis.stale = 123;
    for (const name of ['Automa','Script','Actor','SendMessage','Skill','ShellJob','AskUserQuestion','Plan','ListActors','Shell']) {
      try { await tools.call(name, {run_in_background:true}); throw Error("ran"); }
      catch(e) { if (!(e instanceof ToolError) || e.tool !== name || !e.reason) throw e; }
    }
    return [typeof process, typeof require, typeof fetch, typeof std, typeof os];
  `), cwd, actor(), async () => {called++; return ok();});
  assert.equal(called, 0);
  assert.match((await executeScript(script('return new ArrayBuffer(80 * 1024 * 1024)'), cwd, actor(), ok)).text, /out of memory/i);
  assert.ok((await executeScript(script('return import("node:fs")'), cwd, actor(), ok)).isError);
  assert.equal(result.text, 'returned · ' + JSON.stringify(Array(5).fill('undefined')));
  assert.equal((await executeScript(script('return typeof stale'), cwd, actor(), ok)).text, 'returned · "undefined"');
});

test('Script uses actor permissions, excludes approval time, catches denial and respects worker writes', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'default'), {home: cwd});
  const call = {name: 'Script', id: 'batch', arguments: JSON.stringify(script(`
    await tools.Write({file_path:'first.txt', content:'alpha'});
    try { await tools.Write({file_path:'second.txt', content:'beta'}); }
    catch(e) { return [e instanceof ToolError, e.tool, e.reason]; }
  `, 1.5))};
  assert.equal((await tools.execute(call, actor())).disposition, 'denied');
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const prompts: string[] = [];
  const result = await tools.execute(call, {...actor(), permission: async request => {
    prompts.push(request.tool);
    if (prompts.length === 1) {await delay(1600); return true;}
    return false;
  }});
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /true,"Write",.*denied/i);
  assert.deepEqual(prompts, ['write', 'write']);
  assert.equal(await readFile(join(cwd, 'first.txt'), 'utf8'), 'alpha');
  await assert.rejects(readFile(join(cwd, 'second.txt')), {code: 'ENOENT'});
  const restricted = await tools.execute({...call, arguments: JSON.stringify(script('await tools.Write({file_path:"third.txt",content:"x"})'))},
    {...actor(), via: {workerId: 'T1', label: 'worker', grant: {writes: [], exclusive: []}}, async permission() {throw Error('Unexpected permission');}});
  assert.ok(restricted.isError);
  assert.match(restricted.text, /writes|grant|scope|read.only/i);
  await assert.rejects(readFile(join(cwd, 'third.txt')), {code: 'ENOENT'});
});

test('Nested edits retain the actor read guard, void result and activity undo snapshot', async t => {
  const cwd = await workspace(t);
  const file = join(cwd, 'sample.txt');
  await writeFile(file, 'before');
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const batch = (code: string) => tools.execute({id: 'edit', name: 'Script', arguments: JSON.stringify(script(code))}, actor());
  await batch('await tools.Read({file_path:"sample.txt"})');
  const peer = await tools.execute({id: 'peer', name: 'Write', arguments: JSON.stringify({file_path: 'sample.txt', content: 'peer'})},
    {...actor(), ownerId: 'kalon', activityId: 'other'});
  assert.equal(peer.isError, false, peer.text);
  const stale = await batch('await tools.Write({file_path:"sample.txt",content:"stale"})');
  assert.match(stale.text, /modified by kalon/i);
  assert.equal(await readFile(file, 'utf8'), 'peer');
  const edit = 'await tools.Edit({file_path:"sample.txt",old_string:"peer",new_string:"after"})';
  const result = await batch('await tools.Read({file_path:"sample.txt"}); ' + edit);
  assert.equal(result.text, 'returned · undefined');
  assert.equal(await readFile(file, 'utf8'), 'after');
  assert.deepEqual(await tools.snapshots.undo(['work'], 'script'), [file]);
  assert.equal(await readFile(file, 'utf8'), 'peer');
});

test('Script bounds every child receipt but QuickJS can still process the full output', async t => {
  const cwd = await workspace(t);
  for (const [name, text] of [['Shell', 'head\n' + 'x'.repeat(69_000) + '\ntail'], ['WebFetch', '界'.repeat(3000) + '\ntail']] as const) {
    let children: readonly ScriptCall[] = [];
    const result = await executeScript(script(`
      const output = await tools.${name}(${name === 'Shell' ? '{command:"echo hi"}' : '{url:"https://example.test"}'});
      return [output.text.length, output.text.endsWith("tail"), output.file, JSON.stringify(output).length];
    `), cwd, {...actor(), reportScript: rows => {children = rows;}}, async () => ({
      text, isError: false, ...(name === 'Shell' ? {facts: {command: {state: 'exited', exitCode: 0, outputStart: 42}}} : {}),
    }));
    assert.equal(result.isError, false, result.text);
    const [length, tail, file, serialized] = JSON.parse(result.text.slice('returned · '.length));
    assert.equal(length, text.length);
    assert.equal(tail, true);
    assert.equal(await readFile(file, 'utf8'), text);
    assert.ok(serialized < text.length);
    const child = children[0]!;
    assert.ok(Buffer.byteLength(child.text) <= 8192);
    assert.ok(child.text.includes('Full output: ' + file));
    assert.match(child.text, name === 'Shell' ? /3 lines/ : /2 lines/);
    if (name === 'Shell') assert.deepEqual(child.facts?.command, {state: 'exited', exitCode: 0, outputStart: 42, indexed: true});
  }
});

test('Script composes Glob, Grep and whole-line Read pages without parsing display text or re-reading indexes', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  await writeFile(join(cwd, 'a b.txt'), ['界'.repeat(50_000), 'x'.repeat(130_000), 'before', '17: needle: 9', ''].join('\r\n'));
  const code = `
    const {paths,limited} = (await tools.Glob({pattern:'*.txt'})).data;
    const path = paths[0];
    const counts = (await tools.Grep({pattern:'needle',path,output_mode:'count'})).data;
    const lines = (await tools.Grep({pattern:'needle',path,output_mode:'content','-B':1,'-n':false})).data;
    const a = await tools.call('read',{path});
    const b = await tools.Read({file_path:path,offset:a.data.nextOffset});
    if (JSON.stringify(a).includes('界'.repeat(3000))) throw Error('Raw page duplicated');
    return [limited,counts.rows,lines.rows,!!a.file,a.data.lines[0].length,a.data.nextOffset,
      b.data.lines[0].length,b.data.lines.slice(1),!!b.data.nextOffset];
  `;
  let children: readonly ScriptCall[] = [];
  const result = await tools.execute({id: 'pages', name: 'Script', arguments: JSON.stringify(script(code))},
    {...actor(), reportScript: steps => {children = steps;}});
  const pages = children.filter(row => row.facts?.read);
  assert.equal(pages.length, 2);
  assert.ok(pages.every(row => row.facts?.indexed && row.text.includes('Full output:') && row.text.length < 4000));
  assert.deepEqual(pages[0]?.facts?.read, {kind: 'text', offset: 1, lines: 1, nextOffset: 2});
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(JSON.parse(result.text.slice('returned · '.length)), [
    false, [{path: 'a b.txt', count: 1}],
    [{path: 'a b.txt', line: 3, text: 'before', context: true}, {path: 'a b.txt', line: 4, text: '17: needle: 9'}],
    true, 50_000, 2, 130_000, ['before', '17: needle: 9', ''], false,
  ]);
});

test('Script distinguishes a saved file from its denied follow-up and leaves the original failure receipt intact', async t => {
  const cwd = await workspace(t);
  const engine = new PermissionEngine(cwd, 'creative');
  await engine.add({scope: 'session', decision: 'deny', tool: 'shell', pattern: '*'}, 'script');
  const tools = new Tools(cwd, undefined, engine, {home: cwd});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const code = `
    try { await tools.call('write',{file_path:'kept.txt',content:'saved',run:'echo stop'}); }
    catch(e) { log(e.tool,e.disposition,e.result.fileWritten); }
    try { await tools.call('bash',{command:'echo stop',run_in_background:true}); }
    catch(e) { log(e.disposition,e.reason); }
    throw Error('ENOENT');
  `;
  const call = {id: 'partial', name: 'Script', arguments: JSON.stringify(script(code))};
  let children: readonly ScriptCall[] = [];
  const result = diagnoseToolError(call, await tools.execute(call, {...actor(), reportScript: rows => {children = rows;}}));
  assert.equal(children[0]?.facts?.file?.kind, 'create');
  assert.equal(children[0]?.facts?.command?.state, 'denied');
  assert.ok(result.isError);
  assert.match(result.text, /ENOENT\nApplied effects: #1 Write kept.txt\nwrite denied true\ndenied Background commands/);
  assert.equal(await readFile(join(cwd, 'kept.txt'), 'utf8'), 'saved');
  assert.deepEqual(tools.permissionGuard(actor()).snapshot().map(r => r.tool), ['write', 'shell']);
});

test('Script receives raw command streams on exit and separates runner timeouts from command output', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const code = `
    try { await tools.Shell({command:'echo "Command timed out"; exit 3'}); }
    catch(e) { log(e.disposition,e.result.data.stdout.trim(),e.result.data.exitCode); }
    try { await tools.Shell({command:'echo start; '+${JSON.stringify(process.platform === 'win32' ? 'Start-Sleep -Milliseconds 500' : 'sleep 0.5')},timeout:0.01}); }
    catch(e) { return e.disposition; }
  `;
  const result = await tools.execute({id: 'commands', name: 'Script', arguments: JSON.stringify(script(code))}, actor());
  assert.match(result.text, /^error Command timed out [1-9]\d*\nreturned · "timeout"$/);
});

test('Script bounds concurrent reads at eight and serializes mutations in submission order', async t => {
  const cwd = await workspace(t);
  let active = 0, peak = 0, mutations = 0;
  const order: number[] = [];
  const expected = [...Array(18).fill(0), ...Array(12).fill(1)];
  let submitted = 0;
  const result = await executeScript(script(`
    await Promise.all(Array.from({length: 18}, (_,i) => tools.Read({i})));
    await Promise.all(Array.from({length: 12}, (_,i) => tools.Write({i})));
  `), cwd, {...actor(), reportScript(rows) {
    if (rows.length > submitted) {
      assert.equal(rows[submitted]!.state, 'queued');
      submitted++;
    }
    assert.deepEqual(rows.map(row => row.wave), expected.slice(0, rows.length));
  }}, async call => {
    if (call.name === 'Read') {
      peak = Math.max(peak, ++active);
      await delay(25); active--;
    } else {
      assert.equal(++mutations, 1);
      await delay(4); order.push(JSON.parse(call.arguments).i); mutations--;
    }
    return ok();
  });
  assert.equal(result.isError, false, result.text);
  assert.equal(peak, 8);
  assert.equal(submitted, expected.length);
  assert.deepEqual(order, Array.from({length: 12}, (_, i) => i));
});

test('Script freezes waves at submission; a late sibling cannot rewind or advance the next wave', async t => {
  const cwd = await workspace(t);
  let releaseA!: () => void, releaseD!: () => void;
  const a = new Promise<void>(resolve => {releaseA = resolve;});
  const d = new Promise<void>(resolve => {releaseD = resolve;});
  let waves: (number | undefined)[] = [];
  const result = await executeScript(script(`
    const read = name => tools.Read({name});
    const a = read('A');
    const b = await read('B');
    await read('C');
    const d = read('D');
    await a;
    await Promise.all([d, read('E')]);
    return ['wave' in b, 'dependsOn' in b];
  `), cwd, {...actor(), reportScript(rows) {waves = rows.map(row => row.wave);}}, async call => {
    // Hold A until D starts and D until E starts: only A can settle between D and E.
    switch (JSON.parse(call.arguments).name) {
      case 'A': await a; break;
      case 'D': releaseA(); await d; break;
      case 'E': releaseD(); break;
    }
    return ok();
  });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(waves, [0, 0, 1, 2, 2]);
  assert.match(result.text, /returned · \[false,false\]/);
});

test('Script records only matching successful path results available before a Read', async t => {
  const cwd = await workspace(t);
  let rows: readonly ScriptCall[] = [];
  const result = await executeScript(script(`
    const read = path => tools.Read({path});
    await tools.Glob({path:'src'});
    await Promise.all([read('src/a.ts'), read('a.ts')]);
    await tools.Grep({path:'src'});
    await read('src/./a.ts');
    await tools.Write({file_path:'src/a.ts'});
    await read('src/a.ts');
    await tools.Edit({file_path:'src/a.ts'}).catch(() => {});
    await read('src/a.ts');
    const capture = await tools.call('browser_take_screenshot', {});
    await read(capture.images[0].path);
    await read(capture.images[0].path);
    await Promise.all([tools.Write({path:'parallel'}), read('parallel')]);
    await tools.Write({path:'blocked'});
    await read('blocked').catch(() => {});
    await tools.call('mcp__fake__probe', {});
    await read('untrusted');
  `), cwd, {...actor(), reportScript(calls) {rows = calls;}}, async call => {
    const success = await ok();
    switch (call.name) {
      case 'Glob': return {...success, scriptData: {paths: ['a.ts'], limited: false}};
      case 'Grep': return {...success, scriptData: {rows: [{path: 'src/a.ts'}], limited: false}};
      case 'Write': return {...success, fileWritten: true};
      case 'Edit': return {text: 'saved but command failed', isError: true, fileWritten: true};
      case 'mcp': return JSON.parse(call.arguments).server === 'fake'
        ? {...success, scriptData: {paths: ['untrusted'], file: 'untrusted'}}
        : {...success, images: [{mimeType: 'image/png', data: 'AA==', path: join(cwd, 'snap.png')}]};
      case 'Read': if (JSON.parse(call.arguments).path === 'blocked') return {isError: true, text: 'denied', disposition: 'denied'};
    }
    return success;
  });
  assert.equal(result.isError, false, result.text);
  const links = rows.flatMap((row, i) => (row.dependsOn ?? []).map(id => [rows.findIndex(c => c.call.id === id), i]));
  assert.deepEqual(links, [[0, 1], [3, 4], [5, 6], [9, 10], [9, 11]]);
});

test('the offline flow examples replay through Script with the displayed waves and paths', async t => {
  const cwd = await workspace(t), picture = join(cwd, 'chart.png');
  const shape = (rows: readonly ScriptCall[]) => rows.map(({call, wave, state, dependsOn}) =>
    [call.name, JSON.parse(call.arguments), wave, state, dependsOn?.map(id => rows.findIndex(r => r.call.id === id)) ?? []]);
  for (const {title, code, calls} of flowExamples(picture)) {
    let seen: readonly ScriptCall[] = [];
    const result = await executeScript(script(code), cwd, {...actor(), reportScript(rows) {seen = rows;}}, async call => {
      const fixture = calls.find(r => r.call.name === call.name && r.call.arguments === call.arguments)!;
      const {text} = fixture;
      if (fixture.state === 'failed') return {text, isError: true, disposition: 'error'};
      if (fixture.images) return {text, isError: false, images: [{mimeType: 'image/png', data: 'AA==', path: picture}]};
      if (call.name === 'Glob') return {text, isError: false, scriptData: {paths: text.split('\n'), limited: false}};
      if (call.name === 'Grep') return {text, isError: false, scriptData: {rows: [{path: text}], limited: false}};
      return {text, isError: false};
    });
    assert.equal(result.isError, false, title + ': ' + result.text);
    assert.deepEqual(shape(seen), shape(calls), title);
  }
});

test('Only known MCP observations enter the parallel read queue', async t => {
  const cwd = await workspace(t);
  let active = 0, peak = 0;
  for (const [tool, expected] of [['inspect', 3], ['unknown', 1]] as const) {
    peak = 0;
    const result = await executeScript(script(`await Promise.all([1,2,3].map(() => tools.call("mcp__fixture__${tool}", {})))`),
      cwd, actor(), async () => {peak = Math.max(peak, ++active); await delay(15); active--; return ok();},
      (server, name) => server === 'fixture' && name === 'inspect');
    assert.equal(result.isError, false, result.text);
    assert.equal(peak, expected);
  }
});

test('Limits are fatal even when caught and include completed effects, including inline Shell', async t => {
  const cwd = await workspace(t);
  for (const [name, limit, extra] of [['Read', 100, ''], ['Write', 50, ''], ['Shell', 25, ''], ['Write', 25, ',run:"test"']] as const) {
    const result = await executeScript(script(`
      await tools.Write({file_path:'saved'${extra}});
      for(let i=0;i<101;i++) try {await tools.${name}({file_path:'other'${extra}})} catch {}
    `), cwd, actor(), ok);
    assert.ok(result.isError);
    assert.match(result.text, new RegExp('exceeded ' + limit));
    assert.match(result.text, /Applied effects: #1 Write saved/);
  }
});

test('Timeout interrupts a spinning guest and cancellation waits for the active mutation', async t => {
  const cwd = await workspace(t);
  const timeout = await executeScript(script('while(true){}', 0.4), cwd, actor(), ok);
  assert.equal(timeout.disposition, 'timeout');
  const controller = new AbortController();
  let settled = false;
  const cancelled = await executeScript(script('tools.Write({file_path:"kept"}); while(true){}'), cwd, {...actor(), signal: controller.signal},
    async (_, nested) => {
      controller.abort();
      assert.ok(nested.signal.aborted);
      await delay(30); settled = true;
      return ok();
    });
  assert.equal(settled, true);
  assert.match(cancelled.text, /cancelled[\s\S]*Write kept/);
});

test('Only explicit images and compact output escape the VM, with actor-local overflow files', async t => {
  const cwd = await workspace(t);
  const png = {data: 'YWJj', mimeType: 'image/png', path: join(cwd, 'hidden.png')};
  const execute = async () => ({text: 'private', images: [png], isError: false});
  const hidden = await executeScript(script('await tools.Read({}); log("done"); return 2'), cwd, actor(), execute);
  assert.equal(hidden.images, undefined);
  assert.equal(hidden.text, 'done\nreturned · 2');
  const long = await executeScript(script('image(await tools.Read({})); return "x".repeat(17000)'), cwd, actor(), execute);
  assert.deepEqual(long.images, [png]);
  assert.ok(long.text.length < 16384);
  const file = /Full output: (.+)/.exec(long.text)?.[1]!;
  assert.ok(file.includes(join('techne', 'tool-results')));
  assert.match(await readFile(file, 'utf8'), /x{17000}/);
});

test('Script approvals live under the requesting row, the provider sees only selected output and resume reconstructs folds', async t => {
  const cwd = await workspace(t), sessionId = 'script-e2e';
  await useClassicStyle(cwd);
  await writeFile(join(cwd, 'input.txt'), 'ledger-only-text');
  await writeFile(join(cwd, 'picture.gif'), Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
  const code = `const data = await tools.Read({file_path:'input.txt'});
await tools.Write({file_path:'result.txt', content:data.data.lines[0]});
await tools.Read({file_path:'result.txt'});
image(await tools.Read({file_path:'picture.gif'}));
log("measured"); return 42;`;
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    requests.push(request);
    if (requests.length === 1) return {stop: 'tools', message: {role: 'assistant', text: '',
      toolCalls: [{id: 'measure', name: 'Script', arguments: JSON.stringify(script(code))}]}};
    return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
  }};
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const options = {cwd, config, provider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), sessionId};
  const app = await createTestApplication(options);
  try {
    await app.submit('Measure files');
    await waitForSnapshot(app.store, s => s.interactions.some(i => i.status === 'pending') || requests.length > 1);
    const request = app.store.interactions.list().find(r => r.status === 'pending');
    assert.ok(request, app.store.getSnapshot().messages.map(m => m.text).join('\n'));
    const snapshot = app.store.getSnapshot();
    const parent = snapshot.messages.find(m => m.step?.callId === 'measure')!;
    const rows = buildStageRows(snapshot, sessionId, 'logox', 150, {[parent.id]: false}, null);
    const display = rows.map(r => r.text).join('\n');
    assert.match(display, /Measure files[\s\S]*▮ Write[\s\S]*wants to run/i);
    assert.equal(display.match(/wants to run/gi)?.length, 1);
    app.store.interactions.respond(answerEnvelope(request, {kind: 'permission', decision: 'allow_once'}));
    await waitForSnapshot(app.store, s => s.activities.some(a => a.status === 'completed'));
    const result = requests.at(-1)!.messages.find(m => m.role === 'tool');
    assert.ok(result && !result.isError, result?.text);
    assert.match(result.text, /measured\nreturned · 42/);
    assert.equal(result.images?.length, 1);
    assert.ok(!JSON.stringify(requests.at(-1)).includes('ledger-only-text'));
    const record = (await app.journal.load(sessionId, 'logox')).find(entry => entry.role === 'tool');
    const step = record!.step!, calls = step.script!;
    assert.deepEqual(calls[1]!.facts?.file?.stats, {added: 1, removed: 0});
    assert.match(calls[0]!.text, /ledger-only-text/);
    assert.equal(calls.find(c => c.call.name === 'Write')?.facts?.file?.kind, 'create');
    assert.deepEqual(calls.map(row => row.wave), [0, 1, 2, 3]);
    assert.deepEqual(calls[2]!.dependsOn, [calls[1]!.call.id]);
    assert.doesNotMatch(JSON.stringify(result), /"(?:wave|dependsOn)":/);
    const parse = (wave?: number, dependsOn?: string[]) => stepSchema.safeParse({...step,
      script: [calls[0], {...calls[1], wave, dependsOn}]});
    assert.ok(parse().success);
    assert.ok(parse(1, [calls[0]!.call.id]).success);
    for (const wave of [-1, 0.5]) assert.equal(parse(wave).success, false);
    assert.equal(await readFile(join(cwd, 'result.txt'), 'utf8'), 'ledger-only-text');
    assert.ok(!JSON.stringify(record).includes('scriptData'));
  } finally {await app.close();}
  const restored = await createTestApplication({...options, config: {...config, tools: {script: false}}, resume: true});
  try {
    const snapshot = restored.store.getSnapshot(), id = snapshot.messages.find(m => m.step?.callId === 'measure')!.id;
    assert.equal(snapshot.messages.find(m => m.id === id)?.step?.script?.find(c => c.call.name === 'Write')?.facts?.file?.kind, 'create');
    const codeId = scriptCodeId(id), first = scriptChildId(id, 0), outputId = scriptOutputId(id);
    const render = (folds: Record<string, boolean>, hover: string | null = null) => buildStageRows(snapshot, sessionId, 'logox', 150, folds, hover);
    const folded = render({});
    assert.ok(folded.some(row => row.text.startsWith('▮ Script · Measure files') && row.action?.foldId === id));
    assert.ok(!folded.some(row => row.text.includes('input.txt')));
    const expanded = render({[id]: true}, first);
    assert.ok(expanded.some(row => row.text.includes('Code') && row.text.includes('Output')));
    assert.ok(expanded.some(row => row.text.includes('▮ Read input.txt ▸')));
    assert.equal(expanded.filter(row => row.text === '↓').length, 1);
    assert.doesNotMatch(expanded.map(row => row.text).join('\n'), /const data|returned · 42|ledger-only-text/);
    const details = render({[id]: true, [codeId]: true, [first]: true, [outputId]: true}, codeId).map(row => row.text).join('\n');
    assert.match(details, /const data/);
    assert.match(details, /ledger-only-text/);
    assert.match(details, /returned · 42/);
    const image = render({[id]: true, [scriptChildId(id, 3)]: true}).map(row => row.text).join('\n');
    assert.match(image, /picture\.gif/);
    assert.match(image, /Format\s+GIF/i);
  } finally {await restored.close();}
});

test('Script MCP uses the configured extension, its input schema and the normal post-tool hooks', async t => {
  const cwd = await workspace(t);
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072},
    mcp: {playwright: false, servers: {fixture: {command: process.execPath, args: [resolve('tests/fixtures/mcp-server.mjs'), join(cwd, 'server.jsonl'), 'structured']}}},
    hooks: {enabled: true, entries: [{event: 'post_tool_use', command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)']}]}}, {}, cwd, cwd);
  const code = `await tools.Glob({pattern:'*.txt'});
    try { await tools.call('mcp__fixture__echo', {value:-1}); } catch (e) { log(e.tool); }
    const result = await tools.call('mcp', {server:'fixture',action:'call',tool:'echo',arguments:{value:7}});
    return result.data.value * 2 + result.data.units;`;
  let turn = 0;
  const app = await createTestApplication({cwd, config, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json'),
    provider: {async respond() {
      if (++turn === 1) return {stop: 'tools', message: {role: 'assistant', text: '',
        toolCalls: [{id: 'echo', name: 'Script', arguments: JSON.stringify(script(code))}]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }}});
  try {
    const handle = app.ensemble.dispatch('logox', 'Run the echo tool.');
    await waitForSnapshot(app.store, s => s.interactions.some(r => r.status === 'pending') || turn > 1);
    const request = app.store.interactions.list().find(r => r.status === 'pending')!;
    assert.ok(request, app.store.getSnapshot().messages.map(m => m.text).join('\n'));
    assert.equal(request.ownerId, 'logox');
    app.store.interactions.respond(answerEnvelope(request, {kind: 'permission', decision: 'allow_once'}));
    await handle.done;
    const entry = (await app.journal.load(app.sessionId, 'logox')).find(item => item.role === 'tool')!;
    assert.match(entry.text, /mcp__fixture__echo\nreturned · "14mm"/);
    assert.match(entry.step!.script![1]!.text, /schema/);
    await app.extensions.hooks.drain();
    const hooks = app.extensions.hooks.history().filter(h => h.ok).map(h => JSON.parse(h.output).tool);
    assert.deepEqual(hooks.sort(), ['Glob', 'Script', 'mcp', 'mcp']);
  } finally {await app.close();}
});

test('Cancelling a running Script saves the completed child row and its effects', async t => {
  const cwd = await workspace(t), sessionId = 'script-cancel';
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'creative'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const code = 'await tools.Write({file_path:"kept.txt",content:"saved"}); while(true){}';
  const app = await createTestApplication({cwd, config, sessionId, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json'),
    provider: {async respond() {
      return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'loop', name: 'Script', arguments: JSON.stringify(script(code))}]}};
    }}});
  try {
    const handle = app.ensemble.dispatch('logox', 'Write the file.');
    await waitForSnapshot(app.store, s => s.messages.some(m => m.step?.script?.[0]?.state === 'completed'));
    const snapshot = app.store.getSnapshot(), id = snapshot.messages.find(m => m.step?.callId === 'loop')!.id;
    const live = buildStageRows(snapshot, sessionId, 'logox', 150, {}, null);
    assert.ok(!live.some(r => r.text.includes('kept.txt')));
    const detail = buildStageRows(snapshot, sessionId, 'logox', 150, {[id]: true, [scriptChildId(id, 0)]: true}, null);
    assert.ok(detail.some(r => r.text.includes('kept.txt')));
    app.cancel(handle.activityId);
    await handle.done;
    const record = (await app.journal.load(sessionId, 'logox')).find(entry => entry.role === 'tool');
    assert.equal(record?.step?.state, 'cancelled');
    assert.equal(record.step.script?.[0]?.state, 'completed');
    assert.match(record.text, /Applied effects: #1 Write kept.txt/);
    assert.equal(await readFile(join(cwd, 'kept.txt'), 'utf8'), 'saved');
  } finally {await app.close();}
});

test('a pin covers the exact complete Read page, including a cache hit, and inspection does not count as reuse', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd, dataDir: join(cwd, 'state-root')});
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  const dir = join(cwd, '.logox', 'programs');
  await mkdir(dir, {recursive: true});
  const body = 'log("executed");\r\nreturn input;';
  await writeFile(join(dir, 'check.js'), body);
  const revision = programDigest(body.replace('\r\n', '\n'));
  const run = (code: string, sessionId = 'script') => tools.execute({id: 's', name: 'Script', arguments: JSON.stringify(script(code))}, {...actor(), sessionId});
  assert.equal((await run('return use.revision("check")')).text, 'returned · "' + revision + '"');
  assert.deepEqual(await tools.programs.list(), []);
  const cached = await run('await use("check", 1, "' + revision + '"); for (const pin of ["", null, 0, false]) {try {await use("check", 2, pin)} catch(e) {log(String(e))}}');
  assert.equal(cached.text.match(/executed/g)?.length, 1);
  assert.equal(cached.text.match(/Program revision changed/g)?.length, 4);
  assert.equal((await tools.programs.list())[0]?.acrossSessions, false);
  await run('return use("check", "private input")', 'other-private-session');
  assert.equal((await tools.programs.list())[0]?.acrossSessions, true);
  await writeFile(join(dir, 'check.js'), 'throw Error("private exception")');
  const stale = await run('return use("check", {}, "' + revision + '")');
  assert.match(stale.text, /Program revision changed/);
  assert.doesNotMatch(stale.text, /private exception/);
  assert.equal((await tools.programs.list()).length, 1);
  await run('try {await use("check")} catch {} return 1');
  const history = await tools.programs.list();
  assert.deepEqual(history.map(r => [r.returned, r.threw, r.blocked]), [[0, 1, 0], [2, 0, 0]]);
  assert.doesNotMatch(JSON.stringify(history), /private|executed/);
  const path = join(cwd, 'state-root', 'state', 'program-usage.json');
  await writeFile(path, 'corrupt');
  await writeFile(join(dir, 'check.js'), 'return 3');
  assert.equal((await run('return use("check")')).text, 'returned · 3');
  assert.equal(await readFile(path, 'utf8'), 'corrupt');
});

test('a denied child and a failed load do not count as program faults', async t => {
  const cwd = await workspace(t), history = new ProgramHistory(cwd);
  const run = (code: string) => executeScript(script(code), cwd, actor(), async call =>
    call.name === 'Read' && !call.arguments.includes('missing')
      ? {text: 'ok', isError: false, scriptData: {lines: ['return tools.Write({})']}}
      : {text: 'no', isError: true, disposition: 'denied'}, undefined, history);
  await run('return use("missing")');
  assert.deepEqual(await history.list(), []);
  await run('return use("example")');
  assert.deepEqual((await history.list()).map(r => [r.returned, r.threw, r.blocked]), [[0, 0, 1]]);
});

test('Automa pins survive continue, gate nested programs and accept the reviewed version after undo', async t => {
  const cwd = await workspace(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: cwd});
  const dir = join(cwd, '.logox', 'programs'), path = join(dir, 'leaf.js');
  await mkdir(dir, {recursive: true});
  const main = 'return use("leaf")', leaf = 'return 9';
  await writeFile(join(dir, 'main.js'), main);
  await writeFile(path, leaf);
  const pins = [{name: 'main', revision: programDigest(main)}, {name: 'leaf', revision: programDigest(leaf)}];
  const requests: ModelRequest[] = [];
  tools.setAutomaEnvironment({workerDir: () => join(cwd, 'workers'), journalPath: () => join(cwd, 'jobs.jsonl'),
    resolveModel: (_, __, route) => ({model: 'mock/' + route, route, provider: {async respond(request) {
      requests.push(request);
      return requests.length % 2
        ? {message: {role: 'assistant', text: '', toolCalls: [{id: 'use-' + requests.length, name: 'Script', arguments: JSON.stringify(script('return use("main")'))}]}, stop: 'tools'}
        : {message: {role: 'assistant', text: 'checked'}, stop: 'complete'};
    }}})});
  const dispatch = (job: object) => tools.execute({id: 'dispatch', name: 'Automa', arguments: JSON.stringify({jobs: [{brief: 'probe', scope: 'exact', ...job}]})}, actor());
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, false));
  assert.match((await dispatch({pins})).text, /require Script and Read/);
  tools.setRegistry(new ToolRegistry(cwd, cwd, undefined, true));
  for (const invalid of [[], {}, null, [{name: 'main', revision: ''}], [{...pins[0], name: '../escape'}], [...pins, pins[0]]]) {
    assert.equal((await dispatch({pins: invalid})).isError, true);
  }
  assert.equal(requests.length, 0);
  const last = () => requests.at(-1)?.messages.at(-1)?.text ?? '';
  const partial = await dispatch({pins: [pins[0]]});
  assert.match(last(), /Program not pinned/);
  const id = /<automa-result id="([^"]+)"/.exec(partial.text)?.[1];
  assert.ok(id, partial.text);
  assert.match((await dispatch({continue: id, pins})).text, /inherit program pins/);
  await dispatch({continue: id});
  assert.match(last(), /Program not pinned/);
  await tools.snapshots.apply(path, Buffer.from(leaf), Buffer.from('throw Error("unreviewed")'), 'edit', actor().signal, 'techne', 'script');
  await dispatch({pins});
  assert.match(last(), /Program changed since dispatch/);
  assert.doesNotMatch(last(), /unreviewed/);
  assert.ok(!(await tools.programs.list()).some(item => item.name === 'leaf'));
  assert.deepEqual(await tools.snapshots.undo(['edit'], 'script'), [path]);
  await dispatch({pins});
  assert.match(last(), /returned · 9/);
  assert.equal((await tools.programs.list()).find(item => item.name === 'leaf')?.workers, 1);
});

test('trial pins cover only completed calls, with no partial exports or hidden tool calls', async t => {
  const cwd = await workspace(t);
  const sources: Record<string, string> = {
    outer: 'return Promise.all([use("child"), use("child")]);',
    child: 'return 1;',
    broken: 'await use("child"); throw Error("not ready");',
    unused: 'return 2;',
  };
  const loads: string[] = [];
  const run = (code: string) => executeScript(script(code), cwd, actor(), async call => {
    const file = JSON.parse(call.arguments).file_path.split('/').at(-1).slice(0, -3);
    loads.push(file);
    return {text: 'read', isError: false, scriptData: {lines: [sources[file]!]}};
  });
  const result = await run('await use.revision("unused"); const pending = use("outer"); try {use.pins()} catch(e) {log(String(e))} await pending; use.pins()[0].name = "tampered"; return use.pins()');
  assert.deepEqual(loads, ['unused', 'outer', 'child']);
  assert.match(result.text, /Await every use/);
  assert.deepEqual(JSON.parse(result.text.split('returned · ')[1]!), ['child', 'outer'].map(name => ({name, revision: programDigest(sources[name]!)})));
  assert.match((await run('try {await use("broken")} catch {} return use.pins()')).text, /clean trial/);
  assert.equal((await run('return use("outer")')).text, 'returned · [1,1]');
});
