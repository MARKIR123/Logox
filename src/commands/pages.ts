/**
 * Tabbed pages, `/settings` and `/ensemble` of one session: the save and action handlers shared by every tabbed page, the
 * environment `/settings` reads and writes, its sub-pages, the ensemble page, and the live refresh of whichever page is
 * open. The slash command behind the open tabbed page (`activeCommandPage`) lives in the shared session state; the page
 * content itself comes from `createCommandTabsFor` and the command-context builder, never from here.
 */
import {join} from 'node:path';
import {z} from 'zod';
import type {ActorCatalog} from '../actors/catalog.js';
import type {ActorServices} from '../actors/services.js';
import {createCommandTabsFor, type ApplicationCommandContext, type QueryPage} from '../application-commands.js';
import type {SessionState} from '../app/state.js';
import type {SessionStatus} from '../app/status.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme, type ThemeFamily} from '../config/theme-palette.js';
import {kernelPreferenceSchema, themeSchema, type Config} from '../config/config.js';
import {effortSchema, StateFile} from '../config/model-preferences.js';
import {settingDefinitions, settingOptions, settingsPages, saveSettings, type SettingsEnv} from '../config/settings-definitions.js';
import type {StatusbarPreferences} from '../config/statusbar-preferences.js';
import {applyThemePreset, applyCursorStyle, DEFAULT_THEME, defaultTheme, loadThemePresets, resolveTheme, themeListing, type CursorStyleName} from '../config/theme-presets.js';
import {applyUiSettings, UiPreferences} from '../config/ui-settings.js';
import {mcpRegistrations, type ProjectExtensions} from '../extensions/runtime.js';
import type {PermissionEngine} from '../permissions/engine.js';
import {permissionDecisionSchema, permissionModeSchema, permissionScopeSchema} from '../permissions/engine.js';
import {validateRuleInput} from '../permissions/rule-input.js';
import type {ModelPool} from '../providers/model-pool.js';
import type {ProviderRegistry} from '../providers/registry.js';
import type {SettingsItem, ThemePageData} from '../runtime/command-surface.js';
import {isDirector} from '../runtime/director-id.js';
import {permissionModes} from '../runtime/permission-mode.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {ToolRegistry} from '../tools/registry.js';
import {buildEnsemble} from './ensemble-model.js';
import {openInEditor} from './editor.js';
import type {ModelSelection} from './model-selection.js';
import {modelsRows} from './models-page.js';
import type {ProvidersPage} from './providers-page.js';
import {shortcutRows} from './shortcuts.js';
import {tabContent} from './tab-rows.js';
import type {CommandSurfaces, PageActions, ThemeActions} from './surfaces.js';

function selectedTheme(ui: UiPreferences, family: ThemeFamily): string {
  const {theme, retroTheme} = ui.get();
  return resolveTheme(family === 'classic' ? theme : retroTheme, family)?.name ?? defaultTheme(family);
}

/**
 * Loads the theme presets and the saved UI preferences (theme, cursor style) once before the first host starts.
 * A `[theme]` table that differs from stock wins over the default theme file; an untouched table lets the shipped default take over.
 */
export async function loadUiPreferences(homeDir: string, config: Config | undefined, interactive = true): Promise<UiPreferences> {
  // Themes are data: shipped JSON plus any `~/.logox/themes/*.json` overlay.
  loadThemePresets(homeDir);
  const ui = new UiPreferences(homeDir);
  const stockTheme = themeSchema.parse({});
  const themeCustomizedInToml = config?.theme
    ? config.theme.user !== stockTheme.user || config.theme.accent !== stockTheme.accent
    : false;
  const saved = await ui.load().catch(() => undefined);
  if (saved && ui.saved) {
    const name = selectedTheme(ui, saved.themeFamily);
    if (name !== activeTheme() || saved.themeFamily !== activeThemeFamily()) applyThemePreset(name, saved.themeFamily);
    if (interactive && process.stdout.isTTY) applyCursorStyle(saved.cursor as CursorStyleName, process.stdout);
  } else if (themeCustomizedInToml && config) {
    if (activeTheme() || palette.user !== config.theme.user || palette.accent !== config.theme.accent) {
      setActiveTheme(undefined);
      applyTheme(config.theme);
    }
  } else if (!activeTheme() || activeThemeFamily() !== 'classic') applyThemePreset(DEFAULT_THEME);
  return ui;
}

export interface PagesDeps {
  session: string; cwd: string; homeDir: string; config: Config; state: SessionState;
  store: RuntimeStore; surfaces: CommandSurfaces; statusbar: StatusbarPreferences; permissions: PermissionEngine; ui: UiPreferences;
  actors: ActorCatalog; actorServices: ActorServices; toolRegistry: ToolRegistry; extensions: ProjectExtensions;
  registry: ProviderRegistry; modelPool: ModelPool;
  modelSelection: Pick<ModelSelection, 'saveEffort' | 'openModels'>;
  providersPage: Pick<ProvidersPage, 'action'>;
  status: Pick<SessionStatus, 'status' | 'actorUsage'>;
  /** The data record the tabbed pages render from. */
  buildContext(): ApplicationCommandContext;
}

export function createPages(deps: PagesDeps) {
  const {session, cwd, homeDir, config, state, store, surfaces, statusbar, permissions, ui, actors, actorServices, toolRegistry, extensions,
    registry, modelPool, modelSelection, providersPage, status, buildContext} = deps;
  const resources = extensions.resources;
  const pageIsOpen = () => {const open = surfaces.getSnapshot(); return open?.kind === 'page' || open?.kind === 'settings' && open.sub !== undefined;};
  const refreshCurrentPage = (workbench?: QueryPage) => {
    if (workbench?.workbench) return surfaces.updateWorkbench(workbench);
    if (!pageIsOpen() || !state.activeCommandPage) return;
    const spec = createCommandTabsFor(state.activeCommandPage, buildContext());
    if (spec) surfaces.updatePage(spec.tabs);
  };
  /** Save and action handlers of the tabbed pages; /settings reuses them for the sub-pages it opens. */
  const pageActions = (closeOnSave: boolean): PageActions => ({
    closeOnSave,
    onSaveToggles: async (tabId, items, appearance) => {
      if (tabId !== 'statusbar') throw new Error('This page does not support configuration');
      await statusbar.save(items.map(({id, enabled}) => ({id, enabled})), appearance);
      refreshCurrentPage();
      return {message: 'Statusbar layout saved.', presentation: 'status'};
    },
    onTabAction: async (tabId, action) => {
      if (action === 'cancel_confirm') return {message: 'Cancelled.', presentation: 'status'};
      if (tabId === 'permissions' && action.startsWith('set_mode:')) {
        // The page edits a draft; only Enter reaches here, and this is the single place the mode is saved.
        const nextMode = permissionModeSchema.parse(action.slice('set_mode:'.length));
        await permissions.setMode(nextMode);
        return {message: 'Permission mode set to ' + nextMode, presentation: 'status', close: true};
      }
      if (tabId === 'permissions' && action.startsWith('delete_rule:')) {
        await permissions.revoke(action.slice('delete_rule:'.length), session);
        return {message: 'Permission rule deleted', presentation: 'status'};
      }
      if (tabId === 'permissions' && action.startsWith('add_rule:')) {
        const input = z.strictObject({scope: permissionScopeSchema, decision: permissionDecisionSchema, tool: z.string(), pattern: z.string()}).parse(JSON.parse(action.slice('add_rule:'.length)));
        const checked = validateRuleInput(input, permissions.userScopeAvailable);
        if (!checked.ok) throw new Error(checked.error);
        await permissions.add(checked.rule, session);
        return {message: 'Permission rule added (' + checked.rule.decision + ' ' + checked.rule.tool + ' · ' + checked.rule.scope + ')', presentation: 'status'};
      }
      if (tabId === 'providers') return providersPage.action(action);
      return {};
    },
  });

  /** Everything /settings reads and writes, wired to the real stores. */
  const settingsEnv: SettingsEnv = {
    ui, statusbar,
    applyCursor: name => applyCursorStyle(name as CursorStyleName, process.stdout),
    userName: () => state.userName,
    saveUserName: async name => {
      try {await ui.saveName(name);}
      catch {throw new Error('Could not save the preferred name; it is unchanged.');}
      return state.userName;
    },
    thinking: () => registry.thinking(),
    saveEffort: effort => modelSelection.saveEffort(effortSchema.parse(effort)),
    permissionMode: () => permissions.mode,
    permissionModes: () => Object.keys(permissionModes),
    savePermissionMode: mode => permissions.setMode(permissionModeSchema.parse(mode)),
    kernel: () => ({cliffCompaction: config.context.cliff_compaction, cacheKeepalive: config.kernel.cache_keepalive, shellAutoBackgroundSeconds: config.kernel.shell_auto_background_seconds, checkAfterMinutes: config.kernel.check_after_minutes, script: config.tools.script}),
    saveKernel: async patch => {
      const cliff = patch.cliffCompaction, script = patch.script;
      const next = {...(patch.cacheKeepalive !== undefined ? {cache_keepalive: patch.cacheKeepalive} : {}),
        ...(patch.shellAutoBackgroundSeconds !== undefined ? {shell_auto_background_seconds: patch.shellAutoBackgroundSeconds} : {}),
        ...(patch.checkAfterMinutes !== undefined ? {check_after_minutes: patch.checkAfterMinutes} : {})};
      await new StateFile(join(homeDir, '.logox', 'kernel-preferences.json'), kernelPreferenceSchema).update(current => ({...current, ...next, ...(cliff !== undefined ? {cliff_compaction: cliff} : {}),
        ...(script !== undefined ? {script} : {}), version: 1 as const}));
      Object.assign(config.kernel, next);
      if (cliff !== undefined) config.context.cliff_compaction = cliff;
      if (script !== undefined) config.tools.script = script;
    },
  };
  const settingsItems = (): SettingsItem[] => settingDefinitions.map(definition => ({
    key: definition.key, label: definition.label, description: definition.description, group: definition.group, kind: definition.kind,
    options: settingOptions(definition, settingsEnv), value: definition.read(settingsEnv),
    ...(definition.labels ? {labels: definition.labels} : {}),
    ...(definition.min !== undefined ? {min: definition.min} : {}), ...(definition.max !== undefined ? {max: definition.max} : {}), ...(definition.step !== undefined ? {step: definition.step} : {}),
    ...(definition.unit ? {unit: definition.unit} : {}), ...(definition.zero ? {zero: definition.zero} : {}),
  }));
  /** The page behind a `Pages` row of /settings; Esc returns to the settings with their drafts. */
  const settingsSubPage = (id: string) => {
    const context = buildContext();
    if (id === 'statusbar' || id === 'providers') {
      state.activeCommandPage = '/' + id;
      const spec = createCommandTabsFor(state.activeCommandPage, context);
      return spec ? {title: id === 'providers' ? 'Providers' : 'Status bar', tabs: spec.tabs, initialTab: spec.initialTab, actions: pageActions(false)} : null;
    }
    if (id === 'permissions') {
      const spec = createCommandTabsFor('/permissions', context);
      state.activeCommandPage = '/permissions';
      return spec ? {title: 'Permissions', tabs: spec.tabs, initialTab: spec.initialTab, actions: pageActions(true)} : null;
    }
    state.activeCommandPage = '';
    if (id === 'models') {
      return {title: 'Models & pricing', initialTab: 'models', actions: {onSaveToggles: () => ({})} as PageActions,
        tabs: [{id: 'models', title: 'Models', ...tabContent(modelsRows(config, registry.names(), modelPool.snapshot(), modelPool.marks))}]};
    }
    if (id === 'shortcuts') {
      return {title: 'Shortcuts', initialTab: 'shortcuts', actions: {onSaveToggles: () => ({})} as PageActions,
        tabs: [{id: 'shortcuts', title: 'Shortcuts', ...tabContent(shortcutRows())}]};
    }
    return null;
  };
  /** /theme reads the theme files again, so a file added or fixed since startup shows up; nothing is saved until a choice. */
  const themePage = (family: ThemeFamily, onSaved?: () => void): {data: ThemePageData; actions: ThemeActions} => {
    loadThemePresets(homeDir);
    return {
      data: {themes: themeListing(family), current: selectedTheme(ui, family), backgrounds: {...ui.get().themeBackgrounds}},
      actions: {
        apply: (name, backgrounds) => {if (backgrounds) applyUiSettings({themeBackgrounds: backgrounds}); applyThemePreset(name, family);},
        save: async (name, backgrounds) => {
          await ui.save({[family === 'classic' ? 'theme' : 'retroTheme']: name, themeBackgrounds: backgrounds});
          applyThemePreset(name, family);
          onSaved?.();
        },
      },
    };
  };
  const openTheme = () => {const {data, actions} = themePage(ui.get().themeFamily); surfaces.openTheme(data, actions);};
  const openSettings = () => {
    // The parent owns a style draft; the child commits only its own colour choice.
    // Keep exact tokens, including a custom TOML palette with no preset name.
    const snapshot = () => ({name: activeTheme(), family: activeThemeFamily(), colors: {...palette}});
    let saved = snapshot(), draft = ui.get().themeFamily;
    const restore = () => {
      if (activeThemeFamily() === saved.family) return;
      setActiveTheme(saved.name, saved.family);
      applyTheme(saved.colors);
    };
    surfaces.openSettings(settingsItems(), settingsPages.map(({id, label, description, group}) => ({id, label, description, ...(group ? {group} : {}), ...(id === 'theme' ? {value: selectedTheme(ui, draft)} : {})})), {
      openTheme: () => themePage(draft, () => {if (draft === saved.family) saved = snapshot();}),
      save: async changes => {
        const outcome = await saveSettings(settingsEnv, changes);
        if (outcome.saved.themeFamily) {
          applyThemePreset(selectedTheme(ui, ui.get().themeFamily), ui.get().themeFamily);
          saved = snapshot();
        }
        return outcome;
      },
      preview: (key, value) => {
        if (key !== 'themeFamily' || (value !== 'classic' && value !== 'retro-modern')) return;
        draft = value;
        const name = selectedTheme(ui, draft);
        if (draft === saved.family) restore(); else applyThemePreset(name, draft);
        return name;
      },
      revert: restore,
      openPage: settingsSubPage,
    });
  };
  /**
   * /ensemble: a snapshot per actor; `m` leaves for the model picker and `e` hands a file to the external editor. `/skills` opens it on the
   * Skills tree of the viewed window (`route: 'skills'`); restoring an archived skill is the one write, and it rebuilds the snapshot.
   */
  const ensembleData = (initial?: string, route?: 'skills') => buildEnsemble({actors: () => actors.list(), cwd, home: homeDir, status: status.status, policy: id => actorServices.policy(id),
    tools: id => toolRegistry.resolveForActor(id, mcpRegistrations(extensions.mcp)), mcp: ownerId => extensions.mcp.folders({sessionId: session, ownerId}),
    skills: actor => resources.skillsFor({actorId: actor.id, skills: actor.skills}),
    archived: actor => resources.archivedFor({actorId: actor.id, skills: actor.skills}), stale: () => resources.curator?.stale() ?? new Set<string>(),
    retired: (scope, name) => resources.curator?.isRetired(scope, name) ?? false,
    snapshot: () => store.getSnapshot(), usage: id => status.actorUsage(id)}, initial, route);
  const openEnsemble = (initial: string, route: 'skills' | undefined, beforeChange: () => Promise<string | undefined>) => {
    const data = ensembleData(initial, route);
    surfaces.openEnsemble(data, {
      model: async id => {
        const reason = await beforeChange();
        if (reason) throw new Error(reason);
        const actor = actors.find(id);
        if (!actor) return;
        if (isDirector(actor.id)) modelSelection.openModels(actor.name);
        else await actorServices.management.openDefaultModel(actor.id, surfaces);
      },
      edit: async path => {
        const reason = await beforeChange();
        return reason ? {ok: false, message: reason} : openInEditor(path);
      },
      // The curator moves the file back, restarts its idle clock, counts the restore and (second time) posts the pin suggestion through `onRestored`.
      restore: async name => {
        const reason = await beforeChange();
        if (reason) return {ok: false, message: reason};
        if (!resources.curator) return {ok: false, message: 'Skill archive is not available.'};
        try {
          // The person's own restore: the one path that also brings back a skill they retired.
          await resources.curator.restore(name, {explicit: true});
          return {ok: true, message: 'Restored skill ' + name, data: ensembleData(initial)};
        } catch (error) {
          return {ok: false, message: 'Could not restore ' + name + ': ' + (error instanceof Error ? error.message : 'failed')};
        }
      },
      // Retire, share and unshare move one skill file (never overwrite, never across roots); the rebuilt data shows it in its new place.
      skill: async action => {
        const reason = await beforeChange();
        if (reason) return {ok: false, message: reason};
        const curator = resources.curator;
        if (!curator) return {ok: false, message: 'Skill archive is not available.'};
        try {
          if (action.kind === 'retire') {
            await curator.retire(action.name, action.path);
            return {ok: true, message: 'Retired skill ' + action.name + '; only a restore here brings it back', data: ensembleData(initial)};
          }
          await curator.move(action.name, action.path, action.kind === 'share' ? 'public' : action.actorId);
          return {ok: true, message: action.kind === 'share' ? 'Shared skill ' + action.name + ' with every actor' : 'Skill ' + action.name + ' is now only ' + (actors.find(action.actorId)?.name ?? action.actorId) + '\'s',
            data: ensembleData(initial)};
        } catch (error) {
          return {ok: false, message: 'Could not ' + action.kind + ' ' + action.name + ': ' + (error instanceof Error ? error.message : 'failed')};
        }
      },
    });
  };
  return {pageActions, openSettings, openTheme, openEnsemble, pageIsOpen, refreshCurrentPage};
}
export type Pages = ReturnType<typeof createPages>;
