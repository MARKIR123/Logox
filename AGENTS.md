# AGENTS.md — LOGOX Signpost

LOGOX is a Persistent Workspace for LLM. Its current interface is a full-screen terminal coding assistant (Node.js, TypeScript, React/Ink). A Director (Logox) works directly on trivial tasks and orchestrates a persistent ensemble of companion actors (Techne, Kalon, Aletheia) for substantive work. For priorities see [the roadmap](docs/ROADMAP.md#接手索引); if available, docs/development/STATUS.md adds local decision sources. Plans are not authorization. This file is the entry map for external coding agents and is also loaded by Logox as project rules, so it stays short.

## 1. Navigation Protocol (FSP)

1. Before reading or editing `src/<subsystem>/`, read its `AGENTS.md` first (inherit the nearest signpost; see §3). Avoid unguided repo-wide greps. Search the task column (`^\| [^|]*<topic>`, case-insensitive). Batch related reads with Script when available.
2. Signposts follow [`src/tools/AGENTS.md`](src/tools/AGENTS.md): Scope (link design rationale in `docs/`), Start Here (task router), Common Changes (recipes), Hard Boundaries (cite tests or mark *Unenforced*), Dependencies, Verification & Gaps. Add one only for constraints not evident from code.
3. Backticked paths and `<file>.ts:<symbol>` references in signposts are machine-checked by `npm run check:docs`; keep them resolvable (use `<placeholder>` or `*` for patterns). When you change code a signpost references, update the signpost in the same change.
4. For new infrastructure, check how comparable agents handle the same need and reuse existing mechanisms where they fit. Every design follows [docs/DESIGN-PRINCIPLES.md](docs/DESIGN-PRINCIPLES.md); a change that conflicts with a principle amends the principle first, in the same change.
5. Types and zod schemas (`contracts.ts`, `definitions.ts`, `types.ts`) are authoritative for HOW code works; signposts define boundaries and invariants; [`docs/`](docs/README.md) explains WHY and usage.

## 2. Core Invariants

- **English system interface**: prompts, tool descriptions, schemas, UI labels, status lines and errors are English only, with no bilingual text. Network notices stay concise (`[Network] Connection interrupted. Retrying (1/5)...`). Conversational replies follow the user's language.
- **Natural loop**: `max_iterations = 0`; the `while(true)` loop ends on goal completion, unrecoverable failure, or user cancel (`Esc` / `Ctrl+C`), with no turn-limit prompts.
- **Scratchpad isolation**: temporary scripts, calculations and screenshots go to `join(tmpdir(), 'logox-scratchpad', cwdHash, sessionId, actorId)` (one directory per actor, Director included, so concurrent scripts never collide), never the project root. Permissions auto-approve the whole session tree and actors may read each other's files there; oversized tool output is offloaded to the calling actor's `tool-results/` (`src/kernel/scratchpad.ts`).
- **Vision and UI verification**: multimodal is on by default. `Read` inspects images; for HTML/SVG/frontend work use the local Playwright MCP server in one page session (each actor gets its own browser). For existing desktop bugs, ask the user for a screenshot via `AskUserQuestion`.
- **Configuration**: canonical user config lives in `~/.logox/` (see [usage](docs/USAGE.md)); the retired `~/.logox-ts/` is no longer read. Credentials and runtime journals stay out of tracked files.
- **Project data**: everything Logox writes by itself about a project (the `state/` tree, undo snapshots, the project permission rules, the `--demo` journal) lives in `~/.logox/projects/<key>/` (`src/config/project-data.ts:projectDataDir()`; `<key>` is the canonical project path with every non-alphanumeric character replaced by `-`, plus a hash suffix on collision (`src/config/project-data.ts:workspaceKeyFor()`)), never in the project. `<project>/.logox/` keeps only what the user reads, edits or commits (`.logox/config.toml`, `.logox/actors`, `.logox/skills`, `.logox/programs`, `.logox/hooks`, `.logox/bulletin.md`, `.logox/memory`). During development, use only current data formats and paths. Do not add migration or fallback readers for old releases. Enforced by `tests/session-project-data.test.ts`.
- **Sessions**: `<project data>/state/sessions/<sessionId>/` holds `director.jsonl`, `tasks.json`, `events.json`, `notices.json` (read notices kept until dismissed), `permissions.jsonl` (approval records: asks, model verdicts, pauses, denials), `README.md` and `subagents/<actor>.jsonl`. Raw ledgers are append-only.
- **Round memory vs delivery**: normal rounds close with a `<synopsis>` block ending the final reply (folded in the timeline, dropped from reports and from later requests unless the protocol requires append-only history; at most one follow-up asks for a missing one and yields to new input); only formal Director dispatches produce structured task reports, while direct human requests get conversational replies. Compaction indexes closed context into compact records and must keep effective constraints, evidence status and open work.
- **Extension ownership**: keep behavior with the extension, including `UI.ts` and interactions beside each built-in tool. Hosts own registration, permissions, lifecycle, focus and layout. Each extension recipe names a working example, file responsibilities, integration points, what not to copy and a test. Link the implementation; do not maintain a second template. Start with [Glob for built-ins](src/tools/AGENTS.md#add-a-built-in-tool), [tools and integrations](src/tools/AGENTS.md#2-start-here), [actors](src/actors/AGENTS.md#add-a-built-in-actor), [skills and programs](src/resources/AGENTS.md#3-common-changes), [commands](src/tui/AGENTS.md#add-a-slash-command) or [themes](src/config/AGENTS.md#add-a-shipped-theme).
- **Prompts are static constants**, not strings concatenated inside business logic.
- **Automa**: task-scoped parallel workers any actor can dispatch and continue until its task ends. A grant only narrows what the dispatcher already has, and every worker call passes the permission engine under the dispatcher's name; see [`src/tools/AGENTS.md`](src/tools/AGENTS.md).
- **Shared workspace**: companion actors have full tool access; concurrent edits serialize under per-file locks and per-actor read guards prevent stale overwrites.

## 3. Subsystem Map

Paths under `src/`. "Inherits" means no local signpost; use the named one.

| Directory | Signpost | Responsibility |
|---|---|---|
| `host/` | [`src/host/AGENTS.md`](src/host/AGENTS.md) | User-scoped shared services and ownership across projects |
| `actors/` | [`src/actors/AGENTS.md`](src/actors/AGENTS.md) | Personas, ensemble lifecycle, model persistence, `SendMessage` collaboration, bulletin |
| `tools/` | [`src/tools/AGENTS.md`](src/tools/AGENTS.md) | Tool registry and taxonomy (core tools at root; `src/tools/protocol/`, `src/tools/coordination/`, `src/tools/orchestration/` tiers), process lifecycle, `/undo` snapshots |
| `providers/` | [`src/providers/AGENTS.md`](src/providers/AGENTS.md) | Model pool, HTTP transport and proxy fallback, OpenAI routing, thinking levels, login wizard |
| `runtime/` | [`src/runtime/AGENTS.md`](src/runtime/AGENTS.md) | Immutable store snapshots, step timing, task progress, input delivery queues, system events |
| `tui/` | [`src/tui/AGENTS.md`](src/tui/AGENTS.md) | Ink rendering, frame pacing, timeline, actor status bar, panels |
| `resources/` | [`src/resources/AGENTS.md`](src/resources/AGENTS.md) | Hierarchical skills, project rules and guideline loading, hot reload |
| `permissions/` | [`src/permissions/AGENTS.md`](src/permissions/AGENTS.md) | `default` / `auto` / `creative` modes, path risk, rule persistence |
| `context/` | [`src/context/AGENTS.md`](src/context/AGENTS.md) | Watermark budgeting, round-memory indexing, tool-output offload, token metering |
| `config/` | [`src/config/AGENTS.md`](src/config/AGENTS.md) | Config cascade, TOML, `modelSettings()`, themes, onboarding preferences, atomic `StateFile` |
| `prompts/` | [`src/prompts/AGENTS.md`](src/prompts/AGENTS.md) | Prompt composer, charter, collaboration contracts, cache-stable ordering |
| `kernel/` | Inherits `runtime/` | Agent loop (`agent.ts`), execution recovery, scratchpad |
| `app/` | Inherits `runtime/` | Container-level wiring split out of `application.ts`: shared session state, footer status and usage metering, request assembly, input delivery and pending messages, startup restore, the `submit` command dispatcher |
| `store/` | Inherits `runtime/` and `config/` | `.lock-v2` file locks, journals, sessions, session trash, system history, atomic replace |
| `extensions/` | Inherits `tools/` | MCP client (`mcp.ts`, `mcp-client.ts`), Playwright controller, hooks, external processes, extension config |
| `commands/`, `commands.ts` | Inherits `tui/` | Command surface descriptors and slash commands |
| `anamnesis/` | [`src/anamnesis/AGENTS.md`](src/anamnesis/AGENTS.md) | Idle recap and dream lifecycle (`service.ts`), runs (`runner.ts`), memory records and operations (`memory.ts`, `operations.ts`), wired by `src/app/anamnesis.ts` |
| `demo/`, `demo.ts` | Inherits `tui/` | Scripted demo scenes behind `--demo` |
| `doctor.ts` | Inherits `tests/` | Environment, dependency and config diagnostics behind `--doctor` |
| `application*.ts`, `cli.tsx` | Root | Application container, bootstrap, sessions, status, command wiring, CLI entry |
| `headless.ts` | [`src/runtime/AGENTS.md`](src/runtime/AGENTS.md) | `logox -p` run mode: drives the application through its public API with no TUI (see the headless run boundary there) |
| `tests/` | [`tests/AGENTS.md`](tests/AGENTS.md) | Domain test matrices, home-directory isolation, mock fixture rules |

## 4. Verification

```bash
npm run check          # check:docs (links, headings, signposts) + tsc --noEmit
npm run build          # tsc + copy actor profiles into dist/
npm test               # check:docs + build + full suite
node --test --test-concurrency=4 dist/tests/*.test.js   # full suite on an existing build
npm start              # interactive TUI; also --doctor, --demo, --check-config, --list-models
```

Run targeted per-domain test commands from [`tests/AGENTS.md`](tests/AGENTS.md) while iterating (build first; tests run from `dist/`). Run `npm run check` before concluding any change.

Not covered by offline tests (needs manual or authorized live verification):
- Live provider streaming, prompt caching, reasoning levels and billing (tests use local mocks).
- Physical terminal rendering: true color, CJK width, glyphs, mouse tracking, resize.
- Interactive OAuth login in an external browser.
- Headed Playwright automation (needs `npm run browser:install`).
- Multi-process `.lock-v2` contention and long-horizon loops under production load.
