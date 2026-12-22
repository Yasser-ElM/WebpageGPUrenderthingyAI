# Architecture

See `diagram.svg` for the picture. Related: `RUNBOOK.md` (operations), `THREAT_MODEL.md` (security), `loadtest-results.md` (measured behaviour), `postmortems/`.

## What it is
People meet in rooms. Each room runs one open model. Someone who adds their computer loads that model in their browser with WebLLM (WebGPU) and holds a WebSocket to the room's matchmaker. The matchmaker (called the coordinator, or `Hub`, in the code) picks a helping computer for each chat and passes sealed questions and answers between the two (`SEALED_CHATS.md`). Every helping computer runs a full copy of the model, so adding computers adds throughput and availability (replica model, not sharding).

Running a model on your own uses none of this: it stays in the tab.

## Directory and rooms
One Durable Object class, `HubDO`, is used two ways:

| Name | Role | Stored |
|---|---|---|
| `main` | The `Directory`: the list of rooms, how busy they are, and site-wide metrics. Like a torrent tracker, chats never pass through it | One card per room (name, model, lock, date) |
| `room:<id>` | A `Room`: one `Hub` plus access control | The room's record: name, model, dates, hashes of the code and owner key |

Rooms report their counts to the Directory when they change, and every 20 s while in use. The Directory shows a silent room as empty after 60 s. Rooms delete themselves after 7 unused days, by alarm. Under Node, one process holds the Directory and all rooms, and records are in `data/rooms.json`.

Three values belong to a room:
- **id**: in the address (`/#<id>`) and the public list. Not secret; routes the connection (`/ws?room=<id>`).
- **code** (locked rooms): `ABCD-2345-WXYZ`, about 59 random bits, made in the owner's browser and never sent. Browsers send an access value worked out from it, in `hello`, and the site stores a SHA-256 hash of that, salted with the id. The code is also part of the key that seals chats. 10 wrong tries per IP and room in 10 minutes.
- **ownerKey**: 128 random bits, kept in the creator's browser. Locks, unlocks and deletes.

REST API: `GET|POST /api/rooms`, `GET|DELETE /api/rooms/:id`, `POST /api/rooms/:id/lock`, `POST /api/rooms/:id/unlock`.

## Components
| Path | Role |
|---|---|
| `worker/src/index.ts` | Cloudflare Worker: routes `/ws`, `/healthz`, `/api/status`, `/metrics` to the Durable Object, checks `Origin`, serves static assets. `HubDO` wires Turnstile and JSON logging. |
| `shared/hub.ts` | The coordinator (runtime independent, runs under Node `ws` and Durable Objects): connection state machine, queue, dispatch, failover, timeouts. |
| `shared/rooms.ts` | Rooms: codes, locking, deletion, expiry, and the `/api/rooms` routes used by both runtimes. |
| `shared/directory.ts` | The list of rooms and site-wide metrics. |
| `shared/balancer.ts` | Worker choice: lowest `(inflight + 1) x EWMA time-to-first-token`, skipping stale, saturated and already-failed workers. |
| `shared/limits.ts` | All limits. Chats themselves are checked by the helping computer (`checkChat` in `web/lib.js`), because the coordinator can't read them. |
| `shared/metrics.ts`, `shared/log.ts`, `shared/ops.ts` | Counters, latency histograms, rolling error rate, Prometheus text, JSON logger with redaction, ops endpoints. |
| `server/src/index.ts` | Node server, same Hub: self-hosting (`npm start`), development, CI smoke test and load test. `store.ts` keeps rooms, `lan.ts` finds the LAN address and makes the HTTPS certificate. |
| `web/*.html`, `web/app.js` | Intro, chat, rooms, settings, status, self-host, capability check and privacy pages. `app.js` holds shared code, `room.js` a room's connections, `human.js` the human check, `share.js` adding this computer. |
| `web/seal.js` | Seals chats between the asking and the answering browser, and makes room codes. |
| `scripts/loadtest.ts`, `scripts/smoke.ts` | Load test with simulated computers, CI smoke test. |

## Protocol (JSON over WebSocket)
- Helping computer ("worker" in the code): `hello{role:"worker",model,key,code?,name?}` > `registered`; sends `heartbeat` every 5 s, and `sleeping` when the browser freezes the tab; receives `job{id,key,box,maxTokens}` and `cancel{id}`; sends `delta{id,box}`, `done{id,box,tokensPerSec,truncated?}`, `error{id,unopened?}`.
- Chat user: `hello{role:"client",turnstile?,code?}`; `chat{model}` / `question{to,key,box}` / `cancel`; receives `stats`, `queued{position,retry?}`, `routed{to,key}`, `delta{box}`, `restart`, `done{box,truncated?,cancelled?}`, `error{code}`.
- `key` is a public key, `box` is sealed text. `code` is the access value, not the room code.

## Request lifecycle
1. Validate (schema, model allow-list), rate-limit, reject if no healthy computer is helping or the queue (50) is full.
2. Queue, then pick the best worker and send its key to the asker (`routed`). The asker seals the question and sends it (10 s to do so). It is passed on at once, and a first-token timer (30 s) starts.
3. First `delta` cancels that timer and starts the job timer (120 s, or 300 s for DeepSeek); time to first token updates the worker's EWMA.
4. `done` releases the worker, records latency metrics, dispatches the next queued job.

## Failure handling
| Failure | Detection | Response |
|---|---|---|
| Helping computer tab closes | WebSocket close | Job re-queued once on a different computer. If text was already streamed the client gets `restart` and discards it |
| Helping computer goes silent (network) | No heartbeat for 15 s (sweep every 5 s) | Worker evicted, same as above |
| Helping computer alive but stuck | No first token in 30 s | Cancel, mark worker as failed for this job, retry elsewhere |
| Helping computer reports error (e.g. GPU OOM) | `error` message | Retry once elsewhere, then `worker_error` to the user |
| Queue growth | Queue cap 50, 45 s expiry | Reject with `busy` / `timeout` instead of growing |
| Tab goes to sleep | `sleeping` message, or silence | Shown as paused; its answer is retried elsewhere. It reconnects on waking |
| Coordinator restart | Clients reconnect | In-flight answers fail once; state is in memory by design |

## Observability
`/api/status` (JSON, public), `/metrics` (Prometheus, optional bearer token), `/healthz`, `/status` page, JSON logs via Workers Logs. Error rate counts only service-side errors (worker_error, timeout, worker_lost, no_workers, busy) so bad input and rate limiting do not hide real problems.

## Known limits and design trade-offs
- One Durable Object per room: a busy room cannot slow another. The Directory is still single: if it is down, the list and new rooms fail, but open rooms keep working.
- Rate limits are per IP and in memory, so they reset on restart and shared IPs share a quota.
- Their output is untrusted and unverified. Replicas could cross-check, at the price of throughput.
- Model sharding across tabs (pipeline parallelism) was considered and rejected: every token crosses the network each stage and one lost tab breaks the model.
