import { $, copy } from "/app.js";
import { openGpu } from "./gpu.js";
import { Chat, Group, help, lively } from "./group.js";
import { Link, LeftError, invite, join } from "./link.js";
import { measure } from "./measure.js";
import { SPLIT_MODELS } from "./models.js";
import { ChatView } from "./chat.js";

const GB = 2 ** 30, q = new URLSearchParams(location.search);
const slow = { delay: Math.min(1000, +q.get("delay") || 0), mbps: Math.max(0, +q.get("mbps") || 0) }; // pretend to be a slower connection
const math = ["float", "int"].includes(q.get("math")) ? q.get("math") : undefined; // skips the speed test at loading
const problem = (e) => { $("problem").textContent = e ? e.message ?? e : ""; };
/** Fills in what this computer can hold. The list is only for people who know better than the check. */
const options = (list, line, { gb }) => { list.add(new Option("Automatic", gb)); for (const n of [0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24]) list.add(new Option(`${n} GB`, n)); line.textContent = `This computer can contribute about ${gb} GB of graphics memory. That's an estimate with some left free for your other apps. Closing games and other apps can raise it.`; };

const helping = q.has("help") || location.hash.length > 20;
if (helping) { $("swap").href = "/split"; $("swap").textContent = "Start your own group instead"; }
const gpu = await openGpu().catch((e) => { problem(e); for (const b of document.querySelectorAll("main button")) b.disabled = true; });
if (gpu) {
  gpu.device.lost.then((i) => { if (i.reason !== "destroyed") problem("The graphics card stopped responding. Reload this page."); });
  if (gpu.software) problem("No graphics card is being used here, so this will be very slow.");
  const spare = await measure().catch(problem); $("checking").hidden = true;
  // The test helper is on the same computer as the Host, so it only takes a third.
  if (spare) { if (+q.get("gb") > 0) spare.gb = +q.get("gb"); /* for testing: pretend to have this much */ else if (q.get("help")) spare.gb = Math.max(0.1, Math.floor(spare.gb * 10 / 3) / 10); $(helping ? "helper" : "host").hidden = false; (helping ? helperPage : hostPage)(spare); }
} else $("checking").hidden = true;

function helperPage(spare) {
  options($("lend"), $("hspare"), spare); let link = null; const view = new ChatView($("thread"));
  $("private").textContent = "Only you see this chat. The Host's computer reads your questions to answer them, so don't ask anything you'd hide from the Host.";
  $("stop").onclick = () => link?.send({ stop: 1 });
  $("form").onsubmit = (ev) => { ev.preventDefault(); const text = $("text").value.trim(); if (!text || !link || link.closed) return; link.send({ ask: text }); $("text").value = ""; };
  const run = (ch) => {
    link = new Link(ch, slow); $("replying").hidden = true; $("leave").hidden = false; $("join").hidden = true; $("lend").disabled = true; $("hstate").textContent = "Connected. Waiting for the model to be loaded."; let words = 0, at = "";
    help(link, gpu.device, { offer: +$("lend").value * GB, speed: spare.speed, slow, math, name: gpu.name, smooth: () => $("hsmooth").checked, onChat(m) {
      if (m.show === "full") problem("You already have questions waiting. Try again in a moment."); else if (m.show === "busy") $("stop").hidden = !m.on; else { if (m.show !== "q" && m.show !== "t" && m.show !== "end") $("chat").hidden = m.show !== "open"; view.apply(m); }
    }, onState(s) {
      if (s.to) at = `layers ${s.from + 1} to ${s.to} of ${s.layers}`;
      $("hbar").hidden = s.loading === undefined; if (s.loading !== undefined) { $("hbar").value = s.loading; $("hstate").textContent = `Loading ${at}`; }
      if (s.ready) $("hstate").textContent = `Ready with ${at}`;
      if (s.words) $("hstate").textContent = `Running ${at}. Word pieces handled: ${words += s.words}`;
      if (s.left) { $("hstate").textContent = "Disconnected."; $("chat").hidden = true; $("stop").hidden = true; view.apply({ show: "clear" }); $("leave").hidden = true; $("join").hidden = false; $("lend").disabled = false; $("need").hidden = false; }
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

function hostPage(spare) {
  for (const m of SPLIT_MODELS) $("model").add(new Option(`${m.label}, ${m.gb} GB`, m.id)); if (SPLIT_MODELS.some((m) => m.id === q.get("model"))) $("model").value = q.get("model");
  options($("offer"), $("spare"), spare);
  $("private").textContent = "Only you see this chat. Everyone else in the group has their own.";
  let loading = null, shares = [], room = null, count = 0; const waiting = new Set(), view = new ChatView($("thread"));
  const group = new Group(gpu.device, { offer: +$("offer").value * GB, speed: spare.speed, math, half: !q.has("full"), onAsk: (h, text) => { if (text.trim() && text.length <= 2000 && !$("chat").hidden) ask(h.person, text.trim()); }, onStop: (h) => h.person?.now?.abort(), onChange: (left) => {
    if (left?.person) { left.person.gone = true; left.person.waiting = []; left.person.now?.abort(); group.forget(left.person.chat); }
    draw(); if (!left) { for (const go of [...waiting]) go(); if (group.ready && !loading) $("state").textContent = ready(); return; }
    $("state").textContent = `${left.name} left.`;
  } });
  const ready = () => group.line.length > 1 && group.direct ? "Ready. Helpers pass words straight to each other." : "Ready.";
  /** Everyone has their own chat. show() reaches that person's screen and nobody else's. */
  const person = (show) => ({ chat: new Chat(group), show, waiting: [], now: null });
  const me = person((m) => m.show === "busy" ? ($("stop").hidden = !m.on) : view.apply(m)), people = () => [me, ...group.helpers.map((h) => h.person).filter(Boolean)];

  const gb = (n) => Math.floor(n / GB * 100) / 100;
  function draw() {
    const row = (name, offer, part, p) => { const tr = $("members").insertRow(); for (const t of [name, `About ${gb(offer)} GB`, !part ? "No layers yet" : part.to === part.from ? "Not needed" : `Layers ${part.from + 1} to ${part.to}${p < 1 ? `, loading ${Math.floor(p * 100)}%` : ""}`]) tr.insertCell().textContent = t; };
    $("members").replaceChildren(); const known = loading || group.ready;
    row("This computer", group.offer, known && group.parts?.[0], shares[0]); group.helpers.forEach((h, i) => row(h.name, h.offer, known && h.to !== undefined && h, shares[i + 1]));
    const m = SPLIT_MODELS.find((x) => x.id === $("model").value), have = (group.offer + group.helpers.reduce((a, h) => a + h.offer, 0));
    $("fit").textContent = `Together these computers can hold about ${gb(have)} GB. This model needs about ${m.gb} GB plus some working space on each computer.`;
    for (const id of ["load", "model", "offer"]) $(id).disabled = !!loading || people().some((p) => p.now);
  }

  /** Everything needed to tell why it's slow, ready to copy. */
  function details(spent, words, net) {
    const all = [{ name: "This computer", gpu: gpu.name, about: group.stage?.about(), ...group.parts[0] }, ...group.line], ms = (x) => (x / words).toFixed(1);
    $("info").textContent = [`Model: ${group.id}. Words timed: ${words}. Between computers: ${ms(net)} ms a word.`,
      ...all.map((h, i) => `${h.name}: ${h.gpu || "graphics card not named"}\n  layers ${h.from + 1} to ${h.to}, ${spent[i] === undefined ? "not timed" : `${ms(spent[i])} ms a word`}, ${h.about}`),
      `Smooth: ${group.smooth ? "on" : "off"}, ${group.stage?.jobSize || "all"} layers in one job. ${navigator.userAgent}`,
      ...(/intel/i.test(gpu.vendor) && /Windows/.test(navigator.userAgent) ? ["Tip: this is the graphics chip built into the processor. If this computer also has a graphics card, open Windows Settings, System, Display, Graphics, add your browser, choose High performance, then restart the browser."] : [])].join("\n");
    $("details").hidden = false;
  }
  $("copyinfo").onclick = () => copy($("info").textContent, $("copyinfo"));

  /** Loads, and when the model doesn't fit during an answer, waits for another computer to join. */
  function load() {
    return loading ??= (async () => {
      shares = []; problem(gpu.software ? $("problem").textContent : ""); $("state").textContent = "Working out who holds what..."; draw();
      try { await group.load($("model").value, (s, parts) => { shares = s; group.parts = parts; $("state").textContent = "Loading. Each computer downloads only its own layers."; draw(); }); $("state").textContent = ready(); $("chat").hidden = false; for (const p of people()) if (!p.opened) { p.opened = true; p.show({ show: "open" }); } }
      finally { loading = null; draw(); }
    })();
  }
  $("load").onclick = () => load().catch((e) => { $("state").textContent = ""; problem(e); });
  $("model").onchange = () => { group.ready = false; $("chat").hidden = true; for (const p of people()) { p.opened = false; p.show({ show: "clear" }); } draw(); };
  $("smooth").onchange = () => { group.smooth = $("smooth").checked; }; $("offer").onchange = () => { group.offer = +$("offer").value * GB; draw(); };

  const adopt = async (ch) => { const h = await group.add(new Link(ch, slow)); h.person = person((m) => { h.link.send(m).catch(() => {}); }); if (!$("chat").hidden) { h.person.opened = true; h.person.show({ show: "open" }); } };
  $("tab").onclick = () => {
    if (!room) {
      room = crypto.randomUUID(); const bc = new BroadcastChannel(`split-${room}`), open = new Map();
      bc.onmessage = async ({ data }) => { try {
        if (data.reply) { const i = open.get(data.from); open.delete(data.from); await adopt(await i.accept(data.reply)); }
        else if (data.from) { const i = await invite(); open.set(data.from, i); bc.postMessage({ to: data.from, code: i.code }); }
      } catch (e) { problem(e); } };
    }
    window.open(`/split?help=${room}${slow.delay ? `&delay=${slow.delay}` : ""}${slow.mbps ? `&mbps=${slow.mbps}` : ""}${math ? `&math=${math}` : ""}${q.get("gb") ? `&gb=${+q.get("gb")}` : ""}`);
  };
  let pending = null;
  const closeInvite = () => { $("inviting").hidden = true; $("add").disabled = false; $("paste").value = ""; pending = null; };
  $("add").onclick = async () => { $("add").disabled = true; try { pending = await invite(); $("code").value = `${location.origin}/split#${pending.code}`; $("inviting").hidden = false; } catch (e) { problem(e); $("add").disabled = false; } };
  $("copy").onclick = () => copy($("code").value, $("copy")); $("cancel").onclick = () => { pending?.cancel(); closeInvite(); };
  $("connect").onclick = async () => { problem(); $("connect").disabled = true; try { await adopt(await pending.accept($("paste").value)); closeInvite(); } catch (e) { problem(e); } finally { $("connect").disabled = false; } };

  $("form").onsubmit = (ev) => { ev.preventDefault(); const text = $("text").value.trim(); if (!text) return; $("text").value = ""; ask(me, text); };
  function ask(p, text) {
    if (p.waiting.length >= 3) return p === me ? problem("You already have questions waiting. Try again in a moment.") : p.show({ show: "full" });
    const n = ++count; p.show({ show: "q", n, text }); p.waiting.push({ n, text }); if (!p.now) work(p);
  }

  /** Answers one person's questions in order. Everyone's run side by side. */
  async function work(p) {
    for (let job; (job = p.waiting.shift());) {
      p.now = new AbortController(); p.show({ show: "busy", on: true }); draw(); if (p === me) problem(gpu.software ? $("problem").textContent : "");
      try { await answer(p, job, p.now.signal); } catch (e) { if (e.name !== "AbortError") problem(e); }
      p.show({ show: "end", n: job.n });
    }
    p.now = null; p.show({ show: "busy", on: false }); if (p.gone) group.forget(p.chat); draw();
  }
  async function answer(p, { n, text }, signal) {
    let words = 0, total = 0, net = 0, t0 = 0; const spent = [];
    const onText = (t) => {
      p.show({ show: "t", n, text: t }); if (p !== me) return;
      const s = p.chat.stats; if (!words++) t0 = performance.now(); else { total += s.total; net += Math.max(0, s.total - s.gpu); $("speed").textContent = `${((words - 1) * 1000 / (performance.now() - t0)).toFixed(1)} word pieces a second. Each one: ${((total - net) / (words - 1)).toFixed(0)} ms of maths, ${(net / (words - 1)).toFixed(0)} ms crossing between computers or waiting for a turn.`; for (const [i, v] of s.spent.entries()) spent[i] = (spent[i] ?? 0) + v; details(spent, words - 1, net); }
    };
    if (loading) await loading; if (!group.ready) await load(); p.chat.say(text);
    for (;;) {
      try { return await p.chat.answer({ onText, signal, choose: q.has("exact") ? undefined : lively }); }
      catch (e) {
        if (!(e instanceof LeftError)) throw e;
        // Someone left. Share the layers out again, or wait for a new computer, then carry on from the same word.
        while (!group.ready) try { signal.throwIfAborted(); await load(); } catch (x) {
          if (!x.missing && !(x instanceof LeftError)) throw x;
          if (x.missing) { $("state").textContent = `Paused. ${x.message} Add a computer to carry on.`; let go; try { await new Promise((r, no) => { waiting.add(go = r); signal.addEventListener("abort", () => no(signal.reason), { once: true }); }); } finally { waiting.delete(go); } }
        }
      }
    }
  }
  $("stop").onclick = () => me.now?.abort();
  draw();
}
