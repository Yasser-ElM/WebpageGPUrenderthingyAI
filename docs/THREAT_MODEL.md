# Threat model

Scope: the coordinator (Worker + Durable Objects, or the Node server when self-hosted), private clusters, the chat page and the donor page. Method: list assets, trust boundaries and attackers, then each threat with what the code does today and what is left over. "Residual" items are real gaps, not omissions.

## Assets
1. Donors' devices, GPU time and privacy (their IP is visible to the coordinator).
2. Chat users' prompts (sent to a stranger's browser by design).
3. Availability of the coordinator, and the owner's Cloudflare free-plan quota and account.
4. Secrets: `TURNSTILE_SECRET`, `METRICS_TOKEN`, `CLOUDFLARE_API_TOKEN`, and the invite and owner keys of private clusters.

## Trust boundaries
```
chat tab (untrusted) --WS--> coordinator (trusted, our code) --WS--> donor tab (untrusted)
anyone on the internet ---> /api/status, /healthz, /metrics, static pages
GitHub Actions (trusted, holds deploy token) ---> Cloudflare
```
Nothing in the browser is trusted: both a chat tab and a donor tab can be replaced by a hand-written WebSocket client. All limits are therefore enforced in the coordinator.

## Threats
| # | Threat | Mitigation in code | Residual risk |
|---|---|---|---|
| T1 | **Malicious donor reads prompts** | Prompts are only sent to a donor when a job is dispatched. Chat page and privacy page say prompts go to a stranger. Nothing sensitive should be typed. | Unfixable in this design: the donor must see the prompt to run it. Mitigation is disclosure, not prevention. |
| T2 | **Malicious donor returns junk, harmful text or fake stats** | Output capped (4,000 chars, or 12,000 for DeepSeek, 2,000 per frame); rendered with `textContent`, never HTML; tokens/sec is clamped to 0-1000 and labelled untrusted. | A donor can still return wrong or offensive text. No output filter or cross-checking between donors. |
| T3 | **Donor floods the coordinator or lies about identity** | 16 KB frame cap, JSON schema checks, message-type state machine (a worker cannot send chat, a client cannot send deltas), job ids must match the assigned worker, model allow-list, max 4 donor tabs per IP. | One person with many IPs can register many fake donors and win traffic, or starve real donors. Fake donors can be evicted only by watching for failure patterns. |
| T4 | **Chat client abuses compute or injects a system prompt** | Only `user` / `assistant` roles accepted; the server adds its own fixed system prompt (none for DeepSeek, on its authors' advice); 12 messages, 2,000 chars total; 400-token output cap (2,048 for DeepSeek); 12 req/min per IP, 8/min per connection, 2 in-flight per IP, 6 tabs per IP; Turnstile (when configured). | Prompt injection against the model itself (jailbreaks) is not addressed. Rate limits are per IP in one Durable Object, so shared IPs (schools, VPNs) share quota and botnets bypass it. |
| T5 | **Volumetric DoS** | Cloudflare edge absorbs L3/L4. Queue capped at 50 with 45 s expiry so memory is bounded; oversized frames close the connection; limiter state is swept. Load test shows 192 of 200 abusive requests rejected while legitimate users kept a 100% success rate (`docs/loadtest-results.md`). | Cannot match a determined L7 flood: a single global Durable Object is a bottleneck and a single point of failure. Free-plan quota exhaustion is itself a DoS (WAF rules are the lever). |
| T6 | **Slowloris / stuck jobs** | First-token timeout 30 s, job timeout 120 s (300 s for DeepSeek), heartbeat eviction after 15 s of silence, retry on another donor. | A donor that heartbeats but never answers burns 30 s per request until its turn is retried elsewhere (it is excluded for that job only, not globally). |
| T7 | **Cross-site WebSocket hijacking (CSWSH)** | Worker rejects `/ws` upgrades whose `Origin` host differs from the site host (403). | Non-browser clients can omit `Origin`; that is why limits are enforced server side and not by trusting the page. |
| T8 | **CORS and data exposure on ops endpoints** | `/api/status` is public by design, aggregate counts only, `access-control-allow-origin: *`, no IPs, prompts or ids. `/metrics` requires a bearer token when `METRICS_TOKEN` is set. `/api/config` and static assets use the default same-origin policy. | If `METRICS_TOKEN` is not set, `/metrics` is public (same data class as `/api/status`). Counts could reveal usage patterns; accepted. |
| T9 | **XSS via model output or error text** | `textContent` only. `_headers` adds `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`. Status page renders only server-defined labels. | No Content-Security-Policy yet (pages use inline scripts and a CDN import of WebLLM). A compromised CDN (`esm.run`) would run in the donor page: pinned version, no integrity hash. |
| T10 | **Supply chain** | WebLLM pinned to an exact version; `package-lock.json` committed; CI uses `npm ci`. | Dependabot / `npm audit` not enforced in CI. CDN import unverified (see T9). |
| T11 | **Secret leakage** | Deploy token and Turnstile secret exist only in GitHub / Cloudflare secret stores; `.dev.vars` is git-ignored; workflow requests `contents: read` only; logs never contain prompts, replies, tokens or IPs (redaction tested). | Any collaborator with write access can alter the workflow and read repo secrets: restrict branch protection and use the `production` environment with required reviewers. |
| T12 | **Account takeover** | Passkeys (WebAuthn): one-time challenges, origin and host checked, signature verified, nothing reusable on the server. Account codes are 100 random bits, stored as a hash, with tries limited per IP. Sessions are random, hashed, `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS. Changes are refused from other origins. | Anyone holding an account code can sign in with it, and it cannot be changed yet. |
| T13 | **Credit fraud** | Price and payment are decided by the coordinator, earnings are held until a hidden test question is passed, and daily caps apply. See [Credit abuse](#credit-abuse-t13). | A patient cheat can still make a limited number of credits. Credits have no cash value. |
| T14 | **Input validation gaps** | `validateChat` and every message field checked for type and size; unknown `type` values ignored or closed; unknown models rejected. Tested in `shared/hub.test.ts` and `shared/ops.test.ts`. | No fuzzing yet. Unicode edge cases (zero-width, very long single tokens) pass validation. |
| T15 | **Abuse of the service to generate illegal content** | Fixed system prompt, small models, output cap, privacy page, WAF blocking as a response. | No content moderation, no abuse report channel yet (add a contact email to `web/privacy.html`). |
| T14 | **Stranger gets into a private cluster** | 128-bit random key checked before a donor or chat user can do anything; separate coordinator per cluster; no fallback to the public network for a bad link; the owner can reset the link, which disconnects everyone. | The link is the only credential, so a leaked link gives full access until it is reset. No per-person accounts and no way to remove one device without a reset. |
| T15 | **Invite key leaks through logs, storage or referrer** | The key sits after `#`, is sent only inside the WebSocket or an `Authorization` header, is stored as a SHA-256 hash, and is dropped by the log redactor. `Referrer-Policy: no-referrer`. | Saved clusters (with keys) are in the browser's `localStorage`: anyone using the same browser profile can open them until Forget is pressed. |
| T16 | **Mass cluster creation** | 20 per hour per IP, Turnstile when configured, deletion after 30 idle days, cap of 200 on a self-hosted server. | Many IPs can still create many small Durable Objects. |
| T17 | **Self-hosted server exposed on a network** | HTTP listens on this computer only; other devices use HTTPS; public network and metrics are off; the TLS key is readable by its owner only and git-ignored. | A self-made certificate cannot prove the server's identity, so someone on the same network could impersonate it to a user who clicks through the warning. Anyone who can reach the server can create their own cluster on it. |

## Credit abuse (T13)
Assumption: the sharing tab, the asking tab and the account can all belong to the same cheat, and any of them can be a script.

| Attack | What stops it | What is left |
|---|---|---|
| Report work that was not done | No message lets a device claim credits. The coordinator picks the job, knows its price, and only pays for an answer that reached the asker. Extra fields are ignored. | None known. |
| Return junk instead of running a model | Earnings are pending until that device passes a spot check: a question with a known answer, sent as an ordinary job after its first paid answer and then after every 2 to 8. A fail takes back what the device earned since its last check. At 3 strikes (a pass removes one), everything pending is lost and the account cannot share for 24 hours. | The question bank is small and in this public repo, so a script can recognise and answer checks. This stops lazy cheats, not a determined one. Credits already released are not taken back. |
| Run one honest tab to cover for junk tabs | A pass releases only what that tab earned, plus credits left by tabs that have closed. One pass does not clear the strikes. | None known. |
| Close the tab when a check arrives | Credits waiting on that check are lost. A check that errors or times out is not a strike, but pays nothing and is repeated. | Someone whose connection drops during a check loses up to 8 answers' worth. |
| Chat with yourself or a friend to earn | Nothing is earned from the same account or network, and at most 20 credits a day from any one asker. | Two people on two networks can trade up to that cap. |
| Farm at scale | At most 200 credits a day per account and 300 per network, 5 new accounts a day per network, 4 sharing tabs per account and per network, and Turnstile on sign-up when configured. An IPv6 /64 counts as one network. | Botnets and VPN pools have many networks. Without Turnstile keys, sign-up is limited only by network. |
| Wait for a restart to reset the limits | The account's daily total, strikes and pause are in the database. | Per-network, per-asker and guest counts are in memory only, so that no IP address is stored. They reset when the coordinator restarts. |

A real model can also get an easy question wrong. The pass rate of the real models has not been measured yet: watch `gpushare_spot_checks_passed_total`, `_failed_total` and `_missed_total` on `/metrics`.

## Priorities if time allows
1. Content-Security-Policy and a Subresource Integrity-style self-hosted copy of WebLLM (T9, T10).
2. Per-donor reputation: demote donors whose failure rate or latency is an outlier (T2, T3, T6).
3. Shard the coordinator by model or region so one Durable Object is not a single point of failure (T5).
4. Dependabot and `npm audit --audit-level=high` in CI (T10).
