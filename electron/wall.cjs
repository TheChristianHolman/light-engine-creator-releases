// The video wall. A separate program that talks to Resolume Avenue or Arena over the venue's network, so a huge
// project or a frozen wall computer can never hold up the lights. It uses the web server built into Resolume
// (Preferences, Webserver). It can start a clip, clear a layer, set the main brightness and keep the tempo. That is
// the whole list: it has no way to save, open, edit or delete anything in someone's project.
const http = require("node:http"), os = require("node:os");
const LOCAL = /^(127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|2\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/;
const ID = /^\d{1,19}$/, okHost = (h, p) => LOCAL.test(String(h)) && String(h).split(".").every((n) => Number(n) < 256) && Number.isInteger(p) && p > 0 && p < 65536;
const val = (p) => (p && typeof p === "object" ? p.value : undefined), text = (s, n = 80) => String(s ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, n);

/** one small question to Resolume's web server. Never throws: null means no answer */
function get(host, port, path, ms = 3000, max = 6e6) {
  return new Promise((done) => {
    const q = http.get({ host, port, path: `/api/v1${path}`, timeout: ms, agent: false }, (r) => {
      if (r.statusCode !== 200) { r.resume(); return done(null); }
      const parts = []; let n = 0; r.on("data", (d) => { n += d.length; if (n > max) { q.destroy(); done(null); } else parts.push(d); }); r.on("end", () => done({ type: String(r.headers["content-type"] || ""), body: Buffer.concat(parts) })); r.on("error", () => done(null));
    });
    const t = setTimeout(() => { q.destroy(); done(null); }, ms); q.on("close", () => clearTimeout(t)); q.on("timeout", () => q.destroy()); q.on("error", () => done(null));
  });
}
/** any answer at all, even a refusal, means the computer and Resolume are there */
const alive = (host, port, ms) => new Promise((done) => { const q = http.get({ host, port, path: "/api/v1/product", timeout: ms, agent: false }, (r) => { r.resume(); done(true); }); const t = setTimeout(() => { q.destroy(); done(false); }, ms); q.on("close", () => clearTimeout(t)); q.on("error", () => done(false)); });
async function product(host, port, ms) { const r = await get(host, port, "/product", ms, 1e4); if (!r) return null; try { const p = JSON.parse(r.body.toString("utf8")); return /^(Arena|Avenue)$/i.test(p.name) ? { name: p.name, version: [p.major, p.minor, p.micro].map((n) => Number(n) || 0).join(".") } : null; } catch { return null; } }

/** This computer first, then everything on the same local networks, only when someone presses "find it". */
async function find(port = 8080, nets = os.networkInterfaces()) {
  const hosts = ["127.0.0.1"];
  for (const [name, list] of Object.entries(nets)) for (const a of list || []) if (!a.internal && a.family === "IPv4" && LOCAL.test(a.address) && !/docker|vbox|vmnet|utun|tailscale/i.test(name)) { const b = a.address.split(".").slice(0, 3).join("."); for (let i = 1; i < 255; i++) hosts.push(`${b}.${i}`); }
  const list = [...new Set(hosts)].slice(0, 1 + 254 * 4), out = []; let at = 0;
  await Promise.all(Array.from({ length: 64 }, async () => { while (at < list.length) { const host = list[at++], p = await product(host, port, 700); if (p) out.push({ host, port, ...p }); } }));
  const own = new Set(Object.values(nets).flat().filter(Boolean).map((a) => a.address)); // this computer answers twice: once is enough
  return out.some((x) => x.host === "127.0.0.1") ? out.filter((x) => x.host === "127.0.0.1" || !own.has(x.host)) : out;
}

class Wall {
  constructor(tell) { this.tell = tell; this.host = ""; this.port = 0; this.ws = null; this.wait = 1000; this.clear(); }
  clear() { this.on = false; this.about = null; this.comp = null; this.params = new Map(); this.subs = new Set(); this.piano = new Map(); this.asked = new Map(); this.misses = 0; }
  connect(host, port) { port = Number(port); if (!okHost(host, port)) return false; if (this.host === host && this.port === port && this.ws) return true; this.close(); this.host = host; this.port = port; this.wait = 1000; this.open(); this.beat = setInterval(() => void this.check(), 4000); return true; }
  close() { clearInterval(this.beat); clearTimeout(this.again); clearTimeout(this.soon); this.soon = null; this.letGo(); const w = this.ws; this.ws = null; this.host = ""; if (w) try { w.close(); } catch { /* already gone */ } const was = this.on; this.clear(); if (was) this.say(); }
  open() {
    if (!this.host) return; let w; const { host, port } = this;
    try { w = new WebSocket(`ws://${host}:${port}/api/v1`); } catch { return this.lost(null); }
    this.ws = w; const slow = setTimeout(() => { if (w.readyState === 0) this.lost(w); }, 5000);
    w.onopen = async () => { clearTimeout(slow); this.wait = 1000; this.misses = 0; const p = await product(host, port, 3000); if (this.ws === w) { this.about = p; this.say(); } };
    w.onmessage = (e) => { if (this.ws !== w) return; let m; try { m = JSON.parse(e.data); } catch { return; } this.hear(m); };
    w.onclose = w.onerror = () => { clearTimeout(slow); this.lost(w); };
  }
  lost(w) {
    if (this.ws !== w) return; this.ws = null; if (w) try { w.close(); } catch { /* already gone */ } if (!this.host) return;
    this.clear(); this.say(); clearTimeout(this.again); this.again = setTimeout(() => this.open(), this.wait); this.wait = Math.min(8000, this.wait * 1.6);
  }
  /** a pulled cable does not close a connection by itself, so ask now and then */
  async check() { const w = this.ws; if (!w || w.readyState !== 1) return; const p = await product(this.host, this.port, 3000); if (this.ws !== w) return; if (p && !this.about) { this.about = p; this.say(); } const there = p || (await alive(this.host, this.port, 3000)); if (this.ws !== w) return; if (there) this.misses = 0; else if (++this.misses >= 2) this.lost(w); }
  send(m) { if (this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(m)); return true; } return false; }

  hear(m) {
    if (!m || typeof m !== "object") return;
    if (typeof m.type !== "string" || Array.isArray(m.layers)) { if (Array.isArray(m.layers)) this.project(m); return; }
    if (/^parameter_(update|subscribed|set|get)$/.test(m.type) && this.params.has(m.id)) { const p = this.params.get(m.id); if (p.value !== m.value) { p.value = m.value; this.say(); } }
  }
  project(c) {
    const keep = (p) => { if (p && p.id !== undefined) this.params.set(p.id, p); return p; }; this.params = new Map(); this.on = true;
    const style = val(c.cliptriggerstyle), deck = (c.decks || []).find((d) => val(d.selected));
    this.comp = { master: keep(c.master), snap: keep(c.clipbeatsnap), tempo: keep(c.tempocontroller?.tempo), resync: c.tempocontroller?.resync, deck: text(val(deck?.name)),
      layers: c.layers.map((l, i) => ({ id: String(l.id), name: text(val(l.name)).replace("#", String(i + 1)) || `layer ${i + 1}`,
        clips: (l.clips || []).filter((x) => x && ID.test(String(x.id)) && val(x.connected) !== "Empty").map((x) => { const own = val(x.triggerstyle); return { id: String(x.id), name: text(val(x.name)) || "no name", live: keep(x.connected), thumb: ID.test(String(x.thumbnail?.last_update)) ? String(x.thumbnail.last_update) : "", style: !own || /determined/i.test(own) ? style || "Normal" : own, snap: keep(x.beatsnap) }; }) })) };
    const want = new Set(this.params.keys());
    for (const id of this.subs) if (!want.has(id)) this.send({ action: "unsubscribe", parameter: `/parameter/by-id/${id}` });
    for (const id of want) if (!this.subs.has(id)) this.send({ action: "subscribe", parameter: `/parameter/by-id/${id}` }); this.subs = want;
    for (const [l, id] of this.piano) if (!this.clip(id)) this.piano.delete(l); this.say();
  }
  clip(id) { for (const l of this.comp?.layers ?? []) { const c = l.clips.find((x) => x.id === id); if (c) return { l, c }; } return null; }
  isLive(c) { return /^Connected/.test(String(val(c.live))); }
  state() {
    if (!this.on || !this.comp) return { on: false, host: this.host };
    const c = this.comp; return { on: true, host: this.host, name: this.about?.name ?? "", version: this.about?.version ?? "", deck: c.deck, snap: this.held(), master: Number(val(c.master) ?? 1), bpm: Number(val(c.tempo) ?? 0),
      layers: c.layers.map((l) => ({ id: l.id, name: l.name, clips: l.clips.map((x) => ({ id: x.id, name: x.name, live: this.isLive(x), thumb: x.thumb })) })) };
  }
  /** the longest anyone's own beat snap would hold a clip back. A clip's own setting wins over the project's */
  held() { const all = String(val(this.comp.snap) ?? "None"), got = new Set(this.comp.layers.flatMap((l) => l.clips.map((x) => { const own = val(x.snap); return !own || /determined/i.test(own) ? all : String(own); }))); return ["8 Bars", "4 Bars", "2 Bars", "1 Bar", "1/2 Bar", "1/4 Bar"].find((x) => got.has(x)) ?? "None"; }
  /** many small changes arrive together: tell the app once */
  say() { if (this.soon) return; this.soon = setTimeout(() => { this.soon = null; this.tell({ type: "state", state: this.state() }); }, 25); }

  up(layer) { const id = this.piano.get(layer); if (id) { this.piano.delete(layer); this.send({ action: "trigger", parameter: `/composition/clips/by-id/${id}/connect`, value: false }); } }
  letGo() { for (const l of [...this.piano.keys()]) this.up(l); }
  /** the short list of things the app may ask for */
  do(a) {
    if (!a || !this.on) return false;
    if (a.do === "clip") {
      const x = this.clip(String(a.id)); if (!x) return false;
      // A second click would restart a clip, or switch it off when its style is Toggle, so one that is playing is left alone. But while Resolume swaps two clips it calls both of them live: going straight back to the one on its way out has to count
      const was = this.asked.get(x.l.id), leaving = was && was.id !== x.c.id && Date.now() - was.at < 10000 && !/toggle/i.test(x.c.style); if (this.isLive(x.c) && !leaving) return true; this.asked.set(x.l.id, { id: x.c.id, at: Date.now() });
      const path = `/composition/clips/by-id/${x.c.id}/connect`, hold = /piano/i.test(x.c.style); this.up(x.l.id);
      const ok = this.send({ action: "trigger", parameter: path, value: true }); if (hold) this.piano.set(x.l.id, x.c.id); else this.send({ action: "trigger", parameter: path, value: false }); return ok; // a Piano clip only plays while it is held
    }
    if (a.do === "clear") { const l = this.comp.layers.find((x) => x.id === String(a.layer)); if (!l) return false; this.up(l.id); this.asked.delete(l.id); return this.send({ action: "trigger", parameter: `/composition/layers/by-id/${l.id}/clear` }); }
    if (a.do === "master" && this.comp.master && Number.isFinite(a.v)) return this.send({ action: "set", parameter: `/parameter/by-id/${this.comp.master.id}`, value: Math.max(0, Math.min(1, a.v)) });
    if (a.do === "tempo" && this.comp.tempo && a.bpm >= 40 && a.bpm <= 240) return this.send({ action: "set", parameter: `/parameter/by-id/${this.comp.tempo.id}`, value: Math.round(a.bpm * 100) / 100 });
    if (a.do === "one" && this.comp.resync) { const p = `/parameter/by-id/${this.comp.resync.id}`; this.send({ action: "set", parameter: p, value: true }); setTimeout(() => this.send({ action: "set", parameter: p, value: false }), 60); return true; }
    return false;
  }
  async thumb(id, last) { if (!ID.test(id) || !ID.test(last) || !this.host) return null; const r = await get(this.host, this.port, `/composition/clips/by-id/${id}/thumbnail/${last}`, 5000, 2e6); const t = r && /^image\/(png|jpeg|gif)/.exec(r.type); return t ? `data:${t[0]};base64,${r.body.toString("base64")}` : null; }
}
module.exports = { Wall, find, product, okHost };

// started by the app as its own program
if (require.main === module && process.send) {
  const say = (m) => { try { process.send(m); } catch { process.exit(0); } }, wall = new Wall(say);
  process.on("message", async (m) => {
    if (!m) return; if (m.type === "connect") wall.connect(m.host, m.port); else if (m.type === "close") wall.close(); else if (m.type === "do") wall.do(m.a);
    else if (m.type === "ask") say({ type: "answer", n: m.n, v: m.what === "find" ? await find(m.port) : m.what === "thumb" ? await wall.thumb(String(m.id), String(m.last)) : null });
  });
  process.on("disconnect", () => { wall.close(); setTimeout(() => process.exit(0), 80); });
}
