/**
 * Take-over on the real pages: starts a locked room run by its laptops, adds three computers with a
 * fake model, and stops the Matchmaker in the middle of an answer.
 *
 *   npx tsx scripts/takeover-site.ts http://localhost:8080 [rounds] [screenshot folder]
 *
 * Needs a running server (`npm run dev` or `npm run dev:cf`) and Playwright with Chromium.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
process.on("uncaughtException", async (e) => { console.error(String(e)); for (const t of all) console.error(t.name, "|", await t.p.evaluate(() => ["rinfo", "status", "note", "sharetext"].map((i) => document.getElementById(i)?.textContent).join(" | ")).catch(() => "closed")); await browser.close(); process.exit(1); });
const all: Tab[] = [];
const [base, rounds = "3", shots] = process.argv.slice(2);
const { chromium } = createRequire("/")("playwright");
const browser = await chromium.launch({ args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] });
const REPLY = "This is a mock reply";
type Tab = { p: any; c: any; name: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tab(name: string, path: string, storage?: object): Promise<Tab> {
  const c = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  if (storage) await c.addInitScript((s: any) => { for (const [k, v] of Object.entries(s)) if (!localStorage.getItem(k)) localStorage.setItem(k, v as string); }, storage);
  const p = await c.newPage(); p.on("pageerror", (e: Error) => { console.error(`${name}: ${e.message}`); process.exitCode = 1; });
  await p.goto(base + path); const t = { p, c, name }; all.push(t); return t;
}
const seen = { "gpushare.welcomed": "1", "gpushare.seen": "1" };
const owner = await tab("owner", "/rooms?mock=1", seen);
await owner.p.waitForLoadState("networkidle");
if (!owner.p.url().includes("/rooms")) await owner.p.goto(base + "/rooms?mock=1");
await owner.p.click("#open"); await owner.p.fill("#name", "Take-over test");
await owner.p.check('input[name=lock][value="1"]'); await owner.p.check("#laptops"); await owner.p.check("input[name=model][value^=gemma3]");
if (shots) await owner.p.screenshot({ path: `${shots}/1-new-room.png`, fullPage: true });
await owner.p.click("#go"); await owner.p.waitForURL(/#/);
const id = new URL(owner.p.url()).hash.slice(1);
const rooms = await owner.p.evaluate(() => localStorage.getItem("gpushare.rooms")), saved = JSON.parse(rooms)[0];
const guest = { ...seen, "gpushare.rooms": JSON.stringify([{ id, name: saved.name, code: saved.code }]) };
const helper = async (name: string) => {
  const t = await tab(name, `/?mock=1#${id}`, { ...guest, "gpushare.device": name });
  await t.p.click("#power"); await t.p.click("#yes");
  await t.p.waitForFunction(() => /is helping/.test(document.getElementById("sharetext")!.textContent!), null, { timeout: 15_000 });
  return t;
};
let helpers: Tab[] = []; for (const n of ["Laptop A", "Laptop B", "Laptop C"]) helpers.push(await helper(n));
const isMatchmaker = (t: Tab) => t.p.evaluate(() => /This computer is the Matchmaker/.test(document.getElementById("rinfo")!.textContent!));
const matchmakers = async () => { const f = []; for (const t of helpers) if (await isMatchmaker(t)) f.push(t); return f; };
const send = async () => { await owner.p.waitForFunction(() => !(document.getElementById("send") as HTMLButtonElement).disabled, null, { timeout: 20_000 }); await owner.p.fill("#q", "hello"); await owner.p.click("#send"); };
const lastText = () => owner.p.evaluate(() => [...document.querySelectorAll(".msg.bot")].at(-1)?.textContent?.trim());
const until = async (f: () => Promise<any>, ms: number, what: string) => { const end = Date.now() + ms; while (!(await f())) { if (Date.now() > end) throw new Error(`${what}; last answer: ${await lastText()}; status: ${await owner.p.textContent("#status")}; note: ${await owner.p.textContent("#note")}`); await sleep(40); } };

await send(); await until(async () => (await lastText()) === REPLY, 10_000, "no first answer");
await owner.p.click("#more"); await sleep(500);
if (shots) await owner.p.screenshot({ path: `${shots}/2-room-info.png`, fullPage: true });
assert.match(await owner.p.textContent("#devices"), /Laptop A \(Matchmaker\).*Laptop B \(Backup\)/);
await owner.p.click("#more");
for (let i = 0; i < Number(rounds); i++) {
  const mode = ["goodbye", "crash", "stop helping"][i % 3], [mm, ...extra] = await matchmakers(); assert.ok(mm); assert.equal(extra.length, 0);
  const answers = await owner.p.evaluate(() => document.querySelectorAll(".msg.bot").length);
  await send(); await until(async () => { const t = await lastText(); return t && t.length < REPLY.length; }, 10_000, "answer did not start");
  const t0 = Date.now();
  if (mode === "crash") mm.p.goto("chrome://crash").catch(() => {}); else if (mode === "goodbye") await mm.c.close(); else await mm.p.click("#power");
  await sleep(150); if (shots && mode === "crash") await owner.p.screenshot({ path: `${shots}/3-switching.png` });
  await until(async () => (await lastText()) === REPLY, 40_000, `no answer after ${mode}`);
  assert.equal(await owner.p.evaluate(() => document.querySelectorAll(".msg.bot").length), answers + 1); assert.equal(await owner.p.locator(".msg.err").count(), 0);
  console.log(`${i + 1}. ${mode} of ${mm.name}: answered ${((Date.now() - t0) / 1000).toFixed(1)} s later`);
  helpers = helpers.filter((t) => t !== mm); if (mode !== "goodbye") await mm.c.close().catch(() => {});
  helpers.push(await helper(`Laptop ${String.fromCharCode(68 + i)}`)); await until(async () => (await matchmakers()).length === 1, 10_000, "not exactly one Matchmaker");
}
// The owner can give the job back to the site while people are inside, and take it again.
for (const [label, want] of [["website", false], ["laptops", true]] as const) {
  await owner.p.click("#more"); await owner.p.click("#mode"); await owner.p.click("#mode"); await sleep(3000); await owner.p.click("#more");
  await until(async () => (await matchmakers()).length === (want ? 1 : 0), 10_000, `switch to ${label}`);
  const n = await owner.p.evaluate(() => document.querySelectorAll(".msg.bot").length); await send();
  await until(async () => (await lastText()) === REPLY && (await owner.p.evaluate(() => document.querySelectorAll(".msg.bot").length)) === n + 1, 15_000, `no answer when run by ${label}`);
  console.log(`run by the ${label}: answered`);
}
if (shots) await owner.p.screenshot({ path: `${shots}/4-after.png` });
console.log(process.exitCode ? "page errors above" : "site ok"); await browser.close(); process.exit();
