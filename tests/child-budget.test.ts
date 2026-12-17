import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {ChildBudget} from '../src/host/child-budget.js';
import {McpClient} from '../src/extensions/mcp-client.js';
import {mcpServerSchema} from '../src/extensions/config.js';

test('Playwright counts toward both limits and releases exactly once', () => {
  const budget = new ChildBudget(), release = Array.from({length: 3}, () => budget.acquire(true));
  assert.throws(() => budget.acquire(true), /Playwright.*3/);
  release.push(...Array.from({length: 13}, () => budget.acquire()));
  assert.throws(() => budget.acquire(), /MCP.*16/);
  assert.deepEqual(budget.active, {mcp: 16, playwright: 3});
  for (const done of release) {done(); done();}
  assert.deepEqual(budget.active, {mcp: 0, playwright: 0});
});

test('a rejected connection retries after cleanup and a failed spawn returns both slots', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-children-'));
  const config = mcpServerSchema.parse({command: process.execPath, args: [resolve('tests/fixtures/mcp-server.mjs'), join(cwd, 'log')]});
  const budget = new ChildBudget(1, 2), signal = new AbortController().signal;
  const first = new McpClient(config, cwd, budget, true), second = new McpClient(config, cwd, budget, true);
  const failed = new McpClient({...config, command: join(cwd, 'missing')}, cwd, budget, true);
  t.after(async () => {
    await Promise.all([first.close(), second.close(), failed.close()]);
    await rm(cwd, {recursive: true, force: true});
  });
  const list = (client: McpClient) => client.request('tools/list', {}, signal);
  await assert.rejects(list(failed));
  await list(first);
  await assert.rejects(list(second), /Playwright.*1/);
  await first.close();
  await list(second);
  assert.deepEqual(budget.active, {mcp: 1, playwright: 1});
  await second.close();
  assert.deepEqual(budget.active, {mcp: 0, playwright: 0});
});
