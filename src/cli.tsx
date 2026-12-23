#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {loadTerminalExtensions} from './terminal-extensions.js';
import {enableCompileCache} from 'node:module';
import {guardTerminalHandoff, leaveTerminal, readBuild, receiveTarget, replaceTerminal, runTerminal, type ResumeTarget} from './terminal-launch.js';
import {parseArgs} from 'node:util';
import {setUiNodeEnv} from './project-env.js';
import {HEADLESS_HELP, isHeadlessArgv} from './headless-cli.js';

try {enableCompileCache?.();} catch {}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {version?: string};
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function main(): Promise<void> {
  // Project .env settings must not select user extensions or the external terminal.
  const env = {...process.env}, home = homedir();
  try {
    process.loadEnvFile?.();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (isHeadlessArgv(process.argv.slice(2))) {
    const {runHeadless} = await import('./headless.js');
    const code = await runHeadless(process.argv.slice(2), {cwd: process.cwd(), env: process.env, signals: process,
      stdout: text => {process.stdout.write(text);}, stderr: text => {process.stderr.write(text);},
      stdin: async () => {const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks).toString('utf8');}});
    // Leftover handles (extension processes, sockets) must not keep a finished unattended run alive; flush both streams, then leave.
    process.stderr.write('', () => process.stdout.write('', () => process.exit(code)));
    return;
  }
  const {values} = parseArgs({options: {
    demo: {type: 'boolean'}, help: {type: 'boolean'}, version: {type: 'boolean', short: 'v'}, session: {type: 'string'}, resume: {type: 'boolean'},
    model: {type: 'string'}, provider: {type: 'string'}, 'base-url': {type: 'string'}, 'check-config': {type: 'boolean'},
    'check-provider': {type: 'boolean'}, 'list-providers': {type: 'boolean'}, 'list-models': {type: 'boolean'}, 'auth-file': {type: 'string'},
    'install-profiles': {type: 'boolean'}, doctor: {type: 'boolean'}, 'no-extensions': {type: 'boolean'},
  }});

  if (values.version) {
    process.stdout.write(readPackageVersion() + '\n');
    return;
  }

  if (values.doctor) {
    const {runDoctorChecks, formatDoctorReport} = await import('./doctor.js');
    const report = await runDoctorChecks();
    process.stdout.write(formatDoctorReport(report));
    if (!report.allPassed) process.exitCode = 1;
    return;
  }
  if (values['install-profiles']) {
    const {seedActorProfiles} = await import('./actors/profiles.js');
    const installed = await seedActorProfiles();
    process.stdout.write((installed.length ? 'Installed actor profiles: ' + installed.join(', ') : 'Actor profiles are already installed.') + '\n');
    return;
  }
  if (values.help) {
    process.stdout.write(
      'LOGOX — Terminal AI Subagent Ensemble\n\n' +
      'Usage:\n' +
      '  logox [options]\n\n' +
      'Options:\n' +
      '  --demo                         Run interactive offline ensemble demo\n' +
      '  --no-extensions                Skip user terminal extensions\n' +
      '  --doctor                       Diagnose environment, fonts, and credential readiness\n' +
      '  --model <name>                 Specify active model (e.g. deepseek-chat, gpt-4o)\n' +
      '  --provider <name>              Specify provider preset or custom provider name\n' +
      '  --base-url <url>               Override provider API endpoint URL\n' +
      '  --session <id>                 Open or resume a specific session\n' +
      '  --resume                       Resume the most recent session\n' +
      '  --check-config                 Inspect current configuration without exposing secrets\n' +
      '  --check-provider               Send a live verification request to active provider\n' +
      '  --list-providers               List all available providers\n' +
      '  --list-models                  List available models from active provider\n' +
      '  --auth-file <path>             Specify custom read-only credentials file\n' +
      '  --install-profiles             Install default actor profiles into ~/.logox/actors/\n' +
      '  -v, --version                  Show version number\n' +
      '  --help                         Show this help message\n\n' +
      'Headless run (no TUI; exit 0 completed, 1 failed, 2 timeout or interrupted, 3 setup error):\n' +
      '  logox -p "<task>" [--output json] [--permission-mode auto] [--timeout <minutes>] [--verbose]\n' +
      HEADLESS_HELP
    );
    return;
  }
  const overrides: Record<string, unknown> = {provider: {
    ...(values.model ? {model: values.model} : {}),
    ...(values.provider ? {name: values.provider} : {}),
    ...(values['base-url'] ? {base_url: values['base-url']} : {}),
    ...(values['auth-file'] ? {auth_file: values['auth-file']} : {}),
  }};
  if (values['check-config'] || values['check-provider'] || values['list-providers'] || values['list-models']) {
    const [{loadConfig}, {ProviderRegistry}] = await Promise.all([
      import('./config/config.js'),
      import('./providers/registry.js'),
    ]);
    const registry = new ProviderRegistry(await loadConfig(process.cwd(), overrides));
    try {
      await registry.syncCustom().catch(() => {});
      if (values['list-providers']) {
        const providers = registry.names();
        process.stdout.write(providers.join('\n') + '\n');
        const templates = registry.templateNames().filter(name => !providers.includes(name));
        if (templates.length) process.stdout.write('\nTemplates (add with /login):\n' + templates.map(name => '  ' + name).join('\n') + '\n');
      }
      if (values['check-config']) {
        const settings = await registry.settings(false);
        process.stdout.write(JSON.stringify({...registry.selection(), credentialConfigured: !!settings.key}, null, 2) + '\n');
      }
      if (values['list-models']) process.stdout.write((await registry.models()).join('\n') + '\n');
      if (values['check-provider']) process.stdout.write(JSON.stringify({...registry.selection(), ...await registry.check()}, null, 2) + '\n');
    } finally {await registry.close();}
    return;
  }
  if (!process.stdout.isTTY || !process.stdin.isTTY) throw new Error('Interactive terminal required. Please run Logox inside Windows Terminal, iTerm2, Alacritty, or Ghostty.');
  if (values.session !== undefined && !values.session.trim()) throw new Error('--session requires a valid session ID');
  const interactive = !values.demo;
  if (interactive && !(process.send && process.env.LOGOX_TERMINAL_CHILD === '1')) {
    process.exitCode = await runTerminal(new URL(import.meta.url), process.argv.slice(2), 'logox', env);
    return;
  }
  const prior = interactive ? await receiveTarget<ResumeTarget>() : undefined;
  delete env.LOGOX_TERMINAL_CHILD;
  const selected = prior?.sessionId ?? values.session;
  // No JSX or static React imports here: mixed builds leave the TUI without stdin.
  setUiNodeEnv();
  const [{default: React}, {loadConfig}, {renderTerminal}, {win32InputModeWanted}] = await Promise.all([
    import('react'),
    import('./config/config.js'),
    import('./tui/terminal/terminal.js'),
    import('./tui/terminal/win32-input.js'),
  ]);
  const [demo, loadedConfig] = await Promise.all([
    values.demo ? import('./demo.js').then(({createDemo}) => createDemo(values.session?.trim() ?? 'demo', process.cwd())) : Promise.resolve(undefined),
    loadConfig(prior?.projectRoot ?? process.cwd(), overrides),
  ]);
  if (demo) {
    const {loadUiPreferences} = await import('./commands/pages.js');
    await Promise.all([demo.ready, loadUiPreferences(home, loadedConfig)]);
  }
  const [native, uiModules] = await Promise.all([
    demo ? Promise.resolve(undefined) : import('./application.js').then(({createTerminalApplication}) => createTerminalApplication({cwd: prior?.projectRoot ?? process.cwd(), config: loadedConfig, anamnesis: {recall: true},
      ...(selected ? {sessionId: selected} : {}), ...(values.resume ? {resume: true} : {})})),
    demo ? import('./tui/app.js') : import('./tui/application.js'),
  ]);
  const extensions = native && !values['no-extensions']
    ? await loadTerminalExtensions(native, home, native.activeSession().projectRoot, env, prior?.extensions) : undefined;
  const application = extensions?.application ?? native;
  const runtime = demo ?? application!;
  const interrupts = new Set<() => void>();
  const registerInterrupt = (handler: () => void) => {interrupts.add(handler); return () => {interrupts.delete(handler);};};
  const {App} = demo ? (uiModules as typeof import('./tui/app.js')) : {App: undefined!};
  const {ApplicationStage, withBuildReload} = uiModules as typeof import('./tui/application.js');
  let next: ResumeTarget | undefined;
  const terminal = interactive ? withBuildReload(application!, extensions?.version ?? readBuild, () => {
    next = {projectRoot: application!.activeSession().projectRoot, sessionId: application!.sessionId, ...(extensions ? {extensions: extensions.snapshot()} : {})};
    guardTerminalHandoff();
    instance.unmount();
  }, readBuild) : application;
  if (prior) application!.activeSession().systemNotice('New build loaded. Session restored. Prompt cache may be cold.', 'command_result');
  const {createElement} = React; // the CommonJS default export: a bundled dynamic import exposes no named exports
  // A further interrupt during shutdown cannot await the same stuck runtime.close().
  const onForceExit = () => {
    try {instance.unmount();} finally {leaveTerminal(); process.exit(130);}
  };
  const instance = renderTerminal(demo ? createElement(App, {projectRoot: process.cwd(), store: demo.store, sessionId: values.session ?? 'demo', demoScene: true, scenario: demo.scenario,
    onSubmit: demo.submit, onDraft: demo.noteDraft, onCancel: demo.cancel, onClose: demo.close, registerInterrupt, onForceExit}) : createElement(ApplicationStage, {application: terminal!, registerInterrupt, onForceExit}), {
    ...(interactive && process.platform === 'win32' ? {handoff: {incoming: !!prior, outgoing: () => !!next}} : {}),
    motion: () => application?.statusbar.getSnapshot().motion !== false,
    alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false,
    // Shift+Enter needs a terminal that reports modifiers on Enter: the kitty protocol where the terminal answers its query, win32 input records on Windows (`useTerminalInput`).
    ...(win32InputModeWanted() ? {} : {kittyKeyboard: {mode: 'auto' as const, flags: ['disambiguateEscapeCodes' as const]}}),
  });
  const stop = () => {void runtime.close().finally(() => instance.unmount());};
  const interrupt = () => {for (const handler of interrupts) handler();};
  process.once('SIGTERM', stop);
  process.on('SIGINT', interrupt);
  // Leaves the alternate screen before reporting, so a fatal error or a silently drained event loop is visible instead of vanishing with the UI.
  let finished = false;
  const fatal = (reason: string, leaving = false) => () => {
    try {instance.unmount();} catch {/* the screen is being torn down anyway */}
    if (leaving) leaveTerminal();
    process.stderr.write(`[Logox] ${reason}
`); process.exitCode = 1;
  };
  const onBeforeExit = () => {if (!finished) fatal('Terminal input ended unexpectedly; exiting.')();};
  const onUncaught = (error: unknown) => {fatal(`Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, true)(); process.exit(1);};
  process.once('beforeExit', onBeforeExit);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUncaught);
  try {await instance.waitUntilExit();}
  finally {
    finished = true;
    for (const [name, handler] of [['beforeExit', onBeforeExit], ['uncaughtException', onUncaught], ['unhandledRejection', onUncaught]] as const) process.removeListener(name, handler as () => void);
    process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', interrupt); await runtime.close();
  }
  if (next && !process.exitCode) replaceTerminal(next);
}
await main().catch(error => {process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n'); process.exitCode = 1;});
