# Community GPU Chat (WebGPU + WebLLM)

Anyone can open a web page and donate their GPU. Their browser tab runs a small open
model with WebLLM (WebGPU). Visitors chat on another page; a coordinator on Cloudflare
routes each request to a donor tab, picking the least busy and fastest one.

```
chat page --WebSocket--> Cloudflare Worker + Durable Object (queue, balancer, limits) --WebSocket--> donor tabs (WebLLM on GPU)
```
Diagram: `docs/diagram.svg`. Live status page: `/status`.

## Run locally (desktop Chrome or Edge)
```
npm install
npm run dev                      # http://localhost:8080
```
1. Open `http://localhost:8080/check.html` to see if WebGPU works on that computer.
2. Open `http://localhost:8080/donate`, tick the box, pick **Gemma 3 1B**, press Start. First run downloads the model (about 0.7 GB, cached afterwards).
3. In another tab open `http://localhost:8080/` and chat. Open a second donor tab (or use a second laptop at `http://<your-LAN-IP>:8080/donate`, which needs HTTPS, see below) to watch requests spread out.
4. No GPU? Use `/donate?mock=1`: it skips the model and sends fake replies, which tests the whole network path.

WebGPU only works on `localhost` or HTTPS. For a second laptop, test against the deployed site instead.

`npm test` runs the coordinator tests (23). `npm run smoke` boots the server and routes one request. `npm run loadtest` runs the load test (about 4 minutes). `npm run typecheck` checks both the Node and Worker builds.
`npm run dev:cf` runs the real Cloudflare Worker locally (needs `wrangler`, installed by `npm install`).

## Deploy to Cloudflare (free plan)
1. `npm install`
2. `npx wrangler login` (opens a browser, sign in to your Cloudflare account)
3. `npx wrangler deploy`. Your site appears at `https://webgpu-gpu-share.<your-subdomain>.workers.dev`.

This uses a Worker with static assets and one SQLite-backed Durable Object (the free plan requires SQLite-backed ones).
The Durable Object holds every WebSocket in memory, so there is a single global coordinator. That is fine for a demo
and hundreds of connections, not for huge scale. Check Cloudflare's current free-plan limits before a launch (requests per day, Durable Object duration).

### Turn on the human check (recommended before sharing publicly)
1. Cloudflare dashboard > Turnstile > Add widget, add your `workers.dev` hostname, get a **site key** and **secret key**.
2. Put the site key in `wrangler.jsonc` under `vars.TURNSTILE_SITEKEY`.
3. `npx wrangler secret put TURNSTILE_SECRET` and paste the secret.
4. `npx wrangler deploy`. The chat page now requires the check; locally it is skipped.

## Safety built in
- Model output is rendered with `textContent` only (no HTML injection).
- Clients cannot send system prompts. Only `user`/`assistant` turns are accepted and a fixed system prompt is added.
- Limits (in `shared/limits.ts`): 2,000 prompt characters, 12 turns, 400 output tokens and 4,000 characters, 12 requests/min per IP, 8/min per connection, 2 in-flight per IP, 4 donor tabs and 6 chat tabs per IP, 16 KB per message, queue cap and timeouts.
- Workers may only register models on a fixed allow-list (`shared/models.ts`).
- WebSocket Origin check on Cloudflare. Prompts, replies and IP addresses are never logged or stored. Logs and `/api/status` hold only ids, counts and timings (a unit test checks that logging cannot leak prompt text).
- Donors must tick a consent box, can press Stop at any time, and see a notice that they will run strangers' prompts. Chat users are told their prompts go to a stranger's browser.
- If a donor drops, errors or goes silent, the request is retried once on a different donor (a partial answer is discarded and restarted).

## Honest limitations
- Donors are untrusted. A modified donor page can read prompts or return junk. Never send sensitive data.
- Rate limiting is per IP in memory in one Durable Object. Shared IPs (schools, VPNs) share a limit.
- Small models (1B-2B) are weak: fine for chat and short writing, poor at hard reasoning and facts.
- Gemma 4 E2B needs about 3.4 GB of GPU memory and may not load on many laptops.
- Tokens/sec shown to chat users is reported by the donor, so it is not trustworthy.

## Models (WebLLM ids, vram from WebLLM's own list)
Gemma 3 1B (0.7 GB), Llama 3.2 1B (0.9 GB), Gemma 2 2B 1k (1.6 GB), Gemma 4 E2B (3.4 GB). Edit `shared/models.ts` to change them. Ids must exist in the pinned `@mlc-ai/web-llm@0.2.89` (pin lives in `web/donate.html`).

## Operations
| What | Where |
|---|---|
| CI/CD | `.github/workflows/ci.yml`: typecheck, tests and smoke test on every push and PR; `wrangler deploy` on `main` using repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (never committed), then a `/healthz` check |
| Status page | `/status` (live donors, queue, error rate, latency percentiles) |
| Endpoints | `/healthz` (liveness/readiness), `/api/status` (JSON), `/metrics` (Prometheus text; set the `METRICS_TOKEN` secret to require a bearer token) |
| Logs | One JSON object per event (`job_done`, `job_failover`, `worker_left` ...), viewable with `npx wrangler tail` or Cloudflare Workers Logs |
| Reliability | 5 s heartbeats, 15 s eviction, 30 s first-token and 120 s job timeouts, retry on another donor, bounded queue, per-IP and per-connection rate limits |
| Docs | `docs/RUNBOOK.md` (deploy, rollback, debug an outage), `docs/THREAT_MODEL.md`, `docs/architecture.md`, `docs/loadtest-results.md`, `docs/postmortems/` |

## Measured results
From `npm run loadtest` (real coordinator code over real WebSockets; donors are simulated by timers, so this measures the coordinator, not GPUs; full method and caveats in `docs/loadtest-results.md`):
- Coordinator adds **1 ms p50 / 3 ms p99** to a request (100 sequential requests).
- 500 requests from 100 concurrent users on 20 donors: **100% success**, 13.6 requests/s.
- 30% of donors killed mid-run: **400/400 requests still succeeded** (6 transparently retried). The first version lost 5/400, which is how the mid-answer restart bug was found (see post-mortem).
- Overload (120 simultaneous requests, 10 donors): **60 served, 60 rejected immediately** with `busy`, queue held at its cap of 50.
- One IP sending 200 requests: **192 rejected**, legitimate users at **60/60 success**.

## Resume bullets
Only numbers measured by the load test in this repo (simulated donors on one machine, so say "load-tested" and not "in production").
- Built a public volunteer-compute network on Cloudflare Workers and Durable Objects: browser tabs donate WebGPU power to run open LLMs, and a WebSocket coordinator load-balances requests across them with queueing, heartbeat health checks and automatic failover.
- Load-tested the coordinator with 120 concurrent WebSocket clients: 100% success on 500 steady-state requests with 1 ms median routing overhead, and 400/400 successful requests while 30% of donors were killed mid-run; the chaos test exposed a failover bug (5/400 lost) that I fixed and documented in a post-mortem.
- Added observability and delivery: Prometheus `/metrics`, JSON structured logs, live status page, GitHub Actions CI/CD (typecheck, 23 tests, smoke test, `wrangler deploy` with repo-secret credentials), plus a runbook with rollback and outage playbooks.
- Hardened the public endpoint and wrote a threat model: per-IP and per-connection rate limits (192 of 200 abusive requests blocked while legitimate traffic stayed at 100%), input validation, Turnstile, Origin checks, output caps and strict plain-text rendering.

## What you still need to do
See `docs/LAUNCH_CHECKLIST.md`.
