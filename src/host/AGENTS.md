# Module: Workspace hosts (`src/host/`)

## 1. Scope
User services shared by multiple project hosts. The ownership model is described in [usage](../../docs/USAGE.md).

## 2. Start Here
| If you need to... | Start at | Then check |
|---|---|---|
| Share services between projects | `shared-services.ts:createSharedServices()` | `src/project-host.ts:ProjectHost.open()` |
| Register, rename or hide a workspace | `workspace-registry.ts:WorkspaceRegistry` | `contracts.ts:workspaceEntrySchema`, `src/config/project-data.ts:workspaceKeyFor()` |
| Browse projects and manage cold history | `workspace-catalog.ts:WorkspaceCatalog` | `src/store/sessions.ts:SessionManager.forData()`, `src/store/session-pins.ts:SessionPins` |
| Change user permission propagation | `src/permissions/user-stores.ts` | `src/permissions/engine.ts:PermissionEngine` |

## 3. Common Changes
Create one service set per user home. Pass it to every host as `shared`. Close hosts before closing the set. A standalone host owns its local set.

## 4. Hard Boundaries
- Browsing never opens a host or registers discovered history. Hidden keys stay reserved. Only explicit cold edits request a writable manager. See `tests/workspace-registry-catalog.test.ts`.
- Hosts share credentials, custom providers, user rules, permission mode, UI preferences and the evaluation runner. Provider registries, project and session grants, extensions and journals belong to their project. Closing a host removes its subscriptions. See `tests/shared-services.test.ts`.
- A session never initializes the palette or user label. See `tests/workspace-isolation.test.ts`.

## 5. Dependencies
Uses configuration, permissions, provider storage and workbench evaluation control. No terminal session or project is required.

## 6. Verification & Gaps
Run `node --test dist/tests/shared-services.test.js dist/tests/workspace-*.test.js` after building. OAuth tests use a local mock.
