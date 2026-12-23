// The eye: watches the screen the video wall is on and keeps only its colours, a grid of 16 by 6, about 25 times a
// second. The picture itself is never kept, saved or sent. On the lighting computer it watches directly. When the wall
// has its own computer, the same app runs there as "the wall computer" and answers the lighting computer over the network.
const { BrowserWindow, desktopCapturer, ipcMain, session } = require("electron");
const dgram = require("node:dgram"), path = require("node:path");
const COLS = 16, ROWS = 6, SIZE = COLS * ROWS * 3, PORT = Number(process.env.LE_EYE_PORT) || 47830, HELLO = Buffer.from("LEEYE1?"), HEAD = Buffer.from("LEEYE1:");
const LOCAL = /^(127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|2\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/;

/** Asked for one kind at a time, and once more if nothing came: some computers answer a first or a mixed question with nothing. */
async function sources(kind, width, height) { for (let i = 0; i < 2; i++) { const l = await desktopCapturer.getSources({ types: [kind], thumbnailSize: { width, height } }).catch(() => []); if (l.length) return l; await new Promise((r) => setTimeout(r, 250)); } return []; }
/** every screen, then every other window, with a small picture to choose by */
async function screens() {
  const list = [...(await sources("screen", 256, 144)), ...(await sources("window", 256, 144))], own = new Set(BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId()));
  return list.filter((s) => !own.has(s.id)).map((s) => ({ id: s.id, name: String(s.name).slice(0, 80), display: String(s.display_id || ""), kind: s.id.startsWith("screen") ? "screen" : "window", pic: s.thumbnail.isEmpty() ? "" : s.thumbnail.toDataURL() })).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "screen" ? -1 : 1)).slice(0, 24);
}

class Eye {
  /** frame(rgb) for each look, state({ ok, why }) when it starts or stops seeing */
  constructor(frame, state) {
    this.frame = frame; this.state = state; this.win = null; this.want = null; this.last = 0;
    ipcMain.on("le-eye-rgb", (e, d) => { if (!this.win || e.sender !== this.win.webContents || !d || d.length !== SIZE) return; const first = !this.last; this.last = Date.now(); if (first) this.state({ ok: true, why: "" }); this.frame(Buffer.from(d)); });
  }
  async watch(want) {
    this.stop(); if (!want) return; this.want = want; const mine = want;
    // numbers given to screens change when the computer restarts, so it is found again by the screen itself, then by name
    const list = await screens(), s = list.find((x) => x.id === want.id && x.name === want.name) || (want.display && list.find((x) => x.kind === "screen" && x.display === want.display)) || list.find((x) => x.kind === want.kind && x.name === want.name);
    if (this.want !== mine) return; if (!s) { this.state({ ok: false, why: "gone" }); this.again(); return; }
    const ses = session.fromPartition("eye"); ses.setPermissionRequestHandler((_w, p, cb) => cb(p === "media" || p === "display-capture")); ses.setPermissionCheckHandler((_w, p) => p === "media" || p === "display-capture");
    ses.setDisplayMediaRequestHandler((_r, cb) => { sources(s.kind, 0, 0).then((l) => { const v = l.find((x) => x.id === s.id); cb(v ? { video: v } : {}); }).catch(() => cb({})); });
    const w = new BrowserWindow({ show: false, width: 200, height: 120, skipTaskbar: true, webPreferences: { partition: "eye", preload: path.join(__dirname, "eye-preload.cjs"), backgroundThrottling: false } }); this.win = w;
    w.webContents.on("render-process-gone", () => { if (this.win === w) this.lost("stopped"); });
    try { await w.loadFile(path.join(__dirname, "eye.html")); const ok = await w.webContents.executeJavaScript("look()", true); if (this.win === w && !ok) this.lost("refused"); } catch { if (this.win === w) this.lost("stopped"); }
    clearInterval(this.beat); this.beat = setInterval(() => { if (this.win && this.last && Date.now() - this.last > 3000) this.lost("stopped"); }, 1000);
  }
  /** the screen went away or was refused: say so, and keep trying quietly */
  lost(why) { this.shut(); this.state({ ok: false, why }); this.again(); }
  again() { clearTimeout(this.retry); const w = this.want; this.retry = setTimeout(() => { if (this.want === w && w) void this.watch(w); }, 5000); }
  shut() { clearInterval(this.beat); const w = this.win; this.win = null; this.last = 0; if (w && !w.isDestroyed()) w.destroy(); }
  stop() { clearTimeout(this.retry); this.want = null; this.shut(); }
}

/** On the wall computer. Says nothing to anyone who has not asked in the last six seconds, and only to this network. */
class Teller {
  constructor(told) {
    this.askers = new Map(); this.told = told; const s = dgram.createSocket("udp4"); this.s = s; this.busy = false; s.on("error", () => { this.busy = true; told(); });
    s.on("message", (m, from) => { if (!m.equals(HELLO) || !LOCAL.test(from.address)) return; const k = `${from.address} ${from.port}`, fresh = !this.askers.has(k); if (fresh && this.askers.size >= 4) return; this.askers.set(k, { at: Date.now(), address: from.address, port: from.port }); if (fresh) told(); });
    s.bind(PORT); this.t = setInterval(() => { let n = 0; for (const [k, a] of this.askers) if (Date.now() - a.at > 6000) { this.askers.delete(k); n++; } if (n) told(); }, 1000);
  }
  send(rgb) { const m = Buffer.concat([HEAD, rgb]); for (const a of this.askers.values()) this.s.send(m, a.port, a.address, () => {}); }
}
/** On the lighting computer: keeps asking one wall computer, and hears only that one. */
class Asker {
  constructor(frame, state) { this.frame = frame; this.state = state; this.host = ""; this.last = 0; }
  ask(host) {
    if (host === this.host) return; this.stop(); if (!LOCAL.test(host)) return; this.host = host; const s = dgram.createSocket("udp4"); this.s = s; s.on("error", () => {});
    s.on("message", (m, from) => { if (this.s !== s || from.address !== host || m.length !== HEAD.length + SIZE || !m.subarray(0, HEAD.length).equals(HEAD)) return; const first = !this.last; this.last = Date.now(); if (first) this.state({ ok: true, why: "" }); this.frame(m.subarray(HEAD.length)); });
    const hello = () => { try { s.send(HELLO, PORT, host, () => {}); } catch { /* no network just now */ } if (this.last && Date.now() - this.last > 3000) { this.last = 0; this.state({ ok: false, why: "silent" }); } }; s.bind(0, hello); this.t = setInterval(hello, 2000);
  }
  stop() { clearInterval(this.t); const s = this.s; this.s = null; this.host = ""; this.last = 0; if (s) try { s.close(); } catch { /* already gone */ } }
}
module.exports = { Eye, Teller, Asker, screens, COLS, ROWS };
