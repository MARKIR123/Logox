# Module: Workspace hosts (`src/host/`)

## 1. Scope
User services shared by multiple project hosts. The ownership model is described in [usage](../../docs/USAGE.md).

## 2. Start Here
Use `workspace-hub.ts:WorkspaceHub.blankSession()` only for browser creation. Skip drafts and pending work. Explicit creation always allocates a writer.

| If you need to... | Start at | Then check |
|---|---|---|
| Limit stdio and browser children | `child-budget.ts:ChildBudget` | `src/extensions/mcp-client.ts:McpClient`, `tests/child-budget.test.ts` |
| Share services between projects | `shared-services.ts:createSharedServices()` | `src/project-host.ts:ProjectHost.open()` |
| Initialize user profiles on the first host activation | `shared-services.ts:SharedServices.ensureProfiles()` | It adds the missing profiles, then checks them. Concurrent projects await the same copy before loading their own actor catalogs. |
| Register, rename or hide a workspace | `workspace-registry.ts:WorkspaceRegistry` | `contracts.ts:workspaceEntrySchema`, `src/config/project-data.ts:workspaceKeyFor()` |
| Rename a session | `workspace-hub.ts:WorkspaceHub.renameSession()` | A live writer keeps a temporary title until its first task. Cold edits take a catalog lease without starting a host. See `tests/session-terminal.test.tsx`. |
| Browse projects and manage cold history | `workspace-catalog.ts:WorkspaceCatalog` | `src/store/sessions.ts:SessionManager.forData()`, `src/store/session-pins.ts:SessionPins` |
| Subscribe to incremental workspace, interaction and turn changes | `workspace-hub.ts:WorkspaceHub.subscribeEvents()` | `contracts.ts:workspaceHubEventSchema` is synchronous and JSON-safe. See `tests/workspace-hub.test.ts`. |
| Open or evict one project, aggregate attention, or guard restart | `workspace-hub.ts:createWorkspaceHub()`, `workspace-hub.ts:WorkspaceHub.restartBlocker()` | `contracts.ts:WorkspaceHubSnapshot`, `src/session-hub.ts:createSessionHubForHost()` |
| Change user permission propagation | `src/permissions/user-stores.ts` | `src/permissions/engine.ts:PermissionEngine` |

## 3. Common Changes
Create one service set per user home. Pass it to every host as `shared`. Close hosts before closing the set. A standalone host owns its local set.

For terminal sessions, `src/session-hub.ts:TerminalBindings` attaches commands, reload and interaction-only attention to each live writer. Pass the foreground key and draft checks from the adapter. For an open writer, publish focus before scheduling `workspace-hub.ts:WorkspaceHub.rememberFocus()`. Call `workspace-hub.ts:WorkspaceHub.setForeground()` on each focus change to move stream cadence and project Git polling together. Address every session action by workspace key and session id. Subscribe to the hub for counts and pending interactions, and to the selected session handle for streaming data.

## 4. Hard Boundaries
- Only creating or opening a session activates a host. Concurrent opens share one activation. Idle eviction and explicit close protect work, drafts and foreground sessions. At the configured limit, activation closes the least recently focused eligible host. If none qualifies, the snapshot warns and work continues. Eight hosts is a hard limit. See `tests/workspace-hub.test.ts`.
- Browsing never opens a host or registers discovered history. Hidden keys and identifiable history folders stay reserved. Hiding discovered history records its key without registering a path. All writers without an explicit directory use `workspace-registry.ts:resolveWorkspaceDataDir()`. Failed shutdown keeps the host reserved until an explicit `workspace-hub.ts:WorkspaceHub.closeWorkspace()` retry releases it, and opening a session in a closing workspace awaits the close and re-activates cleanly if it succeeds; live sessions reject deletion. Warm previews return cached rows, refresh in the background and notify only on changed results. Local edits invalidate the cache. Only explicit cold edits request a writable manager. See `tests/workspace-registry-catalog.test.ts`.
- Hosts share model discovery data (with registry-specific views), actor model defaults, statusbar preferences, HTTP transport groups, credentials, custom providers, user rules, permission mode, UI preferences and the evaluation runner. Provider registries, project and session grants, extensions and journals belong to their project. Closing a host removes its subscriptions. See `tests/shared-services.test.ts`.
- A session never initializes the palette or user label. See `tests/workspace-isolation.test.ts`.

## 5. Dependencies
Uses configuration, permissions, provider storage and workbench evaluation control. No terminal session or project is required.

## 6. Verification & Gaps
Run `node --test dist/tests/shared-services.test.js dist/tests/workspace-*.test.js` after building. OAuth tests use a local mock.
