import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {act} from 'react';
import {APPROVAL_SETTLE_MS} from '../src/tui/interactions/approval-view.js';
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

async function mount(t: test.TestContext, initial: CaseName | 'gallery', address = '') {
  const png = await picture(t);
  const input = new Input(), output = new TerminalScreen();
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<CaseApp initial={initial} picture={png} address={address}/>, {stdin: input, stdout: output, stderr: output,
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

test('Gallery gives the live exercise exclusive input, displays the local quote, and hands the address back', async t => {
  const {screen, key, output, flush} = await mount(t, 'gallery', 'patterns/settings/discard');
  await act(async () => output.resize(130, 30)); await flush();
  assert.match(screen(), /Cancel a discard/);
  await key('\r'); assert.match(screen(), /Discard 1 unsaved change/);
  await key('n'); assert.doesNotMatch(screen(), /Discard 1 unsaved change/);
  await key('\x13'); assert.match(screen(), /patterns\/settings\/discard[\s\S]*Save tried/);
  await key('s'); await key('\r');
  assert.match(screen(), /Practice · No messages sent/);
  await key('t'); await key('c'); await key('m');
  assert.match(screen(), /\/ tcm/);
  await key('\x15'); await key('\x1b[C'); await key('\r');
  assert.match(screen(), /patterns\/echoes\/quote[\s\S]*Sample draft · not sent[\s\S]*Keep this thought:[\s\S]*> \[#8 · Kalon\][\s\S]*> Light the edges, not the text\./);
  assert.doesNotMatch(screen(), /Keep the words still/);
  await key('c'); assert.ok(output.text.includes(Buffer.from('/gallery patterns/echoes/quote').toString('base64')));
  await key('d'); assert.match(screen(), /patterns\/echoes\/quote/);
  await key('\t'); assert.match(screen(), /composition\/theme\/fit[\s\S]*Side by side/);
  await key(']'); assert.match(screen(), /composition\/theme\/narrow[\s\S]*Stacked/);
  const click = async (text: string, y: number) => {
    const x = output.lines[y]!.indexOf(text);
    assert.ok(x >= 0, screen());
    await key(`\x1b[<0;${x + 1};${y + 1}M`);
    await key(`\x1b[<0;${x + 1};${y + 1}m`);
  };
  await key('[');
  assert.match(screen(), /composition\/theme\/fit/);
  await act(async () => output.resize(214, 55)); await flush();
  const clickRow = (text: string) => click(text, output.lines.findIndex(line => line.includes(text)));
  const aboveFooter = () => output.lines.slice(0, -1).join('\n');
  assert.match(aboveFooter(), /↑↓ Sample +Width +● Fit 185 +○ Narrow 54 +○ Tight 53 +Click a size or press Enter/);
  await key('\r'); assert.match(aboveFooter(), /● Narrow 54/);
  await clickRow('Fit'); assert.match(aboveFooter(), /● Fit 185/);
  await clickRow('Narrow');
  assert.match(screen(), /• Theme page/);
  assert.match(output.lines.at(-1)!, /←→ Width/);
  await key('d'); assert.match(screen(), /composition\/theme\/tight/);
  await key('a'); assert.match(screen(), /composition\/theme\/narrow/);
  await clickRow('Theme page'); assert.match(screen(), /❯ Theme page/);
  assert.equal(screen().split('abyss-lantern').length, 2);
  assert.match(screen(), /54×51 · Stacked/);
  await key('\x1b[B'); assert.match(screen(), /composition\/cards\/narrow/);
  assert.match(screen(), /❯ Cards/);
  assert.match(screen(), /2 across/);
  await clickRow('Theme page'); assert.match(screen(), /composition\/theme\/narrow/);
  await clickRow('Cards'); assert.match(screen(), /composition\/cards\/narrow/);
  await key(']'); assert.match(screen(), /composition\/cards\/tight[\s\S]*1 across[\s\S]*❯ Edit/);
  await act(async () => output.resize(38, 16)); await flush();
  assert.match(screen(), /1 across[\s\S]*❯ Edit/);
  assert.match(screen(), /←→ +Theme +❯ Cards/);
  assert.match(aboveFooter(), /Width +○ *Fit +○ *Narrow +● *Tight +Enter/);
  assert.match(aboveFooter(), /Read-only preview/);
  await clickRow('Theme'); assert.match(screen(), /composition\/theme\/tight/);
  await key('d'); assert.match(screen(), /composition\/cards\/tight/);
  await key('['); await key('a');
  assert.match(screen(), /composition\/theme\/narrow[\s\S]*List only/);
});

test('Composition routes arrows through tabs, samples and width without changing the arrival value', async t => {
  const {screen, key, output, flush} = await mount(t, 'gallery', 'composition/theme/fit');
  const resize = async (columns: number, rows: number) => {
    await act(async () => output.resize(columns, rows)); await flush();
  };
  const footer = () => output.lines.at(-1)!;
  const path = (value: string) => assert.ok(output.lines[0]!.includes('composition/' + value), output.lines[0]);
  const up = '\x1b[A', down = '\x1b[B', right = '\x1b[C', left = '\x1b[D';
  await resize(214, 55);
  assert.match(screen(), /❯ Theme page/);
  await key(up); path('theme/fit'); assert.match(footer(), /←→ Tab.*↓ Sample/);
  assert.match(output.lines[1]!, /❯ Composition/);
  assert.doesNotMatch(screen(), /❯ Theme page|Width.*Enter/);
  await key(left); assert.match(screen(), /patterns\/settings/);
  await key(right); assert.match(footer(), /↓ Sample/);
  await key(down); assert.match(screen(), /❯ Theme page/);
  await key(right); path('theme/fit'); assert.match(footer(), /←→ Width/);
  assert.match(screen(), /❯ Width +● Fit/);
  assert.doesNotMatch(output.lines[1]!, /❯ Composition/);
  await key(right); path('theme/narrow');
  await key(right); await key(right); path('theme/tight');
  await key(up); await key(left); await key(right); path('theme/tight');
  await key(down); assert.match(screen(), /❯ Theme page/);
  await key(down); await key(down); path('cards/tight');
  await key('d'); path('cards/tight'); assert.match(footer(), /←→ Width/);
  await key('a'); await key('a'); path('cards/fit');
  await key(left); assert.match(screen(), /❯ Cards/);
  await key('w'); assert.match(screen(), /❯ Theme page/);
  await key('d'); await key('d'); path('theme/narrow');
  await resize(38, 16); assert.match(footer(), /←→ Width/);
  await key('w'); path('theme/narrow'); assert.match(footer(), /←→ Sample/);
  await key('d'); path('cards/narrow');
  await key('s'); path('cards/narrow'); assert.match(footer(), /←→ Width/);
  await key('a'); path('cards/fit');
  await key('w'); await key('w'); assert.match(footer(), /↓ Sample/);
  assert.match(output.lines[1]!, /Composition ↓/);
  await key('s'); path('cards/fit'); assert.match(screen(), /❯ Cards/);
});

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

test('gallery frames use the requested production state and only shipped themes, without a TTY', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-gallery-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const themes = join(root, '.logox', 'themes');
  await mkdir(themes, {recursive: true});
  await writeFile(join(themes, 'private.json'), '{"base":"logox-dark","colors":{}}');
  const cli = fileURLToPath(new URL('./ui-cases-terminal.js', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'gallery', ...args], {
    encoding: 'utf8', timeout: 15_000, env: {...process.env, HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root},
  });
  const list = run('--list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^components\/settings\/editing$/m);
  assert.match(list.stdout, /^motion\/activity\/idle$/m);
  const frame = run('components/settings/editing', '--theme', 'antigravity-light', '--frame', '80x24');
  assert.equal(frame.status, 0, frame.stderr);
  assert.match(frame.stdout, /antigravity-light/);
  assert.match(frame.stdout, /Settings[^\n]*Editing/);
  const retro = run('components/settings/editing', '--style', 'retro-modern', '--theme', 'morning', '--frame', '80x24');
  assert.equal(retro.status, 0, retro.stderr);
  assert.match(retro.stdout, /Retro Modern \/ morning/);
  assert.match(retro.stdout, /Settings[^\n]*Editing/);
  const still = run('motion/activity/idle', '--frame', '80x24');
  assert.equal(still.status, 0, still.stderr);
  assert.match(still.stdout, /Idle/);
  assert.match(still.stdout, /Static/);
  for (const args of [['components/settings/unknown'], ['--theme', 'private'], ['--theme', 'LOGOX-DARK'],
    ['--style', 'retro-modern', '--theme', 'logox-dark'], ['--style', 'unknown'],
    ['--bad'], ['--list'], ['timeline', 'extra'], ['--frame', '80x24']]) {
    const result = run(...args, '--frame', '80x24');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
  }
  assert.deepEqual(await readdir(root), ['.logox']);
  assert.deepEqual(await readdir(themes), ['private.json']);
});

test('interactive gallery opens the same address with motion enabled until paused', async t => {
  const {screen, key} = await mount(t, 'gallery', 'motion/activity/idle');
  assert.match(screen(), /Idle/);
  assert.match(screen(), /m (Stop|Pause)/);
  await key('m');
  assert.match(screen(), /Static/);
  assert.match(screen(), /m (Play|Resume)/);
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

test('approval at 38x16 keeps the confirmation and both clickable choices intact', async t => {
  const {output, screen, flush, key} = await mount(t, 'approval');
  await act(async () => output.resize(38, 16));
  await flush();
  assert.match(screen(), /Allow once +y/);
  assert.match(screen(), /Deny and explain… +n/);
  assert.match(screen(), /allow once · Enter Confirm/);
  const y = output.lines.findIndex(line => line.includes('Deny and explain'));
  const x = output.lines[y]!.indexOf('explain');
  await key(`\x1b[<0;${x + 1};${y + 1}M`);
  await key(`\x1b[<0;${x + 1};${y + 1}m`);
  assert.match(screen(), /❯ Deny and explain/);
  await act(async () => output.resize(80, 24));
  await flush();
  assertApproval(screen());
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
  // A card that has just appeared ignores Enter for a moment, so nobody approves by accident.
  const settle = () => act(async () => {await new Promise(done => setTimeout(done, APPROVAL_SETTLE_MS + 10));});
  await submit('3');
  assertApproval(screen());
  await key('\r');
  assert.doesNotMatch(screen(), /Report approved/);
  await settle(); await key('\r');
  assert.match(screen(), /Report approved/);
  await submit('r');
  assertApproval(screen());
  await settle(); await key('\r');
  await submit('1');
  assert.match(screen(), /Read the chart modules/);
  await key('q');
  await act(async () => {input.write('\r');});
  await instance.waitUntilExit();
  assert.equal(input.isRaw, false);
  assert.ok(output.text.includes('\x1b[?1049l'));
});
