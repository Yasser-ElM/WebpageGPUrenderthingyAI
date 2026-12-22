# Splitting one model across computers

Experiment, at `/split`. Not linked from the site's menu and not connected to rooms yet. In a room, every computer runs a whole copy of the model. Here each computer holds only some of its layers, so a group can run a model too big for any one of them. Adding computers makes room for a bigger model. It does not make answers faster.

## How it works
1. The **Host** (the person chatting) turns text into numbers and runs the first layers.
2. It sends the half-finished numbers to the next **helper** over WebRTC, which runs its layers and sends them back.
3. After the last helper, the Host scores every word and picks the next one. Repeat for each word.

Each computer reads the model's header, then downloads only its own layers with HTTP range requests, and keeps them in the browser's cache. Layers are shared out in proportion to the memory each computer offers. A helper refuses more than it offered, and only loads models listed in `web/split/models.js`.

If a computer leaves, the answer pauses and the text so far is kept. The layers are shared out again if the rest have room, otherwise the Host waits for someone to join. The group then re-reads the chat and carries on from the same word.

| File in `web/split/` | Role |
|---|---|
| `gguf.js` | Reads GGUF model files in pieces |
| `quant.js` | Converts Q4_0, Q4_1, Q4_K, Q8_0, Q6_K and plain weights to the two formats the GPU code uses |
| `gpu.js` | The engine: WGSL programs, and `Stage`, one computer's group of layers |
| `tokenizer.js` | Text to word pieces and back |
| `plan.js` | Who holds which layers |
| `link.js` | WebRTC connection, invite codes, message format |
| `group.js` | Host and helper logic, recovery |
| `page.js` | The page |

Supported models: Llama-type with ordinary positions (SmolLM2), Qwen2 and Qwen3, as GGUF files. Context: 2,048 word pieces.

## Try it
- **One computer:** open `/split`, press "Open a helper tab here", then "Load the model".
- **Two computers:** press "Invite another computer", send the link, paste back the reply code. No server carries the numbers.
- `?delay=20&mbps=20` on both ends pretends the connection is slower. `?half` sends 16-bit numbers. `?exact` always picks the likeliest word.

## What was checked (2026-12-22)
All of this ran in Chromium with SwiftShader, which runs the real WebGPU code on the **processor**. **Nothing here has run on a real graphics card yet**, so the speeds say nothing about real ones.

| Check | Result |
|---|---|
| SmolLM2 135M (Q4_1) against PyTorch, one 60-piece answer | Every piece the same; scores within 5e-5 |
| Random tiny Qwen2 and Qwen3 models against PyTorch | Same top pick; scores within 1% (weights stored in 6 and 16 bits are rounded to 8) |
| Split across two tabs, and three tabs with 20 ms each way | Same text as unsplit |
| Two separate browser profiles joined by codes, on one machine | Same text |
| Helper closed mid-answer, with and without room to spare | Carried on, same text |
| Share downloaded by the helper (15 of 30 layers) | 33 MB of 98 MB |
| Time on the connection per word piece | About 2 ms between tabs, 87 ms with two helpers at 20 ms each way |

Run it again: `npm run dev`, then `node scripts/split-check.mjs <SmolLM2-135M-Instruct.Q4_1.gguf> [--gpu]` (needs Playwright). Unit tests: `server/src/split.test.ts`.

**Not tried:** a real graphics card, two physical computers, a real internet connection, downloading from Hugging Face, and any real Qwen model.

## Known limits
- Each helper adds a full round trip to every word, because numbers come back to the Host each time. Sending straight from helper to helper would cut that.
- There is no relay, so some networks will block the connection.
- Nothing checks a helper's maths. A helper could send back wrong numbers, and could work out some of the chat from what it receives.
- A model is limited by the largest single piece of memory the graphics card allows (shown at `/check`).
