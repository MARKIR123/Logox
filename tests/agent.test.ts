import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, readFile, writeFile, mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createTestApplication as createApplication} from './runtime-fixture.js';
import {createApplication as productionApplication} from '../src/application.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {loadConfig} from '../src/config/config.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {createProvider, ProviderError} from '../src/providers/http.js';
import {waitForSnapshot} from './runtime-fixture.js';
import {runProcess, startBackgroundProcess, waitForBackgroundJob} from '../src/tools/process.js';
import {projectEnv, setUiNodeEnv} from '../src/project-env.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {EMPTY_REPLY_REMINDER, TEXT_TOOL_CALL_NOTE} from '../src/prompts/runtime/recovery.js';

function assistant(text = '完成', stop: ModelTurn['stop'] = 'complete'): ModelTurn {
  return {message: {role: 'assistant', text}, stop};
}
function call(name: string, args: unknown, id = 'c'): ModelTurn {
  return {message: {role: 'assistant', text: '', toolCalls: [{id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args)}]}, stop: 'tools'};
}
async function fixture(provider: Provider, iterations = 50) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-agent-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}, kernel: {max_iterations: iterations}, models: {'deepseek/cloud-fixture': {context_window: 131072}, 'antigravity/local-fixture': {context_window: 131072}}}, {}, cwd, cwd);
  const app = await createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'test', config, provider});
  return {cwd, config, app, async cleanup() {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}
function scripted(turns: Array<ModelTurn | ((request: ModelRequest) => ModelTurn)>): Provider {
  return {async respond(request, onDelta) {
    const next = turns.shift();
    assert.ok(next, '没有额外模型请求');
    const turn = typeof next === 'function' ? next(request) : next;
    if (turn.message.text) onDelta({kind: 'text', text: turn.message.text});
    return turn;
  }};
}
function approve(app: Awaited<ReturnType<typeof createApplication>>, decision: 'allow_once' | 'deny') {
  const request = app.store.interactions.list().find(item => item.status === 'pending')!;
  assert.equal(request.kind, 'permission');
  app.store.interactions.respond(answerEnvelope(request, {kind: 'permission', decision}));
}

test('Responses summary headings survive streaming and restore without becoming reply text', async () => {
  const title = 'Checking recent log records', reasoning = `**${title}**`;
  let requests = 0;
  const fetcher: typeof fetch = async () => {
    requests++;
    const events = [
      {type: 'response.reasoning_summary_text.delta', output_index: 0, delta: reasoning.slice(0, 9)},
      {type: 'response.reasoning_summary_text.delta', output_index: 0, delta: reasoning.slice(9)},
      {type: 'response.output_text.delta', output_index: 1, delta: 'Complete.'},
      {type: 'response.completed', response: {status: 'completed'}},
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {headers: {'content-type': 'text/event-stream'}});
  };
  const provider = createProvider({kind: 'openai_compat', baseUrl: 'https://gateway.example/v1', api: 'responses',
    model: 'test', key: 'fake', temperature: 0, maxTokens: 1000, timeoutMs: 5000}, fetcher);
  const f = await fixture(provider);
  const check = (app: typeof f.app) => {
    const snapshot = app.store.getSnapshot();
    const thought = snapshot.messages.find(m => m.kind === 'thinking' && m.text === reasoning);
    assert.equal(thought?.reasoningSource, 'summary');
    const rows = buildStageRows(snapshot, 'test', 'logox', 80, {}, null).map(row => row.displayText ?? row.text);
    assert.equal(rows.filter(row => row.includes(title)).length, 1, rows.join('\n'));
    assert.ok(!rows.some(row => row.includes('**') || row.includes('§')));
  };
  try {
    const handle = f.app.ensemble.dispatch('logox', 'Check the logs');
    await handle.done;
    check(f.app);
    const entries = await f.app.journal.load('test', 'logox');
    const message = entries.find(entry => entry.role === 'assistant')?.message;
    assert.ok(message?.role === 'assistant');
    assert.equal(message.reasoningSource, 'summary');
    assert.equal(message.reasoning, reasoning);
    assert.ok(!('stage' in message));
    assert.ok(!message.text.includes(title));
    await f.app.close();
    const restored = await createApplication({cwd: f.cwd, resourceOptions: {home: f.cwd, boundary: f.cwd}, sessionId: 'test', config: f.config, provider});
    try {check(restored);} finally {await restored.close();}
    assert.equal(requests, 1);
  } finally {await f.cleanup();}
});

test('mixed reasoning sources lose title eligibility before the response finishes', async () => {
  let inspect: () => void;
  const seen: Array<string | undefined> = [];
  const f = await fixture({async respond(_, emit) {
    emit({kind: 'reasoning', text: '**Checking**', reasoningSource: 'summary'});
    inspect();
    emit({kind: 'reasoning', text: '\n\nDetail', reasoningSource: 'reasoning'});
    emit({kind: 'reasoning', text: '.', reasoningSource: 'summary'});
    inspect();
    return {message: {role: 'assistant', text: 'done', reasoning: '**Checking**\n\nDetail.'}, stop: 'complete'};
  }});
  inspect = () => seen.push(f.app.store.getSnapshot().messages.findLast(m => m.kind === 'thinking')?.reasoningSource);
  try {
    await f.app.ensemble.dispatch('logox', 'Check').done;
    inspect();
    assert.deepEqual(seen, ['summary', 'unknown', 'unknown']);
    const message = (await f.app.journal.load('test', 'logox')).find(entry => entry.role === 'assistant')?.message;
    assert.ok(message?.role === 'assistant' && message.reasoningSource === 'unknown');
  } finally {await f.cleanup();}
});

test('真实 HTTP 流 → 写入审批 → 文件 → 工具结果 → 回复 → 恢复 → 撤销', {timeout: 10000}, async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, {'content-type': 'text/event-stream'});
    const send = (value: unknown) => response.write('data: ' + JSON.stringify(value) + '\r\n\r\n');
    if (requests.length === 1) {
      send({choices: [{delta: {reasoning_content: '核对文件'}}]});
      send({choices: [{delta: {tool_calls: [{index: 0, id: 'write-1', function: {name: 'write', arguments: '{"file_path":"hello.ts",'}}]}}]});
      send({choices: [{delta: {tool_calls: [{index: 0, function: {arguments: '"content":"export const 你好 = 1;\\n"}'}}]}, finish_reason: 'tool_calls'}]});
    } else {
      send({choices: [{delta: {content: '文件已写入。'}, finish_reason: 'stop'}]});
      send({choices: [], usage: {prompt_tokens: 80, completion_tokens: 12}});
    }
    response.end('data: [DONE]\r\n\r\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const provider = createProvider({kind: 'openai_compat', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    model: 'test', key: '', temperature: 0.2, maxTokens: 1000, timeoutMs: 5000});
  const f = await fixture(provider);
  try {
    const handle = f.app.ensemble.dispatch('techne', '创建文件');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    await assert.rejects(readFile(join(f.cwd, 'hello.ts')));
    approve(f.app, 'allow_once');
    await handle.done;
    assert.equal(f.app.store.activities.get('test', handle.activityId)?.status, 'completed');
    assert.equal(await readFile(join(f.cwd, 'hello.ts'), 'utf8'), 'export const 你好 = 1;\n');
    const second = requests[1] as {messages: Array<{role: string; content: string}>};
    assert.equal(second.messages.at(-1)?.role, 'tool');
    assert.equal(second.messages.at(-1)!.content, 'Created.');
    assert.doesNotMatch(JSON.stringify(second.messages.at(-1)), /fileWritten|exitCode|facts|hunks|\/undo/);
    const sent = second.messages.find(message => message.role === 'assistant');
    assert.ok(sent && !('reasoningSource' in sent), 'display provenance is never replayed');
    assert.equal(f.app.store.getSnapshot().messages.find(m => m.text === '核对文件')?.reasoningSource, 'reasoning');
    const entries = await f.app.journal.load('test', 'techne');
    assert.deepEqual(entries.filter(entry => entry.role !== 'context').map(entry => entry.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(entries.find(entry => entry.role === 'assistant')?.message?.role, 'assistant');
    await f.app.close();
    const restored = await createApplication({cwd: f.cwd, resourceOptions: {home: f.cwd, boundary: f.cwd}, sessionId: 'test', config: f.config, provider});
    try {
      assert.ok(restored.store.getSnapshot().messages.some(message => message.text.startsWith('文件已写入。')));
      await restored.submit('/undo');
      await assert.rejects(readFile(join(f.cwd, 'hello.ts')));
      assert.equal(requests.length, 2, '恢复不会重放模型或工具');
    } finally {await restored.close();}
  } finally {await f.cleanup(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));}
});

test('拒绝审批不写文件；模型收到真实拒绝结果', async () => {
  const f = await fixture(scripted([call('write', {file_path: 'denied.txt', content: 'bad'}), request => {
    assert.match(request.messages.at(-1)!.text, /Operation denied/);
    return assistant('保留建议。');
  }]));
  try {
    const handle = f.app.ensemble.dispatch('logox', '写');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    approve(f.app, 'deny');
    await handle.done;
    const denied = (await f.app.journal.load('test', 'logox')).find(entry => entry.role === 'tool');
    assert.equal(denied?.step?.denial?.source, 'user');
    assert.equal(f.app.store.activities.get('test', handle.activityId)?.status, 'completed');
    await assert.rejects(readFile(join(f.cwd, 'denied.txt')));
  } finally {await f.cleanup();}
});

test('取消多工具批次补齐全部结果，下一轮能继续，恢复不重放副作用', async () => {
  const turn = call('write', {file_path: 'cancelled.txt', content: 'bad'});
  turn.message.toolCalls!.push({id: 'second', name: 'read', arguments: '{"file_path":"cancelled.txt"}'});
  let nextSeen = false;
  const f = await fixture(scripted([turn, request => {
    const results = request.messages.filter(message => message.role === 'tool');
    assert.equal(results.length, 2);
    assert.ok(results.every(message => message.role === 'tool' && message.isError));
    nextSeen = true;
    return assistant('继续成功');
  }]));
  try {
    const first = f.app.ensemble.dispatch('logox', '先写');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    first.cancel();
    await first.done;
    assert.equal(f.app.store.activities.get('test', first.activityId)?.status, 'cancelled');
    const entries = await f.app.journal.load('test', 'logox');
    assert.equal(entries.filter(entry => entry.role === 'tool').length, 2);
    await f.app.ensemble.dispatch('logox', '继续').done;
    assert.equal(nextSeen, true);
    await assert.rejects(readFile(join(f.cwd, 'cancelled.txt')));
  } finally {await f.cleanup();}
});

test('响应截断或任一参数不完整时整批工具都不执行', async () => {
  for (const truncated of [true, false]) {
    const turn = call('write', {file_path: 'never.txt', content: 'bad'});
    if (truncated) turn.stop = 'length';
    else turn.message.toolCalls!.push({id: 'invalid', name: 'read', arguments: '{'});
    const f = await fixture(scripted([turn, request => {
      assert.ok(request.messages.filter(message => message.role === 'tool').every(message => message.role === 'tool' && message.isError));
      return assistant('已恢复');
    }]));
    try {
      await f.app.ensemble.dispatch('logox', '截断').done;
      assert.equal(f.app.store.interactions.list().length, 0);
      await assert.rejects(readFile(join(f.cwd, 'never.txt')));
    } finally {await f.cleanup();}
  }
});

test('读取工作目录之外和敏感路径需要审批；普通文件直接读', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'logox-outside-'));
  await writeFile(join(outside, 'secret.txt'), 'outside');
  const f = await fixture(scripted([call('read', {file_path: 'normal.txt'}), call('read', {file_path: '.env'}),
    call('read', {file_path: join(outside, 'secret.txt')}), assistant()]));
  try {
    await writeFile(join(f.cwd, 'normal.txt'), 'normal');
    await writeFile(join(f.cwd, '.env'), 'secret');
    const handle = f.app.ensemble.dispatch('aletheia', '读取');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.filter(item => item.status === 'pending').length === 1);
    const sensitiveRequest = f.app.store.interactions.list()[0]!;
    assert.equal(sensitiveRequest.kind, 'permission');
    if (sensitiveRequest.kind === 'permission') assert.equal(sensitiveRequest.arguments.file_path, '.env');
    approve(f.app, 'deny');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.filter(item => item.status === 'pending').length === 1 &&
      snapshot.interactions.some(item => item.status === 'answered'));
    approve(f.app, 'deny');
    await handle.done;
    assert.equal(f.app.store.interactions.list().length, 2);
  } finally {await f.cleanup(); await rm(outside, {recursive: true, force: true});}
});

test('精确编辑保留 UTF-8 BOM、CRLF 和字面替换符；撤销不覆盖用户后续修改', async () => {
  const f = await fixture(scripted([call('edit', {file_path: 'file.txt', old_string: 'old\nline', new_string: '$&\n新行'}), assistant()]));
  try {
    await writeFile(join(f.cwd, 'file.txt'), '\uFEFFold\r\nline\r\n');
    const handle = f.app.ensemble.dispatch('techne', '编辑', 'direct', {inputKind: 'human'});
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    approve(f.app, 'allow_once'); await handle.done;
    assert.equal(await readFile(join(f.cwd, 'file.txt'), 'utf8'), '\uFEFF$&\r\n新行\r\n');
    await writeFile(join(f.cwd, 'file.txt'), '用户修改');
    await assert.rejects(f.app.submit('/undo'), /later modifications/);
    assert.equal(await readFile(join(f.cwd, 'file.txt'), 'utf8'), '用户修改');
  } finally {await f.cleanup();}
});

test('达到循环额度由用户续做或停止，不自动假装完成', async () => {
  const f = await fixture(scripted([assistant('', 'length'), assistant('最终回复')]), 1);
  try {
    const handle = f.app.ensemble.dispatch('logox', '继续');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.kind === 'question'));
    const request = f.app.store.interactions.list()[0]!;
    f.app.store.interactions.respond(answerEnvelope(request, {kind: 'question', answers: {continue: {type: 'option', optionId: 'yes'}}}));
    await handle.done;
    assert.equal(f.app.store.activities.get('test', handle.activityId)?.status, 'completed');
  } finally {await f.cleanup();}
});

test('暂时故障在可见增量前后都按 max_retries 有界重试，最后一次的中断回复保存到历史并带失败标记', {timeout: 10000}, async () => {
  let count = 0;
  const f = await fixture({async respond(_request, onDelta) {
    count++;
    if (count === 1) throw new ProviderError('busy', true);
    onDelta({kind: 'text', text: '半段回复' + count});
    throw new ProviderError('dropped', true);
  }});
  try {
    const handle = f.app.ensemble.dispatch('logox', '连接');
    await handle.done;
    assert.equal(count, 4, 'one first attempt plus the default three retries, never more');
    assert.equal(f.app.store.activities.get('test', handle.activityId)?.status, 'failed');
    const ledger = await f.app.journal.load('test', 'logox');
    const replies = ledger.filter(entry => entry.message?.role === 'assistant' && entry.message.text.startsWith('半段回复'));
    assert.deepEqual(replies.map(entry => entry.message?.role === 'assistant' && !!entry.message.contextExcluded), [true, true, false]);
    assert.equal(replies.at(-1)?.text, '半段回复4');
    assert.equal(ledger.at(-1)?.message?.role, 'context');
    assert.match(ledger.at(-1)?.text ?? '', /^\[Reply cut off by a model failure\]/);
  } finally {await f.cleanup();}
});

test('stopping commands together returns only when each one and its children have ended', {timeout: 40000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-stop-tree-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
  const inner = (file: string) => `require('fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); setTimeout(() => {}, 30000)`;
  const outer = (file: string) => `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(inner(file))}], {stdio: 'inherit'}); setTimeout(() => {}, 30000)`;
  const controller = new AbortController(), files = [1, 2, 3].map(id => join(dir, id + '.pid'));
  const runs = files.map(async file => {
    await assert.rejects(runProcess(process.execPath, ['-e', outer(file)], dir, controller.signal), /cancelled/);
    return alive(Number(await readFile(file, 'utf8')));
  });
  for (const file of files) while (!await readFile(file, 'utf8').catch(() => '')) await delay(20);
  controller.abort();
  assert.deepEqual(await Promise.all(runs), [false, false, false], 'no child outlives the reported stop');
});

test('Windows 进程树终止失败时仍及时回收直属子进程', {timeout: 15000}, async () => {
  const start = Date.now();
  await assert.rejects(runProcess(process.execPath, ['-e', 'setTimeout(()=>process.exit(),12000)'],
    process.cwd(), new AbortController().signal, 100), /(?:timed out|超时)/i);
  assert.ok(Date.now() - start < 9000, '超时后必须回收子进程，不能等待它自行结束');
});

test('Shell excludes the UI default in foreground and background but keeps explicit NODE_ENV values', async t => {
  const original = process.env;
  t.after(() => {process.env = original;});
  const args = ['-e', 'process.stdout.write(process.env.NODE_ENV ?? "unset")'];
  const run = (env?: Record<string, string>) => runProcess(process.execPath, args, process.cwd(), new AbortController().signal,
    undefined, undefined, undefined, env);
  for (const value of ['production', 'development', 'test', '']) {
    process.env = {...original, NODE_ENV: value};
    setUiNodeEnv();
    assert.equal(projectEnv().NODE_ENV, value);
  }
  if (process.platform === 'win32') assert.equal((await run({node_env: 'override'})).stdout, 'override');
  process.env = {...original};
  delete process.env.NODE_ENV;
  setUiNodeEnv();
  assert.equal((await run()).stdout, 'unset');
  assert.equal((await run({NODE_ENV: 'production'})).stdout, 'production');
  const job = await startBackgroundProcess(process.execPath, args, process.cwd());
  assert.equal(await waitForBackgroundJob(job, 5000), 'exit');
  assert.equal(job.unread, 'unset');
  assert.equal(process.env.NODE_ENV, 'production');
});

test('真实 Shell 成功、非零退出、取消和超时均回收进程', {timeout: 10000}, async () => {
  const node = process.execPath;
  const signal = new AbortController().signal;
  const okay = await runProcess(node, ['-e', 'process.stdout.write("你好"); process.stderr.write("提示")'], process.cwd(), signal);
  assert.deepEqual(okay, {code: 0, stdout: '你好', stderr: '提示'});
  assert.equal((await runProcess(node, ['-e', 'process.exit(3)'], process.cwd(), signal)).code, 3);
  const controller = new AbortController();
  const pending = runProcess(node, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), controller.signal);
  await delay(80); controller.abort();
  await assert.rejects(pending, /(?:cancelled|取消)/i);
  await assert.rejects(runProcess(node, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), signal, 100), /(?:timed out|超时)/i);
});

test('Director 派发后角色串行执行，结果自动返回且上下文隔离', {timeout: 5000}, async () => {
  let round = 0;
  const actorReport = '侦察结果\n' + 'Evidence detail. '.repeat(200) + '\nEND_FULL_REPORT';
  const f = await fixture({async respond(request, onDelta) {
    round++;
    if (round === 1) return call('dispatch_role', {tasks: [{ownerId: 'aletheia', prompt: '查资料'}, {ownerId: 'techne', prompt: '构建'}]});
    if (round === 2) return assistant('角色已安排');
    if (request.system.includes('You are Aletheia') || request.system.includes('你是 Aletheia')) {assert.equal(request.messages.filter(message => message.role !== 'context').length, 1); return assistant(actorReport);}
    if (request.system.includes('You are Techne') || request.system.includes('你是 Techne')) {assert.equal(request.messages.filter(message => message.role !== 'context').length, 1); return assistant('构建结果');}
    const delivered = request.messages.findLast(message => message.role === 'user')!.text;
    assert.match(delivered, /侦察结果/);
    assert.ok(delivered.includes(actorReport), 'Director receives the full report, not a bounded round summary');
    assert.match(delivered, /构建结果/);
    onDelta({kind: 'text', text: '汇总完成'});
    return assistant('汇总完成');
  }});
  try {
    await f.app.submit('处理任务');
    await waitForSnapshot(f.app.store, snapshot => snapshot.activities.length === 4 && snapshot.activities.every(a => a.status === 'completed'));
    assert.equal(round, 5);
    assert.deepEqual((await f.app.journal.load('test', 'aletheia')).filter(entry => entry.role !== 'context').map(entry => entry.role), ['user', 'assistant']);
    const rows = buildStageRows(f.app.store.getSnapshot(), 'test', 'logox', 80, {}, null);
    assert.ok(rows.some(row => row.text.includes('侦察结果')), '完成卡片复用成果摘要标题');
    assert.ok(!rows.some(row => row.text.includes('保留项目内容')), '真实场景不含 portfolio 演示正文');
  } finally {await f.cleanup();}
});

test('Anthropic 原生流保留思考签名与工具身份，下一次请求正确配对', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProvider({kind: 'anthropic', baseUrl: 'http://localhost/v1', model: 'test', key: '',
    temperature: 0.2, maxTokens: 1000, timeoutMs: 5000}, async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const chunks = [
      {type: 'message_start', message: {usage: {input_tokens: 42}}},
      {type: 'content_block_start', index: 0, content_block: {type: 'thinking', thinking: '', signature: ''}},
      {type: 'content_block_delta', index: 0, delta: {type: 'thinking_delta', thinking: '思考'}},
      {type: 'content_block_delta', index: 0, delta: {type: 'signature_delta', signature: 'signed'}},
      {type: 'content_block_start', index: 1, content_block: {type: 'tool_use', id: 'c', name: 'read', input: {}}},
      {type: 'content_block_delta', index: 1, delta: {type: 'input_json_delta', partial_json: '{"file_path":"x"}'}},
      {type: 'message_delta', delta: {stop_reason: 'tool_use'}, usage: {output_tokens: 8}},
      {type: 'message_stop'},
    ];
    return new Response(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join(''), {headers: {'content-type': 'text/event-stream'}});
  });
  const turn = await provider.respond({system: 'rules', messages: [{role: 'user', text: '读取'}], tools: []}, () => {}, new AbortController().signal);
  assert.equal(turn.message.signature, 'signed');
  assert.deepEqual(turn.usage, {input: 42, output: 8});
  await provider.respond({system: 'rules', tools: [], messages: [turn.message, {role: 'tool', callId: 'c', name: 'read', text: '内容', isError: false}]}, () => {}, new AbortController().signal);
  const second = bodies[1] as {messages: Array<{content: Array<Record<string, unknown>>}>};
  assert.equal(second.messages[0]?.content[0]?.signature, 'signed');
  assert.equal(second.messages[1]?.content[0]?.tool_use_id, 'c');
});
test('文件搜索使用实际 rg，忽略敏感文件，达到全局上限后停止', async () => {
  let observed = false;
  const f = await fixture(scripted([call('glob', {pattern: '**/*.txt'}), call('grep', {pattern: 'needle', output_mode: 'content', head_limit: 2}), request => {
    const tools = request.messages.filter(message => message.role === 'tool');
    assert.equal(tools.length, 2);
    assert.match(tools[0]!.text, /public.txt/);
    assert.ok(!tools[0]!.text.includes('secret.txt'));
    assert.equal(tools[1]!.text, 'public.txt\n1: needle one\n2: needle two\n(Search stopped at 2 records.)');
    assert.ok(!tools[1]!.text.includes('private'));
    assert.equal(tools[1]!.text.split('\n').filter(line => line.includes('needle')).length, 2);
    observed = true; return assistant();
  }]));
  try {
    await mkdir(join(f.cwd, '.aws'));
    await writeFile(join(f.cwd, '.aws', 'secret.txt'), 'needle private');
    await writeFile(join(f.cwd, '.env'), 'needle private');
    await writeFile(join(f.cwd, 'public.txt'), 'needle one\nneedle two\nneedle three\n');
    await f.app.ensemble.dispatch('aletheia', '搜索').done;
    assert.equal(observed, true);
    const entry = (await f.app.journal.load('test', 'aletheia')).find(item => item.message?.role === 'tool' && item.message.name === 'grep');
    assert.equal(entry?.step?.facts?.search?.grouped, true);
    assert.match(entry!.text, /^public\.txt\n1: needle one/);
    assert.equal(f.app.store.interactions.list().length, 0);
  } finally {await f.cleanup();}
});
test('同一轮同一文件多次修改按倒序撤销；新建文件撤销后消失', async () => {
  const f = await fixture(scripted([call('write', {file_path: 'repeated.txt', content: 'one'}, 'c1'),
    call('write', {file_path: 'repeated.txt', content: 'two'}, 'c2'), assistant()]));
  try {
    const handle = f.app.ensemble.dispatch('techne', '多次写', 'direct', {inputKind: 'human'});
    for (let index = 0; index < 2; index++) {
      await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending') && snapshot.interactions.length === index + 1);
      approve(f.app, 'allow_once');
    }
    await handle.done;
    assert.equal(await readFile(join(f.cwd, 'repeated.txt'), 'utf8'), 'two');
    await f.app.submit('/undo');
    await assert.rejects(readFile(join(f.cwd, 'repeated.txt')));
  } finally {await f.cleanup();}
});
test('进程退出前留下的未配对调用恢复为失败结果，下一轮不会自动写文件', async () => {
  const provider = scripted([request => {
    const messages = request.messages.filter(message => message.role !== 'context');
    assert.equal(messages.at(-2)?.role, 'tool');
    assert.match(messages.at(-2)!.text, /interrupted/);
    return assistant('恢复成功');
  }]);
  const f = await fixture(provider);
  try {
    await f.app.journal.append({version: 1, sessionId: 'test', ownerId: 'techne', role: 'assistant', text: '',
      message: {role: 'assistant', text: '', toolCalls: [{id: 'orphan', name: 'write', arguments: '{"file_path":"orphan.txt","content":"bad"}'}]}});
    await f.app.ensemble.dispatch('techne', '继续').done;
    const entries = await f.app.journal.load('test', 'techne');
    assert.deepEqual(entries.filter(entry => entry.role !== 'context').map(entry => entry.role), ['assistant', 'tool', 'user', 'assistant']);
    await assert.rejects(readFile(join(f.cwd, 'orphan.txt')));
  } finally {await f.cleanup();}
});
test('审批等待期间文件被用户修改或创建时，写工具保留新内容', async () => {
  const f = await fixture(scripted([call('write', {file_path: 'waiting.txt', content: 'model'}), request => {
    const result = request.messages.at(-1)!;
    assert.equal(result.role, 'tool');
    assert.match(result.text, /等待审批期间发生变化/);
    return assistant('保留用户改动');
  }]));
  try {
    const task = f.app.ensemble.dispatch('techne', '写入');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    await writeFile(join(f.cwd, 'waiting.txt'), '用户最新内容');
    approve(f.app, 'allow_once');
    await task.done;
    assert.equal(await readFile(join(f.cwd, 'waiting.txt'), 'utf8'), '用户最新内容');
    assert.deepEqual(await f.app.tools.snapshots.undo(), []);
  } finally {await f.cleanup();}
});
test('SSE 可跨 UTF-8 字节和 CRLF 边界，错误状态不回显服务正文', async () => {
  const payload = Buffer.from('data: ' + JSON.stringify({choices: [{delta: {content: '中文🙂'}, finish_reason: 'stop'}]}) + '\r\n\r\ndata: [DONE]\r\n\r\n');
  const settings = {kind: 'openai_compat' as const, baseUrl: 'http://localhost/v1', model: 'test', key: '',
    temperature: 0.2, maxTokens: 100, timeoutMs: 1000};
  const provider = createProvider(settings, async () => new Response(new ReadableStream({
    start(controller) {for (const byte of payload) controller.enqueue(Uint8Array.of(byte)); controller.close();},
  })));
  const chunks: string[] = [];
  const turn = await provider.respond({system: '', messages: [], tools: []}, delta => chunks.push('text' in delta ? delta.text : ''), new AbortController().signal);
  assert.equal(turn.message.text, '中文🙂');
  assert.equal(chunks.join(''), '中文🙂');
  const bad = createProvider(settings, async () => new Response('PRIVATE_SECRET', {status: 401}));
  await assert.rejects(bad.respond({system: '', messages: [], tools: []}, () => {}, new AbortController().signal), error => {
    assert.ok(error instanceof ProviderError);
    assert.ok(!error.message.includes('PRIVATE_SECRET'));
    assert.equal(error.retryable, false); return true;
  });
});
test('Shell 工具经过真实许可再执行平台命令，并将退出码和输出返回模型', async () => {
  let seen = false;
  const f = await fixture(scripted([call('shell', {command: process.platform === 'win32'
    ? 'Write-Output LOGOX_SHELL_READY' : 'printf LOGOX_SHELL_READY', timeout: 10}), request => {
    const result = request.messages.at(-1)!;
    assert.equal(result.role, 'tool');
    assert.match(result.text, /(?:Exit code: 0|退出码：0)/);
    assert.match(result.text, /LOGOX_SHELL_READY/);
    seen = true; return assistant('命令执行完成');
  }]));
  try {
    const task = f.app.ensemble.dispatch('techne', '执行验收命令');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    assert.equal(seen, false);
    approve(f.app, 'allow_once'); await task.done;
    assert.equal(seen, true);
  } finally {await f.cleanup();}
});

test('正式应用提供商命令统一选择，运行中拒绝切换', async () => {
  let finish: (() => void) | undefined;
  const f = await fixture({async respond(_request, _delta, signal) {
    await new Promise<void>((resolve, reject) => {finish = resolve; signal.addEventListener('abort', () => reject(signal.reason), {once: true});});
    return assistant();
  }});
  try {
    await f.app.submit('/providers');
    const providers = f.app.surfaces.getSnapshot();
    assert.ok(providers?.kind === 'page');
    f.app.surfaces.cancel();
    await f.app.submit('/providers deepseek cloud-fixture');
    await f.app.submit('/status');
    const status = f.app.surfaces.getSnapshot();
    assert.ok(status?.kind === 'page');
    assert.match(status.tabs[0]!.lines.join('\n'), /deepseek[\s\S]*cloud-fixture/);
    f.app.surfaces.cancel();
    const task = f.app.ensemble.dispatch('aletheia', 'wait', 'direct', {inputKind: 'human'});
    await waitForSnapshot(f.app.store, snapshot => snapshot.activities.some(a => a.stage === 'Model processing'));
    await f.app.submit('/model');
    assert.ok(f.app.surfaces.getSnapshot()?.kind === 'picker');
    f.app.surfaces.cancel();
    await f.app.submit('/providers');
    assert.ok(f.app.surfaces.getSnapshot()?.kind === 'page');
    f.app.surfaces.cancel();
    await f.app.submit('/model different');
    assert.equal(f.app.taskModels.idleSelection('logox').model, 'different');
    assert.equal(f.app.taskModels.selection({sessionId: f.app.sessionId, ownerId: 'aletheia'}).model, 'cloud-fixture');
    await assert.rejects(f.app.submit('/providers antigravity'), /(?:任务处理中|Tasks are running)/);
    finish!(); await task.done;
    await f.app.submit('/providers antigravity');
    await f.app.submit('/model local-fixture');
    await f.app.submit('/status');
    const localStatus = f.app.surfaces.getSnapshot(); assert.ok(localStatus?.kind === 'page');
    assert.match(localStatus.tabs[0]!.lines.join('\n'), /antigravity[\s\S]*local-fixture/);
  } finally {await f.cleanup();}
});



test('an empty reply gets one static reminder and a fresh request before the task can fail', async () => {
  const seen: string[] = [];
  const f = await fixture(scripted([assistant('', 'complete'), request => {seen.push(JSON.stringify(request.messages)); return assistant('recovered answer');}]));
  try {
    const handle = f.app.ensemble.dispatch('techne', 'say something');
    await handle.done;
    assert.equal(f.app.store.activities.get('test', handle.activityId)?.status, 'completed');
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.includes(EMPTY_REPLY_REMINDER));
    assert.ok(f.app.store.getSnapshot().messages.some(message => message.text === 'recovered answer'));
  } finally {await f.cleanup();}
});

test('repeated empty replies still end in a failed task after the reminder and the shared budget', async () => {
  const f = await fixture(scripted([assistant('', 'complete'), assistant('', 'complete'), assistant('', 'complete')]));
  try {
    const handle = f.app.ensemble.dispatch('techne', 'say something');
    await handle.done;
    assert.notEqual(f.app.store.activities.get('test', handle.activityId)?.status, 'completed');
  } finally {await f.cleanup();}
});

test('assistant prose on tool turns survives in the ledger and model history', async () => {
  const withCall = (text: string, id: string): ModelTurn => ({message: {role: 'assistant', text, toolCalls: [{id, name: 'glob', arguments: JSON.stringify({pattern: '*.nothing'})}]}, stop: 'tools'});
  const seen: ModelRequest[] = [];
  const watch = (turn: ModelTurn) => (request: ModelRequest) => {seen.push(request); return turn;};
  const f = await fixture(scripted([
    watch(withCall('⏵ Understanding the brief\nLooking around.', 'g1')),
    watch(withCall('⏵ Understanding the brief\nStill looking.', 'g2')),
    watch(withCall('⏵ Building the page', 'g3')),
    watch(assistant('done')),
  ]));
  try {
    await f.app.ensemble.dispatch('techne', 'build').done;
    const last = seen.at(-1)!;
    const texts = last.messages.filter(message => message.role === 'assistant').map(message => message.text);
    assert.deepEqual(texts, ['⏵ Understanding the brief\nLooking around.', '⏵ Understanding the brief\nStill looking.', '⏵ Building the page']);
    await f.app.journal.flush();
    const entries = (await f.app.journal.load('test', 'techne')).filter(entry => entry.role === 'assistant');
    assert.deepEqual(entries.slice(0, 3).map(entry => entry.text), texts);
    assert.ok(entries.every(entry => !entry.message || !('stage' in entry.message)));
    // The same history renders identically on the next request: earlier messages never change.
    const earlier = seen.at(-2)!.messages.filter(message => message.role === 'assistant').map(message => message.text);
    assert.deepEqual(earlier, texts.slice(0, earlier.length));
    assert.ok(f.app.store.getSnapshot().messages.some(message => message.role === 'assistant' && message.text.startsWith('⏵ Building the page')));
  } finally {await f.cleanup();}
});

test('a failed partial turn preserves the full streamed text in the ledger', async () => {
  const provider: Provider = {async respond(_request, onDelta) {
    onDelta({kind: 'text', text: '⏵ Building the animation\nPartial report'});
    throw new ProviderError('provider rejected the request');
  }};
  const f = await fixture(provider);
  try {
    await f.app.ensemble.dispatch('techne', 'build').done;
    await f.app.journal.flush();
    const entries = (await f.app.journal.load('test', 'techne')).filter(entry => entry.role === 'assistant');
    assert.ok(entries.length > 0);
    assert.ok(entries.some(entry => entry.text === '⏵ Building the animation\nPartial report'));
    assert.ok(entries.every(entry => !entry.message || !('stage' in entry.message)));
  } finally {await f.cleanup();}
});

/** Like `fixture`, but the provider is not adapted to the terminal protocol: text-only turns stay text. */
async function rawFixture(provider: Provider) {
  const f = await fixture(provider);
  await f.app.close();
  const app = await productionApplication({cwd: f.cwd, resourceOptions: {home: f.cwd, boundary: f.cwd}, sessionId: 'test', config: f.config, provider});
  return {...f, app, async cleanup() {await app.close(); await rm(f.cwd, {recursive: true, force: true});}};
}
const activityTitle = (f: Awaited<ReturnType<typeof rawFixture>>, id: string) => f.app.store.activities.get('test', id)?.summary?.title;

test('a tool call that came out as plain text is not a delivery: it is recovered, kept in the ledger and out of the report', async () => {
  const dump = '### Overwriting the page\ncall:default_api:Write{content:<!DOCTYPE html>' + 'x'.repeat(3000) + ',file_path:page.html,overwrite:true}';
  const seen: ModelRequest[] = [];
  const watch = (turn: ModelTurn) => (request: ModelRequest) => {seen.push(request); return turn;};
  const f = await rawFixture(scripted([
    watch(assistant(dump)),
    watch(call('glob', {pattern: '*.nothing'}, 'g1')),
    watch(assistant('Page is ready.\n\n' + synopsisBlock({title: 'Built the page', summary: 'Page written.'}))),
  ]));
  try {
    const handle = f.app.ensemble.dispatch('techne', 'build');
    await handle.done;
    assert.equal(seen.length, 3);
    const noteOf = (request: ModelRequest) => request.messages.filter(message => message.role === 'context' && message.kind === 'reminder').map(message => message.text);
    assert.deepEqual(noteOf(seen[0]!), []);
    assert.equal(noteOf(seen[1]!).length, 1);
    assert.match(noteOf(seen[1]!)[0]!, /plain text.*real tool call/);
    assert.deepEqual(noteOf(seen[2]!), [], 'the note is request-only and dropped once answered');
    assert.equal(activityTitle(f, handle.activityId), 'Built the page');
    await f.app.journal.flush();
    const entries = await f.app.journal.load('test', 'techne');
    assert.ok(entries.some(entry => entry.message?.role === 'assistant' && entry.message.textToolCall && entry.text.includes('call:default_api:Write')), 'raw text kept for audit');
    const activity = f.app.store.activities.get('test', handle.activityId)!;
    assert.equal(activity.status, 'completed');
    assert.equal(activity.summary?.report, 'Page is ready.');
    const shown = f.app.store.getSnapshot().messages.filter(message => message.activityId === handle.activityId);
    assert.ok(!shown.some(message => message.text.includes('call:default_api')), 'the dump never reaches the card');
    assert.ok(!shown.some(message => message.role === 'notice' && !message.kind), 'no note row: the self-heal trace is the structured field');
    assert.ok(shown.some(message => message.kind === 'thinking' && message.step?.recovered?.what === 'tool call' && message.step.recovered.retries === 1), 'the turn that worked carries the episode');
  } finally {await f.cleanup();}
});

test('prose that mentions a call pattern for an unknown tool is an ordinary reply', async () => {
  const f = await rawFixture(scripted([assistant('The log shows call:default_api:NotATool{x:1} being parsed.\n\n' + synopsisBlock({title: 'Explained the log', summary: 'Explained.'}))]));
  try {
    const handle = f.app.ensemble.dispatch('techne', 'explain');
    await handle.done;
    assert.match(f.app.store.activities.get('test', handle.activityId)!.summary!.report, /NotATool/);
  } finally {await f.cleanup();}
});
