// Speaks to ShowXpress over the network, the way its own phone app does (its published "external application" protocol).
// It asks for the list of buttons, and presses or lets go of one by its name. Nothing here can change the show itself.
const net = require("node:net");
const norm = (s) => String(s).trim().toLowerCase().replace(/\s+/g, " ");
const plain = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16) || 32)).replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n) || 32)).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const attr = (s, n) => { const m = new RegExp(`\\b${n}\\s*=\\s*["'\u201c\u201d]([^"'\u201c\u201d]*)`, "i").exec(s); return m ? plain(m[1]) : ""; };

function parseList(xml) {
  const out = []; let page = "";
  for (const m of xml.matchAll(/<page\b([^>]*)>|<button\b([^>]*?)(?:\/>|>([\s\S]*?)<\/button>)/gi)) {
    if (m[1] !== undefined) { page = attr(m[1], "name"); continue; }
    const name = plain(m[3] || ""); if (!norm(name) || out.length >= 5000) continue;
    out.push({ name, page, column: Number(attr(m[2], "column")) || 0, flash: !["", "0", "no", "false"].includes(attr(m[2], "flash").toLowerCase()), pressed: attr(m[2], "pressed") === "1" });
  }
  return out;
}

class ShowXpress {
  constructor(onState) { this.onState = onState; this.at = null; this.sock = null; this.list = []; this.down = new Map(); this.raw = new Map(); this.in = false; this.why = ""; this.retry = null; this.timers = new Set(); this.pressedAt = new Map(); this.n = 0; }
  connect(at) { this.close(); this.at = at; this.open(); }
  close() { this.at = null; clearTimeout(this.retry); for (const t of this.timers) clearTimeout(t); this.timers.clear(); if (this.sock) { const s = this.sock; this.sock = null; s.destroy(); } this.in = false; this.list = []; this.raw.clear(); this.down.clear(); this.why = ""; this.tell(); }
  tell() { this.onState({ on: this.in, why: this.why, buttons: this.in ? this.list : [] }); }
  open() {
    if (!this.at) return; const s = net.connect({ host: this.at.host, port: this.at.port }); this.sock = s; let buf = "", asked = null; s.setEncoding("utf8"); s.setNoDelay(true); s.setKeepAlive(true, 5000);
    const waiting = setTimeout(() => { if (this.sock === s && !this.in) { this.why = this.why || "silent"; s.destroy(); } }, 5000);
    s.on("connect", () => s.write(`HELLO|Light Engine Creator|${this.at ? this.at.password : ""}\r\n`));
    s.on("data", (d) => {
      if (this.sock !== s) return; buf += d; if (buf.length > 4e6) { s.destroy(); return; }
      for (;;) {
        buf = buf.replace(/^[\r\n\0]+/, "");
        if (buf.startsWith("BUTTON_LIST|")) { // the list can run over many lines
          const end = buf.indexOf("</buttons>"); if (end < 0) { clearTimeout(asked); asked = setTimeout(() => { if (this.sock === s && buf.startsWith("BUTTON_LIST|")) { this.took(buf); buf = ""; } }, 1500); return; }
          clearTimeout(asked); this.took(buf.slice(0, end)); buf = buf.slice(end + 10); continue;
        }
        const n = buf.search(/[\r\n]/); if (n < 0) return; const line = buf.slice(0, n); buf = buf.slice(n); this.heard(line, s);
      }
    });
    const gone = () => { clearTimeout(waiting); clearTimeout(asked); if (this.sock !== s) return; this.sock = null; const was = this.in; this.in = false; this.down.clear(); if (was || !this.why) this.why = was ? "lost" : "unreachable"; this.tell(); clearTimeout(this.retry); if (this.at) this.retry = setTimeout(() => { if (this.why !== "password") this.why = ""; this.open(); }, this.why === "password" ? 15000 : 2000); };
    s.on("error", gone); s.on("close", gone);
  }
  heard(line, s) {
    const [what, ...rest] = line.split("|"), v = rest.join("|");
    if (what === "HELLO") { this.why = ""; s.write("BUTTON_LIST\r\n"); }
    else if (what === "ERROR") { if (/PASSWORD/i.test(v)) { this.why = "password"; s.destroy(); } }
    else if (what === "BUTTON_PRESS") this.down.set(norm(v), true);
    else if (what === "BUTTON_RELEASE") this.down.set(norm(v), false);
    else if (what === "INTERFACE_CHANGE") s.write("BUTTON_LIST\r\n");
  }
  took(xml) { this.list = parseList(xml); this.raw = new Map(this.list.map((b) => [norm(b.name), b.name])); this.down = new Map(this.list.map((b) => [norm(b.name), b.pressed])); this.in = true; this.why = ""; this.tell(); }
  /**
   * Press or let go of a button by name, now or a moment from now. Asking for what is already so sends nothing.
   * others: the rest of its group. Whichever of them is on is let go just after, so a group never shows two colours.
   */
  do(name, on, wait, others) {
    const go = () => { const k = norm(name), raw = this.raw.get(k); if (!this.in || !this.sock || raw === undefined || /[|\r]/.test(raw) || !!this.down.get(k) === on) return; this.down.set(k, on); this.sock.write(`${on ? "BUTTON_PRESS" : "BUTTON_RELEASE"}|${raw}\r\n`); };
    if (on) { const at = () => { const n = ++this.n; this.pressedAt.set(norm(name), n); for (const o of others || []) if (norm(o) !== norm(name) && this.down.get(norm(o))) { const t = setTimeout(() => { this.timers.delete(t); if ((this.pressedAt.get(norm(o)) || 0) < n) this.do(o, false, 0); }, 30); this.timers.add(t); } }; if (wait > 0) { const t = setTimeout(() => { this.timers.delete(t); at(); }, Math.min(wait, 5000)); this.timers.add(t); } else at(); }
    if (!(wait > 0)) { go(); return; }
    const t = setTimeout(() => { this.timers.delete(t); go(); }, Math.min(wait, 5000)); this.timers.add(t);
  }
}
module.exports = { ShowXpress, parseList, norm };
