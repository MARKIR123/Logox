import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {act} from 'react';
import {answerEnvelope} from '../src/runtime/interactions.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {imageSettled} from '../src/tui/terminal/image-source.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {scriptChildId} from '../src/tui/timeline/fold-id.js';
import {actionAt} from '../src/tui/timeline/scene.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {caseName, casePicture, cases, createUiCase, type CaseName} from './ui-cases.js';
import {CaseApp, CaseInput as Input} from './ui-cases-app.js';
import {TerminalScreen} from './terminal-screen.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

async function picture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'logox-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return casePicture(root);
}

test('UI case receipts render in the production stage at narrow and wide widths', async t => {
  const png = await picture(t);
  for (const [i, name] of cases.entries()) {
    assert.equal(caseName(String(i + 1)), name);
    assert.equal(caseName(name), name);
    const {sessionId, store, savedView} = createUiCase(name, png);
    t.after(() => store.interactions.close());
    const rows = (width: number) => buildStageRows(store.getSnapshot(), sessionId, 'logox', width, savedView.folds ?? {}, null);
    for (const width of [36, 80, 120]) {
      const lines = rows(width);
      for (const row of lines) {
        assert.ok(displayWidth(row.displayText ?? row.text) <= width, name + ' overflow at ' + width + ': ' + row.text);
      }
      const text = lines.map(row => row.text).join('\n');
      if (name === 'script') {
        assert.match(text, width < 120 ? /Read ×4/ : /├─+┬─+┬─+╮/);
        if (width === 120) assert.match(text, /Read axis\.ts.*Read bars\.ts.*Read legend\.ts.*Read scale\.ts/);
        assert.match(text, width === 36 ? /2 of 12 failed/ : /10 saved +2 failed/);
        assert.doesNotMatch(text, /←#|#1\b/);
        const display = lines.map(row => row.displayText).join('\n');
        assert.match(display, /╭─ ▮ Take screenshot[^\n]*\n[^\n]*│  ▮ Grep[^\n]*\n[^\n]*╰→ ▮ Read/);
        assert.match(text, /Code +Output/);
      } else if (name === 'flows') {
        assert.equal(text.match(/Code +Output/g)?.length, 7);
        assert.match(text, /Review the chart labels/);
        assert.match(text, /Failed/);
        assert.match(text, width === 36 ? /Read ×7/ : /Read ×6/);
        if (width >= 80) {
          assert.match(text, /↓ +├─+╮/);
          assert.match(text, /↓ +↓ +↓/);
          assert.doesNotMatch(text.slice(text.indexOf('Investigate sign-in errors')), /[↓─]/);
        }
      } else if (name === 'timeline') {
        assert.match(text, /中文/);
        assert.match(text, /available/);
        assert.match(text, /more lines/);
        assert.match(text, /Error: label overflow/);
        if (width >= 80) assert.match(text, /Exit 1/);
      } else {
        assert.equal(text.match(/wants to run/gi)?.length, 1);
        assert.match(text, /Allow once/);
        assert.match(text, /Techne/);
      }
    }
    if (name === 'script') {
      assert.equal((await imageSettled(png)).status, 'ready');
      const id = store.getSnapshot().messages.find(m => m.step?.script?.[0]?.call.id === 'shot')!.id;
      const open = {...savedView.folds, [scriptChildId(id, 0)]: true, [scriptChildId(id, 1)]: true, [scriptChildId(id, 2)]: true};
      const expanded = buildStageRows(store.getSnapshot(), sessionId, 'logox', 80, open, null);
      const first = expanded.findIndex(r => r.messageId === scriptChildId(id, 0));
      const last = expanded.findIndex(r => r.messageId === scriptChildId(id, 2));
      const bridge = expanded.slice(first + 1, last);
      const caption = bridge.find(r => r.text.includes('Click to enlarge'))!;
      assert.equal(caption.action?.value, png);
      assert.equal(actionAt(caption, caption.gutterCols + 2)?.kind, 'open_image');
      const col = expanded[first]!.gutterCols - 3;
      assert.ok(bridge.every(r => r.displayText?.[col - 2] === '│' && !actionAt(r, col)));
      assert.match(expanded[last]!.displayText!, /╰→ ▮ Read/);
    }
    if (name === 'approval') {
      const id = store.getSnapshot().messages.find(m => m.step?.script)!.id;
      const expanded = buildStageRows(store.getSnapshot(), sessionId, 'logox', 80, {[id]: true, [scriptChildId(id, 1)]: true}, null);
      const text = expanded.map(r => r.text).join('\n');
      assert.equal(text.match(/wants to run/gi)?.length, 1);
      assert.equal(text.match(/▮ Write/g)?.length, 1);
      assert.match(text, /▮ Write[^\n]*\n[^\n]*wants to run/);
      const pending = store.interactions.list()[0]!;
      assert.ok(store.interactions.respond(answerEnvelope(pending, {kind: 'permission', decision: 'deny', note: 'Skip this'})).ok);
      await Promise.resolve();
      assert.match(rows(80).map(r => r.text).join('\n'), /Report denied/);
      assert.equal(store.getSnapshot().messages.find(m => m.step?.script)?.step?.script?.[1]?.disposition, 'denied');
    }
  }
});

async function mount(t: test.TestContext, initial: CaseName) {
  const png = await picture(t);
  const input = new Input(), output = new TerminalScreen();
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<CaseApp initial={initial} picture={png}/>, {stdin: input, stdout: output, stderr: output,
      alternateScreen: true, exitOnCtrlC: false, incrementalRendering: true, interactive: true, patchConsole: false});
  });
  const screen = () => output.lines.join('\n');
  const flush = async () => act(async () => {await instance.waitUntilRenderFlush();});
  const key = async (key: string) => {
    await act(async () => {input.write(key);});
    await flush();
  };
  const submit = async (command: string) => {await key(command); await key('\r');};
  t.after(async () => {
    await act(async () => instance.unmount());
    input.destroy(); output.destroy();
  });
  await flush();
  return {input, output, instance, screen, key, submit, flush};
}

function assertApproval(screen: string) {
  assert.match(screen, /Allow once/);
  assert.match(screen, /Deny and tell Logox why/);
  assert.doesNotMatch(screen, /Latest/);
}

test('offline frame exposes the actual viewport on a pipe and exits without terminal controls', () => {
  const run = (size: string) => spawnSync(process.execPath, [fileURLToPath(new URL('./ui-cases-terminal.js', import.meta.url)), 'approval', '--frame', size],
    {encoding: 'utf8', timeout: 15_000});
  const frame = run('48x18');
  assert.equal(frame.status, 0, frame.stderr);
  assert.doesNotMatch(frame.stdout, /\x1b/);
  assert.equal(frame.stdout.split('\n').length - 1, 18);
  assert.match(frame.stdout, /Allow once/);
  assert.match(frame.stdout, /Deny and tell Logox why/);
  const invalid = run('0x900');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Expected --frame/);
});

test('approval opens at 80x24 with both decisions visible and keeps focus on resize', async t => {
  const {output, screen, flush, key} = await mount(t, 'approval');
  assert.deepEqual([output.columns, output.rows], [80, 24]);
  assertApproval(screen());
  assert.match(screen(), /r Reset.*q Quit/);
  await act(async () => output.resize(48, 18));
  await flush();
  assertApproval(screen());
  await key('\x1b[B');
  assert.match(screen(), /❯ Deny/);
});

test('the real Script case opens with a single inline Grep and toggles it in place', async t => {
  const {output, screen, key} = await mount(t, 'script');
  const y = output.lines.findIndex(line => line.includes('▮ Grep("gap")'));
  assert.ok(y > 0, screen());
  const x = output.lines[y]!.indexOf('Grep');
  const click = async (row = y) => {
    await key(`\x1b[<0;${x + 1};${row + 1}M`);
    await key(`\x1b[<0;${x + 1};${row + 1}m`);
  };
  assert.match(output.lines[y + 2]!, /gap: 4px/);
  await click();
  assert.match(output.lines[y]!, /▮ Grep/);
  assert.match(output.lines[y + 1]!, /▮ Glob/);
  assert.doesNotMatch(screen(), /gap: 4px/);
  await click();
  assert.match(output.lines[y]!, /▮ Grep\("gap"\)/);
  assert.match(output.lines[y + 2]!, /gap: 4px/);
  // A mouse toggle selects the card. Close the preceding Read, then move to Grep.
  await click(y - 1);
  await click(y - 1);
  await key('\x0e');
  await key('\x0f');
  assert.match(output.lines[y + 1]!, /▮ Glob/);
  await key('\x0f');
  assert.match(output.lines[y + 2]!, /gap: 4px/);
});

test('flows opens on the first diagram and clicks follow the aligned columns after resize', async t => {
  const {output, screen, key, flush, submit} = await mount(t, 'flows');
  const click = async (x: number, y: number) => {
    await key(`\x1b[<0;${x + 1};${y + 1}M`);
    await key(`\x1b[<0;${x + 1};${y + 1}m`);
  };
  const y = output.lines.findIndex(row => row.includes('Take screenshot'));
  assert.ok(y > 0, screen());
  const x = output.lines[y]!.indexOf('▮ Glob');
  assert.equal(output.lines[y + 1]!.indexOf('├'), x);
  assert.equal(output.lines[y + 2]!.indexOf('▮ Read', x), x);
  await click(x + 2, y + 2);
  assert.match(output.lines[y + 3]!, /axis.css/);
  await click(x + 2, y + 2);
  assert.match(output.lines[y + 2]!, /Read axis.css/);
  assert.doesNotMatch(output.lines[y + 3]!, /axis.css/);
  await act(async () => output.resize(46, 30));
  await flush();
  const batch = output.lines.findIndex(row => row.includes('Read ×2'));
  assert.ok(batch > 0, screen());
  await click(output.lines[batch]!.indexOf('Read ×2'), batch);
  assert.match(output.lines[batch + 1]!, /axis.css/);
  assert.match(output.lines[batch + 2]!, /charts\/legend/);
  await submit('r');
  assert.doesNotMatch(screen(), /axis.css/);
  await submit('1');
  assert.match(screen(), /Read the chart modules/);
  await submit('4');
  assert.match(screen(), /Review the chart labels/);
});

test('the UI cases app switches, resizes, answers a real approval, resets and leaves the alternate screen', async t => {
  const {input, output, instance, screen, key, submit, flush} = await mount(t, 'script');
  assert.match(screen(), /1 Script.*2 Timeline.*3 Approval/);
  assert.match(screen(), /Read ×4/);
  await act(async () => output.resize(38, 32));
  await flush();
  assert.match(screen(), /Read ×4/);
  await act(async () => output.resize(80, 24));
  await flush();
  await submit('2');
  assert.match(screen(), /Chart labels/);
  await submit('3');
  assertApproval(screen());
  await key('\r');
  assert.match(screen(), /Report approved/);
  await submit('r');
  assertApproval(screen());
  await key('\r');
  await submit('1');
  assert.match(screen(), /Read the chart modules/);
  await key('q');
  await act(async () => {input.write('\r');});
  await instance.waitUntilExit();
  assert.equal(input.isRaw, false);
  assert.ok(output.text.includes('\x1b[?1049l'));
});
