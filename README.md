# GPU Share (WebGPU + WebLLM)

**Live site: https://webpagegpurenderthingyai.ye96911.workers.dev**

Chat with open AI models that run in people's browser tabs, using WebLLM (WebGPU). No account, no credits. It is for computers: phones and tablets are not supported.

Two ways to use it:
- **On your own:** the model runs in your own tab. Chats never leave the computer.
- **In a room:** pick a room from the public list, or start one. Each room runs one model on the computers of the people in it. You can just chat, or add your computer's power too. Rooms are open, or locked with a room code.

Each computer that helps runs the whole model. More computers means more people get answers at once, and weak devices can use models too big for them. It does not make a single answer faster or smarter.

```
chat tab --WebSocket--> matchmaker for that room (Cloudflare Durable Object: queue, balancer, limits) --WebSocket--> helping tabs (WebLLM on GPU)
```
Questions and answers are sealed between the two tabs, so the matchmaker carries boxes it can't open: `docs/SEALED_CHATS.md`.
Diagram: `docs/diagram.svg`. Live status page: `/status`.

## Run your own server
Double-click `start.bat` (Windows), run `./start.sh` (Mac, Linux), or:
```
npm install && npm start                                  # Node.js 22+
LAN_HOST=<your computer's address> docker compose up -d   # or Docker
```
Your browser opens at `http://localhost:8080`: start a room and open its address on your other computers. They join over HTTPS with a certificate the server makes itself, because WebGPU needs HTTPS. Details, settings and tunnels: `docs/SELF_HOSTING.md`.

**Split rooms:** a room can also cut one big model into parts, one per computer, to run a model none of them could run alone. It is slower, and answers pause if a computer leaves. `/split` is the engine's test page. See `docs/SPLIT_MODEL.md`.

## Pages
| Page | What it does |
|---|---|
| `/welcome` | Intro, shown on the first visit |
| `/` | Chat, on this computer or in the room named after `#` |
| `/rooms` | The list of rooms, and the form to start one |
| `/settings` | Theme, chat options, models saved in the browser's cache |
| `/status`, `/check`, `/host` | Site status, WebGPU check, self-host guide |

The old addresses `/share`, `/donate`, `/devices` and `/cluster` lead to `/rooms`.

## Rooms
- **Room code:** 12 characters, such as `ABCD-2345-WXYZ`, made in the owner's browser. The site never receives it, only a value worked out from it, and stores a hash of that. The code also protects the room's chats (`docs/SEALED_CHATS.md`). After 10 wrong codes in 10 minutes, a network has to wait.
- **Whoever made the room** can lock it, unlock it, get a new code or delete it, from the browser they made it in. Clearing that browser's data loses this.
- **Everyone can see** each room's name, model, lock and how busy it is, in the list.
- **Clean-up:** rooms unused for 7 days are deleted. A site holds 500 at most.
- **Site owner:** set the `ADMIN_TOKEN` secret to be able to delete any room: `curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" https://<site>/api/rooms/<id>`.

## Develop locally (desktop Chrome or Edge)
`npm run dev` behaves like the public site.
```
npm install
npm run dev                      # http://localhost:8080
```
1. Open `http://localhost:8080/check.html` to see if WebGPU works on that computer.
2. Open `http://localhost:8080/rooms`, start a room, and press **Add this computer**. The first time, it loads the model (0.7 to 5.1 GB, then kept in the browser's cache).
3. Open the room in another tab and chat. Add a second computer to watch chats spread out.
4. No GPU? Add `?mock=1`, such as `/rooms?mock=1`: it skips the model and sends fake replies, which tests the whole network path.

WebGPU only works on `localhost` or HTTPS. For a second laptop, use `npm start` (see above) or the deployed site.

`npm test` runs the unit tests (104). `npm run smoke` boots the server in both modes and routes requests end to end (add `-- http://localhost:8787` to test a running `dev:cf`). `npm run loadtest` runs the load test (about 4 minutes). `npm run typecheck` checks both the Node and Worker builds.
`npm run dev:cf` runs the real Cloudflare Worker locally (needs `wrangler`, installed by `npm install`).

## Deploy to Cloudflare (free plan)
1. `npm install`
2. `npx wrangler login` (opens a browser, sign in to your Cloudflare account)
3. `npx wrangler deploy`. Your site appears at `https://webpagegpurenderthingyai.<your-subdomain>.workers.dev`.

This uses a Worker with static assets and one SQLite-backed Durable Object (the free plan requires SQLite-backed ones).
Each room is its own Durable Object, holding its WebSockets in memory, and one more keeps the list of rooms. Check Cloudflare's current free-plan limits before a launch (requests per day, Durable Object duration).

### Turn on the human check (recommended before sharing publicly)
1. Cloudflare dashboard > Turnstile > Add widget, add your `workers.dev` hostname, get a **site key** and **secret key**.
2. Put the site key in `wrangler.jsonc` under `vars.TURNSTILE_SITEKEY`.
3. Deploy, so the site key is live first. Setting the secret before that locks everyone out.
4. `npx wrangler secret put TURNSTILE_SECRET` and paste the secret (or add it in the dashboard under the Worker's Settings > Variables and Secrets).
5. That takes effect right away. Starting a room and chatting in an open one now require the check. Locked rooms ask for the code instead.

## Safety built in
- Model output is rendered with `textContent` only (no HTML injection).
- Chats are sealed end to end (ECDH, HKDF, AES-GCM). The matchmaker refuses unsealed ones. Tests play a dishonest matchmaker (`shared/sealed.test.ts`).
- The helping computer accepts only `user`/`assistant` turns and adds a fixed system prompt.
- Limits (in `shared/limits.ts`): 2,000 prompt characters and 12 turns (checked by the helping computer), 400 output tokens and 4,000 characters (2,048 and 12,000 for DeepSeek, set in `shared/models.ts`), 12 requests/min per IP, 8/min per connection, 2 in-flight per IP, 4 helping tabs and 6 chat tabs per IP and room, 16 KB per message, queue cap and timeouts.
- A helping tab may only run its room's model, which comes from a fixed list (`shared/models.ts`).
- WebSocket Origin check on Cloudflare. Prompts, replies and IP addresses are never logged or stored. Logs and `/api/status` hold only ids, counts and timings (a unit test checks that logging cannot leak prompt text).
- Each room has its own matchmaker, so chats, queues and limits never mix. Locked rooms have higher per-IP limits, because a home or classroom shares one address.
- People see what adding their computer means before they press the button, and can stop at any time. Everyone who chats in a room is told not to type anything private.
- If a helping computer drops, errors or goes silent, the request is retried once on a different one (a partial answer is discarded and restarted).
- A computer whose tab went to sleep is shown as "Paused, tab went to sleep" and gets no chats until it wakes up.

## Honest limitations
- Helping computers are untrusted. The one that answers can read the chat or return junk. Never send sensitive data.
- Sealing protects chats on the way, but the page that does it comes from the site, so you still trust whoever runs it. In open rooms a dishonest site could swap keys. See `docs/SEALED_CHATS.md`.
- Rate limiting is per IP and room, in memory. Shared IPs (schools, VPNs) share a limit.
- The small and medium models (1B-2B) are weak: fine for chat and short writing, poor at hard reasoning and facts.
- DeepSeek R1 7B needs about 5 GB of GPU memory. A 16 GB laptop with integrated graphics shares its RAM with the GPU, but a separate graphics card needs that much memory of its own.
- DeepSeek thinks before it answers, and the thinking counts towards its 2,048-token limit. A hard question can use all of it up before the answer starts; the chat page says so when that happens.
- A long DeepSeek answer keeps its computer busy for up to 5 minutes, and other requests for it wait at most 45 s.
- Room names are public and nobody checks them. The site owner can delete a room with `ADMIN_TOKEN`.
- A browser can freeze a background tab. The site notices and says so, but cannot prevent it.
- Tokens/sec shown to chat users is reported by the helping computer, so it is not trustworthy.

## Models (WebLLM ids, vram from WebLLM's own list)
| Model | Good for | GPU memory | Loads |
|---|---|---|---|
| Gemma 3 1B | under 8 GB of RAM, or unknown | 0.7 GB | 0.7 GB |
| Qwen3.5 2B | 8 GB of RAM | 2.2 GB | 1.1 GB |
| DeepSeek R1 Distill Qwen 7B | 16 GB of RAM or more; maths and logic | 5.0 GB | 4.3 GB |
| Qwen3.5 4B | rooms with a few decent laptops | 3.8 GB | 2.4 GB |
| Qwen3.5 9B | rooms with one or two gaming PCs; the strongest here | 6.3 GB | 5.1 GB |
| Qwen2.5 Coder 7B | rooms about code | 5.0 GB | 4.3 GB |

The first three are offered for running on your own. All six can be picked for a room.

The site suggests one from the memory the browser reports, and people can choose any. The number is rounded, some browsers never report more than 8 GB, and Firefox and Safari report nothing. Edit `shared/models.ts` to change them. Ids must exist in the pinned `@mlc-ai/web-llm@0.2.89` (pin lives in `web/engine.js`).

## Operations
| What | Where |
|---|---|
| Tests (CI) | `.github/workflows/ci.yml`: typecheck, tests, smoke test and self-host image check on every PR and every push to `main` |
| Deploys | Cloudflare Workers Builds, connected to this repo: every push to `main` goes live, and pull requests get a preview. No Cloudflare token is stored in GitHub |
| Status page | `/status` (rooms, computers helping, queue, error rate, latency percentiles) |
| Endpoints | `/healthz` (liveness/readiness), `/api/status` (JSON), `/metrics` (Prometheus text; set the `METRICS_TOKEN` secret to require a bearer token) |
| Logs | One JSON object per event (`job_done`, `job_failover`, `worker_left` ...), viewable with `npx wrangler tail` or Cloudflare Workers Logs |
| Reliability | 5 s heartbeats, 15 s eviction, 30 s first-token and 120 s job timeouts (300 s for DeepSeek), retry on another computer, bounded queue, per-IP and per-connection rate limits |
| Docs | `docs/RUNBOOK.md` (deploy, rollback, debug an outage), `docs/THREAT_MODEL.md`, `docs/architecture.md`, `docs/loadtest-results.md`, `docs/postmortems/` |

## Measured results
From `npm run loadtest` (real coordinator code over real WebSockets; donors are simulated by timers, so this measures the coordinator, not GPUs; full method and caveats in `docs/loadtest-results.md`):
- Coordinator adds **1 ms p50 / 2 ms p99** to a request (100 sequential requests).
- 500 requests from 100 concurrent users on 20 donors: **100% success**, 13.6 requests/s.
- 30% of donors killed mid-run: **400/400 requests still succeeded** (6 transparently retried). The first version lost 5/400, which is how the mid-answer restart bug was found (see post-mortem).
- Overload (120 simultaneous requests, 10 donors): **60 served, 60 rejected immediately** with `busy`, queue held at its cap of 50.
- One IP sending 200 requests: **192 rejected**, legitimate users at **60/60 success**.

## Resume bullets
Only numbers measured by the load test in this repo (simulated donors on one machine, so say "load-tested" and not "in production").
- Built a peer-powered AI chat site on Cloudflare Workers and Durable Objects: people join public or code-locked rooms, their browser tabs run open LLMs with WebGPU, and a WebSocket coordinator per room load-balances requests across them with queueing, heartbeat health checks and automatic failover.
- Load-tested the coordinator with 120 concurrent WebSocket clients: 100% success on 500 steady-state requests with 1 ms median routing overhead, and 400/400 successful requests while 30% of donors were killed mid-run; the chaos test exposed a failover bug (5/400 lost) that I fixed and documented in a post-mortem.
- Added observability and delivery: Prometheus `/metrics`, JSON structured logs, live status page, GitHub Actions CI (typecheck, unit tests, smoke test), automatic Cloudflare deploys from `main`, plus a runbook with rollback and outage playbooks.
- Hardened the public endpoint and wrote a threat model: per-IP and per-connection rate limits (192 of 200 abusive requests blocked while legitimate traffic stayed at 100%), input validation, Turnstile, Origin checks, output caps and strict plain-text rendering.

## What you still need to do
See `docs/LAUNCH_CHECKLIST.md`.
