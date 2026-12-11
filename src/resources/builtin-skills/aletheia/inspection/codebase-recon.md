---
name: codebase-recon
description: "Use when entering an unfamiliar repository or area, or asked to audit one: produce a map of entry points, build and test commands, module structure, hotspots and risks with paths"
actors: [aletheia, techne, logox]
---

# Codebase Recon

Iron law: the deliverable is a map other people can act on: every claim carries a path, and every command was run once.

## 1. Read the signposts first
README, contributor and agent guides (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`), architecture docs, the manifest (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`), CI configuration and lockfiles. They tell you the intended structure and the real commands; the code tells you whether they are still true.

## 2. Run the commands
Install, build, type check, lint, test: run each once with the documented command and record exit code, duration and failure count. A map that says "tests: `npm test`" without having run it is a guess. Note pre-existing failures; they are a baseline for everyone after you.

## 3. Map the structure
- Entry points: binaries, `main`/`bin` fields, server start, CLI dispatch, exported library surface.
- Top-level modules: one line each on responsibility, with the directory path; mark which import which (look for the direction of dependencies and any cycles).
- Data: where state lives (database, files, in-memory stores), schemas and their source of truth, config cascade.
- Boundaries: network, file system, child processes, external services, user input; these are where bugs and security issues concentrate.

## 4. Find hotspots and risk
- Churn: `git log --format= --name-only | sort | uniq -c | sort -rn | head` for the most-changed files; combine with size (`wc -l`) for the large-and-volatile ones.
- Ownership: recent authors per area (`git shortlog -sn -- <dir>`).
- Debt signals: TODO/FIXME/HACK counts by area, disabled or skipped tests, very long files or functions, duplicated helpers, broad `any`/ignore pragmas.
- Test reach: which modules have tests and which do not.

## 5. Write the map
Sections: how to build and test (commands, results, baseline failures); module map (path → responsibility → depends on); data and config; entry points; hotspots and risks ranked with evidence; open questions. Keep it to what a newcomer needs for the next task; link to files instead of quoting them.

## Failure modes
- Summarising the README instead of checking it against the code.
- Reading the whole tree; follow entry points and the task's area, breadth first.
- Opinions without evidence ("messy", "legacy"); state the measurable signal.
- Stale commands reported as working.
