# Runbook

Audience: whoever is on call for this service (today: the owner). Everything here is a command or a link you can use at 2 a.m.

## Service at a glance
| Piece | What | Where |
|---|---|---|
| Worker | Routes HTTP, checks WebSocket `Origin`, serves static pages | `worker/src/index.ts` |
| Durable Object `HubDO` ("main") | The Directory: list of rooms and site-wide metrics. Chats never pass through it | `shared/directory.ts` |
| Durable Objects `HubDO` ("room:<id>") | One per room: queue, balancer, limits. Log lines carry `room`. Only the name, model, hashes and dates are stored | `shared/rooms.ts`, `shared/hub.ts` |
| Helping tabs ("donors", or "workers" in logs) | Browsers running WebLLM. Untrusted, come and go | `web/engine.js` |
| Status page | Live view of all rooms together | `/status` (reads `/api/status`) |

Because live state is in memory, **a deploy or Durable Object restart drops every WebSocket**. Donor tabs and chat tabs reconnect on their own (backing off up to 15 s); in-flight answers fail once. Deploy in quiet hours when you can.

## Where to look first
| Question | Command / URL |
|---|---|
| Is it up? | `curl -s https://<site>/healthz` (`ready:false` means up but no donors) |
| What is happening right now? | `https://<site>/status` or `curl -s https://<site>/api/status \| jq` |
| Prometheus metrics | `curl -H "Authorization: Bearer $METRICS_TOKEN" https://<site>/metrics` |
| Live logs | `npx wrangler tail --format json \| jq 'select(.logs[0].message[0] \| fromjson? \| .level=="warn")'` or Cloudflare dashboard > Workers > Logs |
| Last deploys | `npx wrangler deployments list` |

Log lines are JSON, one event per line: `worker_joined`, `worker_left`, `worker_heartbeat_timeout`, `job_queued`, `job_dispatched`, `job_done`, `job_failover`, `request_failed`, `request_rejected`. They contain ids, models, counts and timings, never prompts, replies or IP addresses. Follow one request with its `job` id.

## Deploy
Normal path: merge to `main`. Cloudflare Workers Builds, connected to this repo, builds and deploys it. The result shows on the commit as the check "Workers Builds: webpagegpurenderthingyai". Then open `/healthz` to confirm.

GitHub Actions (`.github/workflows/ci.yml`) only runs tests. Cloudflare does not wait for them, so merge only when the pull request's checks are green.

One-time setup:
1. Cloudflare dashboard > Workers & Pages > `webpagegpurenderthingyai` > Settings > Builds: connect this GitHub repo with `main` as the production branch (already done). GitHub needs no Cloudflare token.
2. Recommended: GitHub repo > Settings > Branches: protect `main` and require the "Typecheck and test" and "Self-host image" checks, so code that fails them can't be merged and deployed.
3. Runtime secrets live in Cloudflare, not GitHub: `npx wrangler secret put TURNSTILE_SECRET`, `npx wrangler secret put METRICS_TOKEN`, `npx wrangler secret put ADMIN_TOKEN` (any long random text).

Manual deploy (only if Workers Builds is broken): `npm ci && npm run typecheck && npm test && npx wrangler deploy`.

## Rollback
Symptom after a deploy: `/healthz` fails, error rate on `/status` climbs, or donors cannot register.
1. `npx wrangler deployments list` to find the last good version id.
2. `npx wrangler rollback <version-id> --message "rollback: <reason>"`. Takes effect in seconds. Donors and chat tabs reconnect.
3. Confirm: `/healthz`, then watch `/status` for 5 minutes (healthy donors return, error rate drops).
4. Revert the bad commit on `main` so the next deploy does not bring it back, and write a post-mortem (`docs/postmortems/TEMPLATE.md`).

Limits: rollback restores code and config. It does not undo a Durable Object migration (`migrations` in `wrangler.jsonc`), so never ship a migration and a risky code change together. Secrets are not versioned: keep the previous Turnstile secret until the new one is verified.

## Debug an outage
Start with `/healthz` and `/api/status`, then pick the row that matches.

**A. Site unreachable or `/healthz` not 200**
1. `https://www.cloudflarestatus.com` for a platform incident.
2. `npx wrangler tail`: look for exceptions on every request (bad deploy: roll back).
3. Free-plan limits exhausted (Workers requests, Durable Object duration) show as 1015/1027-style errors. Dashboard > Workers > Metrics. Remedies: wait for the daily reset, lower traffic, or upgrade only if you decide to.

**B. Up, but `ready:false` / "No donors online"**
1. This is a supply problem, not a bug, unless it follows a deploy. After a restart, donors take up to 30 s to reconnect.
2. `worker_heartbeat_timeout` logs in bulk mean donors' networks are dropping; `worker_left` right after `worker_joined` means registration is being rejected (check for `too_many_workers`, `bad_model` or `wrong_code`; a model removed from `shared/models.ts` breaks rooms that use it).
3. Open a room and press Add this computer yourself (`?mock=1` for a no-GPU test).

**C. Chat requests fail: high error rate**
1. `/api/status` > `errorsByCode`.
   - `worker_error` / `worker_lost`: donor tabs crashing (usually GPU out of memory on a big model). Check `byModel`; suggest rooms with a smaller model. Single failures are retried once on another donor (`failovers`).
   - `timeout`: no donor produced a first token in 30 s or the queue wait exceeded 45 s. Compare `queueDepth` with healthy donors.
   - `no_workers`: see B.
   - `busy`: queue (50) is full: demand exceeds donor supply. Shedding is working as designed.
2. Slow but not failing: `latencyMs.timeToFirstToken.p95` high means slow GPUs or model loading; `queueWait.p95` high means too few donors.

**D. Abuse or DoS** (`rate_limited` spiking, one model flooded, or bills/limits rising)
1. `rate_limited` is the limits working: per IP and room 12 requests/min, 2 in flight, 6 chat tabs, 4 donor tabs (more in locked rooms). No action needed unless it hurts legitimate users behind shared IPs.
2. Block at the edge: Cloudflare dashboard > Security > WAF > custom rule (IP, ASN or country) with action Block, or a rate-limiting rule on `/ws`.
3. Turnstile not enforced? `curl /api/config`: `turnstileSiteKey` should not be null in production.
4. Kill switch: `npx wrangler delete` removes the Worker entirely (redeploy later by hand, see Deploy). Less drastic: roll back to a version, or add a WAF rule that blocks `/ws`.

**E. Memory or CPU concerns in the Durable Object**
Rate limiter maps are swept every 5 s; queue is capped. Each room has its own. If `clients_connected` is very large, check for connection leaks: `worker_left` and `job_done` logs should keep pace with joins. A restart (deploy) drops every connection.

**F. Trouble with a room**
1. "That code didn't work": whoever made the room may have got a new code. Codes with 8 characters are from before chats were sealed: only browsers that saved one can still use it, so the owner should get a new code. After 10 wrong tries, wait 10 minutes.
2. "This room doesn't exist any more": deleted, or unused for 7 days. Start a new one. Nothing can be recovered.
3. No lock or delete buttons: they only appear in the browser that made the room.
4. Offensive name or abuse: `curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" https://<site>/api/rooms/<id>`. The id is the part after `#` in the room's address.
5. Self-hosted server: see the Problems section of `docs/SELF_HOSTING.md`.

## Routine checks (weekly)
- `/status`: error rate over a week of normal use should be near 0 outside donor churn.
- Cloudflare usage vs free-plan limits.
- `npm audit` and dependency updates (`@mlc-ai/web-llm` is pinned in `web/engine.js`; re-test model ids when changing it).
- Re-run `npm run loadtest` after changes to `shared/hub.ts` and compare with `docs/loadtest-results.md`.

## Alerts (suggested, not configured)
There is no pager. Cheap options: an uptime monitor on `/healthz` (UptimeRobot, Cloudflare Health Checks), and a Cloudflare Notification for Workers error rate. Suggested thresholds: `/healthz` failing 2 consecutive checks; service error rate above 10% over 5 minutes with at least 20 requests; zero healthy donors for 15 minutes during hours you want to be live.
