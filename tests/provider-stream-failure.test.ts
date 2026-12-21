import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {ProviderError, createProvider, formatFailureDetail, isRateLimitFailure} from '../src/providers/http.js';
import {MODEL_FAILURE_MARKER} from '../src/prompts/runtime/interruption.js';
import {stripMarkers} from '../src/kernel/echo-guard.js';

// Failure endings of an HTTP 200 model stream (Foundation Audit 01, recovery S1-S10): how each is classified, which are retried in the loop,
// and what the next request sees when the last attempt fails.

type Event = Record<string, unknown>;
const sse = (events: readonly Event[]) => events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
const ok = (body: string) => new Response(body, {headers: {'content-type': 'text/event-stream'}});
const text = (delta: string): Event => ({type: 'response.output_text.delta', output_index: 0, delta});
const completed: Event = {type: 'response.completed', response: {status: 'completed'}};
const failed = (code?: string, message = 'synthetic'): Event => ({type: 'response.failed', response: {status: 'failed', error: {...(code ? {code} : {}), message}}});
const anthropic = (...events: Event[]): Event[] => [{type: 'message_start', message: {usage: {input_tokens: 1}}}, ...events];
const anthropicText = (value: string): Event[] => [{type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}},
  {type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: value}}];
const anthropicDone: Event[] = [{type: 'message_delta', delta: {stop_reason: 'end_turn'}, usage: {output_tokens: 3}}, {type: 'message_stop'}];
const overloaded: Event = {type: 'error', error: {type: 'overloaded_error', message: 'Overloaded'}};
const common = {baseUrl: 'https://gateway.invalid/v1', model: 'test', key: 'fake', temperature: 0, maxTokens: 1000, timeoutMs: 5000};

function provider(kind: 'responses' | 'anthropic' | 'chat', bodies: string[]) {
  const settings = kind === 'anthropic' ? {kind: 'anthropic' as const, ...common}
    : kind === 'responses' ? {kind: 'openai_compat' as const, api: 'responses' as const, ...common} : {kind: 'openai_compat' as const, ...common};
  return createProvider(settings, async () => ok(bodies.shift() ?? ''));
}
async function respond(kind: 'responses' | 'anthropic' | 'chat', events: readonly Event[]) {
  return provider(kind, [sse(events)]).respond({system: 's', messages: [{role: 'user', text: 'hi'}], tools: []}, () => {}, new AbortController().signal);
}
async function failure(kind: 'responses' | 'anthropic' | 'chat', events: readonly Event[]): Promise<ProviderError> {
  try {await respond(kind, events);} catch (error) {assert.ok(error instanceof ProviderError, String(error)); return error;}
  assert.fail('expected a provider failure');
}

test('response.failed is classified by its code: server errors and rate limits are temporary, request errors are not', async () => {
  const server = await failure('responses', [text('PART-A '), failed('server_error')]);
  assert.equal(server.category, 'temporary'); assert.equal(server.retryable, true);
  assert.deepEqual([server.diagnostic?.status, server.diagnostic?.code], [200, 'server_error']);
  assert.match(formatFailureDetail(server), /HTTP 200 · server_error/);
  const limited = await failure('responses', [failed('rate_limit_exceeded')]);
  assert.equal(limited.retryable, true); assert.ok(isRateLimitFailure(limited));
  const overloadedServer = await failure('responses', [failed('server_is_overloaded')]);
  assert.ok(isRateLimitFailure(overloadedServer));
  const tooLong = await failure('responses', [failed('context_length_exceeded')]);
  assert.equal(tooLong.category, 'protocol'); assert.equal(tooLong.retryable, false); assert.equal(tooLong.diagnostic?.code, 'context_length_exceeded');
  const quota = await failure('responses', [failed('insufficient_quota')]);
  assert.equal(quota.category, 'quota');
  // Unrecognised or missing codes are temporary (Codex keeps them retryable); the body excerpt stays sanitized and no unknown code is echoed.
  const unknown = await failure('responses', [failed(undefined, 'upstream died, key sk-abcdefghijklmnop1234 Bearer abcdefghijkl')]);
  assert.equal(unknown.category, 'temporary'); assert.equal(unknown.message, 'Model response failed');
  assert.equal(unknown.diagnostic?.code, undefined);
  assert.doesNotMatch(unknown.diagnostic?.snippet ?? '', /sk-abcdefgh|Bearer abcdefghijkl/);
  const odd = await failure('responses', [failed('mystery_internal_code_42')]);
  assert.equal(odd.retryable, true); assert.equal(odd.diagnostic?.code, undefined);
});

test('a Responses error event with a top-level string message is read, not reported as a malformed stream', async () => {
  const server = await failure('responses', [text('PART-A '), {type: 'error', code: 'server_error', message: 'synthetic', param: null}]);
  assert.equal(server.category, 'temporary'); assert.equal(server.diagnostic?.code, 'server_error');
  assert.doesNotMatch(server.message, /format is invalid/);
  const limited = await failure('responses', [{type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached', param: null}]);
  assert.ok(isRateLimitFailure(limited));
  const nested = await failure('responses', [{type: 'error', error: {type: 'server_error', code: 'server_error', message: 'synthetic'}}]);
  assert.equal(nested.retryable, true); assert.equal(nested.diagnostic?.code, 'server_error');
  const unnamed = await failure('responses', [text('PART-A '), {type: 'error', code: null, message: 'An error occurred while processing your request.', param: null}]);
  assert.equal(unnamed.retryable, true); assert.match(unnamed.diagnostic?.snippet ?? '', /An error occurred/);
  const invalid = await failure('responses', [{type: 'error', code: 'invalid_request_error', message: 'bad', param: null}]);
  assert.equal(invalid.retryable, false); assert.equal(invalid.diagnostic?.code, 'invalid_request_error');
  const api = await failure('anthropic', anthropic(...anthropicText('x'), {type: 'error', error: {type: 'api_error', message: 'Internal'}}));
  assert.equal(api.retryable, true); assert.equal(api.diagnostic?.code, 'api_error');
});

test('a clean EOF before the terminal event is a dropped stream on Responses and Anthropic; Chat keeps its abnormal stop', async () => {
  for (const [kind, events] of [['responses', [text('PART-A ')]], ['anthropic', anthropic(...anthropicText('PART-A '))]] as const) {
    const error = await failure(kind, events);
    assert.equal(error.diagnostic?.phase, 'stream', kind); assert.equal(error.retryable, true, kind);
    assert.match(error.message, /Stream closed before the response completed/, kind);
  }
  // A stop reason without message_stop still ends an Anthropic stream; a completed Responses stream is unchanged.
  const stopped = await respond('anthropic', anthropic(...anthropicText('done'), {type: 'message_delta', delta: {stop_reason: 'end_turn'}}));
  assert.equal(stopped.stop, 'complete');
  assert.equal((await respond('responses', [text('done'), completed])).stop, 'complete');
  const chat = await respond('chat', [{choices: [{delta: {content: 'PART-A'}, finish_reason: null}]}]);
  assert.equal(chat.stop, 'other');
});

type Reply = Response | ((signal: AbortSignal) => Response);
async function application(kind: 'responses' | 'anthropic' | 'chat', script: (cwd: string) => Reply[], retries = 3) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-stream-failure-'));
  const bodies: Array<{input?: unknown; messages?: unknown}> = [];
  const queue = script(cwd);
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const next = queue.shift();
    if (next) return typeof next === 'function' ? next(init!.signal!) : next;
    return ok(sse(kind === 'anthropic' ? anthropic(...anthropicText('Round reply.'), ...anthropicDone)
      : kind === 'chat' ? [{choices: [{delta: {content: 'Round reply.'}, finish_reason: 'stop'}]}] : [text('Round reply.'), completed]));
  };
  const settings = kind === 'anthropic' ? {kind: 'anthropic' as const, ...common}
    : kind === 'chat' ? {kind: 'openai_compat' as const, ...common} : {kind: 'openai_compat' as const, api: 'responses' as const, ...common};
  const config = await loadConfig(cwd, {permissions: {mode: 'auto'}, provider: {model: 'test', context_window: 131072}, kernel: {max_iterations: 0, max_retries: retries}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'stream', config, provider: createProvider(settings, fetcher)});
  const wire = (index: number) => JSON.stringify(bodies[index]?.input ?? bodies[index]?.messages ?? []);
  return {app, cwd, bodies, wire, async run(prompt: string) {
    const task = app.ensemble.dispatch('logox', prompt);
    await task.done.catch(() => {});
    return app.store.getSnapshot().activities.filter(activity => activity.ownerId === 'logox').at(-1)!;
  }, async close() {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}

test('a temporary failure the stream reports after text or thinking is retried in the loop, and the partial attempt leaves the context', {timeout: 20000}, async () => {
  const cases: Array<['responses' | 'anthropic', Event[]]> = [
    ['responses', [text('PART-A I will edit. '), failed('server_error')]],
    ['responses', [text('PART-A I will edit. '), {type: 'error', code: 'rate_limit_exceeded', message: 'slow', param: null}]],
    ['responses', [text('PART-A I will edit. ')]],
    ['anthropic', anthropic(...anthropicText('PART-A I will edit. '), overloaded)],
    ['anthropic', anthropic({type: 'content_block_start', index: 0, content_block: {type: 'thinking', thinking: ''}},
      {type: 'content_block_delta', index: 0, delta: {type: 'thinking_delta', thinking: 'PART-A considering'}}, overloaded)],
  ];
  for (const [kind, events] of cases) {
    const f = await application(kind, () => [ok(sse(events))]);
    try {
      const first = await f.run('Please plan the config change.');
      assert.equal(first.status, 'completed', JSON.stringify(events.at(-1)));
      assert.equal(f.bodies.length, 2);
      assert.doesNotMatch(f.wire(1), /PART-A/);
      const ledger = (await f.app.journal.load('stream', 'logox')).filter(entry => entry.role === 'assistant');
      assert.ok(ledger.filter(entry => entry.message?.role === 'assistant' && /PART-A/.test(entry.message.text + (entry.message.reasoning ?? '')))
        .every(entry => entry.message?.role === 'assistant' && entry.message.contextExcluded));
      await f.run('continue');
      assert.doesNotMatch(f.wire(2), /PART-A/);
      assert.doesNotMatch(f.wire(2), /Reply cut off by a model failure/);
    } finally {await f.close();}
  }
});

test('when the last attempt fails, the partial reply reaches the next request followed by a failure marker; a cancel gets only its own marker', {timeout: 20000}, async () => {
  const f = await application('responses', () => [1, 2].map(n => ok(sse([text('PART-A attempt ' + n + ' I will next edit config. '), failed('server_error')]))), 1);
  try {
    const first = await f.run('Please plan the config change.');
    assert.equal(first.status, 'failed');
    assert.match(first.detail ?? '', /server_error/);
    assert.match(first.detail ?? '', /2 attempts/);
    assert.equal(f.bodies.length, 2);
    await f.run('continue');
    const next = f.wire(2);
    assert.doesNotMatch(next, /PART-A attempt 1/);
    const partial = next.indexOf('PART-A attempt 2'), marker = next.indexOf('Reply cut off by a model failure');
    assert.ok(partial >= 0 && marker > partial, next);
    assert.ok(next.indexOf('continue') > marker);
    assert.equal(next.split('Reply cut off by a model failure').length, 2);
  } finally {await f.close();}

  const c = await application('responses', () => [signal => new Response(new ReadableStream({start(controller) {
    controller.enqueue(new TextEncoder().encode(sse([text('PART-A cancelled ')])));
    signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
  }}), {headers: {'content-type': 'text/event-stream'}})]);
  try {
    const task = c.app.ensemble.dispatch('logox', 'Please plan the config change.');
    setTimeout(() => c.app.ensemble.cancel(task.activityId, 'user'), 300);
    await task.done.catch(() => {});
    assert.equal(c.bodies.length, 1);
    await c.run('continue');
    assert.match(c.wire(1), /Interrupted by user/);
    assert.doesNotMatch(c.wire(1), /Reply cut off by a model failure/);
  } finally {await c.close();}
});

test('a Chat reply that ended without a finish reason still fails, and the next request marks its partial text as cut off', {timeout: 20000}, async () => {
  const f = await application('chat', () => [ok(sse([{choices: [{delta: {content: 'PART-A chat half '}, finish_reason: null}]}]))]);
  try {
    assert.equal((await f.run('Please plan the config change.')).status, 'failed');
    assert.equal(f.bodies.length, 1);
    await f.run('continue');
    const next = f.wire(1), partial = next.indexOf('PART-A chat half'), marker = next.indexOf('Reply cut off by a model failure');
    assert.ok(partial >= 0 && marker > partial, next);
  } finally {await f.close();}
});

test('a retried generation never replays executed tools, and a complete call cut off by response.failed never runs', {timeout: 20000}, async () => {
  const write = (path: string, content: string): Event[] => [
    {type: 'response.output_item.added', output_index: 0, item: {type: 'function_call', call_id: 'w1', name: 'Write'}},
    {type: 'response.output_item.done', output_index: 0, item: {type: 'function_call', call_id: 'w1', name: 'Write', arguments: JSON.stringify({file_path: path, content})}},
  ];
  const f = await application('responses', cwd => [
    ok(sse([...write(join(cwd, 'done.txt'), 'once'), completed])),
    ok(sse([text('PART-A wrote it, now '), failed('server_error')])),
    ok(sse([...write(join(cwd, 'cut.txt'), 'never'), failed('server_error')])),
  ]);
  try {
    const first = await f.run('Write the file.');
    assert.equal(first.status, 'completed');
    assert.equal(f.bodies.length, 4);
    assert.equal(await readFile(join(f.cwd, 'done.txt'), 'utf8'), 'once');
    await assert.rejects(readFile(join(f.cwd, 'cut.txt')));
    const ledger = await f.app.journal.load('stream', 'logox');
    assert.equal(ledger.filter(entry => entry.message?.role === 'tool' && entry.message.callId === 'w1').length, 1);
    for (const index of [2, 3]) assert.equal(f.wire(index).split('"call_id":"w1"').length - 1, 2, 'one call and its one result');
  } finally {await f.close();}
});

test('the failure marker is runtime text: an echoed copy is stripped from a reply', () => {
  assert.equal(stripMarkers('Done.\n\n[Application context: interruption; not a human request or new authorization]\n' + MODEL_FAILURE_MARKER).text, 'Done.');
  assert.equal(stripMarkers(MODEL_FAILURE_MARKER + '\n\nNext I will continue.').text, 'Next I will continue.');
});
