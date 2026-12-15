// A real second process must be able to take the exact writer lease and read the previous round.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {createTerminalApplication} from '../src/application.js';
import {receiveTarget, replaceTerminal, type ResumeTarget} from '../src/terminal-launch.js';
import {finalizingProvider} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

const cwd = process.argv[2]!, prior = await receiveTarget<ResumeTarget>();
if (process.argv[3] === 'fail') {
  assert.equal(prior, undefined);
  replaceTerminal({sessionId: 'must-not-resume'});
  process.exitCode = 3;
} else {
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const app = await createTerminalApplication({cwd, sessionId: prior?.sessionId ?? 'initial', config, resourceOptions: {home: cwd, boundary: cwd},
    env: {}, authPath: join(cwd, 'auth.json'), provider: finalizingProvider({async respond() {
      assert.ok(!prior, 'never replay a completed request');
      return {stop: 'complete', message: {role: 'assistant', text: 'verified'}};
    }})});
  try {
    if (!prior) {
      await app.submit('/new');
      await app.submit('one round');
      await waitFor(() => app.activeSession().isBusy(), busy => !busy);
    } else {
      assert.notEqual(app.sessionId, 'initial');
      const entries = await app.journal.load(app.sessionId, 'logox');
      assert.equal(entries.filter(e => e.role === 'user' && e.text === 'one round').length, 1);
      assert.equal(entries.filter(e => e.role === 'assistant' && e.text.includes('verified')).length, 1);
    }
  } finally {await app.close();}
  if (prior) assert.ok(prior.extensions?.fixture === 1 || prior.extensions?.fixture === 2);
  if (prior?.extensions?.fixture !== 2) {
    // A leftover referenced handle must not keep a closed terminal alive.
    // Fail instead of hanging the suite if handoff waits for an empty event loop.
    setTimeout(() => process.exit(98), 2000);
    replaceTerminal({sessionId: app.sessionId, extensions: {fixture: prior ? 2 : 1}});
  }
}
