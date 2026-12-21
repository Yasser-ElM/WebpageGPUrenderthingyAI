# GPU Share (WebGPU + WebLLM)

Chat with open AI models that run in people's browser tabs, using WebLLM (WebGPU). It is for computers: phones and tablets are not supported.

Three ways to use it, picked under the chat box:
- **Community:** chats run on the devices other people share, and you can share yours. A coordinator picks the least busy and fastest one.
- **This device only:** the model runs in your own tab. No account, no limits, and chats never leave the device.
- **Your devices:** a private cluster of your own computers, joined by an invite link. Use the hosted site, or run your own server.

```
chat page --WebSocket--> Cloudflare Worker + Durable Object (queue, balancer, limits) --WebSocket--> sharing tabs (WebLLM on GPU)
```
Diagram: `docs/diagram.svg`. Live status page: `/status`.

## Run your own server
Double-click `start.bat` (Windows), run `./start.sh` (Mac, Linux), or:
```
npm install && npm start                                  # Node.js 22+
LAN_HOST=<your computer's address> docker compose up -d   # or Docker
```
Your browser opens at `http://localhost:8080`: create a cluster and open its invite link on your other devices. They join over HTTPS with a certificate the server makes itself, because WebGPU needs HTTPS. Details, settings and tunnels: `docs/SELF_HOSTING.md`.

## Pages
| Page | What it does |
|---|---|
| `/` | Chat, with the choice of where it runs and which model |
| `/share` | Share this device with the community, or with a cluster |
| `/devices`, `/cluster` | Create, join and manage private clusters |
| `/settings` | Account and credits, theme, chat options, downloaded models |
| `/status`, `/check`, `/host` | Public network status, WebGPU check, self-host guide |

## Accounts and credits
Accounts are optional and only exist on the public site. They live in the SQLite database built into the Cloudflare Durable Object, so there is no separate database to set up or pay for.
- **Signing in** uses a passkey (face, fingerprint or PIN). There are no emails or passwords. A one-time account code is the way back in if the passkey is lost.
- **Spending:** an answer from the community costs 1, 2 or 5 credits (small, medium, large). Everyone gets free credits each day: 10 per network without an account, 30 with one. Those are used first, and failed answers are refunded.
- **Earning:** a signed-in device earns the same amount for each answer it gives to a different account on a different network. New credits wait until the device gets a hidden test question right, and are lost if it gets one wrong. Failing 3 pauses sharing from the account for a day. An account can earn up to 200 a day.
- Running a model on your own device, and private clusters, never use credits. Credits are not money.
- Prices are in `shared/models.ts`, daily amounts in `shared/accounts.ts`. With `npm run dev`, accounts are kept in memory only.
- Passkeys belong to the site's address. If the site moves to another domain, people sign in with their account code and add a new passkey.

## Develop locally (desktop Chrome or Edge)
`npm run dev` behaves like the public site, with both modes on.
```
npm install
npm run dev                      # http://localhost:8080
```
1. Open `http://localhost:8080/check.html` to see if WebGPU works on that computer.
2. Open `http://localhost:8080/share`, keep the suggested model or pick another, tick the box, press Start. First run downloads the model (0.7 to 4.3 GB, cached afterwards).
3. In another tab open `http://localhost:8080` and chat. Open a second sharing tab to watch requests spread out.
4. No GPU? Use `/share?mock=1` or `/?mock=1`: it skips the model and sends fake replies, which tests the whole network path.

WebGPU only works on `localhost` or HTTPS. For a second laptop, use `npm start` (see above) or the deployed site.

`npm test` runs the unit tests (48). `npm run smoke` boots the server in both modes and routes requests end to end (add `-- http://localhost:8787` to test a running `dev:cf`). `npm run loadtest` runs the load test (about 4 minutes). `npm run typecheck` checks both the Node and Worker builds.
`npm run dev:cf` runs the real Cloudflare Worker locally (needs `wrangler`, installed by `npm install`).

## Deploy to Cloudflare (free plan)
1. `npm install`
2. `npx wrangler login` (opens a browser, sign in to your Cloudflare account)
3. `npx wrangler deploy`. Your site appears at `https://webpagegpurenderthingyai.<your-subdomain>.workers.dev`.

This uses a Worker with static assets and one SQLite-backed Durable Object (the free plan requires SQLite-backed ones).
The Durable Object holds every WebSocket in memory, so there is a single global coordinator. That is fine for a demo
and hundreds of connections, not for huge scale. Check Cloudflare's current free-plan limits before a launch (requests per day, Durable Object duration).

### Turn on the human check (recommended before sharing publicly)
1. Cloudflare dashboard > Turnstile > Add widget, add your `workers.dev` hostname, get a **site key** and **secret key**.
2. Put the site key in `wrangler.jsonc` under `vars.TURNSTILE_SITEKEY`.
3. `npx wrangler secret put TURNSTILE_SECRET` and paste the secret.
4. `npx wrangler deploy`. The chat page, new accounts and new clusters now require the check; locally it is skipped. Set both keys: with only the site key nothing is enforced, and with only the secret nobody gets in.

## Safety built in
- Model output is rendered with `textContent` only (no HTML injection).
- Clients cannot send system prompts. Only `user`/`assistant` turns are accepted and a fixed system prompt is added.
- Limits (in `shared/limits.ts`): 2,000 prompt characters, 12 turns, 400 output tokens and 4,000 characters (2,048 and 12,000 for DeepSeek, set in `shared/models.ts`), 12 requests/min per IP, 8/min per connection, 2 in-flight per IP, 4 donor tabs and 6 chat tabs per IP, 16 KB per message, queue cap and timeouts.
- Workers may only register models on a fixed allow-list (`shared/models.ts`).
- WebSocket Origin check on Cloudflare. Prompts, replies and IP addresses are never logged or stored. Logs and `/api/status` hold only ids, counts and timings (a unit test checks that logging cannot leak prompt text).
- Private clusters are separate coordinators. Their keys are 128 random bits, stored only as hashes, and the owner can reset the invite link. A damaged invite link shows an error and never falls back to the public network. Their per-IP limits are higher, because a home or classroom shares one address.
- Donors must tick a consent box, can press Stop at any time, and see a notice that they will run strangers' prompts. Chat users are told their prompts go to a stranger's browser.
- If a donor drops, errors or goes silent, the request is retried once on a different donor (a partial answer is discarded and restarted).

## Honest limitations
- Donors are untrusted. A modified donor page can read prompts or return junk. Never send sensitive data.
- Rate limiting is per IP in memory in one Durable Object. Shared IPs (schools, VPNs) share a limit.
- The small and medium models (1B-2B) are weak: fine for chat and short writing, poor at hard reasoning and facts.
- DeepSeek R1 7B needs about 5.1 GB of GPU memory. A 16 GB laptop with integrated graphics shares its RAM with the GPU, but a separate graphics card needs that much memory of its own.
- DeepSeek thinks before it answers, and the thinking counts towards its 2,048-token limit. A hard question can use all of it up before the answer starts; the chat page says so when that happens.
- A long DeepSeek answer keeps its donor busy for up to 5 minutes, and other requests for it wait at most 45 s.
- Credit checks stop casual cheating, not a determined cheat (see `docs/THREAT_MODEL.md`). Keep that in mind before making credits worth more.
- Tokens/sec shown to chat users is reported by the donor, so it is not trustworthy.

## Models (WebLLM ids, vram from WebLLM's own list)
| Option | Model | Suggested for | GPU memory | Download |
|---|---|---|---|---|
| Small | Gemma 3 1B | under 8 GB of RAM, or unknown | 0.7 GB | 0.7 GB |
| Medium | Qwen3.5 2B | 8 GB of RAM | 2.2 GB | 1.1 GB |
| Large | DeepSeek R1 Distill Qwen 7B | 16 GB of RAM or more | 5.1 GB | 4.3 GB |

The site suggests one from the memory the browser reports, and people can choose any. The number is rounded, some browsers never report more than 8 GB, and Firefox and Safari report nothing. Edit `shared/models.ts` to change them. Ids must exist in the pinned `@mlc-ai/web-llm@0.2.89` (pin lives in `web/engine.js`).

## Operations
| What | Where |
|---|---|
| CI/CD | `.github/workflows/ci.yml`: typecheck, tests and smoke test on every push and PR; `wrangler deploy` on `main` using repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (never committed), then a `/healthz` check |
| Status page | `/status` (live donors, queue, error rate, latency percentiles) |
| Endpoints | `/healthz` (liveness/readiness), `/api/status` (JSON), `/metrics` (Prometheus text; set the `METRICS_TOKEN` secret to require a bearer token) |
| Logs | One JSON object per event (`job_done`, `job_failover`, `worker_left` ...), viewable with `npx wrangler tail` or Cloudflare Workers Logs |
| Reliability | 5 s heartbeats, 15 s eviction, 30 s first-token and 120 s job timeouts (300 s for DeepSeek), retry on another donor, bounded queue, per-IP and per-connection rate limits |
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
- Added observability and delivery: Prometheus `/metrics`, JSON structured logs, live status page, GitHub Actions CI/CD (typecheck, 48 tests, smoke test, `wrangler deploy` with repo-secret credentials), plus a runbook with rollback and outage playbooks.
- Hardened the public endpoint and wrote a threat model: per-IP and per-connection rate limits (192 of 200 abusive requests blocked while legitimate traffic stayed at 100%), input validation, Turnstile, Origin checks, output caps and strict plain-text rendering.

## What you still need to do
See `docs/LAUNCH_CHECKLIST.md`.
