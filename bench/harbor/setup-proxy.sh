#!/usr/bin/env bash
# Gives Harbor task containers the host proxy (task verifiers download uv/pytest at run time).
# Starts bench/harbor/proxy-forward.py in the background (once) and writes Docker's client proxy config,
# which Docker injects as HTTP(S)_PROXY into every new container. DeepSeek and the Debian/Ubuntu apt mirrors stay direct:
# Clash sometimes answers apt downloads with 502, while the mirrors answer directly in about a second.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${LOGOX_PROXY_FORWARD_PORT:-7898}
TARGET=${LOGOX_PROXY_TARGET:-127.0.0.1:7897}
GATEWAY=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')

if ! (exec 3<>"/dev/tcp/$GATEWAY/$PORT") 2>/dev/null; then
  nohup python3 "$HERE/proxy-forward.py" "$GATEWAY:$PORT" "$TARGET" > "$HOME/logox-bench/proxy-forward.log" 2>&1 &
  sleep 1
fi

mkdir -p "$HOME/.docker"
python3 - "$HOME/.docker/config.json" "http://$GATEWAY:$PORT" <<'EOF'
import json, sys, os
path, proxy = sys.argv[1], sys.argv[2]
config = json.load(open(path)) if os.path.exists(path) else {}
config["proxies"] = {"default": {"httpProxy": proxy, "httpsProxy": proxy,
    "noProxy": "localhost,127.0.0.1,api.deepseek.com,.deepseek.com,"
        "deb.debian.org,security.debian.org,archive.debian.org,archive.ubuntu.com,security.ubuntu.com,ports.ubuntu.com"}}
json.dump(config, open(path, "w"), indent=2)
EOF
docker run --rm curlimages/curl -s -o /dev/null -w "container -> pypi via proxy: %{http_code}\n" -m 20 https://pypi.org/simple/pytest/
