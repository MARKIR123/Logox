import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {loadConfig} from '../src/config/config.js';
import {createTestApplication} from './runtime-fixture.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref() {} unref() {}}

test('Ctrl-click or Alt+G inspects a tool without changing its fold, submitting the draft or switching actors', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-inspect-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
  const {store, sessionId, surfaces} = app;
  const activityId = 'main';
  store.activities.create({sessionId, activityId, ownerId: 'logox', kind: 'director', title: 'Main', status: 'completed', stage: 'x', detail: ''});
  store.message(sessionId, 'user', 'user', 'Question', {activityId, inputKind: 'human'});
  store.message(sessionId, 'logox', 'assistant', 'Exit code: 0\n\nexample', {activityId, kind: 'tool', step: {
    title: 'Shell', state: 'completed', elapsedMs: 4, call: {id: 'shell', name: 'Shell', arguments: '{"command":"echo example"}'}}});
  const input = new Input(), output = new TerminalScreen();
  output.columns = 96; output.rows = 26;
  const instance = renderTerminal(<App projectRoot={cwd} stage sessionId={sessionId} store={store} surfaces={surfaces}
    onSubmit={async () => {assert.fail('draft submitted');}} onCancel={() => {}} onClose={async () => {}}/>,
  {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
  const shows = async (label: string) => waitFor(() => output.lines.join('\n'), text => text.includes(label), {label, timeoutMs: 4000});
  try {
    await shows('echo example');
    input.write('unsent');
    await shows('unsent');
    const y = output.lines.findIndex(line => line.includes('echo example'));
    // Light on the page is drawn as half cells and moves; to a reader they are blank.
    const row = () => output.lines[y]!.replaceAll('▄', ' ').trimEnd();
    const original = row();
    const x = displayWidth(original.split('echo example')[0]!);
    const point = '\x1b[<16;' + (x + 1) + ';' + (y + 1);
    for (const action of [point + 'M' + point + 'm', '\x1bg']) {
      input.write(action);
      await shows('id: tool:Shell');
      assert.match(output.lines.join('\n'), /Asset · Logox/);
      input.write('\x1b');
      await shows('unsent');
      assert.equal(surfaces.getSnapshot(), null);
      assert.equal(row(), original);
    }
  } finally {
    instance.unmount(); await instance.waitUntilExit(); input.destroy(); output.destroy(); await app.close();
  }
});
