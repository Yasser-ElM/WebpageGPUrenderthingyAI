# Architecture

```
chat page ──WebSocket──► Cloudflare Worker ──► Durable Object "Hub" ◄──WebSocket── donor tabs (WebLLM, WebGPU)
```
- **Worker** (`worker/src/index.ts`): serves static pages, `/api/config`, checks WebSocket Origin, forwards `/ws` to the single Hub Durable Object.
- **Hub** (`shared/hub.ts`): transport-independent coordinator. Registers donors (allow-listed models only), validates chat requests, applies limits, queues jobs, picks a donor with the balancer, streams tokens back, cancels, retries once if a donor drops before the first token. In memory only; nothing is logged.
- **Balancer** (`shared/balancer.ts`): per-model, score = (in-flight + 1) x EWMA time-to-first-token; skips donors with no heartbeat for 15 s or already busy.
- **Limits** (`shared/limits.ts`): all caps and rate limits in one place.
- **Node dev server** (`server/src/index.ts`): same Hub over `ws` for local testing.
- **Pages** (`web/`): `index.html` chat, `donate.html` donor (WebLLM, consent, stop), `check.html` WebGPU check, `privacy.html`.

Protocol: donor `hello{role:worker,model}`, `heartbeat`, `delta|done|error{id}`; server `job{id,messages,maxTokens}`, `cancel{id}`. Client `hello{role:client,turnstile?}`, `chat{model,messages}`, `cancel`; server `stats`, `queued`, `routed`, `delta`, `done`, `error`.

## Why replicas, not sharding
Each donor runs a whole small model, so the balancer adds throughput and availability. Splitting one bigger model across tabs would send activations over the network for every token, which is slow and fragile with strangers' devices. Treat it as a future experiment.
