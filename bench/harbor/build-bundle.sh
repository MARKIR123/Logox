#!/usr/bin/env bash
# Builds a self-contained Linux bundle of LOGOX for Harbor task containers:
# a Node 22 runtime plus the installed package under /opt/logox, packed as one tarball.
# Run inside WSL/Linux:  bash bench/harbor/build-bundle.sh <path-to-kurios-logox-*.tgz>
set -euo pipefail
PACKAGE=$(realpath "$1")
WORK=${LOGOX_BENCH_DIR:-$HOME/logox-bench}
mkdir -p "$WORK" && cd "$WORK"

NODE_TAR=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o 'node-v22[0-9.]*-linux-x64.tar.xz' | head -1)
[ -f "$NODE_TAR" ] || curl -fsSLO "https://nodejs.org/dist/latest-v22.x/$NODE_TAR"

rm -rf bundle && mkdir -p bundle/opt/logox
tar -xJf "$NODE_TAR" -C bundle/opt/logox --strip-components=1
export PATH="$WORK/bundle/opt/logox/bin:$PATH"
# --ignore-scripts would skip ripgrep's binary download; the profile postinstall writes into this HOME and is harmless.
npm install -g --prefix "$WORK/bundle/opt/logox" "$PACKAGE" --no-audit --no-fund
test -x bundle/opt/logox/lib/node_modules/@kurios/logox/node_modules/@vscode/ripgrep-linux-x64/bin/rg

tar -czf logox-bundle.tar.gz -C bundle opt
# Provenance of the bundle, copied into each job's logox-manifest.json by run.sh.
REPO=$(cd "$(dirname "$0")/../.." && pwd)
python3 - "$REPO" "$WORK" "$(node -v)" <<'PY'
import hashlib, json, subprocess, sys
repo, work, node = sys.argv[1:4]
git = lambda *a: subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True).stdout.strip()
info = {"gitCommit": git("rev-parse", "HEAD"), "dirty": bool(git("status", "--porcelain", "--untracked-files=no")),
        "bundleSha256": hashlib.sha256(open(f"{work}/logox-bundle.tar.gz", "rb").read()).hexdigest(), "node": node}
json.dump(info, open(f"{work}/bundle-info.json", "w"), indent=2)
PY
echo "bundle: $WORK/logox-bundle.tar.gz ($(du -h logox-bundle.tar.gz | cut -f1), $(node -v))"
