import {assert, mockHost, mountWorker, test} from 'orca/testing';
import * as main from './worker';

test('opens a new terminal using only the fixed command', async () => {
  const calls: unknown[] = [];
  const host = mockHost({results: {
    'workspace.readContext': {workspaceId: 'test', branch: 'main', displayName: 'Fixture', terminals: []},
    'terminal.create': (input: unknown) => {calls.push(input); return {terminalId: 'new'};},
  }});
  const worker = await mountWorker(main, {host});
  await worker.command('start', {command: 'ignored'});
  assert.deepEqual(calls, [{workspaceId: 'test', title: 'Logox Link', command: 'logox-orca'}]);
  await worker.deactivate();
});
