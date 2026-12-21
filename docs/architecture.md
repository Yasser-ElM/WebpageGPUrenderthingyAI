# Architecture

See `diagram.svg` for the picture. Related: `RUNBOOK.md` (operations), `THREAT_MODEL.md` (security), `loadtest-results.md` (measured behaviour), `postmortems/`.

## What it is
A volunteer-compute network. Donors open `/donate`; their browser loads an open model with WebLLM (WebGPU) and holds a WebSocket to the coordinator. Chat users open `/`; the coordinator routes each request to one donor and streams tokens back. Every donor runs a full copy of the model, so adding donors adds throughput and availability (replica model, not sharding).

## Components
| Path | Role |
|---|---|
| `worker/src/index.ts` | Cloudflare Worker: routes `/ws`, `/healthz`, `/api/status`, `/metrics` to the Durable Object, checks `Origin`, serves static assets. `HubDO` wires Turnstile and JSON logging. |
| `shared/hub.ts` | The coordinator (runtime independent, runs under Node `ws` and Durable Objects): connection state machine, queue, dispatch, failover, timeouts. |
| `shared/balancer.ts` | Worker choice: lowest `(inflight + 1) x EWMA time-to-first-token`, skipping stale, saturated and already-failed workers. |
| `shared/limits.ts` | All limits plus input validation for untrusted chat requests. |
| `shared/metrics.ts`, `shared/log.ts`, `shared/ops.ts` | Counters, latency histograms, rolling error rate, Prometheus text, JSON logger with redaction, ops endpoints. |
| `server/src/index.ts` | Local Node server, same Hub, used for development, CI smoke test and load test. |
| `web/*.html` | Chat page, donor page, status page, capability check, privacy page. |
| `scripts/loadtest.ts`, `scripts/smoke.ts` | Load test with simulated donors, CI smoke test. |

## Protocol (JSON over WebSocket)
- Donor: `hello{role:"worker",model}` > `registered`; sends `heartbeat` every 5 s; receives `job{id,messages,maxTokens}` and `cancel{id}`; sends `delta{id,text}`, `done{id,tokensPerSec}`, `error{id}`.
- Chat user: `hello{role:"client",turnstile}`; `chat{model,messages}` / `cancel`; receives `stats`, `queued{position,retry?}`, `routed`, `delta`, `restart`, `done{truncated?,cancelled?}`, `error{code}`.

## Request lifecycle
1. Validate (schema, caps, model allow-list), rate-limit, reject if no healthy donor serves that model or the queue (50) is full.
2. Queue, then dispatch to the best worker. A first-token timer (30 s) starts.
3. First `delta` cancels that timer and starts the 120 s job timer; time to first token updates the worker's EWMA.
4. `done` releases the worker, records latency metrics, dispatches the next queued job.

## Failure handling
| Failure | Detection | Response |
|---|---|---|
| Donor tab closes | WebSocket close | Job re-queued once on a different donor. If text was already streamed the client gets `restart` and discards it |
| Donor goes silent (network) | No heartbeat for 15 s (sweep every 5 s) | Worker evicted, same as above |
| Donor alive but stuck | No first token in 30 s | Cancel, mark worker as failed for this job, retry elsewhere |
| Donor reports error (e.g. GPU OOM) | `error` message | Retry once elsewhere, then `worker_error` to the user |
| Queue growth | Queue cap 50, 45 s expiry | Reject with `busy` / `timeout` instead of growing |
| Coordinator restart | Clients reconnect | In-flight answers fail once; state is in memory by design |

## Observability
`/api/status` (JSON, public), `/metrics` (Prometheus, optional bearer token), `/healthz`, `/status` page, JSON logs via Workers Logs. Error rate counts only service-side errors (worker_error, timeout, worker_lost, no_workers, busy) so bad input and rate limiting do not hide real problems.

## Known limits and design trade-offs
- One global Durable Object: simple and consistent, a single point of failure and throughput ceiling. Sharding by model is the next step.
- Rate limits are per IP and in memory, so they reset on restart and shared IPs share a quota.
- Donor output is untrusted and unverified. Replicas could cross-check, at the price of throughput.
- Model sharding across tabs (pipeline parallelism) was considered and rejected: every token crosses the network each stage and one lost tab breaks the model.
