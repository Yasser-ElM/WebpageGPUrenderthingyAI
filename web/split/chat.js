// The chat everyone in the group sees. The Host keeps it, and helpers are sent each change.
// Changes: {chat:"q", n, who, text} a question, {chat:"t", n, text} more of its answer, {chat:"end", n}, {chat:"open"}, {chat:"clear"}.
export class ChatView {
  constructor(box, me) { Object.assign(this, { box, me, items: new Map() }); }
  apply(m) {
    const i = this.items.get(m.n), near = innerHeight + scrollY > document.documentElement.scrollHeight - 160;
    if (m.chat === "clear") { this.items.clear(); this.box.replaceChildren(); }
    else if (m.chat === "q" && !i) {
      const add = (cls, t) => { const d = document.createElement("div"); d.className = `msg ${cls}`; d.textContent = t; this.box.append(d); return d; };
      const q = add("user", m.text); if (m.who !== this.me) { const b = document.createElement("div"); b.className = "mute small"; b.textContent = m.who; q.prepend(b); }
      this.items.set(m.n, { who: m.who, q: m.text, a: "", el: add("dots", "") });
    } else if (m.chat === "t" && i) { i.a += m.text; i.el.textContent = i.a; }
    else if (m.chat === "end" && i) { i.done = true; i.el.classList.remove("dots"); if (!i.a) i.el.textContent = "(no answer)"; }
    if (near) scrollTo(0, document.documentElement.scrollHeight);
  }
  /** Everything so far, for someone who has just joined. */
  *history() { for (const [n, i] of this.items) { yield { chat: "q", n, who: i.who, text: i.q }; if (i.a) yield { chat: "t", n, text: i.a }; if (i.done) yield { chat: "end", n }; } }
}
