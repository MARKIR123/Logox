"""Classify one sanitized, offline connection trace. No network access."""
import argparse
import json
from pathlib import Path


def classify(record):
    if not isinstance(record, dict):
        raise ValueError("expected one JSON object")
    route = record.get("route")
    if route == "proxy":
        stages = ("proxy_dns", "proxy_tcp", "tunnel", "tls", "http")
    elif route == "direct":
        stages = ("dns", "tcp", "tls", "http")
    else:
        return "unknown: route"
    for stage in stages:
        if record.get(stage) == "fail":
            return "failed: " + stage
        if record.get(stage) != "ok":
            return "unknown: " + stage
    return "no failure observed"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path)
    args = parser.parse_args()
    try:
        print(classify(json.loads(args.trace.read_text(encoding="utf-8-sig"))))
    except (OSError, ValueError, RecursionError):
        parser.error("expected a readable UTF-8 file with one JSON object")
