# Speed: what was slow, what changed, and what we don't know

Measured on 2026-12-23, old and new version one after the other on the same 4-core test machine. "Middle" means the middle result of several runs.

## Results

| What | Before | After |
|---|---|---|
| Chat page ready, first visit | 455 ms | 283 ms |
| Chat page ready, next visits | 330 ms | 147 ms |
| Room list ready | 382 ms | 202 ms |
| Join an open room | 612 ms | 379 ms |
| Join a locked room again | 689 ms | 367 ms |
| Load a 98 MB split model, first time | 30.8 s | 10.4 s |
| Load it again from the browser's copy | 1.6 s | 1.1 s |
| Getting Q4_K weights ready for the graphics card | 0.09 GB/s | 0.40 GB/s |
| Downloaded to read a Qwen3-sized list of words and layers | 12 MB | 8 MB |
| Messages for one second of answer at 60 words a second | 61 (8.8 KB) | 20 (2.9 KB) |
| The same at 25 words a second | 26 (3.8 KB) | 14 (2.0 KB) |
| Matchmaker's work when a computer joins and leaves a room with 200 people | 4.3 ms | 0.03 ms |

**No real change:** the Matchmaker passing on one piece of an answer (about 2 µs), a full room under load (13.3 against 13.4 answers a second), the server's memory (79 against 81 MB), and the split engine's words per second, whose maths was not touched.

## What changed, and why it helps

**1. Pages ask for everything at once.** A page used to load a script, find out it needs another one, ask for that, and only then ask for the settings. Each step is a trip to the server and back. Now the page starts with a list of everything it needs (`modulepreload`), so all of it travels together. A test fails if a list is missing something.

**2. Joining a room does things side by side.** The page used to work out the room code's keys, then ask about the room, then open the connection. Opening a connection takes several trips, so it now starts first. Nothing is said on it until the page knows the room, and a room that lost its lock still stops and asks.

**3. Split models load a few pieces at a time.** A model file has hundreds of pieces, and each was asked for only after the one before was finished. Now up to 4 are on their way at once, with at most 64 MB waiting in memory.

**4. Weights are prepared in one pass.** The page used to unpack the numbers byte by byte and then copy them all again in another order. Now it works on 4 bytes at a time and writes them straight to where they belong. One less copy also saves memory: for the biggest piece of Qwen3 8B that is about 1.2 GB instead of 1.9 GB (worked out from the sizes, not measured).

**5. Quick words share an envelope.** Every word used to be sealed and sent separately. Now words that come within 50 ms travel together. The first word never waits, no words are lost, and the Matchmaker learns a little less about where words end.

**6. The Matchmaker stopped doing sums nobody reads.** Whenever anyone came or went, it sorted thousands of timings only to report four simple counts, and wrote the same message out again for each person. Now it counts, and writes the message once.

**7. Slow things start while you type or read.** The model library (about 2 MB) and the human check are fetched when it's clear you will need them, not after you press the button. This wasn't timed.

## What was not tested
- **A real graphics card.** The split model ran on the processor, with a tiny model (SmolLM2 135M). Real words per second are unknown, and so is the loading time of Qwen3 8B.
- **Two separate computers.** All tabs ran on one machine.
- **The new version on the live site.** Page times use a pretend connection (50 ms round trip, 20 Mbit/s) and a small copy of what Cloudflare does. The model times use a pretend server 80 ms away at 200 Mbit/s.
- **The human check together with the faster joining**, because it only works on the live site. Firefox and Safari weren't tested either.

## Measure it yourself
```
node scripts/page-speed.mjs                    # page and room times (needs Playwright)
npx tsx scripts/parts-speed.ts                 # the parts that need no graphics card
node scripts/split-load-speed.mjs model.gguf http://localhost:8080   # loading a split model
```
The first two take a folder, so you can compare with an older copy of the project.
