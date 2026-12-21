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
| T13 | **Credit fraud** | The coordinator sets the price and decides who earned it; a device cannot report its own work. No credits for answering your own account or network. Failed answers are refunded. | **Open.** A device can return junk and still earn, and one person can use two accounts on two networks. Spot checks, daily caps and Turnstile on sign-up are planned as separate work. Credits have no cash value. |
| T14 | **Input validation gaps** | `validateChat` and every message field checked for type and size; unknown `type` values ignored or closed; unknown models rejected. Tested in `shared/hub.test.ts` and `shared/ops.test.ts`. | No fuzzing yet. Unicode edge cases (zero-width, very long single tokens) pass validation. |
| T15 | **Abuse of the service to generate illegal content** | Fixed system prompt, small models, output cap, privacy page, WAF blocking as a response. | No content moderation, no abuse report channel yet (add a contact email to `web/privacy.html`). |
| T14 | **Stranger gets into a private cluster** | 128-bit random key checked before a donor or chat user can do anything; separate coordinator per cluster; no fallback to the public network for a bad link; the owner can reset the link, which disconnects everyone. | The link is the only credential, so a leaked link gives full access until it is reset. No per-person accounts and no way to remove one device without a reset. |
| T15 | **Invite key leaks through logs, storage or referrer** | The key sits after `#`, is sent only inside the WebSocket or an `Authorization` header, is stored as a SHA-256 hash, and is dropped by the log redactor. `Referrer-Policy: no-referrer`. | Saved clusters (with keys) are in the browser's `localStorage`: anyone using the same browser profile can open them until Forget is pressed. |
| T16 | **Mass cluster creation** | 20 per hour per IP, Turnstile when configured, deletion after 30 idle days, cap of 200 on a self-hosted server. | Many IPs can still create many small Durable Objects. |
| T17 | **Self-hosted server exposed on a network** | HTTP listens on this computer only; other devices use HTTPS; public network and metrics are off; the TLS key is readable by its owner only and git-ignored. | A self-made certificate cannot prove the server's identity, so someone on the same network could impersonate it to a user who clicks through the warning. Anyone who can reach the server can create their own cluster on it. |

## Priorities if time allows
1. Content-Security-Policy and a Subresource Integrity-style self-hosted copy of WebLLM (T9, T10).
2. Per-donor reputation: demote donors whose failure rate or latency is an outlier (T2, T3, T6).
3. Shard the coordinator by model or region so one Durable Object is not a single point of failure (T5).
4. Dependabot and `npm audit --audit-level=high` in CI (T10).
