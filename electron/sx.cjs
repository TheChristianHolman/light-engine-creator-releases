// Speaks to ShowXpress over the network, the way its own phone app does (its published "external application" protocol).
// It asks for the list of buttons, and presses or lets go of one by its name. Nothing here can change the show itself.
const net = require("node:net"), os = require("node:os");
const norm = (s) => String(s).replace(/[\s~]+/g, " ").trim().toLowerCase(); // a "~" is a line break in a button's name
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
  constructor(onState) { this.onState = onState; this.at = null; this.sock = null; this.list = []; this.down = new Map(); this.raw = new Map(); this.in = false; this.why = ""; this.retry = null; this.timers = new Set(); this.pressedAt = new Map(); this.plans = new Map(); this.n = 0; this.onHand = null; this.watching = false; this.ours = new Map(); this.ask = null; this.wire = 0; this.full = false; }
  /** Opening another show in ShowXpress does not always tell us. So the names are looked at again every few seconds, less often while presses are going out. */
  look() { clearInterval(this.ask); let n = 0; this.quiet = 0; this.ask = setInterval(() => {
    if (!this.in || !this.sock) return; n++; if (!this.watching && Date.now() - this.wire <= 4000 && n % 6 !== 0) return;
    // a show opened without External control keeps the line open and never answers again. Saying "linked" then would be a lie: start over, and that says why
    if (this.quiet >= (this.watching ? 15 : 3)) { this.sock.destroy(); return; } this.quiet++; this.sock.write("BUTTON_LIST\r\n"); }, this.watching ? ShowXpress.EVERY / 5 : ShowXpress.EVERY); if (this.ask.unref) this.ask.unref(); }
  /**
   * A person runs the lights and the app only watches. Nothing is pressed or let go from here until it is told otherwise,
   * whatever the rest of the app asks for: this is the one door everything goes through.
   */
  watch(on) { on = !!on; if (on === this.watching) return; this.watching = on; for (const t of this.timers) clearTimeout(t); this.timers.clear(); this.plans.clear(); if (this.in) this.look(); }
  /** A button changed that this app did not change: somebody pressed it. ShowXpress may also repeat our own presses back to us, and those are not news. */
  hand(name, on) { const k = norm(name), mine = (this.ours.get(k) || []).filter((o) => Date.now() - o.at < 2000), i = mine.findIndex((o) => o.on === on); if (i >= 0) { mine.splice(i, 1); this.ours.set(k, mine); return; } this.ours.set(k, mine); const raw = this.raw.get(k); if (raw !== undefined && this.onHand) this.onHand(raw.replace(/[\s~]+/g, " ").trim(), on); }
  /** Asked for the link it already has, for instance when the app's screen was opened again: keep it, and with it the memory of what is pressed. */
  connect(at) {
    if (this.in && this.sock && this.at && at && this.at.host === at.host && this.at.port === at.port && this.at.password === at.password) { for (const t of this.timers) clearTimeout(t); this.timers.clear(); this.plans.clear(); this.tell(); this.sock.write("BUTTON_LIST\r\n"); return; }
    this.close(); this.at = at; this.open();
  }
  close() { this.at = null; clearTimeout(this.retry); clearInterval(this.ask); for (const t of this.timers) clearTimeout(t); this.timers.clear(); this.plans.clear(); if (this.sock) { const s = this.sock; this.sock = null; s.destroy(); } this.in = false; this.list = []; this.raw.clear(); this.down.clear(); this.why = ""; this.tell(); }
  tell() { this.onState({ on: this.in, why: this.why, buttons: this.in ? this.list : [] }); }
  open() {
    if (!this.at) return; const s = net.connect({ host: this.at.host, port: this.at.port }); this.sock = s; let buf = "", asked = null; s.setEncoding("utf8"); s.setNoDelay(true); s.setKeepAlive(true, 5000);
    const waiting = setTimeout(() => { if (this.sock === s && !this.in) { this.why = this.why || (s.connecting ? "unreachable" : "silent"); s.destroy(); } }, 5000);
    s.on("connect", () => s.write(`HELLO|Light Engine Creator|${this.at ? this.at.password : ""}\r\n`));
    s.on("data", (d) => {
      if (this.sock !== s) return; this.quiet = 0; buf += d; if (buf.length > 4e6) { s.destroy(); return; }
      for (;;) {
        buf = buf.replace(/^[\r\n\0]+/, "");
        if (buf.startsWith("BUTTON_LIST|")) { // the list can run over many lines
          const end = buf.indexOf("</buttons>"); if (end < 0) { clearTimeout(asked); asked = setTimeout(() => { if (this.sock === s && buf.startsWith("BUTTON_LIST|")) { const twice = !this.in || buf === this.half; this.half = buf; if (twice) this.took(buf); buf = ""; } /* a list with no end may have been cut short: once linked, it has to come the same way twice */ }, 1500); return; }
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
    else if (what === "BUTTON_PRESS" || what === "BUTTON_RELEASE") { const on = what === "BUTTON_PRESS", was = this.down.get(norm(v)); this.down.set(norm(v), on); if (!this.watching || was !== on) this.hand(v, on); }
    else if (what === "INTERFACE_CHANGE") { this.full = true; s.write("BUTTON_LIST\r\n"); }
  }
  took(xml) {
    const list = parseList(xml), key = (l) => l.map((b) => `${b.page}|${b.name}|${b.flash}`).join("\n"); const told = this.full; this.full = false;
    // while watching, the list itself also says what a person changed, in case ShowXpress does not mention every press
    if (this.watching && this.in && key(list) === key(this.list)) for (const b of list) { const k = norm(b.name); if (!!this.down.get(k) !== b.pressed) { this.down.set(k, b.pressed); this.hand(b.name, b.pressed); } }
    if (!told && this.in && key(list) === key(this.list)) return; // a routine look, and it is the same show: what we pressed is known best here
    if (this.in && key(list) !== key(this.list)) { for (const t of this.timers) clearTimeout(t); this.timers.clear(); this.plans.clear(); } // another show is open: nothing planned for the old one goes out
    if (!this.in) this.look();
    this.list = list; this.raw = new Map(this.list.map((b) => [norm(b.name), b.name])); this.down = new Map(this.list.map((b) => [norm(b.name), b.pressed])); this.in = true; this.why = ""; this.tell(); }
  /**
   * Press or let go of a button by name, now or a moment from now. Asking for what is already so sends nothing.
   * others: the rest of its group. Whichever of them is on is let go just after, so a group never shows two colours.
   */
  do(name, on, wait, others) {
    if (this.watching) return;
    const key = norm(name), due = Date.now() + Math.max(0, Math.min(wait || 0, 5000));
    const later = (fn, ms) => { const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms); this.timers.add(t); return t; };
    const go = (n, down) => { const k = norm(n), raw = this.raw.get(k); if (this.watching || !this.in || !this.sock || raw === undefined || /[|\r]/.test(raw) || !!this.down.get(k) === down) return; this.down.set(k, down); this.wire = Date.now(); const mine = (this.ours.get(k) || []).filter((o) => this.wire - o.at < 2000); mine.push({ on: down, at: this.wire }); this.ours.set(k, mine); this.sock.write(`${down ? "BUTTON_PRESS" : "BUTTON_RELEASE"}|${raw}\r\n`); };
    // A press can be due and still waiting its turn when the computer is busy. Asked to act now, whatever has not gone out yet does not go out at all.
    const now = due <= Date.now(), waits = (p) => now || p.due >= due;
    // Letting go before a planned press has landed: the press must not land afterwards, or a blackout would light up again.
    // The colour it was going to replace goes too, since nothing else would let go of that one now.
    const plan = this.plans.get(key);
    if (!on && plan && waits(plan)) { clearTimeout(plan.t); this.timers.delete(plan.t); this.plans.delete(key); for (const o of plan.others) if (norm(o) !== key) this.do(o, false, 0); }
    // The newest request for a group wins: anything planned for later in the same group by an older one is dropped.
    if (on) for (const o of others || []) { const k = norm(o), p = k !== key && this.plans.get(k); if (p && waits(p)) { clearTimeout(p.t); this.timers.delete(p.t); this.plans.delete(k); } }
    const act = () => {
      if (!on) { go(name, false); return; }
      const mine = this.plans.get(key); if (mine) { clearTimeout(mine.t); this.timers.delete(mine.t); this.plans.delete(key); } const n = ++this.n; this.pressedAt.set(key, n);
      for (const o of others || []) if (norm(o) !== key && this.down.get(norm(o))) later(() => { if ((this.pressedAt.get(norm(o)) || 0) < n) go(o, false); }, 30);
      go(name, true);
    };
    if (now) { act(); return; }
    const t = later(act, Math.max(0, due - Date.now()));
    if (on) { const old = this.plans.get(key); if (old) { clearTimeout(old.t); this.timers.delete(old.t); } this.plans.set(key, { t, due, others: others || [] }); }
  }
}
/** Is ShowXpress there? It greets anyone who says hello, or says the password is wrong. Anything else on that port is not it. */
const greets = (host, port, ms) => new Promise((done) => {
  let buf = "", up = false; const s = net.connect({ host, port }), end = (v) => { clearTimeout(t); s.destroy(); done(v); }, t = setTimeout(() => end(up ? "quiet" : ""), ms); s.setEncoding("utf8");
  s.on("connect", () => { up = true; s.write("HELLO|Light Engine Creator|\r\n"); }); s.on("data", (d) => { buf = (buf + d).slice(0, 200); if (/HELLO|ERROR\|BAD PASSWORD/i.test(buf)) end("yes"); }); s.on("error", () => end("")); s.on("close", () => end(up ? "quiet" : ""));
});
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/, num = (a) => a.split(".").reduce((n, x) => n * 256 + Number(x), 0), dot = (n) => [24, 16, 8, 0].map((b) => Math.floor(n / 2 ** b) % 256).join(".");
/** This computer, then the networks it is on (up to 1,022 addresses each), only when someone presses the button. */
async function findSx(port = 7348, nets = os.networkInterfaces(), ms = 900) {
  const hosts = ["127.0.0.1"], own = new Set();
  for (const [name, list] of Object.entries(nets)) for (const a of list || []) if (!a.internal && a.family === "IPv4" && PRIVATE.test(a.address) && !/docker|vbox|vmnet|vethernet|utun|tailscale/i.test(name)) {
    own.add(a.address); const size = Math.min(1024, 2 ** 32 - num(a.netmask || "255.255.255.0")), first = Math.floor(num(a.address) / size) * size; for (let i = 1; i < size - 1; i++) hosts.push(dot(first + i));
  }
  const list = [...new Set(hosts)].filter((h) => !own.has(h)).slice(0, 2 * 1024), out = []; let at = 0;
  await Promise.all(Array.from({ length: 128 }, async () => { while (at < list.length) { const host = list[at++], v = await greets(host, port, ms); if (v) out.push({ host, sure: v === "yes" }); } }));
  return out.sort((a, b) => Number(b.sure) - Number(a.sure));
}
ShowXpress.EVERY = 5000;
module.exports = { findSx, ShowXpress, parseList, norm };
