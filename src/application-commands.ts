import type {CommandTab, CommandToggle, TabLine, PermissionsPageData} from './runtime/command-surface.js';
import {row, tabContent} from './commands/tab-rows.js';
import type {StatusbarAppearance} from './config/statusbar-preferences.js';
import type {StageStatus} from './runtime/stage-status.js';
import {sessionQuery, type SessionQuery} from './runtime/session-query.js';
import type {CommandContextBuilder} from './commands/command-context.js';
import type {WorkbenchProviders, WorkbenchView} from './commands/workbench-model.js';

export interface QueryPage {readonly workbench?: WorkbenchView; readonly title: string; readonly tabs: readonly CommandTab[]; readonly initialTab: string}

/** A detached page of structured rows. Does not change focus, selection or the current command surface. */
export function queryPage(build: CommandContextBuilder, query: SessionQuery, owner: string): QueryPage | Promise<QueryPage> {
  const command = '/' + query;
  if (sessionQuery(command) !== query) throw new Error('Unknown session query');
  const context = build(owner);
  if ((query === 'workbench' || query === 'workbench team' || query === 'workbench me') && context.workbench) {
    return context.workbench(query !== 'workbench me');
  }
  const page = createCommandTabsFor(command, context);
  if (!page) throw new Error('Unknown session query');
  return page;
}

export interface ApplicationCommandContext {
  readonly session: string;
  readonly pageOwner: string;
  workbench?(team: boolean): Promise<QueryPage>;
  readonly telemetry?: WorkbenchProviders['telemetry'];
  readonly permissions: {
    readonly mode: string;
    readonly description: string;
    readonly color?: string;
    readonly lines: readonly TabLine[];
    readonly modes?: readonly {readonly id: string; readonly description: string}[];
    readonly page?: PermissionsPageData;
    readonly readonly_concurrency: number;
    readonly approvalTokens: number;
  };
  readonly statusbarModules: readonly CommandToggle[];
  readonly statusbarAppearance?: StatusbarAppearance;
  readonly statusbarStatus?: StageStatus;
  readonly statusLines: readonly TabLine[];
  readonly configLines?: readonly TabLine[] | undefined;
  /** The usage section of `/status`: the session total and a hint to `/usage`. */
  readonly usageLines: readonly TabLine[];
  /** The `/usage` page: the Session tab, and the Plan tab only while a subscription provider is in use. */
  readonly usagePage?: {readonly session: readonly TabLine[]; readonly plan?: readonly TabLine[] | undefined} | undefined;
  readonly providersLines: readonly TabLine[];
  readonly commandsLines: readonly TabLine[];
}

/** Tabbed command pages. `/settings` is its own surface (`CommandSurfaces.openSettings`) and opens the statusbar and permissions pages from here. */
export function createCommandTabsFor(
  command: string,
  context: ApplicationCommandContext
): {title: string; tabs: readonly CommandTab[]; initialTab: string} | null {
  const query = sessionQuery(command);
  const normalized = command.trim().toLowerCase();
  if (normalized === '/statusbar') {
    const statusbarTab: CommandTab = {
      id: 'statusbar', title: 'Statusbar', lines: [], toggles: context.statusbarModules,
      statusbar: {appearance: context.statusbarAppearance ?? {style: 'pipes', colorScheme: 'theme'},
        status: context.statusbarStatus ?? {ownerId: context.pageOwner, name: context.pageOwner, state: 'ready'}},
    };
    return {title: 'Statusbar Modules', tabs: [statusbarTab], initialTab: 'statusbar'};
  }

  if (query === 'config') {
    return {
      title: 'Effective Configuration',
      tabs: [{id: 'config', title: 'Config', ...tabContent(context.configLines ?? [])}],
      initialTab: 'config',
    };
  }

  if (normalized === '/permissions') {
    const permissions = context.permissions;
    return {
      title: 'Permissions',
      tabs: [{
        id: 'permissions',
        title: 'Permissions',
        ...(permissions.color ? {color: permissions.color} : {}),
        ...(permissions.page ? {permissions: permissions.page}
          : permissions.modes ? {mode: {current: permissions.mode, options: permissions.modes}} : {}),
        ...tabContent(permissions.lines),
      }],
      initialTab: 'permissions',
    };
  }

  if (query === 'usage') {
    const page = context.usagePage ?? {session: context.usageLines};
    return {
      title: 'Usage',
      tabs: [{id: 'session', title: 'Session', ...tabContent(page.session)},
        ...(page.plan ? [{id: 'plan', title: 'Plan', ...tabContent(page.plan)}] : [])],
      initialTab: 'session',
    };
  }

  if (query === 'status') {
    const config = context.configLines;
    return {
      title: 'Status & Usage',
      tabs: [
        {
          id: 'status',
          title: 'Status',
          ...tabContent(context.statusLines),
        },
        ...(config ? [{
          id: 'config',
          title: 'Config',
          ...tabContent(config),
        }] : []),
        {
          id: 'usage',
          title: 'Usage',
          ...tabContent(context.usageLines),
        },
      ],
      initialTab: 'status',
    };
  }

  if (normalized === '/providers') {
    return {
      title: 'Providers',
      tabs: [{
        id: 'providers',
        title: 'Providers',
        ...tabContent(context.providersLines),
      }],
      initialTab: 'providers',
    };
  }

  if (query === 'help') {
    return {
      title: 'Help & Commands',
      tabs: [{
        id: 'commands',
        title: 'Commands',
        ...tabContent(context.commandsLines),
      }],
      initialTab: 'commands',
    };
  }

  return null;
}
