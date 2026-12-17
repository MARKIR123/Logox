import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {loadConfig} from '../src/config/config.js';
import {defaultPalette, themeRevision} from '../src/config/theme-palette.js';
import {saveUserName, userLabel, userLabelRevision} from '../src/config/user-profile.js';
import {onAnyBackgroundJobsChanged, startBackgroundProcess} from '../src/tools/process.js';
import {createTestApplication} from './runtime-fixture.js';

test('only the CLI and diagnostics may default to the process working directory', async () => {
  const offenders: string[] = [];
  for (const file of await readdir('src', {recursive: true})) {
    if (!/\.tsx?$/.test(file) || ['cli.tsx', 'doctor.ts'].includes(file)) continue;
    if (/\bprocess\s*\.\s*cwd\s*\(/.test(await readFile(join('src', file), 'utf8'))) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

test('opening another workspace preserves the user theme and name and isolates job notifications', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-hosts-'));
  t.after(() => rm(root, {force: true, recursive: true}));
  const home = join(root, 'home');
  await saveUserName(home, 'Ada');
  await writeFile(join(home, '.logox', 'config.toml'), '[theme]\nuser = "' + defaultPalette.user + '"');
  async function open(sessionId: string) {
    const cwd = join(root, sessionId);
    await mkdir(join(cwd, '.logox'), {recursive: true});
    await writeFile(join(cwd, '.logox', 'config.toml'), '[theme]\nuser = "invalid project color"');
    const config = await loadConfig(cwd, {}, {}, home, root);
    assert.equal(config.theme.user, defaultPalette.user);
    const app = await createTestApplication({cwd, config, sessionId, resourceOptions: {home, boundary: root}, env: {},
      provider: {async respond() {throw new Error('Unexpected request');}}});
    return app;
  }
  const a = await open('first');
  try {
    assert.equal(userLabel(), 'Ada');
    const theme = themeRevision(), label = userLabelRevision();
    const b = await open('second');
    try {
      assert.equal(themeRevision(), theme);
      assert.equal(userLabelRevision(), label);
      assert.equal(userLabel(), 'Ada');
      let first = 0, second = 0, all = 0;
      const off = [a.shellJobs.subscribe(() => first++), b.shellJobs.subscribe(() => second++), onAnyBackgroundJobsChanged(() => all++)];
      try {
        await startBackgroundProcess(process.execPath, ['-e', 'process.exit(0)'], root, {sessionId: b.sessionId});
        assert.equal(first, 0);
        assert.ok(second > 0);
        assert.equal(all, second);
      } finally {for (const stop of off) stop();}
    } finally {await b.close();}
  } finally {await a.close();}
});
