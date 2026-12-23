# One attempt, one route

The input is one JSON object. The route is either `direct` or `proxy` (an HTTP CONNECT tunnel with destination DNS resolved by the proxy). For a different proxy protocol ask how resolution works. Each stage is `ok` or `fail`. An absent or invalid stage is unknown: stop at the gap. Never combine two attempts.

| route | ordered fields |
| --- | --- |
| direct | dns → tcp → tls → http |
| proxy | proxy_dns → proxy_tcp → tunnel → tls → http |

In the proxy case a failed local destination lookup (`dns`) does not block this route. A tunnel failure can indicate proxy auth or upstream refusal. Ask for the sanitized CONNECT status, not credentials. For DNS ask which resolver was used; for TCP ask for timeout vs refusal; for TLS ask for the certificate verification error. For HTTP ask for the status class, not response contents. If all stages pass, no failure is established in this trace.

Example: `{"route":"direct","dns":"ok","tcp":"fail"}` locates the first failure at TCP. It says nothing about TLS.
