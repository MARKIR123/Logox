"""Live, readable stream of what LOGOX is doing in every running Harbor task container.

Harbor copies /logs out of a container only when the trial ends, so this reads the LOGOX
session journals inside the containers (docker exec) and prints new entries as they land:
thinking, tool calls with their arguments, tool results, replies, for the Director and every
companion. Run in WSL:  python3 bench/harbor/follow.py [--width 160]
"""

import json
import subprocess
import sys
import time

WIDTH = int(sys.argv[sys.argv.index("--width") + 1]) if "--width" in sys.argv else 160
LIST = ('ls -1 "$HOME"/.logox/projects/*/state/sessions/*/director.jsonl '
        '"$HOME"/.logox/projects/*/state/sessions/*/subagents/*.jsonl 2>/dev/null')
COLORS = ["36", "35", "33", "32", "34", "31"]
DIM, RESET = "\033[2m", "\033[0m"


def sh(container: str, command: str) -> str:
    result = subprocess.run(["docker", "exec", container, "sh", "-c", command],
                            capture_output=True, text=True, errors="replace")
    return result.stdout


def containers() -> list[str]:
    out = subprocess.run(["docker", "ps", "--format", "{{.Names}}", "--filter", "name=__env"],
                         capture_output=True, text=True).stdout
    return [name for name in out.split() if name]


def one_line(text: str, limit: int) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def render(entry: dict) -> list[str]:
    message = entry.get("message") or {}
    role = entry.get("role")
    room = WIDTH - 40
    lines = []
    if role == "user":
        lines.append("▶ task  " + one_line(entry.get("text", ""), room))
    elif role == "assistant":
        if message.get("reasoning"):
            lines.append(DIM + "· think " + one_line(message["reasoning"], room) + RESET)
        for call in message.get("toolCalls") or []:
            args = call.get("arguments")
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    pass
            if isinstance(args, dict):
                args = " ".join(f"{k}={v}" for k, v in args.items())
            lines.append("⚙ " + call.get("name", "?") + "  " + one_line(args or "", room))
        text = entry.get("text") or ""
        if text.strip():
            lines.append("» " + one_line(text.split("<synopsis")[0], room))
        usage = entry.get("usage") or {}
        if usage:
            lines.append(DIM + f"  tokens in {usage.get('input', 0)} (cached {usage.get('cacheRead', 0)}) out {usage.get('output', 0)}" + RESET)
    elif role == "tool":
        mark = "✗" if message.get("isError") else "↳"
        lines.append(DIM + f"  {mark} " + one_line(entry.get("text", ""), room) + RESET)
    return lines


def main() -> None:
    offsets: dict[tuple[str, str], int] = {}
    tags: dict[str, str] = {}
    print("Following LOGOX journals in task containers (Ctrl+C to stop)…", flush=True)
    while True:
        for container in containers():
            if container not in tags:
                tags[container] = COLORS[len(tags) % len(COLORS)]
                print(f"\n\033[{tags[container]}m━━ {container.split('__')[0]} started{RESET}", flush=True)
            for path in sh(container, LIST).split():
                key = (container, path)
                start = offsets.get(key, 0)
                chunk = sh(container, f"tail -c +{start + 1} '{path}'")
                complete = chunk[: chunk.rfind("\n") + 1]
                if not complete:
                    continue
                offsets[key] = start + len(complete.encode())
                actor = path.rsplit("/", 1)[-1].removesuffix(".jsonl")
                actor = "logox" if actor == "director" else actor
                for raw in complete.splitlines():
                    try:
                        entry = json.loads(raw)
                    except ValueError:
                        continue
                    for line in render(entry):
                        prefix = f"\033[{tags[container]}m{container.split('__')[0][:22]:<22}{RESET} {actor:<8} "
                        print(prefix + line, flush=True)
        time.sleep(2)


try:
    main()
except KeyboardInterrupt:
    pass
