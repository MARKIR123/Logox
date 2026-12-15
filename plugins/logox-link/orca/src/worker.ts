import type {OrcaWorkerApi} from 'orca/worker';

export default function activate(orca: OrcaWorkerApi) {
  orca.commands.register('start', async () => {
    const context = await orca.host.call('workspace.readContext', {});
    if (!context?.workspaceId) throw new Error('Select an Orca workspace first.');
    await orca.host.call('terminal.create', {workspaceId: context.workspaceId, title: 'Logox Link', command: 'logox-orca'});
    return 'Opened Logox Link. Use /orca connect <terminal> in the new tab.';
  });
}
