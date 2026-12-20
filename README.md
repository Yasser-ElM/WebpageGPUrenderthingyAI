# Community GPU Chat (WebGPU + WebLLM)

Anyone can open a web page and donate their GPU. Their browser tab runs a small open
model with WebLLM (WebGPU). Visitors chat on another page; a coordinator on Cloudflare
routes each request to a donor tab, picking the least busy and fastest one.

```
chat page --WebSocket--> Cloudflare Worker + Durable Object (queue, balancer, limits) --WebSocket--> donor tabs (WebLLM on GPU)
```
Diagram: `docs/diagram.svg`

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

`npm test` runs the coordinator tests. `npm run typecheck` checks both the Node and Worker builds.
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
- WebSocket Origin check on Cloudflare. Prompts are never logged or stored (`observability` is off).
- Donors must tick a consent box, can press Stop at any time, and see a notice that they will run strangers' prompts. Chat users are told their prompts go to a stranger's browser.
- If a donor drops before the first token, the request is retried once on another donor.

## Honest limitations
- Donors are untrusted. A modified donor page can read prompts or return junk. Never send sensitive data.
- Rate limiting is per IP in memory in one Durable Object. Shared IPs (schools, VPNs) share a limit.
- Small models (1B-2B) are weak: fine for chat and short writing, poor at hard reasoning and facts.
- Gemma 4 E2B needs about 3.4 GB of GPU memory and may not load on many laptops.
- Tokens/sec shown to chat users is reported by the donor, so it is not trustworthy.

## Models (WebLLM ids, vram from WebLLM's own list)
Gemma 3 1B (0.7 GB), Llama 3.2 1B (0.9 GB), Gemma 2 2B 1k (1.6 GB), Gemma 4 E2B (3.4 GB). Edit `shared/models.ts` to change them. Ids must exist in the pinned `@mlc-ai/web-llm@0.2.89` (pin lives in `web/donate.html`).

## Resume bullets
- Built a public volunteer-compute network where browser tabs donate WebGPU power to run open LLMs, with no installs.
- Wrote a Cloudflare Workers + Durable Objects coordinator: WebSocket registration, heartbeat health, model-aware latency/load balancing, queueing, failover and cancellation.
- Hardened a public endpoint: Turnstile, per-IP and per-connection rate limits, input validation, output caps, strict plain-text rendering, opt-in donor consent.
- Test suite for the coordinator logic (11 tests) shared between Node dev server and the Cloudflare runtime.

## What you still need to do
See `docs/LAUNCH_CHECKLIST.md`.
