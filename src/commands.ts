export type CommandArgumentKind = 'none' | 'loginProvider' | 'provider' | 'model' | 'text';
export interface CommandDefinition {
  name: string;
  usage: string;
  description: string;
  argument: CommandArgumentKind;
}

export const commandCatalog: readonly CommandDefinition[] = [
  {name: 'help', usage: '/help', description: 'View available commands and keybindings', argument: 'none'},
  {name: 'login', usage: '/login [provider]', description: 'Sign in, save API keys and manage custom providers', argument: 'loginProvider'},
  {name: 'providers', usage: '/providers', description: 'Connected providers: models, latency test, refresh', argument: 'none'},
  {name: 'model', usage: '/model [actor]', description: 'Choose the model of this window, or of a named actor', argument: 'model'},
  {name: 'status', usage: '/status', description: 'View model, usage, permissions, and session status', argument: 'none'},
  {name: 'studio', usage: '/studio [close]', description: 'Live view of this session in a browser; quote from it', argument: 'none'},
  {name: 'workbench', usage: '/workbench [me|team]', description: 'How the team grows: actors, assets and evals', argument: 'none'},
  {name: 'usage', usage: '/usage', description: 'Tokens and cost per actor and model, and plan limits', argument: 'none'},
  {name: 'statusbar', usage: '/statusbar', description: 'Customize statusbar modules, order, style, and colors', argument: 'none'},
  {name: 'settings', usage: '/settings', description: 'Appearance, conversation, permissions, models and more', argument: 'none'},
  {name: 'gallery', usage: '/gallery [address]', description: 'The design system, e.g. /gallery components/cards/edit', argument: 'text'},
  {name: 'critters', usage: '/critters', description: 'Show or hide the critters on the composer', argument: 'none'},
  {name: 'theme', usage: '/theme', description: 'Pick a colour theme with a live preview', argument: 'none'},
  {name: 'config', usage: '/config', description: 'Show the effective configuration (read-only)', argument: 'none'},
  {name: 'cast', usage: '/cast task', description: 'Dispatch task across actor ensemble', argument: 'text'},
  {name: 'fold', usage: '/fold keep|restore [actor]', description: 'Keep or restore the full context around a harvest', argument: 'text'},
  {name: 'compact', usage: '/compact', description: 'Compact current role context while preserving ledgers', argument: 'none'},
  {name: 'new', usage: '/new', description: 'Create and switch to a new session', argument: 'none'},
  {name: 'rename', usage: '/rename [new title]', description: 'Rename the current session', argument: 'none'},
  {name: 'resume', usage: '/resume [session-id]', description: 'Select or resume a session from history', argument: 'none'},
  {name: 'clear', usage: '/clear', description: 'Clear the screen; the model keeps its context', argument: 'none'},
  {name: 'rewind', usage: '/rewind', description: 'Select turn to rewind conversation and file edits', argument: 'none'},
  {name: 'undo', usage: '/undo', description: 'Undo file changes made in the latest turn', argument: 'none'},
  {name: 'permissions', usage: '/permissions', description: 'When tool calls ask you: mode and saved rules', argument: 'none'},
  {name: 'reload', usage: '/reload', description: 'Reload resources or a new build (may reset the cache)', argument: 'none'},
  {name: 'skills', usage: '/skills', description: 'Browse skills as a tree; restore archived ones with r', argument: 'none'},
  {name: 'ensemble', usage: '/ensemble', description: 'Each actor: model, context, tools, skills and prompts', argument: 'none'},
  {name: 'team', usage: '/team [show|hide|toggle]', description: 'The team at work, as a stage in the sidebar', argument: 'none'},
  {name: 'sidebar', usage: '/sidebar [team|plan|changes|usage] [show|hide|toggle]', description: 'Sidebar tabs: team, plan, changed files and usage', argument: 'none'},
  {name: 'jobs', usage: '/jobs', description: 'Background Shell jobs: output, full log, stop', argument: 'none'},
  {name: 'notices', usage: '/notices', description: 'Open approvals and questions, then kept results', argument: 'none'},
  {name: 'anamnesis', usage: '/anamnesis [recap|dream]', description: 'Recap and memory: review what was learned, or run it', argument: 'none'},
  {name: 'name', usage: '/name [new name | --reset]', description: 'Show, set or clear the name Logox calls you', argument: 'text'},
  {name: 'doctor', usage: '/doctor', description: 'Check fonts, browser, ripgrep, credentials and actors', argument: 'none'},
  {name: 'setup', usage: '/setup', description: 'Run the first setup again (providers and models)', argument: 'none'},
] as const;

/** Public names only; TUI does not read auth or make remote requests during typing. */
export interface CommandContext {
  readonly providers: readonly string[];
  readonly loginProviders: readonly string[];
  readonly models: readonly string[];
  readonly actors?: readonly string[];
  readonly actorDetails?: readonly {id: string; name: string; title: string}[];
  readonly terminalCommands?: readonly CommandDefinition[];
  readonly customCommands?: readonly {name: string; description: string}[];
}
export const emptyCommandContext: CommandContext = {providers: [], loginProviders: [], models: []};
export function commandHelp(): string {
  return commandCatalog.map(command => command.usage + ': ' + command.description).join('\n');
}
