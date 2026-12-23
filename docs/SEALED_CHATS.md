# Sealed chats

In a room, your question is locked in your browser and opened on the computer that answers. The answer is locked on the way back. The matchmaker (and so Cloudflare, and whoever owns the site) passes on locked boxes it has no key for. Code: `web/seal.js`, about 130 lines, using the browser's built-in WebCrypto.

## How it works, in plain words
1. **A helping computer hands out open padlocks.** When it starts helping, it makes a pair of keys. The public one works like an open padlock: anyone can lock a box with it. The private one opens the box, and it never leaves that browser tab.
2. **You ask for a computer, without saying what you want to ask.** The matchmaker picks one and tells your page its padlock.
3. **Your browser locks the question** and sends the box. If that computer drops out, your browser locks it again for the next one.
4. **The answer comes back in small locked boxes,** numbered in order. Words that come quickly share a box, at most about 20 boxes a second. A box that was changed, dropped, repeated or moved doesn't open, and your page says so.
5. **The keys are thrown away.** You get new ones for every question. The helping computer's are gone when it stops helping.

In proper terms: ephemeral-static ECDH on P-256, HKDF-SHA-256, and AES-256-GCM with a random nonce. The direction and box number are authenticated data. The key derivation covers the room id and both public keys.

## The swapped padlock, and why locked rooms are safer
The matchmaker hands you the padlock. A dishonest one could hand you *its own*, open your box, read it, lock it again with the real padlock and pass it on. This is called a man-in-the-middle attack.

- **Locked rooms stop this.** The room code is mixed into every lock, and the matchmaker doesn't know the code. A swapped padlock then opens for nobody. The code is made in the owner's browser. The site only receives an *access value* worked out from it, which is enough to let people in. Getting from the access value back to the code means trying codes one at a time, slowly: 12 characters are about 59 random bits, and each try costs 600,000 rounds of PBKDF2.
- **If the site says a locked room is open now,** a page that holds the code stops and asks, because going along quietly would let the site turn this protection off.
- **Open rooms can't stop it.** There is no secret that you and the helper share and the site doesn't. What you get is a **safety code** under each answer, and the same code on the helping computer's screen. If they match, nobody swapped the padlock. A dishonest site could also simply add a computer of its own to an open room, like anyone can.

## Who can see what
| | Question and answer | That you are chatting, when, how much |
|---|---|---|
| The computer that answers | Yes, it has to | Yes |
| The matchmaker, Cloudflare, the site owner | No, but see the limits below | Yes, and your IP address |
| Other people in the room | No | Only how many people are there |
| The lead of a split room | Yes, everyone's in that room | Yes |
| Helpers in a split room | Not as text. Someone skilled could work out parts from the numbers | Partly |

## What this can't do
- **The computer that answers reads your question.** The model runs there. Its owner can look.
- **You trust the page you load.** The locking code comes from this same site. Whoever controls the site, or Cloudflare, could one day serve a page that copies what you type before it is locked. No website can rule that out by itself. The code is public, so it can be checked, and running your own server takes the site out of it.
- **In an open room with nobody comparing safety codes,** a dishonest matchmaker could still swap padlocks.
- **Anyone with the room code** could act as a dishonest matchmaker's partner. Only give it to people you trust.
- **Size and timing still show.** Boxes are filled up to fixed sizes (1 KB steps for questions, 64 bytes for answer pieces), so they hide exact lengths. The number of boxes still shows roughly how long an answer is.
- **Not hidden:** room names, computer names, which model, who is in which room, speeds.
- **Open split rooms:** the matchmaker passes on the introductions between the computers, and a dishonest one could put itself between them. In locked rooms these are sealed with the room code.

## What changed for the matchmaker
It can't check what it can't read, so some checks moved. The helping computer checks that a question is a proper chat of at most 2,000 characters and adds the system prompt. The asker's page stops reading at the answer limit. The matchmaker limits the size and number of boxes, and refuses chats that aren't sealed.

Codes from before this change have 8 characters and were made by the site, so they aren't mixed in. They still open the door for browsers that saved them, with a warning. The owner should get a new code.

## Check it yourself
- `shared/sealed.test.ts` plays a dishonest matchmaker: it records everything and searches traffic, logs, storage and memory for the words, then swaps padlocks, changes, drops, repeats and cuts boxes. One test shows the open-room swap *working*, so nobody forgets that limit.
- `node scripts/sealed-room-check.mjs` does the same in real browser tabs.
- By hand: join a room, open the browser's developer tools, Network, `ws`, Messages, and send something. You only see `box`.
