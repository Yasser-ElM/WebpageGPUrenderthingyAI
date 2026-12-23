// How long does a split model take to load? The model file comes from disk, as if from a server LATENCY ms away over a line of MBPS.
//   node scripts/split-load-speed.mjs SmolLM2-135M-Instruct.Q4_1.gguf http://localhost:8080 [http://localhost:8081 ...]
// Needs Playwright with Chromium, and a server running at each address, such as one for an older version to compare with.
import fs from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright"), [file, ...sites] = process.argv.slice(2), LATENCY = Number(process.env.LATENCY ?? 80), MBPS = Number(process.env.MBPS ?? 200), RUNS = Number(process.env.RUNS ?? 3);
const size = fs.statSync(file).size, fd = fs.openSync(file), browser = await chromium.launch({ args: ["--enable-unsafe-webgpu"] }), took = Object.fromEntries(sites.map((s) => [s, { first: [], again: [] }]));
for (let i = 0; i < RUNS; i++) for (const site of sites) {
  const c = await browser.newContext(); await c.addInitScript(() => { try { localStorage.setItem("gpushare.welcomed", "1"); } catch { /* about:blank */ } }); let line = 0;
  await c.route("https://huggingface.co/**", async (r) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(r.request().headers().range).map(Number), n = Math.min(b, size - 1) - a + 1, body = Buffer.alloc(n), now = performance.now(); fs.readSync(fd, body, 0, n, a);
    line = Math.max(line, now) + (n * 8) / MBPS / 1000; await new Promise((ok) => setTimeout(ok, line - now + LATENCY)); return r.fulfill({ status: 206, body, headers: { "access-control-allow-origin": "*" } });
  });
  for (const kind of ["first", "again"]) {
    const p = await c.newPage(); await p.goto(`${site}/split?model=smollm2-135m&math=float`); await p.waitForSelector("#members tr"); await p.waitForTimeout(500);
    const t = performance.now(); await p.click("#load"); await p.waitForFunction(() => document.getElementById("state").textContent.startsWith("Ready."), null, { timeout: 90_000 }); took[site][kind].push(performance.now() - t); await p.close();
  }
  await c.close();
}
const mid = (xs) => (xs.sort((a, b) => a - b)[xs.length >> 1] / 1000).toFixed(1); console.log(`${(size / 1e6).toFixed(0)} MB model, ${LATENCY} ms away, ${MBPS} Mbit/s, middle of ${RUNS} runs`);
for (const [s, t] of Object.entries(took)) console.log(`${s}  first time ${mid(t.first)} s, again from the browser's copy ${mid(t.again)} s`);
await browser.close(); process.exit(0);
