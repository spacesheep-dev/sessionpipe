---
"sessionpipe-core": minor
"sessionpipe": minor
---

Add the OTLP/HTTP JSON sink (`otlp:URL` / `otlp+http(s)://…`) for exporting filtered sessionpipe events directly to OpenTelemetry collectors, Grafana, Datadog, Honeycomb, and Jaeger with GenAI (`gen_ai.*`) and `sessionpipe.*` semantic conventions, deterministic trace/span correlation, span links, `--token` / `--header` auth, and outbox retry/backoff.
