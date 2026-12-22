# Splitting one model across computers

The engine behind split rooms. `/split` is its own test page, not linked from the site's menu. In an ordinary room, every computer runs a whole copy of the model. Here each computer holds only some of its layers, so a group can run a model too big for any one of them. Adding computers makes room for a bigger model. It does not make answers faster.

## How it works
1. The **Host** (the person chatting) turns text into numbers and runs the first layers.
2. It sends the half-finished numbers to the next **helper** over WebRTC, which runs its layers and passes them straight to the helper after it.
3. The last helper sends one word's numbers back. The Host scores every word and picks the next one. Repeat for each word.

Each computer reads the model's header, then downloads only its own layers with HTTP range requests, and keeps them in the browser's cache. Layers are shared out in proportion to the memory each computer offers. A helper refuses more than it offered, and only loads models listed in `web/split/models.js`.

If a computer leaves, the answer pauses and the text so far is kept. The layers are shared out again if the rest have room, otherwise the Host waits for someone to join. The group then re-reads the chat and carries on from the same word.

**Private chats.** Everyone in the group has their own chat, on their own screen, with its own memory on every computer (`memory` in `gpu.js`). Answers to different people are written side by side. If there isn't room for a memory per person (at most 4 are kept), people share memory slots in turn and a chat is re-read when it gets one back. Other helpers never receive your text. The **Host's computer does** handle helpers' questions, because it turns text into numbers, so someone technical at the Host could read them. The page says so.

**Keeping the computer smooth.** The screen and other apps share the graphics card, which finishes one job before starting the next. `Stage.breathe` times each job, keeps them near 12 ms, and leaves gaps. It costs some speed and can be turned off on the page.

**Less waiting on the connection.** Numbers travel as 16-bit floats. Helpers connect to each other with codes carried by the Host, and if that fails or breaks, words go through the Host. While a prompt is read, the Host starts the next batch without waiting for the last.

| File in `web/split/` | Role |
|---|---|
| `gguf.js` | Reads GGUF model files in pieces |
| `quant.js` | Converts Q4_0, Q4_1, Q4_K, Q8_0, Q6_K and plain weights to the two formats the GPU code uses |
| `gpu.js` | The engine: WGSL programs, and `Stage`, one computer's group of layers |
| `tokenizer.js` | Text to word pieces and back |
| `plan.js` | Who holds which layers |
| `link.js` | WebRTC connection, invite codes, message format |
| `group.js` | Host and helper logic, recovery |
| `chat.js` | One person's chat on their screen |
| `page.js` | The page |

Supported models: Llama-type with ordinary positions (SmolLM2), Qwen2 and Qwen3, as GGUF files. Context: 2,048 word pieces.

## In rooms
Whoever starts a room picks "Each runs a full copy" (the default) or "Split one big model". Chats in a split room take the same path as in any other room, through the matchmaker and its limits. Only the answering side is different.

- **One computer leads.** The matchmaker picks the one offering the most memory. It holds the first layers, reads every chat and writes the answers. The other computers are helpers.
- **Nobody copies codes.** The matchmaker passes the invite and reply codes between the lead and each helper. After that, the numbers go directly between the computers.
- **Every chat is separate.** Each question arrives with that person's own conversation, and the model reads only that. Up to four are answered at once, or fewer when memory is tight.
- **A helper leaves:** answers pause and everyone sees how much memory is missing. When there is enough again, they carry on from the same word.
- **The lead leaves:** it gets 10 seconds to come back. Then another computer takes over and loads the model again. Answers being written are lost.
- **Extra computers** wait as spares, so nothing has to reload when someone joins.

| File | Role |
|---|---|
| `shared/split.ts` | Matchmaker: picks the lead, passes codes, checks what the lead reports |
| `web/split-room.js` | This computer's side of the "Add this computer" button |
| `web/split-lead.js` | The lead: brings in helpers, loads the model, runs the chats |

Check it: `npm run dev`, then `node scripts/split-room-check.mjs <SmolLM2-135M-Instruct.Q4_1.gguf>`. It uses separate browser profiles on one machine, so two real computers and the real Qwen3 models have **not** been tried in a room yet.

## Try it
- **One computer:** open `/split`, press "Open a helper tab here", then "Load the model".
- **Two computers:** press "Invite another computer", send the link, paste back the reply code. No server carries the numbers.
- `?delay=20&mbps=20` on both ends pretends the connection is slower. `?full` sends 32-bit numbers. `?exact` always picks the likeliest word.

## What was checked (2026-12-22)
All of this ran in Chromium with SwiftShader, which runs the real WebGPU code on the **processor**. So the speeds say nothing about real graphics cards. Yasser has run it on a home PC, downloading from Hugging Face, and it answered.

| Check | Result |
|---|---|
| SmolLM2 135M (Q4_1) against PyTorch, one 60-piece answer | Every piece the same; scores within 5e-5 |
| Random tiny Qwen2 and Qwen3 models against PyTorch | Same top pick; scores within 1% (weights stored in 6 and 16 bits are rounded to 8) |
| Split across two tabs, and three tabs with 20 ms each way | Same text as unsplit |
| Two separate browser profiles joined by codes, on one machine | Same text |
| Helper closed mid-answer, with and without room to spare | Carried on, same text |
| Share downloaded by the helper (15 of 30 layers) | 33 MB of 98 MB |
| Direct connection between helpers broken mid-answer | Went through the Host, same text |
| Three people asking at once, with two memory slots | Separate answers, follow-ups remembered the right chat, each screen showed only its own |
| Time on the connection per word piece, two helpers at 20 ms each way | 87 ms through the Host, 63 ms straight across |
| Data per word piece for this model, each hop | 2.3 KB as 32-bit, 1.2 KB as 16-bit, same text |
| Longest time one job held the graphics card while reading a prompt | About 540 ms before, 23 ms after |
| Cost of smooth mode here | Prompt reading about 2x slower, answers about 1.4x slower |

Run it again: `npm run dev`, then `node scripts/split-check.mjs <SmolLM2-135M-Instruct.Q4_1.gguf> [--gpu]` (needs Playwright). Unit tests: `server/src/split.test.ts`.

**Not tried:** two physical computers and a real internet connection.

## Known limits
- Every helper adds a trip across the network to every word.
- There is no relay, so some networks will block the connection.
- Nothing checks a helper's maths. A helper could send back wrong numbers, and could work out some of what is asked from the numbers it receives.
- A model is limited by the largest single piece of memory the graphics card allows (shown at `/check`).
