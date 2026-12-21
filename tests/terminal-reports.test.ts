import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {pluginSessions, type ToolReceipt} from '../src/terminal-plugin.js';
import {finalizingProvider} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-test-reports-')));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const requests: string[] = [];
  const provider = finalizingProvider({async respond(q) {
    requests.push(JSON.stringify(q.messages));
    return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
  }});
  const start = () => createTerminalApplication({cwd, config, sessionId: 'reports', provider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  return {start, requests, cleanup: () => rm(cwd, {recursive: true, force: true})};
}

test('reports are session-bound display events: replayed once, never delivered to the provider', async () => {
  const {start, requests, cleanup} = await fixture();
  let app = await start();
  const lifetime = new AbortController();
  const plugin = () => pluginSessions(app, 'plugin-fixture', lifetime.signal)();
  const messages = () => app.store.getSnapshot().messages.filter(m => m.externalReport);
  const report = {key: 'report-1', title: 'Status\nupdate', body: 'Line 1\r\n\x1b[31mexternal-only-end\x1b[0m', sender: 'Outside', time: Date.now() - 5000};
  try {
    await app.submit('First task');
    await waitFor(() => requests.length === 1 && !app.activeSession().isBusy(), Boolean);
    const first = plugin();
    first.report(report);
    first.report(report);
    assert.equal(messages().length, 1);
    const m = messages()[0]!;
    assert.equal(m.role, 'system');
    assert.equal(m.time, report.time);
    assert.equal(m.systemTitle, 'Status update');
    assert.equal(m.text, 'Line 1\nexternal-only-end');
    assert.equal(requests.length, 1);
    await app.close();
    app = await start();
    const other = plugin();
    other.report(report);
    assert.deepEqual(messages(), [{...m, systemReplay: true}]);
    other.report({...report, key: 'report-2'});
    assert.equal(messages().length, 2, 'identical bodies from separate messages survive');
    await app.submit('Next task');
    await waitFor(() => requests.length === 2 && !app.activeSession().isBusy(), Boolean);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(requests.join(''), /external-only-end/);
    assert.equal((await app.activeSession().journal.systemEvents('reports')).filter(e => e.externalReport).length, 2);
    await app.submit('/new');
    assert.throws(() => other.report(report), /Session changed/);
    assert.equal(messages().length, 0);
  } finally {lifetime.abort(); await app.close(); await cleanup();}
});

test('command receipts replay completed calls, follow new completions once and ignore lookalike prose', async () => {
  const {start, cleanup} = await fixture();
  const app = await start(), life = new AbortController();
  try {
    const plugin = pluginSessions(app, 'plugin-fixture', life.signal)();
    const receipts: ToolReceipt[] = [];
    const {store, sessionId} = app.activeSession();
    const call = {id: 'call', name: 'Shell', arguments: '{"command":"example"}'};
    const step = {title: 'Shell', call, elapsedMs: 1, state: 'completed' as const};
    const text = 'Shell\nExit code: 0\nresult';
    store.message(sessionId, 'logox', 'notice', text, {time: 1, kind: 'tool', step});
    store.message(sessionId, 'logox', 'assistant', text);
    store.message(sessionId, 'logox', 'user', text);
    const id = store.message(sessionId, 'logox', 'notice', '', {kind: 'tool', step: {...step, state: 'running'}});
    plugin.onToolReceipts(batch => receipts.push(...batch));
    assert.deepEqual(receipts, [{name: 'Shell', arguments: call.arguments, time: 1, text: 'Exit code: 0\nresult'}]);
    store.updateMessage(id, {step, text});
    store.updateMessage(id, {step: {...step, elapsedMs: 3}});
    store.message(sessionId, 'logox', 'notice', 'Script', {kind: 'tool', step: {...step, call: {...call, name: 'Script'}, script: [
      {call, state: 'completed', elapsedMs: 1, text: 'nested'}, {call, state: 'failed', elapsedMs: 2, text: 'failed'},
    ]}});
    plugin.report({key: 'reply', sender: 'Outside', title: 'Backfill', body: text, time: 2});
    life.abort();
    store.message(sessionId, 'logox', 'notice', text, {kind: 'tool', step});
    assert.deepEqual(receipts.map(r => r.text), ['Exit code: 0\nresult', 'Exit code: 0\nresult', 'nested']);
  } finally {await app.close(); await cleanup();}
});
