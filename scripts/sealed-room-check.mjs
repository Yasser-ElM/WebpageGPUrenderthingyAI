// Checks sealed chats in real browser tabs: node scripts/sealed-room-check.mjs
// Needs Playwright with Chromium, and `npm run dev` running (or SITE=...). Uses the pretend model (?mock=1), so no graphics card.
// Every WebSocket message in and out of every tab is recorded, which is exactly what the matchmaker sees.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const SITE = process.env.SITE ?? "http://localhost:8080", SHOTS = process.env.SHOTS, browser = await chromium.launch();
let failed = false; const check = (ok, what) => { console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed = true; };
const wire = [], requests = [];
/** `meddle` changes what this person's page receives, standing in for a dishonest matchmaker. It runs inside the page. */
async function person(meddle) {
  const c = await browser.newContext({ deviceScaleFactor: SHOTS ? 2 : 1 }); await c.addInitScript(() => { try { localStorage.setItem("gpushare.welcomed", "1"); } catch { /* about:blank */ } });
  const p = await c.newPage(); p.on("pageerror", (e) => check(false, `page error: ${e.message}`)); p.on("console", (m) => { if (/Content Security Policy/.test(m.text())) check(false, m.text()); });
  if (meddle) await p.routeWebSocket(/\/ws/, (ws) => { const server = ws.connectToServer(); ws.onMessage((d) => { wire.push(d); server.send(d); }); server.onMessage((d) => { const o = meddle(JSON.parse(d)); if (o) ws.send(JSON.stringify(o)); }); });
  p.on("websocket", (ws) => { ws.on("framesent", (f) => wire.push(String(f.payload))); ws.on("framereceived", (f) => wire.push(String(f.payload))); }); p.on("request", (r) => requests.push(`${r.url()} ${JSON.stringify(r.headers())} ${r.postData() ?? ""}`));
  return p;
}
const until = (p, id, re) => p.waitForFunction(([id, re]) => new RegExp(re).test(document.getElementById(id).textContent), [id, re.source], { timeout: 20_000 });
async function start(p, locked) { await p.goto(`${SITE}/rooms?mock=1`); await p.click("#open"); await p.fill("#name", "Sealed"); if (locked) await p.check('input[name=lock][value="1"]'); await p.click("#go"); await p.waitForSelector("#bar:visible"); return { url: p.url(), code: await p.evaluate(() => JSON.parse(localStorage.getItem("gpushare.rooms"))[0].code) }; }
async function enter(p, { url, code }) { await p.goto(url); if (code) { await p.fill("#codein", code); await p.click("#codeform button"); } await p.waitForSelector("#bar:visible"); }
async function help(p) { await p.click("#power"); await p.click("#yes"); await until(p, "sharetext", /Waiting for a chat/); return p.textContent("#safetycode"); }
async function say(p, t) { const n = await p.locator(".msg").count(); await p.waitForSelector("#send:enabled"); await p.fill("#q", t); await p.click("#send"); await p.waitForFunction((n) => document.querySelectorAll(".msg").length >= n + 2 && document.getElementById("stop").hidden, n, { timeout: 20_000 }); return p.locator(".msg").last().innerText(); }
const shot = (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const SECRET = "my secret is marzipan";

const runs = {
  async locked() {
    const a = await person(), room = await start(a, true); check(/^(\w{4}-){2}\w{4}$/.test(room.code), "a new room gets a 12-letter code"); const safety = await help(a), b = await person(); await b.goto(room.url);
    await b.fill("#codein", room.code.slice(0, -5)); await b.click("#codeform button"); check(/12 letters/.test(await b.textContent("#codeerr")), "a code with a piece missing is stopped on the page"); await b.fill("#codein", "ABCD-ABCD-ABCD"); await b.click("#codeform button"); await until(b, "codeerr", /didn't work/); await enter(b, room);
    check(/This is a mock reply/.test(await say(b, SECRET)), "a question is answered"); await b.click(".sealed summary"); check((await b.textContent(".sealed .safety")) === safety, `both screens show the same safety code: ${safety}`); await shot(b, "asking"); await shot(a, "helping");
    check(/mock reply/.test(await say(b, `again, ${SECRET}`)), "so is a follow-up");
    // The owner gets a new code; everyone else needs it.
    await a.click("#more"); await shot(a, "room-info"); await a.click("#lock"); await a.click("#lock"); await b.waitForSelector("#codeform:visible"); const next = await a.evaluate(async (old) => { for (;;) { const c = JSON.parse(localStorage.getItem("gpushare.rooms"))[0].code; if (c !== old) return c; await new Promise((r) => setTimeout(r, 50)); } }, room.code); await b.fill("#codein", next); await b.click("#codeform button"); await b.waitForSelector("#bar:visible"); check(true, "a new code lets people back in");
    // The owner removes the lock: people who hold a code are asked, not switched over quietly.
    await a.waitForSelector("#bar:visible"); await a.click("#more"); await a.click("#unlock"); await a.click("#unlock"); await b.waitForSelector("text=This room isn't locked any more"); await shot(b, "unlocked"); await b.click("text=Join it as an open room"); await b.waitForSelector("#bar:visible"); check((await b.textContent("#rlock")) === "Open", "people are asked before a lock is dropped");
    const all = [...wire, ...requests].join("\n").toUpperCase(); check(wire.length > 20 && all.includes('"BOX"'), `${wire.length} messages recorded`);
    for (const x of [SECRET, "mock reply", room.code, room.code.replaceAll("-", ""), next, next.replaceAll("-", "")]) check(!all.includes(x.toUpperCase()), `the site was never sent ${JSON.stringify(x)}`);
  },
  async open() { const a = await person(), room = await start(a, false); await help(a); const b = await person(); await enter(b, room); check(/mock reply/.test(await say(b, SECRET)) && !wire.join().includes(SECRET), "an open room is sealed too"); await shot(b, "open-room"); },
  async swapped() {
    const a = await person(), room = await start(a, true); await help(a); const other = await a.evaluate(async () => (await (await import("/seal.js")).createHelper({ room: "x" })).pub), b = await person((m) => (m.type === "routed" ? { ...m, key: other } : m)); await enter(b, room);
    const r = await say(b, SECRET); check(/nobody read it/.test(r), `a swapped padlock in a locked room gets no answer: ${JSON.stringify(r.split("\n")[0])}`);
  },
  async changed() {
    const a = await person(), room = await start(a, true); await help(a); let n = 0; const b = await person((m) => (m.type === "delta" && ++n === 3 ? { ...m, box: "A".repeat(40) } : m)); await enter(b, room); const r = await say(b, SECRET); check(/didn't open with your key/.test(r), `a changed answer is noticed: ${JSON.stringify(r)}`);
    let cut = 0; const c = await person((m) => (m.type === "delta" && ++cut > 2 ? null : m.type === "done" ? { type: "done" } : m)); await enter(c, room); await say(c, "hi"); check(/cut off/.test(await c.textContent("#status")), "so is one that was cut short");
  },
  async failover() {
    const a = await person(), room = await start(a, true); await help(a); const c = await person(), b = await person(); await enter(b, room); await enter(c, room); const first = say(b, "hi"); await b.waitForFunction(() => document.querySelector(".msg .out")?.textContent); await help(c); await a.context().close();
    // The helper that joined second takes over with its own key.
    const r = await first; check(/This is a mock reply/.test(r), "when a computer leaves mid-answer, the question is sealed again for the next one");
  },
};
const only = process.argv.slice(2); await Promise.all(Object.keys(runs).filter((n) => !only.length || only.includes(n)).map(async (name) => { try { await runs[name](); } catch (e) { check(false, `${name}: ${String(e).slice(0, 400)}`); } }));
await browser.close(); console.log(failed ? "FAILED" : "All good"); process.exit(failed ? 1 : 0);
