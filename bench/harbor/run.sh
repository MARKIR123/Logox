#!/usr/bin/env bash
# Runs LOGOX on a Harbor dataset from WSL/Linux. Extra arguments go to `harbor run`.
#   bash bench/harbor/run.sh -d harbor/hello-world
#   bash bench/harbor/run.sh -d terminal-bench/terminal-bench-2-1 -l 5 -n 2
# Environment: DEEPSEEK_API_KEY (read from ~/.bashrc when unset), LOGOX_MODEL (default deepseek/deepseek-flash),
# LOGOX_THINKING (default auto: thinking on, provider-default effort), LOGOX_BENCH_DIR (default ~/logox-bench).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${LOGOX_BENCH_DIR:-$HOME/logox-bench}
if [ -z "${DEEPSEEK_API_KEY:-}" ] && grep -q '^export DEEPSEEK_API_KEY=' "$HOME/.bashrc" 2>/dev/null; then
  eval "$(grep '^export DEEPSEEK_API_KEY=' "$HOME/.bashrc" | tail -1)"
fi
[ -n "${DEEPSEEK_API_KEY:-}" ] || { echo "DEEPSEEK_API_KEY is not set" >&2; exit 1; }
export DEEPSEEK_API_KEY
mkdir -p "$WORK/jobs"
cd "$WORK"
PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}" exec harbor run \
  -a logox_agent:Logox -m "${LOGOX_MODEL:-deepseek/deepseek-flash}" \
  --ak "bundle=$WORK/logox-bundle.tar.gz" --ak "thinking=${LOGOX_THINKING:-auto}" \
  --skip-credential-checks -o "$WORK/jobs" -y "$@"
