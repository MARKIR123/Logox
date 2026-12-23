import test from 'node:test';
import assert from 'node:assert/strict';
import {act} from 'react';
import {PassThrough} from 'node:stream';
import {render} from 'ink';
import {ApprovalDock} from '../src/tui/interactions/approval-dock.js';
import type {MouseSubscriber} from '../src/tui/terminal/mouse.js';

type Listener = Parameters<MouseSubscriber>[0];
test('a double click answers one request: the next one in the same place first has to be seen', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  const listeners = new Set<Listener>(), chosen: string[] = [], focused: string[] = [];
  const subscribe: MouseSubscriber = listener => {listeners.add(listener); return () => {listeners.delete(listener);};};
  const dock = (id: string) => <ApprovalDock key={id} layout={{height: 1, hits: [{x: 0, y: 0, width: 20, height: 1, action: 0}], content: null}} x={0} y={0} width={20} focused={false} windowColor="#ffffff"
    subscribeMouse={subscribe} onChoose={() => {chosen.push(id);}} onMove={() => {}} onFocus={() => {focused.push(id);}} onJump={() => {}}/>;
  const press = () => act(async () => {for (const listener of [...listeners]) listener({action: 'press', button: 0, x: 3, y: 0} as Parameters<Listener>[0]);});
  const stdout = Object.assign(new PassThrough(), {columns: 40, rows: 5}) as unknown as NodeJS.WriteStream;
  let app!: ReturnType<typeof render>;
  await act(async () => {app = render(dock('first'), {stdout, patchConsole: false});});
  t.after(() => {app.unmount();});
  t.mock.timers.tick(500); await press();
  assert.deepEqual(chosen, ['first']);
  await act(async () => {app.rerender(dock('second'));});
  t.mock.timers.tick(150); await press();
  assert.deepEqual([chosen, focused], [['first'], ['second']]);
  t.mock.timers.tick(400); await press();
  assert.deepEqual(chosen, ['first', 'second']);
});
