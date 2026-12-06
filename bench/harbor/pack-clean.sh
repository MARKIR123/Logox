#!/usr/bin/env bash
# Packs LOGOX from a clean checkout of a git ref (default HEAD), so the bundle never contains uncommitted work.
# Run from Git Bash on Windows:  bash bench/harbor/pack-clean.sh [ref] [output-dir]
# Prints the tgz path; <tgz>.commit holds {"gitCommit": ..., "dirty": false}, which build-bundle.sh records in bundle-info.json.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
REF=${1:-HEAD}
OUT=${2:-$(mktemp -d "${TMPDIR:-/tmp}/logox-pack-out.XXXXXX")}
mkdir -p "$OUT" && OUT=$(cd "$OUT" && pwd)
COMMIT=$(git -C "$REPO" rev-parse --verify "$REF^{commit}")
TREE=$(mktemp -d "${TMPDIR:-/tmp}/logox-pack-tree.XXXXXX")
cleanup() { git -C "$REPO" worktree remove --force "$TREE" >/dev/null 2>&1 || rm -rf "$TREE"; git -C "$REPO" worktree prune; }
trap cleanup EXIT
rmdir "$TREE"
git -C "$REPO" worktree add --detach "$TREE" "$COMMIT" >&2
cd "$TREE"
npm ci --ignore-scripts --no-audit --no-fund >&2
npm pack --pack-destination "$OUT" >&2
TGZ=$(ls -t "$OUT"/*.tgz | head -1)
printf '{"gitCommit": "%s", "dirty": false}\n' "$COMMIT" > "$TGZ.commit"
echo "$TGZ"
