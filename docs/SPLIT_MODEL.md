# Splitting one model across computers

The engine behind split rooms. `/split` is its own test page, not linked from the site's menu. In an ordinary room, every computer runs a whole copy of the model. Here each computer holds only some of its layers, so a group can run a model too big for any one of them. Adding computers makes room for a bigger model. It does not make answers faster.

## How it works
1. The **Host** (the person chatting) turns text into numbers and runs the first layers.
2. It sends the half-finished numbers to the next **helper** over WebRTC, which runs its layers and passes them straight to the helper after it.
3. The last helper sends one word's numbers back. The Host scores every word and picks the next one. Repeat for each word.

Each computer reads the model's header, then downloads only its own layers with HTTP range requests, and keeps them in the browser's cache. How many layers each computer gets depends on its memory and speed, see "Who gets how much" below. A helper refuses more than it can hold, and only loads models listed in `web/split/models.js`.

If a computer leaves, the answer pauses and the text so far is kept. The layers are shared out again if the rest have room, otherwise the Host waits for someone to join. The group then re-reads the chat and carries on from the same word.

**Private chats.** Everyone in the group has their own chat, on their own screen, with its own memory on every computer (`memory` in `gpu.js`). Answers to different people are written side by side. If there isn't room for a memory per person (at most 4 are kept), people share memory slots in turn and a chat is re-read when it gets one back. Other helpers never receive your text. The **Host's computer does** handle helpers' questions, because it turns text into numbers, so someone technical at the Host could read them. The page says so.

**Fast without freezing the screen.** The screen and other apps share the graphics card, which finishes one job before starting the next. `Stage.run` cuts the work into jobs of about 10 ms (50 ms with "Keep this computer smooth" off) and keeps up to four in line, so the card never waits for the browser. `Stage.learn` sizes the jobs from the time between one finishing and the next, which leaves out the browser's own delay. The first version waited after every job and counted that delay as work, so jobs shrank to one layer each and stayed there.

**Two ways to multiply.** Nearly all the time goes on weights x numbers. `float` uses exact numbers. `int` rounds the numbers to 8 bits first and multiplies them 4 at a time. `Stage.tune` times both with real weights while loading and keeps the faster. `?math=float` or `?math=int` picks one. Chat memory is kept as 16-bit numbers. Weights are stored with 64 rows side by side, which is what makes reading them fast (`Stage.arrange`), and a prompt is read 8 words at a time. Numbers from a real graphics card: `SPEED.md`.

**Speed details** under the chat lists each computer's graphics card, its measured speed and its time per word. On Windows, Chrome ignores a page's request for the fast graphics card, so a laptop may use the slow built-in one until you change it in Windows Settings, System, Display, Graphics.

**Less waiting on the connection.** Numbers travel as 16-bit floats. Helpers connect to each other with codes carried by the Host, and if that fails or breaks, words go through the Host. While a prompt is read, the Host starts the next batch without waiting for the last.

**Who gets how much.** Nobody is asked how much memory they have. `measure.js` finds out in a few seconds:
1. **Speed:** it times the engine's own maths on made-up weights.
2. **Memory:** browsers don't say how much graphics memory there is. So it fills some, reads it all back, and grows by a quarter each time. It stops when the card reports an error, when reading gets twice as slow (the rest spilled into ordinary memory), or after about 6 seconds. Then it gives everything back.
3. **Shared memory:** a graphics chip without its own memory uses the computer's. There it stops at half of `navigator.deviceMemory`, or of 4 GB if the browser doesn't tell. That number is rounded and capped, so computers with a lot of memory are underestimated. It counts as having its own memory if it is made by NVIDIA, or isn't Apple's and reads faster than 150 GB/s.
4. **Margin:** 90% of what worked is used if the chip has its own memory, 75% if it shares. Never more than 24 GB.

`plan.js` then shares the layers out by speed, up to what each can hold: twice as fast means about twice the layers. A computer on its own takes the whole model if it fits. If one still runs out of memory while loading, it tries again with 70% of the amount. "Advanced" has a manual setting. The result is what is free right now, not the card's size.

On a real NVIDIA (Turing) card in a Windows PC, reading took 140 ms at 2.5 GB and 1,000 to 1,650 ms at 2.75 GB, so the edge is easy to see. Other cards haven't been tried.

| File in `web/split/` | Role |
|---|---|
| `gguf.js` | Reads GGUF model files in pieces |
| `quant.js` | Converts Q4_0, Q4_1, Q4_K, Q8_0, Q6_K and plain weights to the two formats the GPU code uses |
| `gpu.js` | The engine: WGSL programs, and `Stage`, one computer's group of layers |
| `tokenizer.js` | Text to word pieces and back |
| `measure.js` | Tests how much this computer can hold, and how fast it is |
| `plan.js` | Who holds which layers |
| `link.js` | WebRTC connection, invite codes, message format |
| `group.js` | Host and helper logic, recovery |
| `chat.js` | One person's chat on their screen |
| `page.js` | The page |

Supported models: Llama-type with ordinary positions (SmolLM2), Qwen2 and Qwen3, as GGUF files. Context: 2,048 word pieces.

## In rooms
Whoever starts a room picks "Each runs a full copy" (the default) or "Split one big model". Chats in a split room take the same path as in any other room, through the matchmaker and its limits. Only the answering side is different.

- **One computer leads.** The matchmaker picks the one that can hold the most. It holds the first layers, reads every chat and writes the answers. The other computers are helpers.
- **Chats are sealed to the lead.** The matchmaker can't read them (`SEALED_CHATS.md`).
- **Nobody copies codes.** The matchmaker passes the invite and reply codes between the lead and each helper. In a locked room they are sealed with the room code, so it can't put itself in between. After that, the numbers go directly between the computers.
- **Every chat is separate.** Each question arrives with that person's own conversation, and the model reads only that. Up to four are answered at once, or fewer when memory is tight.
- **A helper leaves:** answers pause and everyone sees how much memory is missing. When there is enough again, they carry on from the same word.
- **The lead leaves:** it gets 10 seconds to come back. Then another computer takes over and loads the model again. Answers being written are lost.
- **Someone joins:** the layers are shared out again, without touching any answer. The newcomer loads its part first, while the others carry on. Then the group waits until no answer is being written and switches (`Lead.share`). The others already have their new, smaller parts, so they only let go of the rest (`Stage.refit`), which takes milliseconds. The newcomer's place in line is picked so the others have little or nothing to download. In a room that is never quiet, the newcomer keeps waiting.

| File | Role |
|---|---|
| `shared/split.ts` | Matchmaker: picks the lead, passes codes, checks what the lead reports |
| `web/split-room.js` | This computer's side of the "Add this computer" button |
| `web/split-lead.js` | The lead: brings in helpers, loads the model, runs the chats |

Check it: `npm run dev`, then `node scripts/split-room-check.mjs <SmolLM2-135M-Instruct.Q4_1.gguf>`. It uses separate browser profiles on one machine, always picks the likeliest word so results repeat, and has the memory estimate overridden in most runs. Two real computers and the real Qwen3 models have **not** been tried in a room yet.

## Try it
- **One computer:** open `/split`, press "Load the model". "Open a test helper here" adds a second tab, only to try out splitting: it adds no power.
- **Two computers:** press "Invite another computer", send the link, paste back the reply code. No server carries the numbers.
- `?delay=20&mbps=20` on both ends pretends the connection is slower. `?gb=0.09` pretends to have that much graphics memory. `?full` sends 32-bit numbers. `?math=` picks a way to multiply. `?exact` always picks the likeliest word.

## What was checked (2026-12-22)
All of this ran in Chromium with SwiftShader, which runs the real WebGPU code on the **processor**. So the speeds say nothing about real graphics cards. Yasser has run it on a home PC, downloading from Hugging Face, and it answered, but at 0.4 word pieces a second. The maths has been timed on his card since, see `SPEED.md`.

| Check | Result |
|---|---|
| SmolLM2 135M (Q4_1) against PyTorch, one 60-piece answer | `float`: every piece the same, scores within 0.03% on average. `int`: the first 52 pieces the same, then a different word, scores within about 5% |
| Random tiny Qwen2 and Qwen3 models against PyTorch | Same top pick; scores within 1% (`float`) and 4% (`int`) |
| Split across two tabs, and three tabs with 20 ms each way | Same text as unsplit with `float`. With `int`, the same with full-size packets; 16-bit packets changed the end of one sentence |
| Two separate browser profiles joined by codes, on one machine | Same text |
| Helper closed mid-answer, with and without room to spare | Carried on, same text |
| Share downloaded by the helper (15 of 30 layers) | 33 MB of 98 MB |
| Direct connection between helpers broken mid-answer | Went through the Host, same text |
| Three people asking at once, with two memory slots | Separate answers, follow-ups remembered the right chat, each screen showed only its own |
| Time on the connection per word piece, two helpers at 20 ms each way | 87 ms through the Host, 63 ms straight across |
| Data per word piece for this model, each hop | 2.3 KB as 32-bit, 1.2 KB as 16-bit, same text |
| Time per word piece, before and after, normal delay | 274 ms, then 166 ms |
| The same with 20 ms added before the browser hears that a job finished | 1,150 ms, then 159 ms |
| Reading 32 word pieces of a prompt, before and after | 7.4 s, then 3.4 s |

Run it again: `npm run dev`, then `node scripts/split-check.mjs <SmolLM2-135M-Instruct.Q4_1.gguf> [--gpu]` (needs Playwright). Unit tests: `server/src/split.test.ts`.

**Not tried:** two physical computers and a real internet connection.

## Known limits
- Every helper adds a trip across the network to every word.
- There is no relay, so some networks will block the connection.
- Nothing checks a helper's maths. A helper could send back wrong numbers, and could work out some of what is asked from the numbers it receives.
- A model is limited by the largest single piece of memory the graphics card allows (shown at `/check`).
