---
name: dependency-and-build-triage
description: "Use when install, build, type check, bundling or test startup fails, especially with many errors at once, after a dependency change, or only on one machine or CI"
actors: [techne]
---

# Dependency and Build Triage

Iron law: read the first error, in full, before touching anything. Later errors are usually consequences.

## 1. Capture
Run the failing command once more with output to a file. Note: the exact command, exit code, runtime and package-manager versions (`node -v`, `npm -v`, `python -V`…), OS, and whether it passes elsewhere (CI, a teammate, a clean clone).

## 2. Find the first real error
Scroll to the first error, not the summary. Skip warnings unless the first error references them. For type checkers, fix the error in the lowest-level module first; one wrong type can produce hundreds of downstream errors.

## 3. Classify
- **Environment**: wrong runtime version, missing system tool or native toolchain, PATH, permissions, proxy or registry access, disk space, file-name case or path length (Windows), line endings.
- **Dependency resolution**: lockfile out of sync with the manifest, peer dependency conflicts, two copies of a library (duplicate React, duplicated type definitions), a transitive upgrade, ESM/CJS mismatch, a postinstall script that did not run or must not run.
- **Code**: a real error in the change (types, imports, syntax), or generated code that is stale.
- **Cache**: stale build output or incremental state; suspect only after the above, and prove it by building in a clean copy, not by deleting caches at random.

## 4. Check, in this order
1. Does a clean clone at the same commit fail the same way? (separates your local state from the repository)
2. Does the previous commit build? If yes, diff the manifest, lockfile and config between the two.
3. Versions: compare the runtime and package manager with the project's declared ones (`engines`, `.nvmrc`, `packageManager`, toolchain files).
4. Resolution: `npm ls <pkg>` / `pnpm why` / `pip show` to see which versions are installed and why; look for duplicates.
5. Install with the lockfile (`npm ci`, `pnpm install --frozen-lockfile`), never by regenerating the lockfile to make an error go away.

## 5. Fix narrowly
Pin or upgrade the one package involved, fix the one config, or fix the code. Explain why the fix works. A lockfile change is reviewed like code: list what moved.

## Report
The first error verbatim, the classification with evidence, the fix, and the command run clean afterwards (with exit code). Note any environment requirement the project should document.

## Failure modes
- `rm -rf node_modules` and a fresh lockfile as the first move: it hides the cause and changes many versions at once.
- Fixing the 50th error first.
- `--force` / `--legacy-peer-deps` / `skipLibCheck` used to silence a real conflict without saying so.
- "Works on my machine" closed without finding the environment difference.
