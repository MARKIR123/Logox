import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp, mkdir, realpath, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {act} from 'react';
import {loadConfig} from '../src/config/config.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {ApplicationStage} from '../src/tui/application.js';
import {inboxStatus} from '../src/tui/input/pending-list.js';
import {cast} from '../src/actors/ensemble.js';
import {TerminalScreen} from './terminal-screen.js';
import {useClassicStyle, createTestApplication} from './runtime-fixture.js';
import type {Provider} from '../src/runtime/messages.js';
import {applyUiSettings} from '../src/config/ui-settings.js';
// The critters may stand over the docked list; this test reads the list itself.
applyUiSettings({theater: 'off'});

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}

/**
 * The acceptance sample (`scripts/seed-inbox-sample.mjs`) opened the way `--resume` opens it: a real restored session, no provider call, the real `App`.
 * Prints the bottom area so a person can read what the Inbox looks like.
 */
test('the seeded inbox sample resumes with the plan, the held reports and the queued message; nothing calls a provider', {timeout: 60000}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-inbox-sample-')));
  const calls: string[] = [];
  const provider: Provider = {async respond() {calls.push('respond'); throw new Error('the sample must not call a provider');}};
  try {
    const {seedInboxSample} = await import(new URL('../../scripts/seed-inbox-sample.mjs', import.meta.url).href) as {seedInboxSample(options: {dir: string; home: string; force?: boolean}): Promise<{project: string; sessionId: string; dataDir: string}>};
    await mkdir(join(root, 'work'), {recursive: true});
    const seeded = await seedInboxSample({dir: join(root, 'work', 'inbox-sample'), home: root});
    await useClassicStyle(root);
    await assert.rejects(seedInboxSample({dir: seeded.project, home: root}), /not empty/, 'a non-empty directory is refused without --force');
    const config = await loadConfig(seeded.project, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, root, seeded.project);
    const app = await createTestApplication({cwd: seeded.project, config, provider, resourceOptions: {home: root, boundary: root}, env: {}, authPath: join(root, 'auth.json'), sessionId: seeded.sessionId, resume: true});
    const input = new TerminalInput(), output = new TerminalScreen();
    output.columns = 110; output.rows = 36;
    let instance!: ReturnType<typeof renderTerminal>;
    try {
      const snapshot = app.store.getSnapshot();
      await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdin: input, stdout: output, stderr: output,
        interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
      const flush = () => act(async () => {await instance.waitUntilRenderFlush();});
      await flush(); await flush();
      await act(async () => {applyUiSettings({theater: 'off'}); await instance.waitUntilRenderFlush();});
      const lines = output.lines;
      const edge = lines.findIndex(line => line.startsWith('─── Inbox'));
      assert.ok(edge > 0, 'the Inbox rule is on screen:\n' + lines.join('\n'));
      assert.match(lines[edge]!, /^─── Inbox · held for Logox · auto-sends when Aletheia finishes ─+ Send all ───+$/u);
      // Kalon's rework is its own row titled by its own task; with four inbox rows the list scrolls to its end (the rig row sits above).
      assert.deepEqual(app.mailbox.items('logox').map(item => item.kind + ' ' + item.title), ['report SVG rig', 'report Pelican ride animation engine', 'report Split the leg pivots', 'message Palette decision']);
      assert.match(lines[edge + 1]!, /Techne · report · Pelican ride animation engine · \d+ tool uses? · \S+\s+Send now\s*$/u);
      assert.match(lines[edge + 2]!, /Kalon · report · Split the leg pivots · \d+ tool uses? · \S+\s+Send now\s*┃?$/u);
      assert.match(lines[edge + 3]!, /Kalon · message · Palette decision\s+Send now\s*┃?$/u);
      assert.match(lines[edge + 4]!, /^─+┃?$/u);
      assert.match(lines[edge + 5]!, /^❯ When the review is done, also check the page at 800px wide\.\s+Restored · Send\s+Edit┃?$/u);
      assert.ok(!lines.slice(edge, edge + 6).some(line => /· \+\d/.test(line)), 'no report is counted');
      assert.equal(calls.length, 0);
      const plan = app.plans.plans()[0]!;
      assert.deepEqual(plan.nodes.map(node => [node.id, node.owner, node.status]).map(([id, owner]) => [id, owner]), [['1', 'kalon'], ['2', 'techne'], ['3', 'aletheia']]);
      assert.equal(snapshot.activities.filter(activity => activity.ownerId !== 'logox').length, 4);
      // The real status words come from the restored activities (the queued review dispatch comes back paused).
      assert.equal(inboxStatus({ownerId: 'logox', items: app.mailbox.items('logox'), activities: app.store.getSnapshot().activities, roles: cast}), 'auto-sends when Aletheia finishes');
      // Unfold the newest row (the keyboard path) and print what the bottom area looks like.
      process.stdout.write('\n----- inbox sample: bottom area -----\n' + lines.slice(Math.max(0, edge - 4)).join('\n') + '\n');
      await act(async () => {input.write('\x1bt');}); await flush();
      const after = output.lines, open = after.findIndex(line => line.includes('▾'));
      assert.ok(open >= 0, 'Alt+T unfolds the newest row');
      process.stdout.write('----- Alt+T: the newest row (the queued message) unfolded -----\n' + after.slice(after.findIndex(line => line.startsWith('─── Inbox'))).join('\n') + '\n');
      await act(async () => {input.write('\x1bt');}); await flush();
      const kalonRow = output.lines.findIndex(line => /Kalon · report · Split the leg pivots/.test(line));
      await act(async () => {input.write('\x1b[<0;12;' + (kalonRow + 1) + 'M\x1b[<0;12;' + (kalonRow + 1) + 'm');}); await flush();
      const opened = output.lines, start = opened.findIndex(line => line.startsWith('─── Inbox'));
      assert.ok(opened.some(line => /^│ .*thigh/.test(line)) && !opened.some(line => /^│ \s*\d\/\d · /.test(line)), 'the rework row opens its own report alone');
      process.stdout.write('----- click on the Kalon rework row: unfolded in the Inbox -----\n' + opened.slice(start).join('\n') + '\n');
    } finally {
      await act(async () => {instance?.unmount();}); await instance?.waitUntilExit();
      await app.close();
    }
  } finally {await rm(root, {recursive: true, force: true});}
});
