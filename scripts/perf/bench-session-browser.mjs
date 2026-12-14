// Isolated catalog benchmark. Compare reading the first user record with
// additionally diagnosing every complete ledger, without opening any model.
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Journal} from '../../dist/src/store/journal.js';
import {SessionManager} from '../../dist/src/store/sessions.js';
import {createIsolatedEnv} from './utils.mjs';

const iso = await createIsolatedEnv('logox-catalog-', '', {seedProfiles: false});
const count = 100, lines = 400;
try {
  const manager = await SessionManager.open(iso.project, {home: iso.home});
  const directory = join(manager.directory, 'sessions');
  const journal = new Journal(directory);
  await mkdir(directory, {recursive: true});
  for (let i = 0; i < count; i++) {
    const sessionId = 'project-' + i;
    const title = 'History ' + i;
    const records = Array.from({length: lines}, (_, index) => JSON.stringify({
      version: 1, sessionId, ownerId: 'logox', role: index % 2 ? 'assistant' : 'user',
      text: index ? 'Long session content. '.repeat(32) : title, time: index + 1,
    }));
    await writeFile(journal.path(sessionId, 'logox'), records.join('\n') + '\n');
    await manager.touch(sessionId, title);
  }
  async function measure(full) {
    const start = performance.now();
    const {sessions, issues} = full ? await manager.list() : await manager.browse();
    assert.deepEqual(issues, []);
    assert.equal(sessions.length, count);
    if (full) await Promise.all(sessions.map(async ({id}) => {
      const report = await journal.inspect(id, 'logox');
      assert.equal(report.issue, undefined);
      assert.equal(report.entries.length, lines);
    }));
    return Math.round((performance.now() - start) * 100) / 100;
  }
  const firstBrowseMs = await measure(false);
  const browseMs = [], withDiagnosisMs = [];
  for (let pass = 0; pass < 3; pass++) {
    withDiagnosisMs.push(await measure(true));
    browseMs.push(await measure(false));
  }
  console.log(JSON.stringify({sessions: count, linesPerSession: lines, firstBrowseMs, browseMs, withDiagnosisMs}));
} finally {
  await iso.cleanup();
}
