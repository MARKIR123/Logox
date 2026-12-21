export type CommandArgumentKind = 'none' | 'loginProvider' | 'provider' | 'model' | 'text';
export interface CommandDefinition {
  name: string;
  usage: string;
  description: string;
  argument: CommandArgumentKind;
}

export const commandCatalog: readonly CommandDefinition[] = [
  {name: 'help', usage: '/help', description: 'View available commands and keybindings', argument: 'none'},
  {name: 'login', usage: '/login [provider]', description: 'Log in, save provider API keys, and manage custom providers', argument: 'loginProvider'},
  {name: 'providers', usage: '/providers', description: 'Inspect connected providers, models, test latency, and refresh', argument: 'none'},
  {name: 'model', usage: '/model [actor]', description: 'Open model picker grouped by provider (defaults to active window, or specify an actor)', argument: 'model'},
  {name: 'status', usage: '/status', description: 'View model, usage, permissions, and session status', argument: 'none'},
  {name: 'studio', usage: '/studio [close]', description: 'Open a local live view of this session and quote work into your draft', argument: 'none'},
  {name: 'workbench', usage: '/workbench [me|team]', description: 'See growth across the roster or inspect the current actor, assets and evals', argument: 'none'},
  {name: 'usage', usage: '/usage', description: 'Session cost and tokens per actor, model and category, plus plan limits (alias /cost)', argument: 'none'},
  {name: 'statusbar', usage: '/statusbar', description: 'Customize statusbar modules, order, style, and colors', argument: 'none'},
  {name: 'settings', usage: '/settings', description: 'Appearance, splash, conversation, status bar, permissions, models and shortcuts', argument: 'none'},
  {name: 'theme', usage: '/theme', description: 'Pick a colour theme with a live preview and a legibility check', argument: 'none'},
  {name: 'config', usage: '/config', description: 'Inspect effective model and execution configuration (read-only)', argument: 'none'},
  {name: 'cast', usage: '/cast task', description: 'Dispatch task across actor ensemble', argument: 'text'},
  {name: 'fold', usage: '/fold keep|restore [actor]', description: 'After a harvest compacted a context: keep the full one before it is applied, or restore it after', argument: 'text'},
  {name: 'compact', usage: '/compact', description: 'Compact current role context while preserving ledgers', argument: 'none'},
  {name: 'new', usage: '/new', description: 'Create and switch to a new session', argument: 'none'},
  {name: 'rename', usage: '/rename [new title]', description: 'Rename the current session', argument: 'none'},
  {name: 'resume', usage: '/resume [session-id]', description: 'Select or resume a session from history', argument: 'none'},
  {name: 'clear', usage: '/clear', description: 'Clear conversation screen while preserving model context and files', argument: 'none'},
  {name: 'rewind', usage: '/rewind', description: 'Select turn to rewind conversation and file edits', argument: 'none'},
  {name: 'undo', usage: '/undo', description: 'Undo file changes made in the latest turn', argument: 'none'},
  {name: 'permissions', usage: '/permissions', description: 'Open permissions page to view and toggle mode or manage rules', argument: 'none'},
  {name: 'reload', usage: '/reload', description: 'Reload resources or apply a new build (may reset the prompt cache)', argument: 'none'},
  {name: 'skills', usage: '/skills', description: 'Browse skills as a tree (stale, pinned and archived ones marked; restore with r)', argument: 'none'},
  {name: 'ensemble', usage: '/ensemble', description: 'One tab per actor: model, context, tools, skills, session figures and prompts', argument: 'none'},
  {name: 'team', usage: '/team [show|hide|toggle]', description: 'Team stage sidebar: the task graph one act at a time with the team replayed on stage; click the act header for the programme', argument: 'none'},
  {name: 'sidebar', usage: '/sidebar [team|plan|changes|usage] [show|hide|toggle]', description: 'Sidebar tabs: the team stage, the plan, files changed in this session, tokens and cost per actor; without a tab it only shows or hides the sidebar', argument: 'none'},
  {name: 'jobs', usage: '/jobs', description: 'Background Shell jobs: run time, last output, full log, stop (the footer ⧗ pill opens it)', argument: 'none'},
  {name: 'notices', usage: '/notices', description: 'Persistent footer notices: open approvals and questions first, then results kept until dismissed', argument: 'none'},
  {name: 'anamnesis', usage: '/anamnesis [recap|dream]', description: 'Recap and memory: review learned memories and skills, run recap or dream, choose the model', argument: 'none'},
  {name: 'name', usage: '/name [new name | --reset]', description: 'Show, set or clear the name Logox calls you', argument: 'text'},
  {name: 'doctor', usage: '/doctor', description: 'Check the environment: fonts, browser, ripgrep, credentials and actor profiles', argument: 'none'},
  {name: 'setup', usage: '/setup', description: 'Re-run initial setup guide (connect providers and enable models)', argument: 'none'},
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
