# Laptop take-over

A locked room can be run by its own laptops. One helping laptop is the **Matchmaker**, the next one is the **Backup**. If the Matchmaker turns off, the Backup takes over and unanswered questions are asked again. It is a setting per room, off by default: "Let our laptops run this room" when starting a locked room, or the button in Room info.

Without it, the Matchmaker runs on the site, where a laptop turning off does not affect it. The setting moves that job, and the chats, off the site. It does not make answers faster or smarter.

## Who does what
| Job | Normal room | Run by its laptops |
|---|---|---|
| Serve the pages, check the room code | Site | Site |
| Introduce tabs to each other, approve a take-over (`shared/introducer.ts`) | Not needed | Site |
| Choose who answers, pass chats along (`shared/hub.ts`) | Site | Matchmaker laptop |

The Matchmaker laptop runs the same `Hub` as the site, built into `web/matchmaker.js` by `npm run build`. A test fails if that file is out of date.

## How a take-over works
1. Every tab connects directly (WebRTC, `web/rtc.js`) to the Matchmaker and the Backup. Both say "I'm alive" every 2 s.
2. After 8 s of silence a tab reports it. The Introducer asks the silent laptop, and gives it 2 s to answer.
3. No answer: the Backup becomes Matchmaker with a higher **turn number**, and a new Backup is picked. Longest helping goes first. A closed tab says goodbye, which skips steps 1 and 2.
4. Everyone moves to the highest turn. A laptop that wakes up later sees it and steps down.
5. Each tab still has its own question and asks it again. Nothing is copied between laptops. A half-written answer starts over.

Only the Introducer hands out turns, so two laptops never hold the same one. For a moment an isolated old Matchmaker can still serve the tabs connected to it. The worst result is a repeated answer.

## Limits
- If the site is down, a room that is already connected keeps going, but nobody can join and nobody can take over.
- Networks that block direct connections cannot use it. There is no relay (TURN) yet. The page says so after about half a minute.
- The Matchmaker's owner could read the room's chats, and members could see each other's internet address.
- Changing the room code disconnects everyone through the site. A modified page could ignore that and keep its direct connections.
- `/status` counts the computers and people in these rooms, not their chats.
- On Cloudflare the Introducer uses WebSocket hibernation, so it can sleep between messages.

## Tests
- `npm test`: the election rules, and that such a room refuses normal chat connections.
- `npm run takeover -- 51`: real browser tabs over real WebRTC, with the Matchmaker stopped in the middle of an answer.
- `npx tsx scripts/takeover-site.ts http://localhost:8080`: the same on the real pages. Start `npm run dev` or `npm run dev:cf` first.

The two browser tests need Playwright with Chromium, so they are not part of CI. They use a fake model.

Result on 2026-12-22, 3 helping tabs and 1 chatting tab on one machine with a fake model: **51 of 51 questions got a complete answer, with one Matchmaker left each time.** Raw data: `takeover-results.json`.

| How the Matchmaker stopped | Answered | Longest pause, typical | Longest pause, worst |
|---|---|---|---|
| Tab closed normally | 17 of 17 | 0.2 s | 0.5 s |
| Tab crashed | 17 of 17 | 8.6 s | 9.3 s |
| Tab froze for 14 s, then woke up | 17 of 17 | 9.8 s | 11.8 s |

Separate computers, real models, Firefox, Safari and networks that block direct connections are not tested yet.

## Try it on real laptops
Needs two or three computers that can run a model.
1. Start a locked room with a small model and tick "Let our laptops run this room".
2. On each computer, open the room, enter the code and press **Add this computer**.
3. Open Room info to see who is Matchmaker and who is Backup.
4. From another computer in the room, ask something long, and shut the Matchmaker's lid while it answers.
5. The answer should clear and start again in about 10 to 15 seconds. Room info should show the old Backup as Matchmaker.
6. Open the lid again. That computer should rejoin as a helper.
