---
name: network-diagnosis
description: Locate the first failed step in a supplied HTTP connection trace and prepare an evidence-based incident handoff. Use for DNS, proxy, TLS or HTTP failures, not for live probes.
license: MIT
---

# Diagnose an existing connection trace

Use only observations supplied by the operator. Do not open connections, change settings or collect credentials. Work on one attempt at a time. A different route or retry is a different attempt.

1. Follow the [route guide](references/routes.md). Establish the route before interpreting a DNS failure. If the route is unknown, ask for the missing fact rather than inventing a cause.
2. For a JSON record with the fields in the guide, optionally run `python3 scripts/classify.py trace.json` from this package directory, using Python 3.9 or later (`python` or `py -3` on Windows). Read the script before running. If unavailable or not permitted, walk the same ordered checks by hand. No dependency installation is needed.
3. Fill out the [report](assets/report.md) in the operator's language. Quote the decisive field and name one next observation that could disprove the diagnosis. Omit hostnames, tokens, cookies and raw payloads. Stop there. A failed stage is not proof of its root cause.
