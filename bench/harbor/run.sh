#!/usr/bin/env bash
# Runs LOGOX on a Harbor dataset from WSL/Linux. Extra arguments go to `harbor run`.
#   bash bench/harbor/run.sh -d harbor/hello-world --job-name hello
#   bash bench/harbor/run.sh -d terminal-bench/terminal-bench-2-1 -l 5 -n 2 --job-name tb21
# --job-name is required. LOGOX_RECORD=1 adds harbor's --record (workspace file changes; needs python3 in the task image).
# Environment: DEEPSEEK_API_KEY (read from ~/.bashrc when unset), LOGOX_MODEL (default deepseek/deepseek-flash),
# LOGOX_THINKING (default low: the cheaper effort level the Harness Leaderboard also reports), LOGOX_BENCH_DIR (default ~/logox-bench).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${LOGOX_BENCH_DIR:-$HOME/logox-bench}
if [ -z "${DEEPSEEK_API_KEY:-}" ] && grep -q '^export DEEPSEEK_API_KEY=' "$HOME/.bashrc" 2>/dev/null; then
  eval "$(grep '^export DEEPSEEK_API_KEY=' "$HOME/.bashrc" | tail -1)"
fi
[ -n "${DEEPSEEK_API_KEY:-}" ] || { echo "DEEPSEEK_API_KEY is not set" >&2; exit 1; }
export DEEPSEEK_API_KEY
JOB_NAME=
prev=
for arg in "$@"; do
  case "$arg" in --job-name=*) JOB_NAME=${arg#--job-name=} ;; esac
  [ "$prev" = "--job-name" ] && JOB_NAME=$arg
  prev=$arg
done
[ -n "$JOB_NAME" ] || { echo "run.sh requires --job-name <name> (the run manifest is written to the job directory)" >&2; exit 1; }
MODEL=${LOGOX_MODEL:-deepseek/deepseek-flash}
THINKING=${LOGOX_THINKING:-low}
ARGS=(-a logox_agent:Logox -m "$MODEL"
  --ak "bundle=$WORK/logox-bundle.tar.gz" --ak "thinking=$THINKING"
  --skip-credential-checks -o "$WORK/jobs" -y "$@")
# --record needs python3 inside the task image (ubuntu:24.04 images such as harbor/hello-world lack it, and the trial then errors out
# before the agent starts), so it is opt-in: LOGOX_RECORD=1.
[ "${LOGOX_RECORD:-}" = 1 ] && ARGS+=(--record)
mkdir -p "$WORK/jobs/$JOB_NAME"
cd "$WORK"
# Run manifest for later debugging; holds no credentials (the key is only in the environment).
python3 - "$WORK" "$JOB_NAME" "$MODEL" "$THINKING" "$(harbor --version 2>&1 | tail -1)" "${ARGS[@]}" <<'PY'
import datetime, json, sys, tarfile
work, job, model, thinking, harbor_version, *args = sys.argv[1:]
try:
    info = json.load(open(f"{work}/bundle-info.json"))
except (OSError, ValueError):
    info = None
version = None
try:
    with tarfile.open(f"{work}/logox-bundle.tar.gz") as tar:
        member = next(m for m in tar if m.name.endswith("lib/node_modules/@kurios/logox/package.json"))
        version = json.load(tar.extractfile(member))["version"]
except (OSError, StopIteration, ValueError, tarfile.TarError):
    pass
manifest = {"startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
            "logoxVersion": version, "bundle": info, "model": model, "thinking": thinking,
            "adapterKwargs": [args[i + 1] for i, a in enumerate(args[:-1]) if a == "--ak"],
            "harborVersion": harbor_version, "harborArgs": ["harbor", "run", *args]}
json.dump(manifest, open(f"{work}/jobs/{job}/logox-manifest.json", "w"), indent=2)
PY
PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}" exec harbor run "${ARGS[@]}"
