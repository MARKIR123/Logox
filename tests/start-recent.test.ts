import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {projectDataDir} from '../src/config/project-data.js';
import {DIRECTOR_ID} from '../src/runtime/director-id.js';
import {Journal} from '../src/store/journal.js';
import {SessionManager} from '../src/store/sessions.js';
import {finalizingProvider} from './runtime-fixture.js';

test('start opens only a visible previous session of the current project and foreground revision', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-recent-')));
  try {
    const dataDir = projectDataDir(cwd, cwd);
    const manager = SessionManager.forData(dataDir, cwd, {writable: true});
    const journal = new Journal(join(dataDir, 'state', 'sessions'));
    const ids = ['first', 'second', 'third', 'fourth'];
    for (const sessionId of ids) {
      await manager.touch(sessionId, 'Work ' + sessionId);
      await journal.append({version: 1, sessionId, ownerId: DIRECTOR_ID, activityId: 'task', role: 'user', text: 'Work ' + sessionId, time: Date.now()});
    }
    const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    const provider = finalizingProvider({async respond() {throw new Error('No request expected');}});
    const app = await createTerminalApplication({cwd, config, provider, sessionId: 'arrival', resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
    try {
      const view = app.getSessionSnapshot(), recent = app.activeSession().startRecent;
      assert.ok(recent && recent.length === 3);
      assert.ok(recent.every(row => row.title === 'Work ' + row.sessionId && row.when && ids.includes(row.sessionId)));
      const hidden = ids.find(id => !recent.some(row => row.sessionId === id))!;
      await assert.rejects(app.openRecent(view, hidden), /recent session/);
      await assert.rejects(app.openRecent(view, 'another-project'), /recent session/);
      assert.equal(app.sessionId, 'arrival');
      await app.openRecent(view, recent[0]!.sessionId);
      assert.equal(app.sessionId, recent[0]!.sessionId);
      await assert.rejects(app.openRecent(view, recent[1]!.sessionId), /session view changed/);
      assert.equal(app.activeSession().startRecent, undefined);
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});
