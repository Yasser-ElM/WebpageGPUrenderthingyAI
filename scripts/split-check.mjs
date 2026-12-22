// Checks the split-model engine in real browser tabs with a real model.
//   node scripts/split-check.mjs SmolLM2-135M-Instruct.Q4_1.gguf [alone two slow leave detour full private codes] [--gpu]
// Needs Playwright with Chromium, and `npm run dev` running (or SITE=...). The model file is served from disk
// in place of Hugging Face. Without --gpu, Chromium may do the graphics maths on the processor.
import fs from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const [file, ...rest] = process.argv.slice(2), gpu = rest.includes("--gpu"), only = rest.filter((a) => !a.startsWith("--"));
const SITE = process.env.SITE ?? "http://localhost:8080", QUESTION = "Explain in two sentences why the sky is blue.";
const size = fs.statSync(file).size, fd = fs.openSync(file), sent = new Map();
const browser = await chromium.launch(gpu ? { headless: false, channel: "chrome" } : { args: ["--enable-unsafe-webgpu"] });
const results = {}; let failed = false;
const check = (ok, what) => { console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed = true; };

async function context() {
  const c = await browser.newContext(); await c.addInitScript(() => { try { localStorage.setItem("gpushare.welcomed", "1"); } catch { /* about:blank */ } const make = RTCPeerConnection.prototype.createDataChannel; RTCPeerConnection.prototype.createDataChannel = function (...a) { return (window.madeChannel = make.apply(this, a)); }; });
  await c.route("https://huggingface.co/**", (r) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(r.request().headers().range).map(Number), n = Math.min(b, size - 1) - a + 1, body = Buffer.alloc(n);
    fs.readSync(fd, body, 0, n, a); const p = r.request().frame().page(); sent.set(p, (sent.get(p) ?? 0) + n);
    return r.fulfill({ status: 206, body, headers: { "access-control-allow-origin": "*" } });
  });
  c.on("page", (p) => p.on("pageerror", (e) => check(false, `page error: ${e.message}`))); return c;
}
// Exact ("float") maths, so a split model must give the very same text. Rounded ("int") maths is checked by `full`.
async function host(c, query = "") { const p = await c.newPage(); await p.goto(`${SITE}/split?exact&model=smollm2-135m${/math=/.test(query) ? "" : "&math=float"}${query}`); await p.waitForSelector("#members tr"); return p; }
async function helperTab(h) { const n = await h.locator("#members tr").count(); const [p] = await Promise.all([h.context().waitForEvent("page"), h.click("#tab")]); await h.waitForFunction((n) => document.querySelectorAll("#members tr").length > n, n); return p; }
const load = async (h) => { await h.click("#load"); await h.waitForFunction(() => document.getElementById("state").textContent.startsWith("Ready.") || /./.test(document.getElementById("problem").textContent.replace(/^No graphics card.*/, "")), null, { timeout: 60000 }); check((await h.textContent("#state")).startsWith("Ready."), `loaded: ${(await h.locator("#members tr").allInnerTexts()).join(" | ").replaceAll("\t", " ")}`); };
const ask = async (h) => { await h.fill("#text", QUESTION); await h.click("#send"); };
const answer = async (h) => { await h.waitForSelector("#stop", { state: "hidden", timeout: 90000 }); const t = await h.locator(".msg").last().textContent(); console.log(`       ${await h.textContent("#speed")}`); return t; };
const same = (t) => check(!!t && t === results.alone, `same answer as the model in one piece${t === results.alone ? "" : `: ${JSON.stringify(t)}`}`);

const runs = {
  async alone(c) { const h = await host(c); await helperTab(h); await load(h); check(/Not needed/.test(await h.locator("#members").innerText()), "one computer that fits it all takes the full load"); await ask(h); results.alone = await answer(h); check(results.alone.length > 40, JSON.stringify(results.alone)); },
  async two(c) { const h = await host(c, "&gb=0.09"), p = await helperTab(h); await load(h); const mb = (p) => (sent.get(p) / 1e6).toFixed(0); check(sent.get(p) < size * 0.8, `the helper downloaded ${mb(p)} MB and the Host ${mb(h)} MB of a ${(size / 1e6).toFixed(0)} MB model`); await ask(h); same(await answer(h)); },
  async slow(c) { const h = await host(c, "&delay=20&mbps=20&gb=0.07"); await helperTab(h); const p = await helperTab(h); await load(h); await h.waitForFunction(() => /straight/.test(document.getElementById("state").textContent)); await ask(h); same(await answer(h)); await p.close(); },
  async detour(c) {
    // The direct connection between two helpers breaks mid-answer. Words then go through the Host.
    const h = await host(c, "&gb=0.07"), a = await helperTab(h); await helperTab(h); await load(h); await h.waitForFunction(() => /straight/.test(document.getElementById("state").textContent)); await ask(h);
    await h.waitForFunction(() => (document.querySelectorAll(".msg")[1]?.textContent.length ?? 0) > 25); await a.evaluate(() => window.madeChannel.close()); same(await answer(h)); check(!/straight/.test(await h.textContent("#state")), "went through the Host instead");
  },
  async full(c) {
    // Rounded maths can tip a close call between two words when packets are rounded too, so it's compared using full-size packets.
    const a = await host(c, "&math=int"); await load(a); await ask(a); const whole = await answer(a);
    const h = await host(c, "&full&math=int&gb=0.09"); await helperTab(h); await load(h); await ask(h); const t = await answer(h); check(t.length > 40 && t === whole, `rounded maths, full-size packets, split in two: ${t === whole ? "same answer" : `different answers: ${JSON.stringify([whole, t])}`}`);
    check(/int maths/.test(await h.textContent("#info")) && /Helper 1/.test(await h.textContent("#info")), "speed details list both computers");
  },
  async leave(c) {
    // Too little memory for the Host to take over the missing layers, so it has to wait for someone.
    const h = await host(c, "&gb=0.09");
    const p = await helperTab(h); await load(h); await ask(h); await h.waitForFunction(() => (document.querySelectorAll(".msg")[1]?.textContent.length ?? 0) > 25); await p.close();
    await h.waitForFunction(() => /^Paused/.test(document.getElementById("state").textContent)); const kept = await h.locator(".msg").last().textContent();
    check(results.alone.startsWith(kept), `paused with the answer so far kept: ${JSON.stringify(kept)}`); await helperTab(h); same(await answer(h));
    // With a spare computer around, that one takes the layers over.
    const g = await host(c, "&gb=0.09"), used = await helperTab(g), spare = await helperTab(g); await load(g); check(/Not needed/.test(await g.locator("#members").innerText()), "a computer that isn't needed stays free"); await ask(g); await g.waitForFunction(() => (document.querySelectorAll(".msg")[1]?.textContent.length ?? 0) > 25); const idle = /Not needed/.test(await g.locator("#members tr").nth(1).innerText()) ? used : spare; await (idle === used ? spare : used).close(); same(await answer(g));
  },
  async private(c) {
    // Two people ask at the same moment. Each must see only their own chat, and their answers must not mix.
    const h = await host(c, "&gb=0.1"), p = await helperTab(h); await load(h); await ask(h); await p.fill("#text", "What is the capital of France?"); await p.click("#send");
    await p.waitForFunction(() => /Paris/.test(document.getElementById("thread").textContent)); check(await h.isVisible("#stop"), "the helper got an answer while the Host's was still being written"); same(await answer(h));
    const seen = (x) => x.locator(".msg").allInnerTexts(), [a, b] = [await seen(h), await seen(p)]; check(a.length === 2 && !/France/.test(a.join()), "the Host's screen shows only the Host's chat"); check(b.length === 2 && !/sky/.test(b.join()), `the helper's screen shows only the helper's: ${JSON.stringify(b)}`);
    // Follow-ups only make sense with your own chat remembered. A third person has to share someone's old memory slot.
    const q = await helperTab(h); await q.waitForSelector("#chat:visible"); check((await seen(q)).length === 0, "someone new starts with an empty chat");
    const say = async (x, t) => { const n = await x.locator(".msg").count(); await x.fill("#text", t); await x.click("#send"); await x.waitForFunction((n) => document.querySelectorAll(".msg").length === n + 2 && !document.querySelector(".dots"), n, { timeout: 60000 }); return x.locator(".msg").last().textContent(); };
    const [x, y] = await Promise.all([say(p, "And of Japan?"), say(q, "What is the capital of Italy?")]); check(/Tokyo/.test(x) && /Rome/.test(y), `three people, separate answers: ${JSON.stringify([x, y])}`);
  },
  async codes(c) {
    // Two separate browsers that share nothing: only the two codes connect them.
    const h = await host(c), other = await context(); await h.click("#add"); await h.waitForSelector("#inviting:visible"); const p = await other.newPage(); await p.goto((await h.inputValue("#code")).replace("/split", "/split?math=float")); await p.click("#join");
    await p.waitForSelector("#replying:visible"); await h.fill("#paste", await p.inputValue("#reply")); await h.click("#connect"); await h.waitForFunction(() => document.querySelectorAll("#members tr").length === 2); await load(h); await ask(h); same(await answer(h)); await other.close();
  },
};
for (const name of Object.keys(runs)) if (name === "alone" || !only.length || only.includes(name)) {
  console.log(name); const c = await context(); try { await runs[name](c); } catch (e) { check(false, String(e).slice(0, 300)); if (process.env.SHOT) await c.pages()[0]?.screenshot({ path: process.env.SHOT }); } await c.close();
}
await browser.close(); console.log(failed ? "FAILED" : "All good"); process.exit(failed ? 1 : 0);
