// The phone remote. A small web page served on the venue's own network, only while someone has switched it on.
// The QR code on the computer carries a long secret in the part of the address that browsers never send, and the
// person types the PIN shown beside it. The phone proves it knows both without either going over the air, and signs
// every press after that, so nobody else on the Wi-Fi can press anything or repeat what they overheard.
const crypto = require("node:crypto"), fs = require("node:fs"), http = require("node:http"), os = require("node:os"), path = require("node:path");
const PORT = 47830, PAIR_MS = 180000, PHOTO = 4e6, TRIES = 5, MAX_PHONES = 6;
const mac = (key, text) => crypto.createHmac("sha256", key).update(text).digest("hex");
const same = (a, b) => typeof a === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;

function addresses(nets = os.networkInterfaces()) {
  const all = Object.entries(nets).flatMap(([name, list]) => (list || []).filter((a) => a.family === "IPv4" && !a.internal && PRIVATE.test(a.address)).map((a) => ({ name, address: a.address })));
  // Wi-Fi and ordinary home or venue ranges first: a lighting network often sits on 10. or 2.
  const rank = (a) => (/wi-?fi|wlan|wlp|airport/i.test(a.name) ? 0 : 2) + (a.address.startsWith("192.168.") ? 0 : 1) + (/docker|vbox|vmnet|tailscale|utun|virtual/i.test(a.name) ? 8 : 0);
  return all.sort((a, b) => rank(a) - rank(b));
}

class Remote {
  constructor(tell, port = PORT) { this.tell = tell; this.port = port; this.server = null; this.pair = null; this.phones = new Map(); this.state = "{}"; this.wanted = false; }
  list() { return [...this.phones.values()].map((p) => ({ id: p.id, name: p.name, here: !!p.stream })); }
  async open() {
    if (this.server) return;
    const page = fs.readFileSync(path.join(__dirname, "remote.html")), font = (w) => fs.readFileSync(path.join(__dirname, `remote-${w}.woff2`));
    const files = { "/": ["text/html; charset=utf-8", page], "/400.woff2": ["font/woff2", font(400)], "/500.woff2": ["font/woff2", font(500)] };
    const s = http.createServer((q, r) => this.handle(q, r, files)); s.headersTimeout = 8000; s.requestTimeout = 25000; s.maxConnections = 60;
    await new Promise((ok, no) => { s.once("error", no); s.listen(this.port, "0.0.0.0", ok); }); this.port = s.address().port; this.server = s;
    this.beat = setInterval(() => { for (const p of this.phones.values()) if (p.stream) p.stream.write(": here\n\n"); }, 5000);
  }
  close() { clearInterval(this.beat); for (const p of this.phones.values()) if (p.stream) p.stream.end(); this.phones.clear(); this.pair = null; if (this.server) { this.server.close(); this.server.closeAllConnections?.(); this.server = null; } this.changed(); }
  /** A fresh code and PIN. Good for one phone, for three minutes, for five tries. */
  invite() {
    this.pair = { secret: crypto.randomBytes(16).toString("hex"), pin: String(crypto.randomInt(0, 10000)).padStart(4, "0"), until: Date.now() + PAIR_MS, tries: 0 };
    return { pin: this.pair.pin, until: this.pair.until, urls: addresses().map((a) => ({ name: a.name, url: `http://${a.address}:${this.port}/#${this.pair.secret}` })) };
  }
  stopInvite() { this.pair = null; }
  drop(id) { const p = this.phones.get(id); if (p) { if (p.stream) { p.stream.write("event: bye\ndata: 1\n\n"); p.stream.end(); } this.phones.delete(id); this.changed(); } }
  push(state) { this.wanted = !!(state && state.photo); this.state = JSON.stringify(state); for (const p of this.phones.values()) if (p.stream) p.stream.write(`data: ${this.state}\n\n`); }
  changed() { this.tell({ type: "phones", phones: this.list() }); }

  handle(q, r, files) {
    const u = new URL(q.url, "http://x"), end = (code, body = "") => { r.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); r.end(body ? JSON.stringify(body) : ""); };
    if (q.method === "GET" && files[u.pathname]) { r.writeHead(200, { "content-type": files[u.pathname][0], "cache-control": "no-store", "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }); r.end(files[u.pathname][1]); return; }
    if (q.method === "GET" && u.pathname === "/events") {
      const p = this.phones.get(String(u.searchParams.get("id"))), n = Number(u.searchParams.get("n"));
      if (!p || !(n > p.n) || !same(u.searchParams.get("sig"), mac(p.key, `events|${n}`))) return end(401);
      p.n = n; if (p.stream) p.stream.end(); q.socket.setTimeout(0); r.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" }); r.write(`data: ${this.state}\n\n`); p.stream = r; this.changed();
      r.on("close", () => { if (p.stream === r) { p.stream = null; this.changed(); } }); return;
    }
    if (q.method === "POST" && u.pathname === "/photo") return this.photo(q, u, end);
    if (q.method !== "POST" || !["/pair", "/do"].includes(u.pathname)) return end(404);
    let text = ""; q.setEncoding("utf8"); q.on("data", (d) => { text += d; if (text.length > 4000) q.destroy(); });
    q.on("end", () => { let b; try { b = JSON.parse(text); } catch { return end(400); } if (!b || typeof b.id !== "string" || !/^[a-f0-9]{16,40}$/.test(b.id)) return end(400); u.pathname === "/pair" ? this.join(b, end) : this.press(b, end); });
  }
  /** A picture from a connected phone, and only while the computer is asking for one. It is signed like everything else, and goes to the app's window and nowhere else. */
  photo(q, u, end) {
    const p = this.phones.get(String(u.searchParams.get("id"))), n = Number(u.searchParams.get("n")), sum = String(u.searchParams.get("sum"));
    if (!p || !(n > p.n) || !same(u.searchParams.get("sig"), mac(p.key, `photo|${n}|${sum}`))) { q.resume(); return end(401); }
    p.n = n; if (!this.wanted) { q.resume(); return end(409); }
    const parts = []; let size = 0; q.on("data", (d) => { size += d.length; if (size > PHOTO) q.destroy(); else parts.push(d); });
    q.on("end", () => { const b = Buffer.concat(parts), jpg = b[0] === 0xff && b[1] === 0xd8, png = b.subarray(1, 4).toString("latin1") === "PNG"; if (!(jpg || png) || crypto.createHash("sha256").update(b).digest("hex") !== sum) return end(400); this.tell({ type: "photo", from: p.name, photo: new Uint8Array(b) }); end(200, { ok: true }); });
  }
  join(b, end) {
    const p = this.pair; if (!p || Date.now() > p.until) { this.pair = null; return end(410, { why: "old" }); }
    if (this.phones.size >= MAX_PHONES && !this.phones.has(b.id)) return end(409, { why: "full" });
    if (!same(b.proof, mac(p.secret, `${p.pin}|${b.id}`))) {
      if (++p.tries >= TRIES) { this.pair = null; this.tell({ type: "locked" }); return end(410, { why: "tries" }); }
      return end(403, { why: "pin", left: TRIES - p.tries });
    }
    this.pair = null; const name = String(b.name || "phone").replace(/[^\w .'-]/g, "").slice(0, 30) || "phone";
    this.phones.set(b.id, { id: b.id, name, key: mac(p.secret, `key|${p.pin}|${b.id}`), n: 0, stream: null, window: 0, count: 0 }); this.tell({ type: "joined", name }); this.changed(); end(200, { ok: true });
  }
  press(b, end) {
    const p = this.phones.get(b.id); if (!p) return end(401);
    if (typeof b.body !== "string" || !(b.n > p.n) || !same(b.sig, mac(p.key, `${b.n}|${b.body}`))) return end(401);
    p.n = b.n; const s = Math.floor(Date.now() / 1000); if (p.window !== s) { p.window = s; p.count = 0; } if (++p.count > 50) return end(429);
    let a; try { a = JSON.parse(b.body); } catch { return end(400); } this.tell({ type: "do", from: p.name, action: a }); end(200, { ok: true });
  }
}
module.exports = { Remote, addresses, mac };
