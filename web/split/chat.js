// One person's chat on their own screen. The Host's computer sends a helper the changes to that helper's chat only.
// Changes: {show:"q", n, text} a question, {show:"t", n, text} more of its answer, {show:"end", n}, {show:"open"}, {show:"clear"}.
export class ChatView {
  constructor(box) { this.box = box; this.items = new Map(); }
  apply(m) {
    const i = this.items.get(m.n), near = innerHeight + scrollY > document.documentElement.scrollHeight - 160;
    if (m.show === "clear") { this.items.clear(); this.box.replaceChildren(); }
    else if (m.show === "q" && !i) {
      const add = (cls, t) => { const d = document.createElement("div"); d.className = `msg ${cls}`; d.textContent = t; this.box.append(d); return d; };
      add("user", m.text); this.items.set(m.n, add("dots", ""));
    } else if (m.show === "t" && i) i.textContent += m.text;
    else if (m.show === "end" && i) { i.classList.remove("dots"); if (!i.textContent) i.textContent = "(no answer)"; }
    if (near) scrollTo(0, document.documentElement.scrollHeight);
  }
}
