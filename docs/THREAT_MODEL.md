# Threat model

Scope: the coordinator (Worker + Durable Objects, or the Node server when self-hosted), rooms, and the web pages. "Donor" below means someone who adds their computer to a room. Method: list assets, trust boundaries and attackers, then each threat with what the code does today and what is left over. "Residual" items are real gaps, not omissions.

## Assets
1. Donors' devices, GPU time and privacy (their IP is visible to the coordinator).
2. Chat users' prompts (sent to a stranger's browser by design).
3. Availability of the coordinator, and the owner's Cloudflare free-plan quota and account.
4. Secrets: `TURNSTILE_SECRET`, `METRICS_TOKEN`, `ADMIN_TOKEN`, `CLOUDFLARE_API_TOKEN`, and room codes and owner keys.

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
| T2 | **Malicious donor returns junk, harmful text or fake stats** | Output capped (4,000 chars, or 12,000 for DeepSeek, 2,000 per frame); rendered with `textContent`, never HTML; tokens/sec is clamped to 0-1000 and labelled untrusted. A helper that finishes without a word is replaced by another. | A donor can still return wrong or offensive text. No output filter or cross-checking between donors. |
| T3 | **Donor floods the coordinator or lies about identity** | 16 KB frame cap, JSON schema checks, message-type state machine (a worker cannot send chat, a client cannot send deltas), job ids must match the assigned worker, model allow-list, max 4 donor tabs per IP and room (40 in a locked one). Connections that say nothing for 10 s are closed; each network has a connection cap and each connection a message cap (100 per 10 s, 5,000 for a helper). | One person with many IPs can register many fake donors and win traffic, or starve real donors. Fake donors can be evicted only by watching for failure patterns. |
| T4 | **Chat client abuses compute or injects a system prompt** | Only `user` / `assistant` roles accepted; the server adds its own fixed system prompt (none for DeepSeek, on its authors' advice); 12 messages, 2,000 chars total; 400-token output cap (2,048 for DeepSeek); 12 req/min per IP, 8/min per connection, 2 in-flight per IP, 6 tabs per IP (higher in locked rooms); Turnstile (when configured). "Per IP" means per /64 block for IPv6, because one home can use billions of addresses. | Prompt injection against the model itself (jailbreaks) is not addressed. Rate limits are per IP and room, so shared IPs (schools, VPNs) share quota and botnets bypass it. |
| T5 | **Volumetric DoS** | Cloudflare edge absorbs L3/L4. Queue capped at 50 with 45 s expiry so memory is bounded; oversized frames close the connection; limiter state is swept. Load test shows 192 of 200 abusive requests rejected while legitimate users kept a 100% success rate (`docs/loadtest-results.md`). | Cannot match a determined L7 flood: the Directory (list of rooms) is one Durable Object, and so is each room. Free-plan quota exhaustion is itself a DoS (WAF rules are the lever). |
| T6 | **Slowloris / stuck jobs** | First-token timeout 30 s, job timeout 120 s (300 s for DeepSeek), heartbeat eviction after 15 s of silence, retry on another donor. An empty word piece does not count as a first token. | A donor that heartbeats but never answers burns 30 s per request until its turn is retried elsewhere (it is excluded for that job only, not globally). |
| T7 | **Cross-site WebSocket hijacking (CSWSH)** | Worker rejects `/ws` upgrades whose `Origin` host differs from the site host (403). The Node server does the same. | Non-browser clients can omit `Origin`; that is why limits are enforced server side and not by trusting the page. |
| T8 | **CORS and data exposure on ops endpoints** | `/api/status` is public by design, aggregate counts only, `access-control-allow-origin: *`, no IPs, prompts or ids. `/metrics` requires a bearer token when `METRICS_TOKEN` is set. `/api/config` and static assets use the default same-origin policy. | If `METRICS_TOKEN` is not set, `/metrics` is public (same data class as `/api/status`). Counts could reveal usage patterns; accepted. |
| T9 | **XSS via model output or error text** | `textContent` only. `_headers` adds `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`. Status page renders only server-defined labels. A Content-Security-Policy stops scripts from other sites, plugins, and other sites framing the pages. The WebLLM library is checked against a SHA-384 fingerprint before it runs. | The policy still allows inline scripts, because every page has one, so it would not stop code injected into the page itself. |
| T10 | **Supply chain** | WebLLM pinned to an exact version; `package-lock.json` committed; CI uses `npm ci`. WebLLM is refused if the CDN sends anything but the expected file. | Dependabot / `npm audit` not enforced in CI. |
| T11 | **Secret leakage** | Deploy token and Turnstile secret exist only in GitHub / Cloudflare secret stores; `.dev.vars` is git-ignored; workflow requests `contents: read` only; logs never contain prompts, replies, tokens or IPs (redaction tested). | Any collaborator with write access can alter the workflow and read repo secrets: restrict branch protection and use the `production` environment with required reviewers. |
| T12 | **Input validation gaps** | `validateChat` and every message field checked for type and size; unknown `type` values ignored or closed; unknown models rejected. Tested in `shared/hub.test.ts` and `shared/ops.test.ts`. | No fuzzing yet. Unicode edge cases (zero-width, very long single tokens) pass validation. |
| T13 | **Abuse of the service to generate illegal content** | Fixed system prompt, small models, output cap, privacy page, WAF blocking as a response. | No content moderation, no abuse report channel yet (add a contact email to `web/privacy.html`). |
| T14 | **Stranger gets into a locked room** | The code is checked before anyone can chat, help or see who is inside. About 40 random bits, with 10 wrong tries per IP and room in 10 minutes, checked one at a time so parallel guesses don't slip through. Getting a new code disconnects everyone. | The code is shared by everyone, so a leaked code works until it is changed, and one person cannot be removed alone. |
| T15 | **Room code or owner key leaks** | Sent only inside the WebSocket or an `Authorization` header, stored as SHA-256 hashes, dropped by the log redactor. `Referrer-Policy: no-referrer`. | Both are kept in the browser's `localStorage`: anyone using the same browser profile can use them. Someone who could read the stored hashes could work out a code offline; the owner key is out of reach. |
| T16 | **Mass room creation or offensive names** | 20 new rooms per hour per IP, 500 in total, Turnstile when configured, deletion after 7 unused days. Names are cleaned of control characters, capped at 40 and shown as plain text. `ADMIN_TOKEN` deletes any room. | Many IPs could fill the list. No name filter: the owner has to notice and delete. |
| T17 | **Self-hosted server exposed on a network** | HTTP listens on this computer only; other devices use HTTPS; the TLS key is readable by its owner only and git-ignored. Requests for a host name the server does not know are refused, which stops DNS rebinding (a hostile site pointing its own name at `127.0.0.1`). A malformed address can no longer stop the server. | A self-made certificate cannot prove the server's identity, so someone on the same network could impersonate it to a user who clicks through the warning. Anyone who can reach the server can start a room on it, and see the list and `/api/status`. |

## Priorities if time allows
1. Move inline scripts into files so the Content-Security-Policy can forbid inline ones (T9).
2. Per-donor reputation: demote donors whose failure rate or latency is an outlier (T2, T3, T6).
3. A report button and name filter for rooms (T13, T16).
4. Dependabot and `npm audit --audit-level=high` in CI (T10).
