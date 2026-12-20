# Architecture

## Model choice
Gemma 4 E2B (effective 2B, web build `litert-community/gemma-4-E2B-it-litert-lm`), run with LiteRT-LM.js
(`@litert-lm/core`). Chosen because target Chromebooks (Lenovo 300e 2nd gen) have ~4 GB RAM, too little for E4B (~3.3 GB GPU memory).
E2B's footprint is unverified: run `web/check.html` on each device first. WebLLM does not support Gemma 4 yet
(mlc-ai/web-llm#810 open). Newer 8 GB Chromebooks can swap `MODEL_URL` to E4B. Each device runs a full copy, so the
load balancer adds throughput and availability across many Chromebooks.

## Options
**A. Replica per tab + load balancer (recommended MVP, built).** Each tab loads Gemma 4 E2B.
Coordinator spreads requests. Gains throughput and concurrency, simple, robust to tabs dropping out.

**B. Pipeline/layer sharding across tabs.** Each tab holds a slice of layers of a larger model (9B+), activations
are passed over WebSocket/WebRTC. Only way to run a model too big for one device, but every token crosses
the network once per stage, so latency is poor and no mature browser framework does this; one dropped tab breaks the model.
High effort, research-grade.

## Recommendation
Build A first (this scaffold). Then add B as Stage 2 only if time allows, as a clearly labelled experiment
(e.g. a 2-stage split of a small model to prove the activation-passing path and measure the network cost).
That gives a working demo plus an honest research story for scholarships.

## Components
- `server/src/balancer.ts`: scoring = (inflight+1) x EWMA time-to-first-token; skips stale (no heartbeat 15s) and saturated workers.
- `server/src/index.ts`: HTTP (static + `POST /api/chat` NDJSON stream + `/api/stats`), WebSocket `/ws` for workers, request queue, failure handling.
- `web/worker.html`: loads LiteRT-LM.js, registers, heartbeats, streams deltas back.
- `web/index.html`: chat client + stats.

Protocol (worker): `register{model}`, `heartbeat`, `job{id,messages}` in, `delta|done|error{id}` out.
