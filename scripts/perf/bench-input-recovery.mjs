// After building: node scripts/perf/bench-input-recovery.mjs [--inject-stall]
// Independent clock and screen. Only synthetic projects, keys and a local hanging provider.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {Writable} from 'node:stream';
import {createIsolatedEnv, MockInput, populateTimelineStore} from './utils.mjs';
import {TerminalScreen} from '../../dist/tests/terminal-screen.js';

const columns = 120, rows = 36, draft = 'winter73';
const visible = screen => screen.lines.slice(-8).some(line => line.startsWith('❯ ' + draft));

async function observe(fill, stall) {
  const iso = await createIsolatedEnv('logox-input-recovery-');
  const screen = new TerminalScreen();
  screen.resize(columns, rows);
  try {
    const env = {...iso.env};
    delete env.NO_COLOR;
    const child = fork(new URL(import.meta.url), ['--child', iso.project, fill, String(stall)], {env, silent: true});
    const ended = once(child, 'close');
    child.stderr.pipe(process.stderr, {end: false});
    child.stdout.resume();
    let phase = 'startup', start = performance.now(), bytes = 0, clears = 0, paints = 0;
    const timings = {};
    let sent = false, cleared = false;
    function cancelWhenReady() {
      if (sent && cleared && phase === 'dispatch') advance('cancel', '\x1b');
    }
    function advance(next, input) {
      const now = performance.now();
      timings[phase] = Math.round(now - start);
      phase = next; start = now;
      if (input) child.send(input);
    }
    const watchdog = setTimeout(() => {
      console.error(`Timed out during ${phase} (${fill})`);
      child.kill();
    }, 30000);
    try {
      child.on('message', msg => {
        if (msg.output) {
          screen.write(msg.output);
          screen.text = '';
          if (phase === 'echo') {
            bytes += Buffer.byteLength(msg.output);
            if (msg.output.includes('\x1b[1;1H\x1b[J')) clears++;
            if (visible(screen)) advance('dispatch', '\r');
          } else if (phase === 'dispatch' && !visible(screen)) {
            cleared = true;
            cancelWhenReady();
          } else if (phase === 'restore' && visible(screen)) advance('exit', 'close');
        } else if (msg.ready && phase === 'startup') {
          advance('echo', draft);
        } else if (msg.started && phase === 'dispatch') {
          sent = true;
          cancelWhenReady();
        } else if (msg.aborted && phase === 'cancel') {
          advance('restore');
          if (visible(screen)) advance('exit', 'close');
        } else if (msg.painted && phase === 'echo') paints += msg.painted;
      });
      const [code] = await ended;
      assert.equal(code, 0, `child exited during ${phase}`);
      assert.equal(phase, 'exit');
      advance('done');
      if (stall) assert.ok(timings.echo >= stall - 1, 'The parent missed the injected stall');
      console.log(JSON.stringify({fill, stall, ms: timings, bytes, clears, paints}));
    } finally { clearTimeout(watchdog); }
  } finally { screen.destroy(); await iso.cleanup(); }
}

async function render([cwd, fill, stall]) {
  const {createElement} = await import('react');
  const {createTerminalApplication} = await import('../../dist/src/application.js');
  const {loadConfig} = await import('../../dist/src/config/config.js');
  const {applyUiSettings} = await import('../../dist/src/config/ui-settings.js');
  const {setActiveTheme} = await import('../../dist/src/config/theme-palette.js');
  const {canvasBg} = await import('../../dist/src/tui/appearance/colors.js');
  const {ApplicationStage} = await import('../../dist/src/tui/application.js');
  const {renderTerminal} = await import('../../dist/src/tui/terminal/terminal.js');
  const {buildStageRows} = await import('../../dist/src/tui/timeline/stage.js');
  const home = process.env.HOME;
  const config = await loadConfig(cwd, {}, process.env, home, home);
  const provider = {async respond(request, _delta, signal) {
    assert.ok(request.messages.some(m => m.text === draft));
    process.send({started:true});
    await once(signal, 'abort');
    process.send({aborted:true});
    signal.throwIfAborted();
  }};
  const app = await createTerminalApplication({cwd, provider, config, resourceOptions:{home, boundary:home}, authPath:join(home,'.logox','auth.json')});
  const stdin = new MockInput();
  const stdout = new Writable({write(chunk, _enc, done) {
    if (chunk.length) process.send({output:chunk.toString()});
    done();
  }});
  Object.assign(stdout, {isTTY:true, columns, rows, getColorDepth:()=>24, hasColors:()=>true});
  let instance;
  try {
    setActiveTheme('probe');
    applyUiSettings({themeBackgrounds:{probe:fill === 'solid'}, theater:'off'});
    populateTimelineStore(app.store, app.sessionId, 15000, buildStageRows, columns - 4);
    instance = renderTerminal(createElement(ApplicationStage, {application:app}), {
      stdin, stdout, stderr:stdout, interactive:true, alternateScreen:true,
      incrementalRendering:true, maxFps:60, patchConsole:false, exitOnCtrlC:false,
      onHistoryFrame: frame => process.send({painted:frame.paintedRows}),
    });
    await instance.waitUntilRenderFlush();
    assert.equal(Boolean(canvasBg()), fill === 'solid');
    process.send({ready:true});
    for (;;) {
      const [key] = await once(process,'message');
      if (key === 'close') break;
      if (key === draft && Number(stall)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(stall));
      stdin.write(key);
    }
  } finally {
    instance?.unmount(); await instance?.waitUntilExit();
    await app.close(); stdin.destroy(); stdout.destroy();
    process.disconnect();
  }
}

if (process.argv[2] === '--child' && process.send) await render(process.argv.slice(3));
else {
  for (const fill of ['transparent','solid']) await observe(fill,0);
  if (process.argv.includes('--inject-stall')) await observe('solid',350);
}
