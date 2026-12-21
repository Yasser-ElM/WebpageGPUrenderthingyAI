# Load test results

Generated 2026-12-21T18:33:01.620Z by `npm run loadtest` (raw data: `loadtest-results.json`).

## What this measures, and what it does not
- The **real coordinator** (`shared/hub.ts` behind the Node server) driven over **real WebSockets** by simulated users and simulated donors.
- Donors are **mock**: a timer, not a GPU. Each "inference" takes 250 ms to first token plus 24 tokens x 40 ms (about 1.21 s, jittered 0.8-1.2x). So these numbers describe routing, queueing, failover and rate limiting. They say nothing about model speed on real hardware.
- Server, users and donors share one machine over loopback: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.30GHz), Node v22.23.5. This is not a Cloudflare Durable Object measurement; it is the same `Hub` code under Node. Cloudflare adds network latency and has its own limits.
- Each simulated user has its own source IP (via `TRUST_PROXY`), as real users would.

## Results
All times in ms as p50 / p95 / p99.

| Scenario | Requests | Success | Throughput | Time to first token | Total request time |
|---|---|---|---|---|---|
| Baseline: idle, 5 donors, one request at a time | 100 | 100% | n/a (sequential) | 255 / 293 / 297 | 1212 / 1272 / 1286 |
| Steady: 20 donors, 100 users x 5 requests | 500 | 100.0% | 13.57/s (donor capacity 16.5/s) | 1969 / 2608 / 3140 | 2924 / 3539 / 4091 |
| Overload: 10 donors, 120 simultaneous requests | 120 | 50% (60 rejected `busy`) | 8.12/s | 2734 / 6324 / 6426 | 3721 / 7283 / 7386 |
| Chaos: 6 of 20 donors killed at t=12 s, back at t=20 s | 400 | 100.0% | 12.49/s | 1637 / 3379 / 3654 | 2601 / 4341 / 4599 |
| Abuse: 1 IP sends 200 requests; 20 legit users alongside | 60 legit | 100% legit | n/a | 971 / 1969 / 2548 | 1916 / 2934 / 3479 |

## Findings
- **Coordinator overhead is small.** With free donors, the time the coordinator and two WebSocket hops add to a request is **1 ms p50, 2 ms p95, 3 ms p99** (user-measured total minus the donor's own measured processing time, 100 requests).
- **Steady load**: 500 requests, 100% success, 13.57/s against a theoretical donor capacity of 16.5/s (wall time includes ramp-up and user think time). Peak queue depth 46. Queueing is why time to first token rises from ~255 ms (idle) to ~1969 ms.
- **Overload is shed cleanly.** With 120 simultaneous requests and 10 donors, 60 were served (10 running + 50 queued, the queue cap) and 60 were refused immediately with `busy`. No timeouts, no crashes, queue peaked at the cap (50).
- **Donor loss is survivable.** 6 donors were killed abruptly mid-run; the coordinator re-ran their 6 in-flight requests on other donors and **all 400 requests succeeded** (6 were retried transparently). The first version of this test lost 5 of 400, see `postmortems/2026-12-21-mid-stream-donor-loss.md`.
- **Abuse is contained.** The abusive IP got 8 of 200 requests through (per-connection limit of 8/min) and 192 were rejected with `rate_limited`, while 60 of 60 legitimate requests succeeded.
- Server memory after the whole run (about 1,400 requests, up to 120 connections): about 75 MB RSS.

## Reproduce
```
npm ci
npm run loadtest                 # about 4 minutes, rewrites loadtest-results.json
npm run loadtest -- --only chaos # one scenario, prints JSON only
npm run loadtest -- --ttft 800 --tokens 60 --token-ms 80   # slower simulated donors
```
Numbers vary run to run (timers, random think time). An earlier run of the same code had 499/500 on the steady scenario (one `busy` at a queue peak near the cap).
