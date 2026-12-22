# Load test results

Generated 2026-12-22T04:50:55.941Z by `npm run loadtest` (raw data: `loadtest-results.json`).

## What this measures, and what it does not
- The **real coordinator** (`shared/hub.ts` behind the Node server) driven over **real WebSockets** by simulated users and simulated donors.
- Donors are **mock**: a timer, not a GPU. Each "inference" takes 250 ms to first token plus 24 tokens x 40 ms (about 1.21 s, jittered 0.8-1.2x). So these numbers describe routing, queueing, failover and rate limiting. They say nothing about model speed on real hardware.
- Server, users and donors share one machine over loopback: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.30GHz), Node v22.24.0. This is not a Cloudflare Durable Object measurement; it is the same `Hub` code under Node. Cloudflare adds network latency and has its own limits.
- All of it runs in one open room, with the normal limits.
- Each simulated user has its own source IP (via `TRUST_PROXY`), as real users would.

## Results
All times in ms as p50 / p95 / p99.

| Scenario | Requests | Success | Throughput | Time to first token | Total request time |
|---|---|---|---|---|---|
| Baseline: idle, 5 donors, one request at a time | 100 | 100% | n/a (sequential) | 248 / 297 / 300 | 1206 / 1269 / 1282 |
| Steady: 20 donors, 100 users x 5 requests | 500 | 100.0% | 13.63/s (donor capacity 16.5/s) | 2023 / 2681 / 2979 | 2979 / 3630 / 3921 |
| Overload: 10 donors, 120 simultaneous requests | 120 | 50% (60 rejected `busy`) | 8.10/s | 2802 / 6287 / 6448 | 3754 / 7259 / 7405 |
| Chaos: 6 of 20 donors killed at t=12 s, back at t=20 s | 400 | 100.0% | 12.89/s | 1652 / 3590 / 3801 | 2629 / 4557 / 4758 |
| Abuse: 1 IP sends 200 requests; 20 legit users alongside | 60 legit | 100% legit | n/a | 974 / 1871 / 2565 | 1930 / 2822 / 3521 |

## Findings
- **Coordinator overhead is small.** With free donors, the time the coordinator and two WebSocket hops add to a request is **1 ms p50, 2 ms p95, 2 ms p99** (user-measured total minus the donor's own measured processing time, 100 requests).
- **Steady load**: 500 requests, 100% success, 13.63/s against a theoretical donor capacity of 16.5/s (wall time includes ramp-up and user think time). Peak queue depth 49. Queueing is why time to first token rises from ~248 ms (idle) to ~2023 ms.
- **Overload is shed cleanly.** With 120 simultaneous requests and 10 donors, 60 were served (10 running + 50 queued, the queue cap) and 60 were refused immediately with `busy`. No timeouts, no crashes, queue peaked at the cap (50).
- **Donor loss is survivable.** 6 donors were killed abruptly mid-run; the coordinator re-ran their 6 in-flight requests on other donors and **all 400 requests succeeded** (6 were retried transparently). The first version of this test lost 5 of 400, see `postmortems/2026-12-21-mid-stream-donor-loss.md`.
- **Abuse is contained.** The abusive IP got 8 of 200 requests through (per-connection limit of 8/min) and 192 were rejected with `rate_limited`, while 60 of 60 legitimate requests succeeded.
- Server memory after the whole run (about 1,400 requests, up to 120 connections): about 101 MB RSS.

## After chats were sealed
These numbers are from before sealed chats, which add one message each way (the asker gets the key, then sends the question). A re-run on 2026-12-22, on a machine that was also busy with other tests, gave the same picture: every steady, chaos and legitimate request succeeded, overload served 60 and refused 60, and the overhead was 1 ms p50, 4 ms p99. One difference: of the abusive IP's 200 requests 8 got through, 96 were rejected and 96 were never handled, because the message cap added since then closes a flooding connection. The simulated tabs send stand-in boxes, so it does not measure the sealing itself.

## Reproduce
```
npm ci
npm run loadtest                 # about 4 minutes, rewrites loadtest-results.json
npm run loadtest -- --only chaos # one scenario, prints JSON only
npm run loadtest -- --ttft 800 --tokens 60 --token-ms 80   # slower simulated donors
```
Numbers vary run to run (timers, random think time). An earlier run of the same code had 499/500 on the steady scenario (one `busy` at a queue peak near the cap).
