import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {act} from 'react';
import {formatWelcomeBody} from '../src/app/reentry.js';
import {DIRECTOR_ID} from '../src/runtime/director-id.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

class TerminalInput extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(value: boolean): this {
    this.isRaw = value;
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

const CTRL_R = '\x12';
const ENTER = '\r';

async function mountWelcome(body: string, options: {withBrowser?: boolean; reentry?: boolean} = {}) {
  const store = new RuntimeStore();
  const sessionId = 'reentry-ui-session';
  store.system({
    id: 'welcome-1',
    sessionId,
    ownerId: DIRECTOR_ID,
    title: 'Session ' + sessionId,
    text: body,
    time: Date.now(),
    presentation: 'welcome',
    ...(options.reentry ? {reentry: true} : {}),
  });
  const submitted: string[] = [];
  let browserOpened = 0;
  const stdin = new TerminalInput();
  const screen = new TerminalScreen();
  screen.resize(120, 28);
  const instance = renderTerminal(
    <App
      projectRoot={process.cwd()}
      store={store}
      sessionId={sessionId}
      stage
      {...(options.withBrowser ? {openWorkspaceBrowser: async () => {browserOpened++;}} : {})}
      onSubmit={async text => {
        submitted.push(text);
        store.message(sessionId, DIRECTOR_ID, 'user', text, {inputKind: 'human'});
      }}
      onCancel={() => {}}
      onClose={async () => {}}
    />,
    {stdin: stdin as unknown as NodeJS.ReadStream, stdout: screen as unknown as NodeJS.WriteStream},
  );
  const text = () => screen.lines.join('\n');
  const send = async (data: string) => {
    await act(async () => {
      stdin.write(data);
    });
  };
  return {
    text,
    send,
    submitted,
    browserOpened: () => browserOpened,
    cleanup: () => {
      instance.unmount();
      stdin.end();
    },
  };
}

test('returning project welcome renders grounded re-entry evidence, Resume · Ctrl+R pill, and never blocks typing', async () => {
  const now = new Date(2026, 11, 20, 10, 30).getTime();
  const {body} = formatWelcomeBody({
    modelLabel: 'anthropic/claude-opus-5-5',
    now,
    brief: {
      latestSession: {
        id: 'prev-1',
        title: 'Polish studio bridge',
        updated: new Date(2026, 11, 19, 21, 15).getTime(),
        lastRoundTitle: 'Local auth check',
        interruptedTasks: 1,
        pausedTasks: 0,
        heldMessages: 1,
      },
      otherSessions: 2,
      unreadMemories: 1,
      unreadSkills: 0,
      openBulletin: [{id: 'studio', title: 'Studio', open: 'Check reload token'}],
    },
  });

  const ui = await mountWelcome(body, {withBrowser: true, reentry: true});
  try {
    await waitFor(ui.text, out => out.includes('Pick up where you left off') && out.includes('Resume · Ctrl+R'), {
      label: 'returning welcome with Resume pill',
    });
    assert.match(ui.text(), /Polish studio bridge/);
    assert.match(ui.text(), /Local auth check/);
    assert.match(ui.text(), /1 new in \/anamnesis/);

    await ui.send(CTRL_R);
    await waitFor(() => ui.browserOpened(), count => count === 1, {label: 'Ctrl+R opens workspace browser'});

    // Typing immediately hides the Resume pill and submits cleanly on Enter.
    await ui.send('Start a fresh task');
    await waitFor(ui.text, out => out.includes('Start a fresh task') && !out.includes('Resume · Ctrl+R'), {
      label: 'typing hides Resume pill without blocking input',
    });
    await ui.send(ENTER);
    await waitFor(() => ui.submitted.length, count => count === 1, {label: 'Enter submits fresh prompt'});
    assert.deepEqual(ui.submitted, ['Start a fresh task']);
  } finally {
    ui.cleanup();
  }
});

test('first-time project welcome renders /studio, /skills and Echoes guide without Resume pill and accepts input immediately', async () => {
  const {body} = formatWelcomeBody({modelLabel: 'anthropic/claude-opus-5-5'});
  const ui = await mountWelcome(body, {withBrowser: true});
  try {
    await waitFor(ui.text, out => out.includes('/studio') && out.includes('/skills') && out.includes('Alt+F'), {
      label: 'first-time welcome guide',
    });
    assert.doesNotMatch(ui.text(), /Resume · Ctrl\+R/);
    assert.doesNotMatch(ui.text(), /Pick up where you left off/);

    await ui.send('Hello team');
    await ui.send(ENTER);
    await waitFor(() => ui.submitted.length, count => count === 1, {label: 'first-time input submits'});
    assert.deepEqual(ui.submitted, ['Hello team']);
  } finally {
    ui.cleanup();
  }
});
