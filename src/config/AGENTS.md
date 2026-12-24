# Module: Configuration & Persistence (`src/config/`)

## 1. Scope
- **Owns**: The config schema and cascade (`config.ts:loadConfig()`), `modelSettings()` (thinking protocol and level inference), provider templates (`presets`, with `templateNames()`, `accountTemplateNames()` and `providerFamily()`), saved model preferences and atomic `StateFile<T>` (`model-preferences.ts`), model variant grouping (`model-grouping.ts`), statusbar and onboarding preferences, UI presentation preferences (`ui-settings.ts`) and the `/settings` row definitions (`settings-definitions.ts`; the Theme row is a page row that opens `/theme`), the theme legibility checks (`theme-legibility.ts`), and the theme registry (shipped `themes/*.json` plus `~/.logox/themes/*.json`).
- **Does not own**: HTTP transport, model discovery and wire formats ([`src/providers/AGENTS.md`](../providers/AGENTS.md)); the lock and atomic-replace primitives (`src/store/file-lock.ts`, `src/store/replace-file.ts`, see [`src/runtime/AGENTS.md`](../runtime/AGENTS.md)); picker and settings panels (`src/tui/`); actor colors and models ([`src/actors/AGENTS.md`](../actors/AGENTS.md)).
- **Design rationale**: [docs/USAGE.md](../../docs/USAGE.md) (load order, keys); [docs/COLORS.md](../../docs/COLORS.md) (theme files and tokens); [docs/modules/task-models.md](../../docs/modules/task-models.md) (model selection).

## 2. Start Here
Workspace registration checks `project-data.ts:isWorkspacePath()` before resolving the directory. On Windows include the drive or network share.

| If you need to... | Start at | Then check |
|---|---|---|
| Resolve project identity and allocate a collision-safe workspace folder | `project-data.ts:canonicalPath()`, `project-data.ts:workspaceKeyFor()` | Pass `project-data.ts:workspaceDataDir()` through the host and config. See `tests/workspace-key.test.ts`. |
| Configure workspace capacity | `config.ts:schema` | The strict workspace table sets maxActiveHosts (1–8, default 4) and idleEvictMs (at least 60000, default 600000). See `tests/shared-services.test.ts`. |
| Follow the cascade or a TOML error | `config.ts:loadConfig()` | `config.ts:merge()`, `config.example.toml` |
| Add or change a config key | `config.ts:schema` | `config.example.toml`, `docs/USAGE.md` |
| Resolve a thinking protocol or effort levels | `config.ts:modelSettings()` | `model-preferences.ts:isOpenAiReasoningModel()`, `model-grouping.ts:detectEffortLevels()` |
| Declare which built-in model catalog a gateway mirrors | `config.ts:catalogSchema` (`[catalogs.<provider>]`) | `src/providers/model-table.ts:ModelTable.resolve()` (the hidden `antigravity` preset needs no entry: `src/providers/model-table.ts:DEFAULT_MIRRORS`), [docs/modules/model-table.md](../../docs/modules/model-table.md) |
| Per-model user profile aliases and parameter overrides (`~/.logox/model-overrides.json`, live from `/model` `Ctrl+E` or `/model config`) | `model-overrides.ts:ModelOverrideStore` | `model-overrides.ts:parseTokenCount()`, `config.ts:loadConfig()`, `src/providers/registry.ts:ProviderRegistry.applyModelOverride()`, `src/commands/model-config.ts:openModelConfig()` |
| Provider templates (`presets`: official endpoint, protocol, optional `account` / `accountSibling` / `family`; not providers until saved) | `config.ts:presets` | `src/providers/registry.ts:ProviderRegistry.templateNames()`, `src/providers/registry.ts:ProviderRegistry.names()` (the providers) |
| Saved model/effort selection | `model-preferences.ts:preferenceSchema` | `model-preferences.ts:StateFile`, `src/store/file-lock.ts:withFileLock()` |
| Collapse model variants in the picker | `model-grouping.ts:groupModelsForProvider()` | `model-grouping.ts:groupModelFamilies()` |
| Statusbar modules, styles, palettes and generic or brand model marks | `statusbar-preferences.ts:StatusbarPreferences` | `statusbar-palettes.json`, `~/.logox/statusbar.json` (`critters` is also enabled for prior layouts; the account widget opens the private selector; `tests/account-panel.test.tsx`) |
| Theme scope | `config.ts:loadConfig()` ignores project themes | User settings only. Opening a session must not reset the palette or label (`tests/workspace-isolation.test.ts`). |
| Style and palettes | `theme-palette.ts:activeThemeFamily()`, `ui-settings.ts:uiPreferencesSchema` | New homes start in Retro Modern. A saved style wins; a palette in `theme` without a style belongs to Classic, which keeps user files. Retro Modern keeps `retroTheme` and a separate `themes/retro-modern/*.json` registry. `src/commands/pages.ts:loadUiPreferences()` selects by family, never by palette name. |
| Theme files, `base` chains, user overrides | `theme-presets.ts:loadThemePresets()` | `theme-palette.ts:resolveThemeColors()`, `themes/logox-dark.json` |
| The `/theme` list (shipped first, then user, unavailable files with their reason) | `theme-presets.ts:themeListing()` | `theme-presets.ts:themeIssues()`, `src/tui/panels/theme-layout.ts:themeLayout` |
| Contrast ratios and confusable colours of a theme | `theme-legibility.ts:legibilityReport()` | `theme-legibility.ts:contrastRatio()`, `theme-legibility.ts:confusablePairs()` |
| Add or change a `/settings` row (label, description, group, kind, options, default, persistence) | `settings-definitions.ts:settingDefinitions` | `settings-definitions.ts:settingsPages` (linked pages, including Providers), `ui-settings.ts:UiPreferences`, `tests/settings-definitions.test.ts` |
| Presentation preferences read by renderers (tool tint, per-theme background overrides, thinking display, diff layout, tool output (`concise`/`verbose`), splash, animated cursor, enter key, notify) | `ui-settings.ts:uiSettings()` | `ui-settings.ts:applyUiSettings`, `~/.logox/ui-preferences.json` |
| Shared display name | `ui-settings.ts:UiPreferences.saveName()` | Each session copies the initial name and follows `ui-settings.ts:UiPreferences.onUserName()` until close. |
| Preferred user name (`/name`, first setup, start page greeting, live timeline label) | `user-profile.ts:sanitizeUserName()` | `user-profile.ts:saveUserName()`, `src/context/environment.ts:formatEnvironment()` |
| First-run onboarding flag | `onboarding-preferences.ts:shouldOfferOnboarding()` | `~/.logox/` onboarding file; the pages are `src/providers/first-run.ts:runFirstRun` |

## 3. Common Changes
### Add a config key
1. Add the field with `.default()` to the matching object in `config.ts:schema` (or a shared schema such as `contextPolicySchema`). Also update the `.default({...})` literal of the enclosing object, which must list the same defaults.
2. If it is a new string-typed key that must stay a string when set through `LOGOX__*`, add it to the allow-list in `loadConfig()` (numbers and booleans are coerced by regex).
3. Add it to `config.example.toml` (commented when optional) and describe it in `docs/USAGE.md`.
4. Read it from the validated `Config` at the call site, for example `src/application.ts`; never read TOML directly.
- Tests: `tests/config.test.ts` (cascade and rejection cases).

### Add a theme color token
1. Add the key to `theme-palette.ts:themeColorKeys`. A baseline value is mandatory: add it to `themes/logox-dark.json` (hex, or `$token` for an alias); module load throws on a missing or unknown key.
2. Use it through `palette.<key>` from `theme-palette.ts`; never write a color literal in UI code.
3. Other shipped themes inherit via `base`; override in `themes/*.json` only when the baseline does not suit them. List the token in `docs/COLORS.md`.
- Tests: `tests/theme-colors.test.ts`, `tests/theme-presets.test.ts`, `tests/color-literals.test.ts`.

### Add a shipped theme
1. Model `themes/<name>.json` on `themes/tokyo-night.json`: choose a `base` and override semantic `colors`. `themes/logox-dark.json` is the root. Let `theme-presets.ts:loadThemePresets()` and `theme-palette.ts:resolveThemeColors()` resolve inheritance. Do not branch on a preset name in a renderer.
2. Update the shipped-theme count assertions and list in `tests/theme-presets.test.ts` (it expects exactly the shipped set). Build copies `themes/*.json` to `dist`. Check the new theme on `/theme` (the legibility block) and add its row to the table in `docs/COLORS.md`.
- Tests: `tests/theme-presets.test.ts`.

### Add a `/settings` row
Mention prompt-cache impact when a setting changes the tool list, as for Script in `settings-definitions.ts`.
1. Add the value to `ui-settings.ts:uiPreferencesSchema` (with `.default()`, and to `UiSettings` / `defaultUiSettings` when a renderer reads it live), or pick the store that already owns it (statusbar, user profile, model preference, permissions).
2. Add a `SettingDefinition` to `settings-definitions.ts:settingDefinitions`: `key`, `label`, one-sentence `description`, `group`, `kind`, `options` (and `labels`), `default`, and `read`/`write` hooks; a value that should preview live also sets `preview`/`revert`.
3. Read it where it takes effect (`uiSettings()` in a renderer, or the owning store); document it in `docs/USAGE.md`.
- Tests: `tests/settings-definitions.test.ts` iterates every definition (group, description, default, options, a write that reads back and survives a reload), `tests/settings-behaviours.test.ts` for the behaviour.

### Add a persisted preference file
1. Define a strict Zod schema with a `version` literal and wrap the path in `StateFile` (see `model-preferences.ts:preferenceSchema`). Use `update()` for read-modify-write.
2. Resolve the path from an injectable `home`, never `homedir()` inside the write path, so tests stay isolated.
- Tests: `tests/state-file-lock.test.ts`, `tests/fresh-directory-models.test.ts`.

## 4. Hard Boundaries

- **Web search backend policy**: `config.ts:DEFAULT_WEB_CONFIG` enables keyless fallback by default. A forced `web.backend` only tries that backend. Exa credentials are read from the environment variable named by `web.exa_key_env`. Enforced by `tests/web-tools.test.ts`.
- **`cache_retention` resolves model > provider > named provider** like `prompt_cache_key` (`config.ts:modelSettings()` -> `ModelSettings.cacheRetention`); unset stays unset so providers can tell an explicit choice from a default. `cache_ttl_seconds` (`ModelSettings.cacheTtlMs`) follows the same cascade and only matters to non-Anthropic protocols (`src/providers/cache.ts:cacheLifetimeMs()`). Actor profiles reject unknown context fields. `[kernel] cache_keepalive` (default true) switches cache keep-alive for pending peer, question and permission waits. Saved preferences must match the current schema. `[kernel] shell_auto_background_seconds` (default 120, 0 never) is how long a foreground `Shell` command runs before it moves to the background (`src/tools/AGENTS.md`); `[kernel] check_after_minutes` (default 20, 0 never; kept in `[kernel]` because there is no `[ensemble]` table and it is a runtime switch like the others) is the work time after which the Director is asked to look at a companion that seems stuck (`src/actors/prosoche.ts`, `src/actors/AGENTS.md`); all three, and `[tools] script` (the opt-in Script tool, read live by `src/tools/registry.ts:ToolRegistry` so a switch applies from the next request), can be changed from `/settings` (Runtime group), which saves them to `~/.logox/kernel-preferences.json` (`config.ts:kernelPreferenceSchema`), read by `loadConfig()` after the TOML files and before environment variables and overrides, and applied to the running `config.kernel`. Enforced by `tests/provider-cache-retention.test.ts`, `tests/cache-keepalive-budget.test.ts`, `tests/settings-definitions.test.ts`, `tests/prosoche.test.ts`.
- **`model_kinds` routes a model to another protocol inside one provider** (`config.ts:modelSettings()`, patterns via `config.ts:matchesModelPattern()`): lookup is `[provider]`, then `[providers.<name>]`, then the preset (only when `base_url` is the preset's own); explicit `[provider] kind` disables routing. `ModelSettings.kind` is the model's kind, `providerKind` the provider's. Enforced by `tests/provider-model-kinds.test.ts`.
- **Cascade order** is `~/.logox/config.toml`, then ancestor `.logox/config.toml` files (far to near, home excluded, each physical file loaded once), then saved custom provider records (`~/.logox/custom-providers.json`, so custom endpoints validate before the saved selection is read), then the saved model preference and per-model overrides (`~/.logox/model-overrides.json`), then `LOGOX__*`, then CLI overrides. Enforced by `tests/config.test.ts`, `tests/model-preferences-usage.test.ts`, `tests/model-overrides.test.ts`.
- **Switching provider drops the old endpoint, model and credentials** and keeps only `temperature`, `max_tokens`, `timeout`, `thinking_effort`. Enforced by `tests/config.test.ts`.
- **Config never stores keys**: `api_key`, prototype keys and credentialed URLs are rejected. Enforced by `tests/config.test.ts`.
- **Only `~/.logox/` is read**: `.logox-ts` is not a config, preference or theme source. Enforced by `tests/fresh-directory-models.test.ts`.
- **Model preference lookup**: `state/model-preferences.json` in the project data folder (`src/host/workspace-registry.ts:resolveWorkspaceDataDir()`, `~/.logox/projects/<key>/`), then `~/.logox/model-preferences.json`; injected `home` must reach both load and save. Enforced by `tests/fresh-directory-models.test.ts`.
- **Workspace allocation**: Only user TOML sets host limits. Resolve the canonical path through `src/host/workspace-registry.ts:resolveWorkspaceDataDir()` before accessing project state. Config reads do not register projects. See `tests/workspace-registry-catalog.test.ts` and `tests/config.test.ts`.
- **An unreadable or invalid saved preference never aborts startup**: one diagnostic is emitted and config values win; the file is left untouched. Enforced by `tests/model-preferences-usage.test.ts` (diagnostic and fallback); byte preservation is *Unenforced*.
- **`StateFile` writes are locked, temp-then-replace, and never overwrite a corrupt file**: Enforced by `tests/state-file-lock.test.ts`.
- **Colors are data**: system colors live only in theme JSON (`logox-dark.json` is complete and the root); actor colors and card surfaces belong to `~/.logox/actors/<id>/config.yaml`. Enforced by `tests/color-literals.test.ts`, `tests/theme-colors.test.ts`.
- **Legibility is a pure function of a palette**: `theme-legibility.ts` computes WCAG contrast (4.5 for the text pairs, 3.0 for `border` and the diff pairs) and flags semantic colours (`accent`, `user`, `success`, `warning`, `error`, `question`, `link`) whose hue differs by less than 20 degrees; it reads no global, so any theme can be checked without applying it. Enforced by `tests/theme-legibility.test.ts`.
- **`[context] cliff_compaction` (default on) is saved by `/settings` beside the kernel keys**: the row "Cliff: shorten idle context" (group Context, `settings-definitions.ts`) writes `cliff_compaction` into `~/.logox/kernel-preferences.json` (`config.ts:kernelPreferenceSchema`), which `loadConfig()` merges over the TOML files into `context.cliff_compaction` (environment and overrides still win) and applies to the running session; an actor profile may override it under `context` (`src/actors/definitions.ts:actorContextSchema`). Enforced by `tests/anamnesis-harvest.test.ts`, `tests/settings-definitions.test.ts`.
- **Retired `[anamnesis]` clocks load silently**: `recap_idle_minutes` and `dream_idle_minutes` (the idle recap and dream timers, replaced by the cache-cliff harvest) are dropped by the non-strict `config.ts:anamnesis` object, so old config files keep loading; only the `recap` and `dream` switches remain. Enforced by `tests/anamnesis-app.test.ts`.
- **Unknown theme colors** are reported and skipped by `theme-presets.ts`. See `tests/theme-presets.test.ts`.
- **Validated shipped themes stay legible**: all twelve Classic shipped themes (`logox-dark`, `abyss-lantern`, `antigravity`, `antigravity-light`, `catppuccin-mocha`, `celadon-pine`, `claude-warm`, `copper-ink`, `marginalia`, `monokai-pro`, `nord-polar`, `tokyo-night`) have no pair below threshold and no confusable semantic colours. Enforced by `tests/theme-legibility.test.ts`.
- **Theme application is atomic**: aliases resolve after inheritance; an invalid overlay changes nothing. Enforced by `tests/theme-colors.test.ts`.
- **Bad user theme files are skipped and reported by `themeIssues()`; a bad shipped file throws**: Enforced by `tests/theme-presets.test.ts` (user side); the shipped-file throw is *Unenforced*.
- **Thinking levels per protocol** (`deepseek` has no `medium`; `anthropic-adaptive` on Opus adds `max`; others default to five levels). Enforced by `tests/model-preferences-usage.test.ts`; a user `thinking_levels` always wins.
- **Default `max_tokens` scales with known capacity for thinking models**: `config.ts:resolveMaxTokens()` honours explicit `max_tokens` (model > active provider > named provider, clamped to known output capacity); when unset, thinking models use `min(maxOutput, DEFAULT_REASONING_MAX_TOKENS)` (65536) and non-thinking or unknown-capacity models use `min(maxOutput, DEFAULT_MAX_TOKENS)` (16384). Low-confidence `inferred` catalog rows never feed output caps (`src/providers/model-limits.ts:modelLimits()`). Enforced by `tests/thinking-cutoff.test.ts`.
- **`reasoning_soft_cap` follows model, active provider, named provider precedence**. `config.ts:modelSettings()` defaults to 64000 estimated reasoning tokens per reply. Set 0 to disable. Enforced by `tests/thinking-cutoff.test.ts`.

## 5. Dependencies
- **Depends on**: `src/store/` (`withFileLock()`, `replaceFile()`), `src/extensions/` (MCP and hook schemas embedded in the config schema), `src/runtime/` (`immutable()` for statusbar defaults).
- **Used by**: `src/cli.tsx` and `src/application.ts` (load and apply), `src/providers/` (`modelSettings()`, `presets`), `src/kernel/agent.ts` (kernel limits), `src/actors/` (task models, recovery), `src/context/` (policy, usage), `src/tui/` (theme palette, statusbar).

## 6. Verification & Gaps
- Fast run: `node --test dist/tests/config.test.js dist/tests/model-preferences-usage.test.js dist/tests/state-file-lock.test.js dist/tests/fresh-directory-models.test.js dist/tests/theme-*.test.js dist/tests/color-literals.test.js dist/tests/model-grouping.test.js dist/tests/statusbar-modules.test.js dist/tests/onboarding-preferences.test.js dist/tests/user-name.test.js`
- Not covered offline: live provider availability; recovering an unknown previous user selection; true color fidelity of themes in real terminals.
