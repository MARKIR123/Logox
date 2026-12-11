---
name: security-review
description: "Use when a change or area handles untrusted input, authentication or authorisation, secrets, file paths, shell commands, network requests, deserialisation or permissions; and when asked for a security review"
actors: [aletheia]
---

# Security Review

Iron law: every finding states the attacker, the input they control, the path to the sink, and the impact. A pattern match without a reachable path is a question, not a finding.

## 1. Draw the trust boundaries
List where data crosses from less trusted to more trusted: HTTP requests, CLI arguments, files from users or the network, environment variables, model or tool output, messages from other services, clipboard. Mark what each side may do. Review focuses on these crossings.

## 2. Trace sources to sinks
For each untrusted source, follow it to dangerous sinks:
- **Command execution**: shell strings, `exec`, `spawn` with `shell: true`; require argument arrays and allow-lists.
- **Paths**: joins with user input; check normalisation and that the resolved real path stays inside the allowed root (`..`, absolute paths, symlinks, Windows drive letters and UNC paths).
- **Queries and templates**: SQL, NoSQL operators, LDAP, HTML (XSS), Markdown rendered as HTML, regex built from input (ReDoS).
- **Deserialisation and evaluation**: `eval`, `Function`, `pickle`, YAML with custom tags, prototype pollution via object merge.
- **Outbound requests**: URLs built from input (SSRF to internal addresses and metadata endpoints).
- **Redirects and file serving**: open redirects, content-type sniffing, directory listing.

## 3. Check controls
- Authentication on every entry point that needs it; authorisation checked per object, server-side, not only in the UI.
- Secrets: never in code, logs, error messages, URLs, client bundles or commits (`git log -p -S`); loaded from the environment or a secret store; least privilege.
- Defaults: secure by default (deny, private, short-lived); debug and admin features off.
- Dependencies: known vulnerabilities (`npm audit`, `pip-audit`, `osv-scanner`) and abandoned packages on the path of untrusted data.
- Resource limits: request size, recursion depth, rate limits, timeouts.

## 4. Confirm
Build the smallest proof: a crafted input in a test or script showing the sink is reached with attacker-controlled data, in a safe local environment. Never test against systems you are not authorised to test.

## 5. Report
Most severe first. Each finding: location (file:line), attacker and precondition, crafted input, impact, severity (critical: remote code execution, auth bypass, secret exposure; high: data access across users, SSRF to internal services; medium: XSS, DoS; low: hardening), and fix direction. List areas reviewed and not reviewed.

## Failure modes
- Long checklists of theoretical issues with no reachable path.
- Trusting client-side checks.
- Escaping at the wrong layer (HTML-escaping data stored in a database instead of at render).
- Sanitising paths with string replacement instead of resolving and checking containment.
