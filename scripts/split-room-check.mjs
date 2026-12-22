// Checks split rooms in real browser tabs with a real (tiny) model: joining, private chats, leaving and coming back.
//   node scripts/split-room-check.mjs SmolLM2-135M-Instruct.Q4_1.gguf [share stop leave lead blip auto join plain] [--gpu]
// Needs Playwright with Chromium, and `npm run dev` running (or SITE=...). The room is told it runs Qwen3 8B, but the
// tiny model's file is served from disk in place of Hugging Face. Without --gpu, the processor may do the graphics maths.
import fs from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const [file, ...rest] = process.argv.slice(2), only = rest.filter((a) => !a.startsWith("--")), SITE = process.env.SITE ?? "http://localhost:8080", SHOTS = process.env.SHOTS;
const size = fs.statSync(file).size, fd = fs.openSync(file), browser = await chromium.launch(rest.includes("--gpu") ? { headless: false, channel: "chrome" } : { args: ["--enable-unsafe-webgpu"] });
let failed = false; const check = (ok, what) => { console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed = true; };
const shot = (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

/** A person with their own browser profile. */
async function person() {
  const c = await browser.newContext({ deviceScaleFactor: SHOTS ? 2 : 1 });
  await c.addInitScript(() => { Math.random = () => 0; /* always the likeliest word, so a wrong answer means a real fault */ try { localStorage.setItem("gpushare.welcomed", "1"); } catch { /* about:blank */ } const W = WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); (window.sockets ??= []).push(this); } }; });
  await c.route("https://huggingface.co/**", (r) => { const [, a, b] = /bytes=(\d+)-(\d+)/.exec(r.request().headers().range).map(Number), n = Math.min(b, size - 1) - a + 1, body = Buffer.alloc(n); fs.readSync(fd, body, 0, n, a); return r.fulfill({ status: 206, body, headers: { "access-control-allow-origin": "*" } }); });
  const p = await c.newPage(); p.on("pageerror", (e) => check(false, `page error: ${e.message}`)); p.on("console", (m) => { if (/Content Security Policy/.test(m.text())) check(false, m.text()); }); return p;
}
async function start(p, split, query = "") {
  await p.goto(`${SITE}/rooms${query}`); await p.click("#open"); await p.fill("#name", "Big model club");
  if (split) { await p.check('input[name=mode][value="1"]'); check(await p.isChecked('input[name=lock][value="1"]'), "splitting suggests a locked room"); check((await p.locator("#models .opt").count()) === 3, "only models worth splitting are offered"); if (SHOTS) { await p.evaluate(() => document.querySelector("#create").scrollIntoView()); await p.locator("#create").screenshot({ path: `${SHOTS}/start-a-split-room.png` }); } }
  await p.click("#go"); await p.waitForSelector("#bar:visible"); return { url: p.url(), code: split ? await p.evaluate(() => JSON.parse(localStorage.getItem("gpushare.rooms"))[0].code) : "" };
}
async function enter(p, { url, code }) { await p.goto(url); if (code) { await p.fill("#codein", code); await p.click("#codeform button"); } await p.waitForSelector("#bar:visible"); }
/** Adds a computer. gb = null leaves it to the automatic check. */
async function offer(p, gb, name) {
  await p.click("#power"); await p.fill("#device", name); if (gb) await p.evaluate((gb) => { const s = document.getElementById("offer"); s.add(new Option("test", gb)); s.value = gb; }, String(gb)); await until(p, "spare", /can contribute about [\d.]+ GB/); if (name === "Gaming PC") await shot(p, "add-this-computer"); await p.click("#yes");
}
const until = (p, id, re, timeout = 25_000) => p.waitForFunction(([id, re]) => new RegExp(re).test(document.getElementById(id).textContent), [id, re.source], { timeout });
const say = async (p, t) => { const n = await p.locator(".msg").count(); await p.waitForSelector("#send:enabled"); await p.fill("#q", t); await p.click("#send"); return n; };
const reply = async (p, n) => { await p.waitForFunction((n) => document.querySelectorAll(".msg").length >= n + 2 && document.getElementById("stop").hidden, n, { timeout: 60_000 }); return answerText(p); };
/** Without the "Sealed" note under it. */
const answerText = (p) => p.locator(".msg").last().locator(".out").innerText();
const words = (p, n) => p.waitForFunction((n) => (document.querySelectorAll(".msg")[1]?.querySelector(".out")?.textContent.length ?? 0) > n, n, { timeout: 45_000 });
/** Two computers that only fit the model together. */
async function group() {
  const a = await person(), room = await start(a, true), b = await person(); await offer(a, 0.11, "Gaming PC"); await until(a, "sharetext", /needs about .* more from other/); await until(a, "note", /needs about/); check(await a.isDisabled("#send"), "can't ask before the model fits");
  await enter(b, room); await offer(b, 0.09, "Old laptop"); await until(a, "sharetext", /Waiting for a chat/); await until(b, "sharetext", /runs layers/); return { a, b, room };
}
const LONG = "Write a long story about a dragon who learns to cook.";
const close = (...all) => Promise.all(all.map((p) => p.context().close()));

const runs = {
  async share() {
    const { a, b, room } = await group(), c = await person(); await enter(c, room); await a.click("#more"); await until(a, "devices", /Layers 1 to \d+ of 30[^]*Layers \d+ to 30 of 30/); check(true, (await a.locator("#devices").innerText()).replaceAll(/\s+/g, " ")); await shot(a, "inside-a-split-room"); await a.click("#more");
    const [x, y, z] = await Promise.all([[a, "What is the capital of France?"], [b, "What is the capital of Italy?"], [c, "What is the capital of Japan?"]].map(async ([p, t]) => reply(p, await say(p, t))));
    check(/Paris/.test(x) && /Rome/.test(y) && /Tokyo/.test(z), `three people at once, separate answers: ${JSON.stringify([x, y, z])}`);
    for (const [p, other] of [[a, /Rome|Tokyo|Italy|Japan/], [b, /Paris|Tokyo|France|Japan/], [c, /Paris|Rome|France|Italy/]]) check(!other.test(await p.innerText("#thread")), "sees only their own chat");
    const f = await reply(c, await say(c, "What country did I just ask about?")); check(/Japan/.test(f), `a follow-up remembers their own chat: ${JSON.stringify(f)}`); await shot(c, "chat-in-a-split-room"); await close(a, b, c);
  },
  async stop() {
    const { a, b, room } = await group(), c = await person(); await enter(c, room); const n = await say(c, LONG); await words(c, 20); await c.click("#stop"); await reply(c, n); check(/^Stopped/.test(await c.textContent("#status")), "an answer can be stopped");
    const r = await reply(c, await say(c, "What is the capital of France?")); check(/Paris/.test(r), `and the next question works: ${JSON.stringify(r)}`); await close(a, b, c);
  },
  async leave() {
    const { a, b, room } = await group(), c = await person(), d = await person(); await enter(c, room); await enter(d, room); const n = await say(c, LONG); await words(c, 40); await b.context().close();
    await until(c, "status", /^Paused/); const kept = await answerText(c); await shot(c, "paused"); check(true, `paused: ${await c.textContent("#status")}`);
    await offer(d, 0.09, "Replacement"); await words(c, kept.length + 40); await c.click("#stop"); const all = await reply(c, n); check(all.startsWith(kept) && all.length > kept.length, `carried on from the same word (${kept.length} letters, then ${all.length})`); await close(a, c, d);
  },
  async lead() {
    const { a, b, room } = await group(), c = await person(); await enter(c, room); await say(c, LONG); await words(c, 20); await a.context().close(); await c.waitForSelector(".msg.err"); check(/leading this room left/.test(await c.locator(".msg.err").innerText()), "people are told when the lead leaves");
    await until(b, "sharetext", /Your computer leads this room/); check(true, "the other computer took over the lead"); const d = await person(); await enter(d, room); await offer(d, 0.11, "New one"); await c.waitForSelector("#send:enabled", { timeout: 45_000 });
    const r = await reply(c, await say(c, "What is the capital of France?")); check(/Paris/.test(r), `works again: ${JSON.stringify(r)}`); await close(b, c, d);
  },
  async blip() {
    const { a, b, room } = await group(), c = await person(); await enter(c, room); for (const p of [a, b]) await p.evaluate(() => { window.states = []; new MutationObserver(() => states.push(document.getElementById("sharetext").textContent)).observe(document.getElementById("sharetext"), { childList: true }); sockets.at(-1).close(); });
    await a.waitForFunction(() => /Lost/.test(states.join()) && /Waiting for a chat/.test(states.at(-1))); await until(b, "sharetext", /runs layers/); check(!(await a.evaluate(() => states.join())).includes("Loading"), "a short connection drop doesn't reload the model"); await c.waitForSelector("#send:enabled");
    const r = await reply(c, await say(c, "What is the capital of France?")); check(/Paris/.test(r), "and it still answers"); await b.click("#power"); await until(a, "sharetext", /needs about/); await until(c, "note", /needs about/); check(true, "pressing Stop helping leaves the group"); await close(a, b, c);
  },
  async auto() {
    // Nobody types a number. Then the lead's graphics card claims to be out of memory while loading, and the room recovers.
    const a = await person(), room = await start(a, true), b = await person(); await enter(b, room); await a.evaluate(() => { const make = GPUDevice.prototype.createBuffer; GPUDevice.prototype.createBuffer = function (d) { if (window.failAt && !--window.failAt) return make.call(this, { ...d, size: 2 ** 45 }); return make.call(this, d); }; });
    await a.click("#power"); await until(a, "spare", /can contribute about [\d.]+ GB/); await a.evaluate(() => { window.failAt = 30; }); await a.click("#yes"); await until(a, "sharetext", /Waiting for a chat/); check(await a.evaluate(() => window.failAt === 0), "the lead ran out of memory once, and loaded anyway with a smaller part");
    const story = async (p) => { const n = await say(p, LONG); await p.waitForFunction((n) => document.querySelectorAll(".msg")[n + 1]?.querySelector(".out")?.textContent.length > 150, n, { timeout: 45_000 }); await p.click("#stop"); return (await reply(p, n)).slice(0, 150); }, one = await story(b);
    await offer(b, null, "Second"); await until(b, "sharetext", /runs layers/); check(true, "a second computer joins with its own estimate and gets a part"); await a.context().close();
    // Compared alone against alone: splitting rounds the numbers sent, which can tip a close call between two words.
    await until(b, "sharetext", /Waiting for a chat/, 40_000); await b.click("#new"); const two = await story(b); check(one === two, `the same answer as a computer that never ran out of memory: ${JSON.stringify(one === two ? one : [one, two])}`); await close(b);
  },
  async join() {
    // Each of these could hold the whole model, so the first runs it alone. Then two more join, one of them in the middle of an answer.
    const a = await person(), room = await start(a, true), b = await person(), c = await person(), d = await person(); for (const p of [b, c, d]) await enter(p, room); await offer(a, 0.3, "First"); await until(a, "sharetext", /Waiting for a chat/);
    const parts = async (n) => { await a.waitForFunction((n) => (document.getElementById("devices").textContent.match(/Layers/g) ?? []).length === n, n, { timeout: 40_000 }); return (await a.locator("#devices").innerText()).replaceAll(/\s+/g, " "); }; await a.click("#more"); check(/Layers 1 to 30 of 30/.test(await parts(1)), "alone, one computer runs the whole model");
    const n = await say(c, LONG); await words(c, 40); await c.evaluate(() => { let last = performance.now(); window.gap = 0; new MutationObserver(() => { const t = performance.now(); window.gap = Math.max(window.gap, t - last); last = t; }).observe(document.getElementById("thread"), { childList: true, subtree: true, characterData: true }); });
    await offer(b, 0.3, "Second"); await until(b, "sharetext", /runs layers/, 45_000); await words(c, 260); check(/Layers 1 to 30 of 30/.test(await parts(1)), "a second one joins and gets ready while an answer is being written, and nothing changes yet");
    const kept = await answerText(c); await c.click("#stop"); const all = await reply(c, n); check(all.startsWith(kept), `the answer never noticed: ${all.length} letters, longest pause ${((await c.evaluate(() => window.gap)) / 1000).toFixed(1)} s`); check(true, `once nobody is being answered, they share: ${await parts(2)}`);
    await a.evaluate(() => { window.phases = []; new MutationObserver(() => phases.push([performance.now(), document.getElementById("sharetext").textContent])).observe(document.getElementById("sharetext"), { childList: true }); });
    await offer(d, 0.3, "Third"); check(true, `a third joins: ${await parts(3)}`); await until(a, "sharetext", /Waiting for a chat/); check(/Paris/.test(await reply(c, await say(c, "What is the capital of France?"))), "and it still answers"); check(true, `the switch took ${await a.evaluate(() => { const i = phases.findLastIndex((x) => /Loading/.test(x[1])); let f = i; while (f > 0 && /Loading/.test(phases[f - 1][1])) f--; return i < 0 ? 0 : Math.round(phases[i + 1][0] - phases[f][0]); })} ms`); await shot(a, "three-computers");
    await d.click("#power"); check(true, `one leaves: ${await parts(2)}`); await until(a, "sharetext", /Waiting for a chat/); check(/Rome/.test(await reply(c, await say(c, "What is the capital of Italy?"))), "and it answers again"); await close(a, b, c, d);
  },
  async plain() {
    const a = await person(), room = await start(a, false, "?mock=1"), b = await person(); await enter(b, room); await a.click("#power"); check(await a.isHidden("#splitask"), "ordinary rooms look the same"); await a.click("#yes"); await until(a, "sharetext", /Waiting for a chat/);
    check(/mock reply/.test(await reply(b, await say(b, "hi"))), "and answer the same"); await a.click("#power"); await until(a, "sharetext", /Stopped/); await close(a, b);
  },
};
// Each run is separate, so several copies of this script can run different ones at the same time.
for (const name of Object.keys(runs)) if (!only.length || only.includes(name)) { console.log(name); try { await runs[name](); } catch (e) { check(false, String(e).slice(0, 400)); for (const [i, c] of browser.contexts().entries()) { const p = c.pages()[0]; console.log(`       ${await p?.evaluate(() => ["sharetext", "note", "status"].map((x) => document.getElementById(x)?.textContent).join(" | ")).catch(() => "")}`); if (SHOTS) await p?.screenshot({ path: `${SHOTS}/fail-${name}-${i}.png` }).catch(() => {}); } } for (const c of browser.contexts()) await c.close(); }
await browser.close(); console.log(failed ? "FAILED" : "All good"); process.exit(failed ? 1 : 0);
