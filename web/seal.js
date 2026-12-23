// Sealed chats. The asker's browser locks each question so that only the computer answering can open it, and that
// computer locks the answer the same way. The matchmaker in between carries boxes it has no key for.
//
//   1. A helping computer makes a key pair when it starts. The public half is a padlock anyone may use. The private half never leaves it.
//   2. For every question, the asker makes a fresh key pair. Mixing one side's private half with the other side's public half
//      gives both the same secret (ECDH). The matchmaker sees only public halves and can't get there.
//   3. In a locked room the room code is mixed in too. The matchmaker never gets the code, so it can't swap in its own padlock.
//   4. That secret locks the text (AES-GCM), which also shows if a box was changed, dropped, repeated or put in another order.
//
// Runs in browsers and in the tests. How it works in words, and what it can't do: docs/SEALED_CHATS.md
import { checkChat } from "./lib.js";

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true }), CURVE = { name: "ECDH", namedCurve: "P-256" };
const SAY_EVERY = 50; // ms
const QUESTION_BLOCK = 1024, ANSWER_BLOCK = 64, PIECE = 200; // boxes come in steps of these sizes, or their exact length would give words away
const b64 = (bytes) => { let s = ""; for (const x of bytes) s += String.fromCharCode(x); return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""); };
const unb64 = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const subtle = () => { const s = globalThis.crypto?.subtle; if (!s) throw new Error("Browsers only allow sealing chats over https:// or on localhost. Open the https:// address instead."); return s; };

async function pair() { const k = await subtle().generateKey(CURVE, false, ["deriveBits"]); return { secret: k.privateKey, pub: b64(new Uint8Array(await subtle().exportKey("raw", k.publicKey))) }; }
async function expand(secret, salt, info) { return subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(`gpushare v1 ${info}`) }, await subtle().importKey("raw", secret, "HKDF", false, ["deriveBits"]), 256); }
const aes = (bits) => subtle().importKey("raw", bits, "AES-GCM", false, ["encrypt", "decrypt"]);

async function lock(key, bytes, label) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), body = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(label) }, key, bytes));
  const all = new Uint8Array(12 + body.length); all.set(iv); all.set(body, 12); return b64(all);
}
async function unlock(key, box, label) { const all = unb64(box); return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: all.subarray(0, 12), additionalData: enc.encode(label) }, key, all.subarray(12))); }
/** JSON, filled up with spaces (which JSON ignores) to a multiple of `block`. */
function pad(value, block) { const text = enc.encode(JSON.stringify(value)), out = new Uint8Array(Math.ceil(text.length / block) * block).fill(32); out.set(text); return out; }

/** One direction of one chat. Every box is numbered, and after one that doesn't open nothing more is accepted. */
function lane(key, name, block) {
  let n = 0, last = Promise.resolve();
  const next = (f) => { const label = `${name} ${n++}`; return (last = last.then(() => f(label))); };
  return { seal: (value) => next((label) => lock(key, pad(value, block), label)), open: (box) => next(async (label) => JSON.parse(dec.decode(await unlock(key, box, label)))) };
}
/** Both ends work this out for themselves. It covers both padlocks and the room, so nothing can be moved to another chat. */
async function lanes(mySecret, theirPub, { room, roomKey, asker, helper }) {
  const pub = await subtle().importKey("raw", unb64(theirPub), CURVE, false, []), shared = await subtle().deriveBits({ name: "ECDH", public: pub }, mySecret, 256);
  const key = async (way) => aes(await expand(shared, roomKey ?? new Uint8Array(32), `${way} ${room} ${asker} ${helper}`));
  return { question: lane(await key("question"), "question", QUESTION_BLOCK), answer: lane(await key("answer"), "answer", ANSWER_BLOCK) };
}

/** Asker's side: seals one question to one computer. open(box) reads the pieces of the answer, in order. */
export async function sealQuestion({ helper, room, roomKey, messages }) {
  const me = await pair(), l = await lanes(me.secret, helper, { room, roomKey, asker: me.pub, helper });
  return { key: me.pub, box: await l.question.seal({ messages }), open: l.answer.open };
}

/** Helper's side. The keys live in this object only, so they are gone when it is. */
export async function createHelper({ room, roomKey }) {
  const me = await pair(), seen = new Set();
  return {
    pub: me.pub, safety: await safetyCode(me.pub),
    /** Opens a question. say(text) and end() seal the answer and pass the boxes to send(), in order. */
    async open({ key, box }, send) {
      if (seen.has(key)) throw new Error("This question was already answered once"); // the matchmaker repeating it to compare two answers
      seen.add(key);
      const l = await lanes(me.secret, key, { room, roomKey, asker: key, helper: me.pub }), { messages } = await l.question.open(box);
      if (!checkChat(messages)) throw new Error("Not a chat"); // nobody in between can check this any more
      const put = (value, m) => l.answer.seal(value).then((sealed) => send({ ...m, box: sealed }));
      // Words that come quickly travel together, at most 20 boxes a second. That is as smooth to read, less work for everyone, and
      // says less about where each word ends. There is no timer, because browsers slow those down in a tab nobody looks at:
      // whatever is held back leaves with the next word, or with the end.
      let held = "", last = -Infinity;
      const flush = () => { for (let i = 0; i < held.length; i += PIECE) put({ t: held.slice(i, i + PIECE) }, { type: "delta" }); held = ""; };
      return {
        messages,
        say(text) { held += text; const now = performance.now(); if (now - last >= SAY_EVERY) { last = now; flush(); } },
        /** Says the answer is complete, so the matchmaker can't cut it short unnoticed. */
        end: (info) => { flush(); return put({ end: true, truncated: info.truncated }, { type: "done", ...info }); },
      };
    },
  };
}

// ---- codes people read ----
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0 or 1
export const dashes = (s) => s.replace(/(.{4})(?=.)/g, "$1-");
/** A short form of a padlock (about 79 bits). Two people comparing it can tell that nobody swapped the padlock on the way. */
export async function safetyCode(pub) {
  let n = 0n, s = ""; for (const b of new Uint8Array(await subtle().digest("SHA-256", enc.encode(`gpushare safety ${pub}`))).subarray(0, 16)) n = n * 256n + BigInt(b);
  for (; s.length < 16; n /= 31n) s += LETTERS[Number(n % 31n)];
  return dashes(s);
}

// ---- room codes ----
export const CODE_LENGTH = 12;
export const tidyCode = (code) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** Made in the browser, so the matchmaker never sees it. Twelve characters, about 59 random bits. */
export function newCode() {
  let s = "";
  while (s.length < CODE_LENGTH) { const b = crypto.getRandomValues(new Uint8Array(1))[0]; if (b < 248) s += LETTERS[b % 31]; } // 248 = 8 x 31: no bias
  return dashes(s);
}
/**
 * Two values from one room code. `access` goes to the matchmaker, which lets in whoever has it. `key` stays here and is mixed into every
 * chat. Neither gives the other away, and the slow step (PBKDF2) makes trying every code against `access` hopeless.
 * Codes from before sealed chats have 8 characters and were made by the matchmaker, so they open the door but protect nothing.
 */
export async function codeKeys(code) {
  const c = tidyCode(code); if (c.length === 8) return { access: c, key: null };
  if (c.length !== CODE_LENGTH) throw new Error(`Room codes have ${CODE_LENGTH} letters and numbers.`);
  const slow = await subtle().deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode("gpushare room code v1"), iterations: 600_000 }, await subtle().importKey("raw", enc.encode(c), "PBKDF2", false, ["deriveBits"]), 256);
  const none = new Uint8Array(32), access = new Uint8Array(await expand(slow, none, "access"));
  return { access: [...access].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase(), key: new Uint8Array(await expand(slow, none, "room")) };
}

/**
 * The introductions between computers in a split room. Without this the matchmaker could sit in the middle of their "direct" connection.
 * Only a locked room has a key for it: in an open one these pass through as they are.
 */
export function introductions(room, roomKey) {
  const key = roomKey && expand(roomKey, new Uint8Array(32), `introductions ${room}`).then(aes);
  return { wrap: async (code, label) => (key ? lock(await key, enc.encode(code), label) : code), unwrap: async (code, label) => (key ? dec.decode(await unlock(await key, code, label)) : code) };
}
