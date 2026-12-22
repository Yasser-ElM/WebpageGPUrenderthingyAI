import { $, copy } from "/app.js";
import { openGpu } from "./gpu.js";
import { Group, help, lively } from "./group.js";
import { Link, LeftError, invite, join } from "./link.js";
import { SPLIT_MODELS } from "./models.js";

const GB = 2 ** 30, q = new URLSearchParams(location.search);
const slow = { delay: Math.min(1000, +q.get("delay") || 0), mbps: Math.max(0, +q.get("mbps") || 0) }; // pretend to be a slower connection
const problem = (e) => { $("problem").textContent = e ? e.message ?? e : ""; };
const options = (el, chosen) => { for (const n of [0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24]) el.add(new Option(`${n} GB`, n, n === chosen, n === chosen)); };

const helping = q.has("help") || location.hash.length > 20;
$(helping ? "helper" : "host").hidden = false;
if (helping) { $("swap").href = "/split"; $("swap").textContent = "Start your own group instead"; }
const gpu = await openGpu().catch((e) => { problem(e); for (const b of document.querySelectorAll("main button")) b.disabled = true; });
if (gpu) {
  gpu.device.lost.then((i) => { if (i.reason !== "destroyed") problem("The graphics card stopped responding. Reload this page."); });
  if (gpu.software) problem("No graphics card is being used here, so this will be very slow.");
  (helping ? helperPage : hostPage)();
}

function helperPage() {
  options($("lend"), 2); let link = null;
  const run = (ch) => {
    link = new Link(ch, slow); $("replying").hidden = true; $("leave").hidden = false; $("join").hidden = true; $("lend").disabled = true; $("hstate").textContent = "Connected. Waiting for the model to be loaded."; let words = 0, at = "";
    help(link, gpu.device, { offer: +$("lend").value * GB, onState(s) {
      if (s.to) at = `layers ${s.from + 1} to ${s.to} of ${s.layers}`;
      $("hbar").hidden = s.loading === undefined; if (s.loading !== undefined) { $("hbar").value = s.loading; $("hstate").textContent = `Loading ${at}`; }
      if (s.ready) $("hstate").textContent = `Ready with ${at}`;
      if (s.words) $("hstate").textContent = `Running ${at}. Word pieces handled: ${words += s.words}`;
      if (s.left) { $("hstate").textContent = "Disconnected."; $("leave").hidden = true; $("join").hidden = false; $("lend").disabled = false; $("need").hidden = false; }
    } });
  };
  $("leave").onclick = () => link?.close(); addEventListener("pagehide", () => link?.close());
  $("copyreply").onclick = () => copy($("reply").value, $("copyreply"));

  const near = q.get("help"); // opened by the Host's own "helper tab" button: the two tabs introduce themselves
  if (near) {
    const bc = new BroadcastChannel(`split-${near}`), me = crypto.randomUUID(); $("join").hidden = true; $("hstate").textContent = "Connecting to the other tab...";
    bc.onmessage = async ({ data }) => { if (data.to !== me) return; try { const j = await join(data.code); bc.postMessage({ from: me, reply: j.reply }); run(await j.open); } catch (e) { problem(e); } };
    bc.postMessage({ from: me }); return;
  }
  if (location.hash.length < 20) $("need").hidden = false; else $("invite").value = location.href;
  $("join").onclick = async () => {
    problem(); $("join").disabled = true;
    try { const j = await join($("invite").value.split("#").at(-1)); $("reply").value = j.reply; $("replying").hidden = false; $("hstate").textContent = "Waiting for the other person to paste your code."; run(await j.open); } catch (e) { problem(e); $("hstate").textContent = ""; $("replying").hidden = true; } finally { $("join").disabled = false; }
  };
}

function hostPage() {
  for (const m of SPLIT_MODELS) $("model").add(new Option(`${m.label}, ${m.gb} GB`, m.id)); if (SPLIT_MODELS.some((m) => m.id === q.get("model"))) $("model").value = q.get("model");
  options($("offer"), 2);
  let loading = false, answering = null, shares = [], el = null, waiting = null, room = null;
  const group = new Group(gpu.device, { offer: +$("offer").value * GB, half: q.has("half"), onChange: (left) => {
    draw(); if (!left) { waiting?.(); return; }
    $("state").textContent = `${left.name} left.`;
  } });

  function draw() {
    const row = (name, offer, part, p) => { const tr = $("members").insertRow(); for (const t of [name, `${offer / GB} GB`, !part ? "No layers yet" : part.to === part.from ? "Not needed" : `Layers ${part.from + 1} to ${part.to}${p < 1 ? `, loading ${Math.floor(p * 100)}%` : ""}`]) tr.insertCell().textContent = t; };
    $("members").replaceChildren(); const known = loading || group.ready;
    row("This computer", group.offer, known && group.parts?.[0], shares[0]); group.helpers.forEach((h, i) => row(h.name, h.offer, known && h.to !== undefined && h, shares[i + 1]));
    const m = SPLIT_MODELS.find((x) => x.id === $("model").value), have = (group.offer + group.helpers.reduce((a, h) => a + h.offer, 0)) / GB;
    $("fit").textContent = `The group offers ${have} GB. This model needs about ${m.gb} GB plus some working space on each computer.`;
    for (const id of ["load", "model", "offer"]) $(id).disabled = loading || !!answering;
  }

  /** Loads, and when the model doesn't fit during an answer, waits for another computer to join. */
  async function load() {
    loading = true; shares = []; problem(gpu.software ? $("problem").textContent : ""); $("state").textContent = "Working out who holds what..."; draw();
    try { await group.load($("model").value, (s, parts) => { shares = s; group.parts = parts; $("state").textContent = "Loading. Each computer downloads only its own layers."; draw(); }); $("state").textContent = "Ready."; $("chat").hidden = false; }
    finally { loading = false; draw(); }
  }
  $("load").onclick = () => load().catch((e) => { $("state").textContent = ""; problem(e); });
  $("model").onchange = () => { group.ready = false; $("chat").hidden = true; $("thread").replaceChildren(); draw(); }; $("offer").onchange = () => { group.offer = +$("offer").value * GB; draw(); };

  const adopt = (ch) => group.add(new Link(ch, slow));
  $("tab").onclick = () => {
    if (!room) {
      room = crypto.randomUUID(); const bc = new BroadcastChannel(`split-${room}`), open = new Map();
      bc.onmessage = async ({ data }) => { try {
        if (data.reply) { const i = open.get(data.from); open.delete(data.from); await adopt(await i.accept(data.reply)); }
        else if (data.from) { const i = await invite(); open.set(data.from, i); bc.postMessage({ to: data.from, code: i.code }); }
      } catch (e) { problem(e); } };
    }
    window.open(`/split?help=${room}${slow.delay ? `&delay=${slow.delay}` : ""}${slow.mbps ? `&mbps=${slow.mbps}` : ""}`);
  };
  let pending = null;
  const closeInvite = () => { $("inviting").hidden = true; $("add").disabled = false; $("paste").value = ""; pending = null; };
  $("add").onclick = async () => { $("add").disabled = true; try { pending = await invite(); $("code").value = `${location.origin}/split#${pending.code}`; $("inviting").hidden = false; } catch (e) { problem(e); $("add").disabled = false; } };
  $("copy").onclick = () => copy($("code").value, $("copy")); $("cancel").onclick = () => { pending?.cancel(); closeInvite(); };
  $("connect").onclick = async () => { problem(); $("connect").disabled = true; try { await adopt(await pending.accept($("paste").value)); closeInvite(); } catch (e) { problem(e); } finally { $("connect").disabled = false; } };

  $("form").onsubmit = async (ev) => {
    ev.preventDefault(); const text = $("text").value.trim(); if (!text || answering || loading) return;
    problem(gpu.software ? $("problem").textContent : ""); answering = new AbortController(); const { signal } = answering; $("send").hidden = true; $("stop").hidden = false; $("text").value = ""; draw();
    const say = (cls, t) => { const d = document.createElement("div"); d.className = `msg ${cls}`; d.textContent = t; $("thread").append(d); return d; };
    say("user", text); el = say("", ""); el.classList.add("dots"); let n = 0, total = 0, net = 0;
    const onText = (t) => { el.textContent += t; const s = group.stats; if (n++) { total += s.total; net += s.total - s.gpu; $("speed").textContent = `${((n - 1) * 1000 / total).toFixed(1)} word pieces a second. Each one: ${((total - net) / (n - 1)).toFixed(0)} ms of maths, ${(net / (n - 1)).toFixed(0)} ms crossing between computers.`; } };
    try {
      if (!group.ready) await load(); group.say(text);
      for (;;) {
        try { await group.answer({ onText, signal, choose: q.has("exact") ? undefined : lively }); break; }
        catch (e) {
          if (!(e instanceof LeftError)) throw e;
          // Someone left. Share the layers out again, or wait for a new computer, then carry on from the same word.
          for (;;) try { signal.throwIfAborted(); await load(); break; } catch (x) {
            if (!x.missing && !(x instanceof LeftError)) throw x;
            if (x.missing) { $("state").textContent = `Paused. ${x.message} Add a computer to carry on.`; await new Promise((r, no) => { waiting = r; signal.addEventListener("abort", () => no(signal.reason), { once: true }); }); waiting = null; }
          }
        }
      }
    } catch (e) { if (e.name !== "AbortError") problem(e); }
    finally { answering = null; waiting = null; el.classList.remove("dots"); $("send").hidden = false; $("stop").hidden = true; draw(); }
  };
  $("stop").onclick = () => answering?.abort();
  draw();
}
