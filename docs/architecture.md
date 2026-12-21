# Architecture

See `diagram.svg` for the picture. Related: `RUNBOOK.md` (operations), `THREAT_MODEL.md` (security), `loadtest-results.md` (measured behaviour), `postmortems/`.

## What it is
A volunteer-compute network. People who share open `/share`; their browser loads an open model with WebLLM (WebGPU) and holds a WebSocket to the coordinator. Chat users open `/`; the coordinator routes each request to one donor and streams tokens back. Every donor runs a full copy of the model, so adding donors adds throughput and availability (replica model, not sharding).

## Two modes, one coordinator
Every private cluster is its own `Hub` (`shared/rooms.ts`), so donors, queue and limits never mix with the public network or another cluster.

| | Public network | Private cluster |
|---|---|---|
| Cloudflare | Durable Object `main` | One Durable Object per cluster, `room:<id>`, with its record in storage and an alarm that deletes it after 30 idle days |
| Node | One `Hub` (off in self-host mode) | One `Hub` per cluster, records in `data/rooms.json` |
| Entry | Turnstile (when set), per-IP limits | Invite key for donors and chat users, higher per-IP limits |

An invite is `<id>.<key>`. The id routes the connection (`/ws?room=<id>`) and is not secret. The key is sent in `hello`, and only its SHA-256 hash is stored. REST API: `POST /api/rooms`, `GET|DELETE /api/rooms/:id`, `POST /api/rooms/:id/rotate`.

## Components
| Path | Role |
|---|---|
| `worker/src/index.ts` | Cloudflare Worker: routes `/ws`, `/healthz`, `/api/status`, `/metrics` to the Durable Object, checks `Origin`, serves static assets. `HubDO` wires Turnstile and JSON logging. |
| `shared/hub.ts` | The coordinator (runtime independent, runs under Node `ws` and Durable Objects): connection state machine, queue, dispatch, failover, timeouts. |
| `shared/rooms.ts` | Private clusters: keys, invite reset, deletion, expiry, and the `/api/rooms` routes used by both runtimes. |
| `shared/balancer.ts` | Worker choice: lowest `(inflight + 1) x EWMA time-to-first-token`, skipping stale, saturated and already-failed workers. |
| `shared/accounts.ts`, `shared/spotcheck.ts` | Accounts, credits and their daily caps; the hidden test questions that decide whether earned credits are released. |
| `shared/limits.ts` | All limits plus input validation for untrusted chat requests. |
| `shared/metrics.ts`, `shared/log.ts`, `shared/ops.ts` | Counters, latency histograms, rolling error rate, Prometheus text, JSON logger with redaction, ops endpoints. |
| `server/src/index.ts` | Node server, same Hub: self-hosting (`npm start`), development, CI smoke test and load test. `store.ts` keeps clusters, `lan.ts` finds the LAN address and makes the HTTPS certificate. |
| `web/*.html`, `web/app.js` | Start, cluster, chat, donor, status, self-host, capability check and privacy pages. `app.js` holds the shared invite and navigation code. |
| `scripts/loadtest.ts`, `scripts/smoke.ts` | Load test with simulated donors, CI smoke test. |

## Protocol (JSON over WebSocket)
- Donor: `hello{role:"worker",model,key?,name?}` > `registered`; sends `heartbeat` every 5 s; receives `job{id,messages,maxTokens}` and `cancel{id}`; sends `delta{id,text}`, `done{id,tokensPerSec,truncated?}`, `error{id}`.
- Chat user: `hello{role:"client",turnstile?,key?}`; `chat{model,messages}` / `cancel`; receives `stats`, `queued{position,retry?}`, `routed`, `delta`, `restart`, `done{truncated?,cancelled?}`, `error{code}`.

## Request lifecycle
1. Validate (schema, caps, model allow-list), rate-limit, reject if no healthy donor serves that model or the queue (50) is full.
2. Queue, then dispatch to the best worker. A first-token timer (30 s) starts.
3. First `delta` cancels that timer and starts the job timer (120 s, or 300 s for DeepSeek); time to first token updates the worker's EWMA.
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
