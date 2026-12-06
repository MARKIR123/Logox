"""Audits finished Harbor trials of LOGOX: everything in the session journals that went wrong or
looks suspicious, per trial: failed tool calls, permission denials, provider retries and errors,
runtime notes, empty replies, synopsis follow-ups.
    python3 bench/harbor/audit.py <job dir> [--all-errors]
"""

import collections
import glob
import json
import os
import re
import sys

JOB = sys.argv[1]
SHOW_ALL = "--all-errors" in sys.argv
PATTERNS = {
    "denied": re.compile(r"denied|not allowed|permission|blocked", re.I),
    "network": re.compile(r"\[Network\]|ECONNRESET|ETIMEDOUT|retrying|rate limit|429|5\d\d ", re.I),
    "timeout": re.compile(r"timed out|timeout", re.I),
}


def short(text, limit=220):
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[:limit] + "…"


for trial in sorted(glob.glob(os.path.join(JOB, "*", ""))):
    # New layout keeps the whole LOGOX home (agent/logox-home/projects); older trials keep agent/logox-projects.
    files = []
    for root in ("agent/logox-home/projects", "agent/logox-projects"):
        files += glob.glob(os.path.join(trial, root, "*/state/sessions/*/director.jsonl")) + \
            glob.glob(os.path.join(trial, root, "*/state/sessions/*/subagents/*.jsonl"))
    if not files:
        continue
    print("=" * 100)
    print(os.path.basename(trial.rstrip("/")))
    counts = collections.Counter()
    samples = collections.defaultdict(list)
    for path in files:
        actor = os.path.basename(path).removesuffix(".jsonl")
        for raw in open(path, encoding="utf-8"):
            try:
                entry = json.loads(raw)
            except ValueError:
                continue
            message = entry.get("message") or {}
            role, text = entry.get("role"), entry.get("text") or ""
            if role == "tool":
                counts["tool calls"] += 1
                if message.get("isError"):
                    counts["tool errors"] += 1
                    name = message.get("name", "?")
                    samples["tool errors"].append(f"{actor}/{name}: {short(text)}")
                    for kind, pattern in PATTERNS.items():
                        if pattern.search(text):
                            counts[kind] += 1
            elif role == "context":
                kind = message.get("kind", "?")
                if kind not in ("environment-baseline", "capability-change"):
                    counts["context:" + kind] += 1
                    samples["context:" + kind].append(f"{actor}: {short(text)}")
            elif role in ("system", "notice", "error"):
                counts[role] += 1
                samples[role].append(f"{actor}: {short(text)}")
            elif role == "assistant":
                counts["assistant turns"] += 1
                if not text.strip() and not message.get("toolCalls"):
                    counts["empty assistant"] += 1
            elif role == "user" and entry.get("inputKind") not in (None, "human"):
                counts["user:" + str(entry.get("inputKind"))] += 1
                samples["user:" + str(entry.get("inputKind"))].append(f"{actor}: {short(text)}")
    print("  " + ", ".join(f"{k}={v}" for k, v in sorted(counts.items())))
    for key, items in samples.items():
        limit = len(items) if SHOW_ALL else 6
        print(f"  -- {key} ({len(items)})")
        for item in items[:limit]:
            print("     " + item)
